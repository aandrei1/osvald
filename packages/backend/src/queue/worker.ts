import { pathToFileURL } from 'node:url';

import { Queue, Worker, type Job } from 'bullmq';

import { createBullmqExtractionQueue } from '../adapters/bullmq-extraction-queue.js';
import { createLocalSourceFileStore } from '../adapters/local-source-file-store.js';
import { createPostgresUsageLedger } from '../adapters/postgres-usage-ledger.js';
import { createBullmqSynthesisQueue } from '../adapters/bullmq-synthesis-queue.js';
import { globalSpeechAccountResolver } from '../adapters/global-speech-account-resolver.js';
import { createTtsAudioStore, createTtsSpeech } from '../adapters/tts-speech.js';
import { createTtsVoiceCatalog } from '../adapters/tts-voice-catalog.js';
import { env } from '../config/env.js';
import { createDatabase } from '../db/client.js';
import { ScriptProductionFlow, type RecoveryReport } from '../flows/script-production-flow.js';
import { createConsoleLogger, type Logger } from '../lib/logger.js';
import { RuleBasedGenderClassifier } from '../parsing/gender/gender-classifier.js';
import { systemClock } from '../ports/clock.js';
import { createOcrClient } from '../services/ocr.client.js';
import { createTtsClient } from '../services/tts.client.js';
import { redisConnectionOptions } from './connection.js';
import {
  SCRIPT_PARSING_QUEUE,
  processScriptParsingJob,
  type ScriptParsingJobData,
  type ScriptParsingJobResult,
} from './jobs/script-parsing.js';
import {
  AUDIO_PRUNE_QUEUE,
  AUDIO_PRUNE_SCHEDULER_ID,
  processAudioPruneJob,
} from './jobs/audio-prune.js';
import {
  SCRIPT_SYNTHESIS_QUEUE,
  processScriptSynthesisJob,
  type ScriptSynthesisJobData,
  type ScriptSynthesisJobResult,
} from './jobs/script-synthesis.js';
import {
  SCRIPT_RECOVERY_QUEUE,
  SCRIPT_RECOVERY_SCHEDULER_ID,
  processScriptRecoveryJob,
} from './jobs/script-recovery.js';
import { createQueueRegistry } from './queues.js';

/**
 * Standalone BullMQ worker process for the `script-parsing` queue, plus the
 * periodic `script-recovery` job that re-queues runs lost on the way.
 *
 * Run it with `pnpm --filter @osvald/backend dev:worker` (hot reload), or in
 * Docker via `docker compose --profile worker up -d`.
 *
 * TODO(scaling): one process per queue + `WORKER_CONCURRENCY`, and move the
 * processor into a sandboxed file (`processorFile`) if parsing turns CPU-bound.
 */

export interface ScriptParsingWorkerHandle {
  worker: Worker<ScriptParsingJobData, ScriptParsingJobResult>;
  synthesisWorker: Worker<ScriptSynthesisJobData, ScriptSynthesisJobResult>;
  recoveryWorker: Worker<void, RecoveryReport>;
  pruneWorker: Worker<void, number>;
  close(): Promise<void>;
}

