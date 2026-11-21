import { eq } from 'drizzle-orm';
import type { Job } from 'bullmq';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { globalSpeechAccountResolver } from '../../src/adapters/global-speech-account-resolver.js';
import { createPostgresUsageLedger } from '../../src/adapters/postgres-usage-ledger.js';
import type { Database } from '../../src/db/client.js';
import { characters } from '../../src/db/schema/characters.js';
import { lines } from '../../src/db/schema/lines.js';
import { scenes } from '../../src/db/schema/scenes.js';
import { scripts } from '../../src/db/schema/scripts.js';
import { ScriptProductionFlow, type RunRef } from '../../src/flows/script-production-flow.js';
import type { Logger } from '../../src/lib/logger.js';
import { parseScriptText } from '../../src/parsing/script-parser.js';
import { SpeechError, type SpeechPort, type StoredSpeech } from '../../src/ports/speech.js';
import {
  processScriptSynthesisJob,
  type ScriptSynthesisJobData,
  type ScriptSynthesisJobResult,
} from '../../src/queue/jobs/script-synthesis.js';
import {
  createFakeClock,
  createFakeExtractionQueue,
  createFakeAudioStore,
  createFakeSpeech,
  createFakeSynthesisQueue,
  createFakeVoiceCatalog,
} from '../helpers/fakes.js';
import { insertUserWithWorkspace, tryCreateTestDatabase } from '../helpers/database.js';

/**
 * The synthesis job against Postgres, the real flow and the real ledger, with
 * a scripted speech port standing in for the TTS service (and so for Azure).
 */

const database = await tryCreateTestDatabase();

afterAll(async () => {
  await database?.close();
});

beforeEach(async () => {
  await database?.truncate();
});

function db(): Database {
  if (database === null) {
    throw new Error('test database unavailable');
  }
  return database.db;
}

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const ALINA = 'azure:ro-RO-AlinaNeural';

// Three Azure lines (12, 10 and 10 characters) and one offline line.
const PLAY = `=== PAGINA 1 ===
ACTUL 1
SCENA 1

HARPAGON: Nimic, tată.
ÉLISE: Aici, tată.
HARPAGON: Unde ești?
HARPAGON: Vino aici.
`;

interface ScriptedSpeech extends SpeechPort {
  stored: { text: string; voiceId: string }[];
  /** Runs before each `store` call returns; lets a test stop the run mid-way. */
  beforeStore: (text: string) => Promise<void>;
  /** Texts the service already has: stored without billing. */
  alreadyStored: Set<string>;
  failWith: SpeechError | null;
}

function scriptedSpeech(): ScriptedSpeech {
  const speech: ScriptedSpeech = {
    ...createFakeSpeech(),
    stored: [],
    alreadyStored: new Set(),
    failWith: null,
    beforeStore: async () => undefined,
    async store(text, voiceId): Promise<StoredSpeech> {
      await speech.beforeStore(text);
      if (speech.failWith !== null) {
        throw speech.failWith;
      }
      speech.stored.push({ text, voiceId });
      const already = speech.alreadyStored.has(text);
      return {
        key: `key-${text}`,
        stored: !already,
        billedCharacters: already ? 0 : [...text].length,
      };
    },
  };
  return speech;
}

