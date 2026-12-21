import { randomUUID } from 'node:crypto';

import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifySwagger from '@fastify/swagger';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';

import { createBullmqExtractionQueue } from './adapters/bullmq-extraction-queue.js';
import { createLocalSourceFileStore } from './adapters/local-source-file-store.js';
import { createSmtpEmailSender } from './adapters/smtp-email-sender.js';
import { createPostgresUsageLedger } from './adapters/postgres-usage-ledger.js';
import { createBullmqSynthesisQueue } from './adapters/bullmq-synthesis-queue.js';
import { globalSpeechAccountResolver } from './adapters/global-speech-account-resolver.js';
import { createTtsAudioStore, createTtsSpeech } from './adapters/tts-speech.js';
import { createTtsVoiceCatalog } from './adapters/tts-voice-catalog.js';
import { corsOrigins, env } from './config/env.js';
import { createDatabase, type Database } from './db/client.js';
import { ScriptProductionFlow } from './flows/script-production-flow.js';
import { InvitationMailer } from './flows/invitation-mailer.js';
import { WorkspaceInvitations } from './flows/workspace-invitations.js';
import { WorkspaceMembers } from './flows/workspace-members.js';
import { registerAuth } from './plugins/auth.js';
import { registerErrorHandler } from './plugins/error-handler.js';
import { systemClock, type Clock } from './ports/clock.js';
import type { EmailSender } from './ports/email-sender.js';
import type { ExtractionQueue } from './ports/extraction-queue.js';
import type { SourceFileStore } from './ports/source-file-store.js';
import type { AudioStore } from './ports/audio-store.js';
import type { SpeechAccountResolver } from './ports/speech-account.js';
import type { SpeechPort } from './ports/speech.js';
import type { SynthesisQueue } from './ports/synthesis-queue.js';
import type { UsageLedger } from './ports/usage-ledger.js';
import type { VoiceCatalog } from './ports/voice-catalog.js';
import { createRedisClient } from './queue/connection.js';
import { createQueueRegistry, type QueueRegistry } from './queue/queues.js';
import { registerRoutes } from './routes/index.js';
import { createTtsClient } from './services/tts.client.js';

/**
 * Dependencies a test may substitute.
 *
 * Everything is optional: with no argument `buildApp()` behaves exactly like
 * the production entry point and owns (and closes) every connection. Tests pass
 * their own database and fakes for Redis/BullMQ so the API can be driven through
 * `app.inject()` without any external service running.
 */
export interface BuildAppOptions {
  db?: Database;
  redis?: Redis;
  queues?: QueueRegistry;
  /** Ports of `ScriptProductionFlow`; default to BullMQ, the local disk and the system clock. */
  extractionQueue?: ExtractionQueue;
  sourceFiles?: SourceFileStore;
  /** The voices a role can be cast with; defaults to the TTS service's list. */
  voices?: VoiceCatalog;
  /** Azure speech, its monthly counter and its account; default to the TTS service and Postgres. */
  speech?: SpeechPort;
  audioStore?: AudioStore;
  usage?: UsageLedger;
  speechAccounts?: SpeechAccountResolver;
  synthesisQueue?: SynthesisQueue;
  clock?: Clock;
  /** Invitation e-mail; defaults to SMTP at `SMTP_URL`. */
  emailSender?: EmailSender;
}

interface ResolvedDatabase {
  db: Database;
  /** `null` when the database was injected and therefore must not be closed. */
  close: (() => Promise<void>) | null;
}

function resolveDatabase(injected: Database | undefined): ResolvedDatabase {
  if (injected !== undefined) {
    return { db: injected, close: null };
  }

  const owned = createDatabase();
  return { db: owned.db, close: owned.close };
}