export function createScriptParsingWorker(logger: Logger): ScriptParsingWorkerHandle {
  const database = createDatabase();
  const ocr = createOcrClient();
  const genders = new RuleBasedGenderClassifier();
  // The worker is also a producer: recovery puts lost runs back on the queue.
  const queues = createQueueRegistry(logger);

  const ttsClient = createTtsClient();
  const speech = createTtsSpeech(ttsClient);
  const audioStore = createTtsAudioStore(ttsClient);
  const usage = createPostgresUsageLedger({
    db: database.db,
    clock: systemClock,
    monthlyBudget: env.SPEECH_MONTHLY_BUDGET,
  });
  const flow = new ScriptProductionFlow({
    db: database.db,
    extractionQueue: createBullmqExtractionQueue(queues.scriptParsing),
    sourceFiles: createLocalSourceFileStore(logger),
    voices: createTtsVoiceCatalog(ttsClient),
    speech,
    audioStore,
    usage,
    speechAccounts: globalSpeechAccountResolver,
    synthesisQueue: createBullmqSynthesisQueue(queues.scriptSynthesis),
    clock: systemClock,
    logger,
  });

  const worker = new Worker<ScriptParsingJobData, ScriptParsingJobResult>(
    SCRIPT_PARSING_QUEUE,
    (job: Job<ScriptParsingJobData, ScriptParsingJobResult>) =>
      processScriptParsingJob(job, { flow, logger, ocr, genders }),
    {
      connection: redisConnectionOptions(),
      concurrency: env.SCRIPT_PARSING_CONCURRENCY,
    },
  );

  const synthesisWorker = new Worker<ScriptSynthesisJobData, ScriptSynthesisJobResult>(
    SCRIPT_SYNTHESIS_QUEUE,
    (job) => processScriptSynthesisJob(job, { flow, speech, usage, logger }),
    { connection: redisConnectionOptions(), concurrency: env.SCRIPT_SYNTHESIS_CONCURRENCY },
  );

  synthesisWorker.on('failed', (job, error) => {
    logger.error(`synthesis job ${job?.id ?? 'unknown'} failed`, error.message);
  });
  synthesisWorker.on('error', (error) => {
    logger.warn('synthesis worker error', error.message);
  });

  const pruneQueue = new Queue<void, number>(AUDIO_PRUNE_QUEUE, {
    connection: redisConnectionOptions(),
    defaultJobOptions: { removeOnComplete: { count: 10 }, removeOnFail: { count: 50 } },
  });
  pruneQueue.on('error', (error: Error) => {
    logger.warn('audio-prune queue error', error.message);
  });
  void pruneQueue
    .upsertJobScheduler(AUDIO_PRUNE_SCHEDULER_ID, { every: env.AUDIO_PRUNE_INTERVAL_MS })
    .catch((error: unknown) => {
      logger.error('could not schedule the audio prune job', error);
    });

  const pruneWorker = new Worker<void, number>(
    AUDIO_PRUNE_QUEUE,
    () => processAudioPruneJob({ flow, store: audioStore, logger }),
    { connection: redisConnectionOptions(), concurrency: 1 },
  );
  pruneWorker.on('failed', (job, error) => {
    logger.error(`audio prune job ${job?.id ?? 'unknown'} failed`, error.message);
  });
  pruneWorker.on('error', (error) => {
    logger.warn('audio prune worker error', error.message);
  });

  const recoveryQueue = new Queue<void, RecoveryReport>(SCRIPT_RECOVERY_QUEUE, {
    connection: redisConnectionOptions(),
    defaultJobOptions: { removeOnComplete: { count: 10 }, removeOnFail: { count: 50 } },
  });
  recoveryQueue.on('error', (error: Error) => {
    logger.warn('script-recovery queue error', error.message);
  });

  // Upserting keeps one scheduler however many workers start, and picks up a
  // changed interval on the next boot.
  void recoveryQueue
    .upsertJobScheduler(SCRIPT_RECOVERY_SCHEDULER_ID, { every: env.SCRIPT_RECOVERY_INTERVAL_MS })
    .catch((error: unknown) => {
      logger.error('could not schedule the recovery job', error);
    });

  const recoveryWorker = new Worker<void, RecoveryReport>(
    SCRIPT_RECOVERY_QUEUE,
    () => processScriptRecoveryJob({ flow, logger, graceMs: env.SCRIPT_RECOVERY_GRACE_MS }),
    { connection: redisConnectionOptions(), concurrency: 1 },
  );

  recoveryWorker.on('failed', (job, error) => {
    logger.error(`recovery job ${job?.id ?? 'unknown'} failed`, error.message);
  });

  recoveryWorker.on('error', (error) => {
    logger.warn('recovery worker error', error.message);
  });

  worker.on('active', (job) => {
    logger.info(`job ${job.id} started`, SCRIPT_PARSING_QUEUE);
  });

  worker.on('completed', (job) => {
    logger.info(`job ${job.id} completed`, SCRIPT_PARSING_QUEUE);
  });

  worker.on('failed', (job, error) => {
    logger.error(`job ${job?.id ?? 'unknown'} failed`, error.message);
  });

  worker.on('error', (error) => {
    // Connection problems land here; BullMQ keeps retrying in the background.
    logger.warn('worker error', error.message);
  });

  return {
    worker,
    synthesisWorker,
    recoveryWorker,
    pruneWorker,
    async close(): Promise<void> {
      await Promise.all([
        worker.close(),
        synthesisWorker.close(),
        recoveryWorker.close(),
        pruneWorker.close(),
      ]);
      await Promise.all([recoveryQueue.close(), pruneQueue.close(), queues.close()]);
      await database.close();
    },
  };
}

async function main(): Promise<void> {
  const logger = createConsoleLogger(env.LOG_LEVEL);

  if (!env.SCRIPT_PARSING_WORKER_ENABLED) {
    logger.warn('SCRIPT_PARSING_WORKER_ENABLED=false — worker will not start');
    return;
  }

  const handle = createScriptParsingWorker(logger);

  await Promise.all([
    handle.worker.waitUntilReady(),
    handle.synthesisWorker.waitUntilReady(),
    handle.recoveryWorker.waitUntilReady(),
    handle.pruneWorker.waitUntilReady(),
  ]);
  logger.info(
    `${SCRIPT_PARSING_QUEUE} worker ready (concurrency=${env.SCRIPT_PARSING_CONCURRENCY}), ` +
      `recovery every ${env.SCRIPT_RECOVERY_INTERVAL_MS} ms`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    logger.info(`received ${signal}, shutting down`);
    await handle.close();
    process.exit(0);
  };

  process.once('SIGINT', (signal) => void shutdown(signal));
  process.once('SIGTERM', (signal) => void shutdown(signal));
}

/** Only start when this module is the process entry point (not when imported). */
const entryPoint = process.argv[1];
const isEntryPoint = entryPoint !== undefined && import.meta.url === pathToFileURL(entryPoint).href;

if (isEntryPoint) {
  await main();
}