async function setup(budget = 1_000) {
  const clock = createFakeClock();
  const extraction = createFakeExtractionQueue();
  const synthesis = createFakeSynthesisQueue();
  const usage = createPostgresUsageLedger({ db: db(), clock, monthlyBudget: budget });
  const speech = scriptedSpeech();
  const flow = new ScriptProductionFlow({
    db: db(),
    extractionQueue: extraction,
    sourceFiles: { remove: vi.fn(async () => undefined) },
    voices: createFakeVoiceCatalog(),
    speech,
    audioStore: createFakeAudioStore(),
    usage,
    speechAccounts: globalSpeechAccountResolver,
    synthesisQueue: synthesis,
    clock,
    logger: silentLogger,
  });

  const user = await insertUserWithWorkspace(db());
  const actor = { userId: user.id };
  const { script } = await flow.startImport(actor, user.workspaceId, {
    fileName: 'avarul.pdf',
    storedPath: '/uploads/avarul.pdf',
    title: 'Avarul',
    author: null,
    description: null,
  });
  const extractionJob = extraction.jobs.at(-1);
  if (extractionJob === undefined) {
    throw new Error('no extraction queued');
  }
  await flow.onExtractionCompleted(
    { scriptId: extractionJob.scriptId, runId: extractionJob.runId },
    {
      parsed: parseScriptText(PLAY),
      genderByName: new Map(),
    },
  );

  const roles = await db().select().from(characters).where(eq(characters.scriptId, script.id));
  const harpagon = roles.find((role) => role.name === 'Harpagon');
  const elise = roles.find((role) => role.name === 'Élise');
  if (harpagon === undefined || elise === undefined) {
    throw new Error('roles missing');
  }
  await flow.castVoice(actor, script.id, harpagon.id, ALINA, 'in_review');
  await flow.castVoice(actor, script.id, elise.id, 'piper:ro-alina', 'in_review');
  await flow.submitForSynthesis(actor, script.id, 'in_review');

  return { flow, actor, script, speech, usage, synthesis };
}

async function currentRun(scriptId: string): Promise<RunRef> {
  const [row] = await db().select().from(scripts).where(eq(scripts.id, scriptId));
  return { scriptId, runId: row?.runId ?? '' };
}

async function stageOf(scriptId: string): Promise<string | undefined> {
  const [row] = await db().select().from(scripts).where(eq(scripts.id, scriptId));
  return row?.stage;
}

function fakeJob(run: RunRef, options: { attemptsMade?: number; attempts?: number } = {}) {
  const updateProgress = vi.fn(async () => undefined);
  const job = {
    data: run,
    attemptsMade: options.attemptsMade ?? 0,
    opts: { attempts: options.attempts ?? 3 },
    updateProgress,
  } as unknown as Job<ScriptSynthesisJobData, ScriptSynthesisJobResult>;
  return { job, updateProgress };
}

async function audioStates(scriptId: string): Promise<(string | null)[]> {
  const rows = await db()
    .select({ state: lines.audioState, key: lines.audioKey, text: lines.text })
    .from(lines)
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .where(eq(scenes.scriptId, scriptId));
  return rows.filter((row) => row.state === 'up_to_date').map((row) => row.key);
}