/**
 * Builds the Fastify instance: compilers, connections, plugins and routes.
 *
 * Kept separate from `src/index.ts` so tests can `await buildApp()` and use
 * `app.inject()` without binding a port.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    // TODO(logging): pipe through pino-pretty in development.
    logger: { level: env.LOG_LEVEL },
    genReqId: () => randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();

  // Zod validation + serialization for every route schema.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Postgres. postgres.js connects lazily, so boot does not depend on the DB.
  const database = resolveDatabase(options.db);
  app.decorate('db', database.db);
  if (database.close !== null) {
    const closeDatabase = database.close;
    app.addHook('onClose', async () => {
      await closeDatabase();
    });
  }

  // Redis, tuned for probes: fail fast instead of queueing commands forever.
  const redis =
    options.redis ??
    createRedisClient({
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 1_000,
      retryStrategy: () => null,
    });
  redis.on('error', (error: Error) => {
    // Without a listener an ioredis 'error' event would crash the process.
    app.log.warn({ err: error }, 'redis error');
  });
  app.decorate('redis', redis);
  if (options.redis === undefined) {
    app.addHook('onClose', async () => {
      try {
        await redis.quit();
      } catch {
        redis.disconnect();
      }
    });
  }

  // BullMQ queues. Connections happen in the background.
  const queues = options.queues ?? createQueueRegistry(app.log);
  app.decorate('queues', queues);
  if (options.queues === undefined) {
    app.addHook('onClose', async () => {
      await queues.close();
    });
  }

  const ttsClient = createTtsClient();
  app.decorate(
    'scriptFlow',
    new ScriptProductionFlow({
      db: database.db,
      extractionQueue: options.extractionQueue ?? createBullmqExtractionQueue(queues.scriptParsing),
      sourceFiles: options.sourceFiles ?? createLocalSourceFileStore(app.log),
      voices: options.voices ?? createTtsVoiceCatalog(ttsClient),
      speech: options.speech ?? createTtsSpeech(ttsClient),
      audioStore: options.audioStore ?? createTtsAudioStore(ttsClient),
      usage:
        options.usage ??
        createPostgresUsageLedger({
          db: database.db,
          clock: options.clock ?? systemClock,
          monthlyBudget: env.SPEECH_MONTHLY_BUDGET,
        }),
      speechAccounts: options.speechAccounts ?? globalSpeechAccountResolver,
      synthesisQueue: options.synthesisQueue ?? createBullmqSynthesisQueue(queues.scriptSynthesis),
      clock: options.clock ?? systemClock,
      logger: app.log,
    }),
  );

  let emailSender = options.emailSender;
  if (emailSender === undefined) {
    const smtp = createSmtpEmailSender({ url: env.SMTP_URL, from: env.MAIL_FROM });
    app.addHook('onClose', async () => {
      smtp.close();
    });
    emailSender = smtp;
  }

  const clock = options.clock ?? systemClock;

  app.decorate('workspaces', new WorkspaceMembers({ db: database.db, clock }));
  app.decorate(
    'invitations',
    new WorkspaceInvitations({
      db: database.db,
      mailer: new InvitationMailer({
        emailSender,
        logger: app.log,
        appBaseUrl: env.APP_BASE_URL,
      }),
      clock,
      invitationTtlMs: env.INVITATION_TTL_HOURS * 60 * 60 * 1000,
    }),
  );

  await app.register(fastifyCors, {
    origin: corsOrigins,
    credentials: true,
    // @fastify/cors defaults to GET,HEAD,POST, which blocks DELETE/PATCH/PUT preflights.
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  // Off unless a route asks for it (`config.rateLimit`). Registered after CORS, so
  // a browser can read the 429. Counters are per process.
  // TODO(scaling): share them in Redis once more than one API instance runs, and
  // set `trustProxy` behind a reverse proxy, or every caller shares one address.
  await app.register(fastifyRateLimit, { global: false });

  await app.register(fastifyMultipart, {
    limits: {
      fileSize: env.UPLOAD_MAX_BYTES,
      files: 1,
      fields: 10,
    },
  });

  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: 'Osvald API',
        description: 'Rehearsal app for actors — scripts, scenes, lines, playback.',
        version: env.APP_VERSION,
      },
      tags: [
        { name: 'ops', description: 'Health and operational endpoints' },
        { name: 'scripts', description: 'Script upload and retrieval' },
        { name: 'auth', description: 'Accounts and tokens' },
        { name: 'workspaces', description: 'Workspaces, members and invitations' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
    },
    // Schemas come from @osvald/shared, so the OpenAPI document is generated
    // straight from the Zod route schemas.
    transform: jsonSchemaTransform,
  });

  // @fastify/swagger v9 no longer exposes a spec route itself (that is
  // @fastify/swagger-ui's job), so serve the generated document here.
  // TODO(docs): add @fastify/swagger-ui for a browsable UI at /documentation.
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  registerErrorHandler(app);
  await registerAuth(app);

  await app.register(registerRoutes);

  return app;
}