describe.skipIf(database === null)('processScriptSynthesisJob', () => {
  it('renders every Azure line in reading order and finishes in ready', async () => {
    const { flow, script, speech, usage } = await setup();
    const { job, updateProgress } = fakeJob(await currentRun(script.id));

    const result = await processScriptSynthesisJob(job, {
      flow,
      speech,
      usage,
      logger: silentLogger,
    });

    expect(result).toMatchObject({ outcome: 'completed', lineCount: 3, billedCharacters: 32 });
    expect(speech.stored.map((call) => call.text)).toEqual([
      'Nimic, tată.',
      'Unde ești?',
      'Vino aici.',
    ]);
    expect(speech.stored.every((call) => call.voiceId === ALINA)).toBe(true);
    expect(await stageOf(script.id)).toBe('ready');
    expect((await usage.status('global')).used).toBe(32);
    expect(await audioStates(script.id)).toHaveLength(3);
    expect(updateProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({ doneLines: 3, remainingLines: 0, etaSeconds: 0 }),
    );
  });

  it('stops when the editor stops it mid-way, keeping what is done', async () => {
    const { flow, actor, script, speech, usage } = await setup();
    const run = await currentRun(script.id);
    speech.beforeStore = async (text) => {
      if (text === 'Unde ești?') {
        await flow.stopSynthesis(actor, script.id, 'synthesizing');
      }
    };

    const result = await processScriptSynthesisJob(fakeJob(run).job, {
      flow,
      speech,
      usage,
      logger: silentLogger,
    });

    // The second line was rendered before the stop was seen, so its report is stale.
    expect(result.outcome).toBe('stale');
    expect(result.lineCount).toBe(1);
    expect(await stageOf(script.id)).toBe('in_review');
    expect(await audioStates(script.id)).toHaveLength(1);
  });

  it('pauses for the budget and carries on after a resume', async () => {
    // Room for the first line (12) and the second (10), not for the third (10).
    const { flow, actor, script, speech, usage } = await setup(25);
    const context = { flow, speech, usage, logger: silentLogger };

    const paused = await processScriptSynthesisJob(
      fakeJob(await currentRun(script.id)).job,
      context,
    );

    expect(paused).toMatchObject({ outcome: 'paused_budget', lineCount: 2 });
    expect(await stageOf(script.id)).toBe('paused_budget');
    expect((await usage.status('global')).used).toBe(22);

    const bigger = createPostgresUsageLedger({
      db: db(),
      clock: createFakeClock(),
      monthlyBudget: 1_000,
    });
    await flow.resumeSynthesis(actor, script.id, 'paused_budget');
    const resumed = await processScriptSynthesisJob(fakeJob(await currentRun(script.id)).job, {
      ...context,
      usage: bigger,
    });

    expect(resumed).toMatchObject({ outcome: 'completed', lineCount: 1 });
    expect(speech.stored.map((call) => call.text)).toEqual([
      'Nimic, tată.',
      'Unde ești?',
      'Vino aici.',
    ]);
    expect(await stageOf(script.id)).toBe('ready');
  });

  it('spends nothing on a line the store already has', async () => {
    const { flow, script, speech, usage } = await setup();
    speech.alreadyStored.add('Nimic, tată.');

    const result = await processScriptSynthesisJob(fakeJob(await currentRun(script.id)).job, {
      flow,
      speech,
      usage,
      logger: silentLogger,
    });

    expect(result.billedCharacters).toBe(20);
    expect((await usage.status('global')).used).toBe(20);
    expect(await stageOf(script.id)).toBe('ready');
  });

  it('does nothing for a run that is no longer current', async () => {
    const { flow, actor, script, speech, usage } = await setup();
    const old = await currentRun(script.id);
    await flow.stopSynthesis(actor, script.id, 'synthesizing');

    const result = await processScriptSynthesisJob(fakeJob(old).job, {
      flow,
      speech,
      usage,
      logger: silentLogger,
    });

    expect(result.outcome).toBe('stale');
    expect(speech.stored).toHaveLength(0);
    expect((await usage.status('global')).used).toBe(0);
  });

  it('waits out throttling, then goes on', async () => {
    const { flow, script, speech, usage } = await setup();
    const sleep = vi.fn(async () => undefined);
    let calls = 0;
    speech.beforeStore = async () => {
      calls += 1;
      speech.failWith = calls === 1 ? new SpeechError('busy', 'slow down', 7) : null;
    };

    const result = await processScriptSynthesisJob(fakeJob(await currentRun(script.id)).job, {
      flow,
      speech,
      usage,
      logger: silentLogger,
      sleep,
    });

    expect(result.outcome).toBe('completed');
    expect(sleep).toHaveBeenCalledWith(7_000);
  });

  it('releases the reservation and keeps synthesizing while attempts remain', async () => {
    const { flow, script, speech, usage } = await setup();
    speech.failWith = new SpeechError('unavailable', 'Azure key rejected');

    await expect(
      processScriptSynthesisJob(fakeJob(await currentRun(script.id)).job, {
        flow,
        speech,
        usage,
        logger: silentLogger,
      }),
    ).rejects.toBeInstanceOf(SpeechError);

    expect((await usage.status('global')).used).toBe(0);
    expect(await stageOf(script.id)).toBe('synthesizing');
  });

  it('returns to review when the last attempt fails', async () => {
    const { flow, script, speech, usage } = await setup();
    speech.failWith = new SpeechError('unavailable', 'Azure key rejected');

    await expect(
      processScriptSynthesisJob(fakeJob(await currentRun(script.id), { attemptsMade: 2 }).job, {
        flow,
        speech,
        usage,
        logger: silentLogger,
      }),
    ).rejects.toBeInstanceOf(SpeechError);

    expect(await stageOf(script.id)).toBe('in_review');
  });
});
