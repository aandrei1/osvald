import type { ScriptStage } from '@osvald/shared';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPostgresUsageLedger } from '../../src/adapters/postgres-usage-ledger.js';
import { globalSpeechAccountResolver } from '../../src/adapters/global-speech-account-resolver.js';
import type { Database } from '../../src/db/client.js';
import { characters } from '../../src/db/schema/characters.js';
import { lines } from '../../src/db/schema/lines.js';
import { scenes } from '../../src/db/schema/scenes.js';
import { scripts } from '../../src/db/schema/scripts.js';
import { workspaceMembers } from '../../src/db/schema/workspaces.js';
import {
  ScriptProductionFlow,
  BudgetExhaustedError,
  StageConflictError,
  type Actor,
  type ExtractionResult,
  type RunRef,
} from '../../src/flows/script-production-flow.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../src/lib/errors.js';
import type { Logger } from '../../src/lib/logger.js';
import { SpeechError } from '../../src/ports/speech.js';
import { parseScriptText } from '../../src/parsing/script-parser.js';
import { TtsServiceError } from '../../src/services/tts.client.js';
import {
  createFakeClock,
  createFakeExtractionQueue,
  createFakeAudioStore,
  createFakeSpeech,
  createFakeSynthesisQueue,
  createFakeVoiceCatalog,
} from '../helpers/fakes.js';
import { addMember, insertUserWithWorkspace, tryCreateTestDatabase } from '../helpers/database.js';

/**
 * `ScriptProductionFlow` against the real schema, with fake ports.
 *
 * Postgres is real on purpose: the flow's guarantees (conditional stage
 * changes, the run-id check, the reaction's single transaction) are properties
 * of the SQL it runs, not of the code around it. The queue, the file store and
 * the clock are fakes, so a test can lose a job, fail one, or move time.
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

const PLAY = `=== PAGINA 1 ===
ACTUL 1
SCENA 1

HARPAGON: Nimic, tată.
(Valère intră.)
ÉLISE: Aici, tată.
`;

function extractionOf(text: string): ExtractionResult {
  return { parsed: parseScriptText(text), genderByName: new Map() };
}

const GRACE_MS = 60_000;

const BUDGET = 1_000;

function createFlow(budget = BUDGET) {
  const extraction = createFakeExtractionQueue();
  const sourceFiles = { remove: vi.fn(async () => undefined) };
  const voices = createFakeVoiceCatalog();
  const clock = createFakeClock();
  const speech = createFakeSpeech();
  const audioStore = createFakeAudioStore();
  const synthesis = createFakeSynthesisQueue();
  const usage = createPostgresUsageLedger({ db: db(), clock, monthlyBudget: budget });

  const flow = new ScriptProductionFlow({
    db: db(),
    extractionQueue: extraction,
    sourceFiles,
    voices,
    speech,
    audioStore,
    usage,
    speechAccounts: globalSpeechAccountResolver,
    synthesisQueue: synthesis,
    clock,
    logger: silentLogger,
  });

  return { flow, extraction, sourceFiles, voices, clock, speech, audioStore, synthesis, usage };
}

/** An editor of their own personal workspace. */
async function createActor(): Promise<Actor & { workspaceId: string }> {
  const user = await insertUserWithWorkspace(db());
  return { userId: user.id, workspaceId: user.workspaceId };
}

/** A plain member of `editor`'s workspace. */
async function createMemberOf(editor: { workspaceId: string }): Promise<Actor> {
  const user = await insertUserWithWorkspace(db());
  await addMember(db(), editor.workspaceId, user.id);
  return { userId: user.id };
}

function upload(storedPath = '/uploads/avarul.pdf') {
  return { fileName: 'avarul.pdf', storedPath, title: 'Avarul', author: null, description: null };
}

async function scriptRow(scriptId: string) {
  const [row] = await db().select().from(scripts).where(eq(scripts.id, scriptId));
  return row;
}

async function sceneCount(scriptId: string): Promise<number> {
  return db().$count(scenes, eq(scenes.scriptId, scriptId));
}

/**
 * Holds a lock on the script row while `start` launches its commands, and
 * releases it only once `waiters` of them are blocked on it. Plain reads are
 * not blocked, so every command has read the same state before any writes.
 */
async function withRowLocked<T>(
  scriptId: string,
  waiters: number,
  start: () => Promise<T>[],
): Promise<PromiseSettledResult<T>[]> {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked: () => void = () => undefined;
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });

  const holder = db().transaction(async (tx) => {
    await tx.select().from(scripts).where(eq(scripts.id, scriptId)).for('update');
    locked();
    await released;
  });

  await isLocked;
  const commands = start();

  const deadline = Date.now() + 5_000;
  for (;;) {
    const [row] = await db().execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if ((row?.waiting ?? 0) >= waiters) {
      break;
    }
    if (Date.now() > deadline) {
      release();
      throw new Error(`only ${row?.waiting ?? 0} of ${waiters} commands reached the lock`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  release();
  await holder;
  return Promise.allSettled(commands);
}

/** The run the last enqueued job belongs to. */
function lastRun(extraction: ReturnType<typeof createFakeExtractionQueue>): RunRef {
  const job = extraction.jobs.at(-1);
  if (job === undefined) {
    throw new Error('no extraction job was queued');
  }
  return { scriptId: job.scriptId, runId: job.runId };
}

describe.skipIf(database === null)('ScriptProductionFlow', () => {
  describe('startImport', () => {
    it('saves the script in extracting and queues its run', async () => {
      const { flow, extraction, clock } = createFlow();
      const actor = await createActor();

      const changed = await flow.startImport(actor, actor.workspaceId, upload());

      expect(changed.script.stage).toBe('extracting');
      expect(changed.script.stageEnteredAt).toBe(clock.now().toISOString());

      const row = await scriptRow(changed.script.id);
      expect(extraction.jobs).toEqual([
        { scriptId: changed.script.id, runId: row?.runId, filePath: '/uploads/avarul.pdf' },
      ]);
    });

    it('keeps the script when the queue is down, for recovery to pick up', async () => {
      const { flow, extraction, clock } = createFlow();
      const actor = await createActor();
      extraction.enqueue.mockRejectedValueOnce(new Error('Redis unreachable'));

      const changed = await flow.startImport(actor, actor.workspaceId, upload());
      expect(changed.script.stage).toBe('extracting');
      expect(extraction.jobs).toHaveLength(0);

      clock.advance(GRACE_MS + 1);
      const report = await flow.recoverStuckExtractions({ graceMs: GRACE_MS });

      expect(report).toEqual({ checked: 1, requeued: 1, failed: 0 });
      expect(extraction.jobs[0]?.scriptId).toBe(changed.script.id);
    });
  });

  describe('extraction reactions', () => {
    it('saves the lines and moves the script to review in one step', async () => {
      const { flow, extraction, clock } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());

      clock.advance(5_000);
      const outcome = await flow.onExtractionCompleted(lastRun(extraction), extractionOf(PLAY));

      expect(outcome.kind).toBe('stage_changed');
      const row = await scriptRow(script.id);
      expect(row?.stage).toBe('in_review');
      expect(row?.stageEnteredAt.toISOString()).toBe(clock.now().toISOString());
      expect(await sceneCount(script.id)).toBe(1);
    });

    it('ignores a duplicate completion of the same run', async () => {
      const { flow, extraction } = createFlow();
      const actor = await createActor();
      await flow.startImport(actor, actor.workspaceId, upload());
      const run = lastRun(extraction);

      await flow.onExtractionCompleted(run, extractionOf(PLAY));
      const second = await flow.onExtractionCompleted(run, extractionOf(PLAY));

      expect(second).toEqual({ kind: 'stale', run });
    });

    it('records the failure reason of the current run', async () => {
      const { flow, extraction } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());

      const outcome = await flow.onExtractionFailed(lastRun(extraction), {
        message: 'Every page failed to extract',
      });

      expect(outcome.kind).toBe('stage_changed');
      const row = await scriptRow(script.id);
      expect(row?.stage).toBe('failed');
      expect(row?.parseError).toBe('Every page failed to extract');
    });

    it('ignores a reaction for a script that was deleted', async () => {
      const { flow, extraction } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());
      const run = lastRun(extraction);

      await flow.delete(actor, script.id, 'extracting');

      await expect(flow.onExtractionCompleted(run, extractionOf(PLAY))).resolves.toEqual({
        kind: 'stale',
        run,
      });
      await expect(flow.isRunCurrent(run)).resolves.toBe(false);
    });
  });

  describe('reparse', () => {
    it('starts a new run and makes the old run stale', async () => {
      const { flow, extraction } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());
      const oldRun = lastRun(extraction);

      await flow.reparse(actor, script.id, 'extracting');
      const newRun = lastRun(extraction);
      expect(newRun.runId).not.toBe(oldRun.runId);

      // The old job finishes late: nothing it found may land.
      await expect(flow.onExtractionCompleted(oldRun, extractionOf(PLAY))).resolves.toEqual({
        kind: 'stale',
        run: oldRun,
      });
      await expect(flow.onExtractionFailed(oldRun, { message: 'late' })).resolves.toEqual({
        kind: 'stale',
        run: oldRun,
      });
      expect((await scriptRow(script.id))?.stage).toBe('extracting');
      expect(await sceneCount(script.id)).toBe(0);

      await flow.onExtractionCompleted(newRun, extractionOf(PLAY));
      expect((await scriptRow(script.id))?.stage).toBe('in_review');
    });

    it('runs from failed and clears the old failure reason', async () => {
      const { flow, extraction } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());
      await flow.onExtractionFailed(lastRun(extraction), { message: 'OCR down' });

      const changed = await flow.reparse(actor, script.id, 'failed');

      expect(changed.script.stage).toBe('extracting');
      expect(changed.script.parseError).toBeNull();
    });

    it('lets only one of two simultaneous reparses through', async () => {
      const { flow, extraction } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());
      await flow.onExtractionCompleted(lastRun(extraction), extractionOf(PLAY));
      const jobsBefore = extraction.jobs.length;

      // Two devices that both read `in_review` before either writes: both
      // updates queue behind the lock, and only the first still matches.
      const results = await withRowLocked(script.id, 2, () => [
        flow.reparse(actor, script.id, 'in_review'),
        flow.reparse(actor, script.id, 'in_review'),
      ]);

      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result) => result.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.status === 'rejected' && rejected[0].reason).toBeInstanceOf(
        StageConflictError,
      );
      expect(extraction.jobs).toHaveLength(jobsBefore + 1);
    });

    it('never lets a completion and a reparse of the same run both win', async () => {
      const { flow, extraction } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());
      const run = lastRun(extraction);

      const [completion, reparse] = await withRowLocked<unknown>(script.id, 2, () => [
        flow.onExtractionCompleted(run, extractionOf(PLAY)),
        flow.reparse(actor, script.id, 'extracting'),
      ]);

      if (completion === undefined || reparse === undefined) {
        throw new Error('both commands must settle');
      }

      const row = await scriptRow(script.id);

      if (reparse.status === 'fulfilled') {
        // The reparse took the row first: the old run's lines were discarded.
        expect(completion).toEqual({ status: 'fulfilled', value: { kind: 'stale', run } });
        expect(row?.stage).toBe('extracting');
        expect(row?.runId).not.toBe(run.runId);
      } else {
        // The completion took it first: the reparse saw a changed stage.
        expect(reparse.reason).toBeInstanceOf(StageConflictError);
        expect(row?.stage).toBe('in_review');
        expect(row?.runId).toBe(run.runId);
      }
    });

    it('answers 404 for a script the actor cannot see', async () => {
      const { flow } = createFlow();
      const owner = await createActor();
      const stranger = await createActor();
      const { script } = await flow.startImport(owner, owner.workspaceId, upload());

      await expect(flow.reparse(stranger, script.id, 'extracting')).rejects.toBeInstanceOf(
        NotFoundError,
      );
      await expect(flow.previewReparse(stranger, script.id)).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('permissions', () => {
    it('lets only the editor import into a workspace', async () => {
      const { flow, extraction } = createFlow();
      const editor = await createActor();
      const member = await createMemberOf(editor);
      const stranger = await createActor();

      await expect(flow.startImport(member, editor.workspaceId, upload())).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      await expect(flow.startImport(stranger, editor.workspaceId, upload())).rejects.toBeInstanceOf(
        NotFoundError,
      );
      expect(extraction.jobs).toHaveLength(0);
    });

    it('refuses every editor command to a member, and leaves the script as it was', async () => {
      const { flow, extraction, sourceFiles } = createFlow();
      const editor = await createActor();
      const member = await createMemberOf(editor);
      const { script } = await flow.startImport(editor, editor.workspaceId, upload());
      await flow.onExtractionCompleted(lastRun(extraction), extractionOf(PLAY));
      const before = await scriptRow(script.id);
      const [characterRow] = await db()
        .select({ id: characters.id })
        .from(characters)
        .where(eq(characters.scriptId, script.id));

      const commands = [
        () => flow.reparse(member, script.id, 'in_review'),
        () => flow.previewReparse(member, script.id),
        () => flow.delete(member, script.id, 'in_review'),
        () => flow.previewDelete(member, script.id),
        () => flow.confirmGender(member, script.id, characterRow?.id ?? '', 'female', 'in_review'),
        () =>
          flow.castVoice(member, script.id, characterRow?.id ?? '', 'piper:ro-alina', 'in_review'),
        () => flow.reviseLine(member, script.id, characterRow?.id ?? '', 'Altceva.', 'in_review'),
      ];
      for (const command of commands) {
        await expect(command()).rejects.toBeInstanceOf(ForbiddenError);
      }

      expect(await scriptRow(script.id)).toEqual(before);
      expect(sourceFiles.remove).not.toHaveBeenCalled();
    });

    it('follows the editor role when it is transferred', async () => {
      const { flow } = createFlow();
      const editor = await createActor();
      const member = await createMemberOf(editor);
      const { script } = await flow.startImport(editor, editor.workspaceId, upload());

      await db().transaction(async (tx) => {
        await tx
          .update(workspaceMembers)
          .set({ role: 'member' })
          .where(eq(workspaceMembers.userId, editor.userId));
        await tx
          .update(workspaceMembers)
          .set({ role: 'editor' })
          .where(eq(workspaceMembers.userId, member.userId));
      });

      await expect(flow.reparse(editor, script.id, 'extracting')).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      await expect(flow.reparse(member, script.id, 'extracting')).resolves.toMatchObject({
        kind: 'stage_changed',
      });
    });
  });

  describe('review', () => {
    /** A script in review with the lines of `PLAY`. */
    async function scriptInReview() {
      const created = createFlow();
      const actor = await createActor();
      const { script } = await created.flow.startImport(actor, actor.workspaceId, upload());
      await created.flow.onExtractionCompleted(lastRun(created.extraction), extractionOf(PLAY));

      const [harpagon] = await db()
        .select()
        .from(characters)
        .where(and(eq(characters.scriptId, script.id), eq(characters.name, 'Harpagon')));
      const [line] = await db()
        .select({ id: lines.id })
        .from(lines)
        .innerJoin(scenes, eq(lines.sceneId, scenes.id))
        .where(and(eq(scenes.scriptId, script.id), eq(lines.speakerLabel, 'HARPAGON')));

      if (harpagon === undefined || line === undefined) {
        throw new Error('the extraction saved no Harpagon line');
      }

      return { ...created, actor, script, characterId: harpagon.id, lineId: line.id };
    }

    async function lineRow(lineId: string) {
      const [row] = await db().select().from(lines).where(eq(lines.id, lineId));
      return row;
    }

    /** Puts the script in another stage without going through the flow. */
    async function forceStage(scriptId: string, stage: ScriptStage): Promise<void> {
      await db().update(scripts).set({ stage }).where(eq(scripts.id, scriptId));
    }

    describe('reviseLine', () => {
      it('saves the text and keeps the extracted one', async () => {
        const { flow, actor, script, lineId } = await scriptInReview();

        const revised = await flow.reviseLine(
          actor,
          script.id,
          lineId,
          'Nimic, tăticule.',
          'in_review',
        );

        expect(revised.line).toMatchObject({
          id: lineId,
          text: 'Nimic, tăticule.',
          originalText: 'Nimic, tată.',
          audioState: 'none',
        });
      });

      it('keeps the first extracted text through several revisions, and drops it on a restore', async () => {
        const { flow, actor, script, lineId } = await scriptInReview();

        await flow.reviseLine(actor, script.id, lineId, 'Prima.', 'in_review');
        const second = await flow.reviseLine(actor, script.id, lineId, 'A doua.', 'in_review');
        expect(second.line.originalText).toBe('Nimic, tată.');

        const restored = await flow.reviseLine(
          actor,
          script.id,
          lineId,
          'Nimic, tată.',
          'in_review',
        );
        expect(restored.line.originalText).toBeNull();
      });

      it('marks generated audio stale and leaves the script ready', async () => {
        const { flow, actor, script, lineId } = await scriptInReview();
        await forceStage(script.id, 'ready');
        await db().update(lines).set({ audioState: 'up_to_date' }).where(eq(lines.id, lineId));

        const revised = await flow.reviseLine(actor, script.id, lineId, 'Altfel.', 'ready');

        expect(revised.line.audioState).toBe('stale');
        expect((await scriptRow(script.id))?.stage).toBe('ready');
      });

      it.each(['extracting', 'synthesizing', 'paused_budget', 'failed'] as const)(
        'refuses while the script is %s',
        async (stage) => {
          const { flow, actor, script, lineId } = await scriptInReview();
          await forceStage(script.id, stage);

          await expect(
            flow.reviseLine(actor, script.id, lineId, 'Altfel.', stage),
          ).rejects.toBeInstanceOf(ConflictError);
          expect((await lineRow(lineId))?.text).toBe('Nimic, tată.');
        },
      );

      it('answers 404 for a line of another script', async () => {
        const { flow, actor, script } = await scriptInReview();
        const other = await scriptInReview();

        await expect(
          flow.reviseLine(actor, script.id, other.lineId, 'Altfel.', 'in_review'),
        ).rejects.toBeInstanceOf(NotFoundError);
        expect((await lineRow(other.lineId))?.text).toBe('Nimic, tată.');
      });

      it('waits for a stage change in flight and then sees the new stage', async () => {
        const { flow, actor, script, lineId } = await scriptInReview();

        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let locked: () => void = () => undefined;
        const isLocked = new Promise<void>((resolve) => {
          locked = resolve;
        });

        // A submit that has moved the script to `synthesizing` but not committed yet.
        const submitting = db().transaction(async (tx) => {
          await tx.update(scripts).set({ stage: 'synthesizing' }).where(eq(scripts.id, script.id));
          locked();
          await released;
        });
        await isLocked;

        const revising = flow.reviseLine(actor, script.id, lineId, 'Altfel.', 'in_review');
        const settled = vi.fn();
        void revising.then(settled, settled);
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(settled).not.toHaveBeenCalled();

        release();
        await submitting;

        await expect(revising).rejects.toBeInstanceOf(ConflictError);
        expect((await lineRow(lineId))?.text).toBe('Nimic, tată.');
      });
    });

    describe('confirmGender', () => {
      it('is limited to review and ready', async () => {
        const { flow, actor, script, characterId } = await scriptInReview();

        await expect(
          flow.confirmGender(actor, script.id, characterId, 'male', 'in_review'),
        ).resolves.toMatchObject({ character: { gender: 'male', genderSource: 'manual' } });

        await forceStage(script.id, 'synthesizing');
        await expect(
          flow.confirmGender(actor, script.id, characterId, 'female', 'synthesizing'),
        ).rejects.toBeInstanceOf(ConflictError);
      });
    });

    describe('castVoice', () => {
      it('saves a voice the speech service offers', async () => {
        const { flow, actor, script, characterId } = await scriptInReview();

        const cast = await flow.castVoice(
          actor,
          script.id,
          characterId,
          'piper:ro-alina',
          'in_review',
        );

        expect(cast.character.voiceId).toBe('piper:ro-alina');
      });

      it('refuses an unknown voice and keeps the casting', async () => {
        const { flow, actor, script, characterId } = await scriptInReview();
        await flow.castVoice(actor, script.id, characterId, 'piper:ro-alina', 'in_review');

        await expect(
          flow.castVoice(actor, script.id, characterId, 'piper:nobody', 'in_review'),
        ).rejects.toBeInstanceOf(BadRequestError);

        const [row] = await db().select().from(characters).where(eq(characters.id, characterId));
        expect(row?.voiceId).toBe('piper:ro-alina');
      });

      it('does not mistake an outage of the speech service for an unknown voice', async () => {
        const { flow, voices, actor, script, characterId } = await scriptInReview();
        voices.failNext();

        await expect(
          flow.castVoice(actor, script.id, characterId, 'piper:ro-alina', 'in_review'),
        ).rejects.toBeInstanceOf(TtsServiceError);
      });

      it('clears the casting with null', async () => {
        const { flow, actor, script, characterId } = await scriptInReview();
        await flow.castVoice(actor, script.id, characterId, 'piper:ro-alina', 'in_review');

        const cleared = await flow.castVoice(actor, script.id, characterId, null, 'in_review');

        expect(cleared.character.voiceId).toBeNull();
      });

      it("turns the role's generated audio stale only when the voice really changes", async () => {
        const { flow, actor, script, characterId, lineId } = await scriptInReview();
        await flow.castVoice(actor, script.id, characterId, 'azure:ro-RO-AlinaNeural', 'in_review');
        await forceStage(script.id, 'ready');
        await db().update(lines).set({ audioState: 'up_to_date' }).where(eq(lines.id, lineId));

        await flow.castVoice(actor, script.id, characterId, 'azure:ro-RO-AlinaNeural', 'ready');
        expect((await lineRow(lineId))?.audioState).toBe('up_to_date');

        await flow.castVoice(actor, script.id, characterId, 'azure:ro-RO-EmilNeural', 'ready');
        expect((await lineRow(lineId))?.audioState).toBe('stale');
      });

      it('sends the role back to no audio when it moves to an offline voice', async () => {
        const { flow, actor, script, characterId, lineId } = await scriptInReview();
        await flow.castVoice(actor, script.id, characterId, 'azure:ro-RO-AlinaNeural', 'in_review');
        await forceStage(script.id, 'ready');
        await db().update(lines).set({ audioState: 'up_to_date' }).where(eq(lines.id, lineId));

        await flow.castVoice(actor, script.id, characterId, 'azure:ro-RO-EmilNeural', 'ready');
        expect((await lineRow(lineId))?.audioState).toBe('stale');

        await flow.castVoice(actor, script.id, characterId, 'piper:ro-alina', 'ready');
        expect((await lineRow(lineId))?.audioState).toBe('none');
      });

      it('is refused while audio is being generated', async () => {
        const { flow, actor, script, characterId } = await scriptInReview();
        await forceStage(script.id, 'synthesizing');

        await expect(
          flow.castVoice(actor, script.id, characterId, 'piper:ro-alina', 'synthesizing'),
        ).rejects.toBeInstanceOf(ConflictError);
      });
    });

    describe('reparse', () => {
      it('keeps the cast voices and manual genders, and drops revised text', async () => {
        const { flow, extraction, actor, script, characterId, lineId } = await scriptInReview();
        await flow.confirmGender(actor, script.id, characterId, 'male', 'in_review');
        await flow.castVoice(actor, script.id, characterId, 'piper:ro-emil', 'in_review');
        await flow.reviseLine(actor, script.id, lineId, 'Altfel.', 'in_review');

        const preview = await flow.previewReparse(actor, script.id);
        expect(preview.editedLineCount).toBe(1);

        await flow.reparse(actor, script.id, 'in_review');
        await flow.onExtractionCompleted(lastRun(extraction), extractionOf(PLAY));

        const [harpagon] = await db()
          .select()
          .from(characters)
          .where(and(eq(characters.scriptId, script.id), eq(characters.name, 'Harpagon')));
        expect(harpagon).toMatchObject({
          gender: 'male',
          genderSource: 'manual',
          voiceId: 'piper:ro-emil',
        });

        const texts = await db()
          .select({ text: lines.text })
          .from(lines)
          .innerJoin(scenes, eq(lines.sceneId, scenes.id))
          .where(eq(scenes.scriptId, script.id));
        expect(texts.map((row) => row.text)).not.toContain('Altfel.');
        expect((await flow.previewReparse(actor, script.id)).editedLineCount).toBe(0);
      });
    });
  });

  describe('expectedStage', () => {
    async function readyScript() {
      const { flow, actor, script, characterId, lineId } = await scriptInReviewForStages();
      await db().update(scripts).set({ stage: 'ready' }).where(eq(scripts.id, script.id));
      return { flow, actor, script, characterId, lineId };
    }

    async function scriptInReviewForStages() {
      const { flow, extraction } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());
      await flow.onExtractionCompleted(lastRun(extraction), extractionOf(PLAY));
      const [character] = await db()
        .select()
        .from(characters)
        .where(eq(characters.scriptId, script.id));
      const [line] = await db()
        .select({ id: lines.id })
        .from(lines)
        .innerJoin(scenes, eq(lines.sceneId, scenes.id))
        .where(and(eq(scenes.scriptId, script.id), eq(lines.type, 'dialogue')));
      return { flow, actor, script, characterId: character?.id ?? '', lineId: line?.id ?? '' };
    }

    it('refuses every command that acted on an old stage and writes nothing', async () => {
      const { flow, actor, script, characterId, lineId } = await readyScript();
      const before = await scriptRow(script.id);

      // A screen that still shows `in_review` while the script is `ready`.
      await expect(
        flow.confirmGender(actor, script.id, characterId, 'male', 'in_review'),
      ).rejects.toBeInstanceOf(StageConflictError);
      await expect(
        flow.castVoice(actor, script.id, characterId, 'piper:ro-alina', 'in_review'),
      ).rejects.toBeInstanceOf(StageConflictError);
      await expect(
        flow.reviseLine(actor, script.id, lineId, 'Altfel.', 'in_review'),
      ).rejects.toBeInstanceOf(StageConflictError);
      await expect(flow.reparse(actor, script.id, 'in_review')).rejects.toBeInstanceOf(
        StageConflictError,
      );
      await expect(flow.delete(actor, script.id, 'in_review')).rejects.toBeInstanceOf(
        StageConflictError,
      );

      expect(await scriptRow(script.id)).toEqual(before);
      const [character] = await db()
        .select()
        .from(characters)
        .where(eq(characters.id, characterId));
      expect(character).toMatchObject({ genderSource: 'auto', voiceId: null });
    });

    it('lets the second device through only after it reloaded', async () => {
      const { flow, actor, script } = await scriptInReviewForStages();

      // Device A reparses; device B still shows `in_review` and confirms its delete.
      await flow.reparse(actor, script.id, 'in_review');

      await expect(flow.delete(actor, script.id, 'in_review')).rejects.toBeInstanceOf(
        StageConflictError,
      );
      expect(await scriptRow(script.id)).toBeDefined();

      // After reloading, B sees `extracting` and the same command goes through.
      await expect(flow.delete(actor, script.id, 'extracting')).resolves.toBeUndefined();
      expect(await scriptRow(script.id)).toBeUndefined();
    });

    it('checks the stage after authorization, so a member never learns it', async () => {
      const { flow, actor, script } = await scriptInReviewForStages();
      const member = await createMemberOf(actor);

      await expect(flow.reparse(member, script.id, 'ready')).rejects.toBeInstanceOf(ForbiddenError);
      await expect(flow.delete(member, script.id, 'ready')).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  describe('delete', () => {
    it('removes the row and the stored PDF from any stage', async () => {
      const { flow, sourceFiles } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(
        actor,
        actor.workspaceId,
        upload('/uploads/to-delete.pdf'),
      );

      await flow.delete(actor, script.id, 'extracting');

      expect(await scriptRow(script.id)).toBeUndefined();
      expect(sourceFiles.remove).toHaveBeenCalledWith('/uploads/to-delete.pdf');
    });

    it('summarises what would be lost before the editor confirms', async () => {
      const { flow, extraction } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());
      await flow.onExtractionCompleted(lastRun(extraction), extractionOf(PLAY));

      await expect(flow.previewDelete(actor, script.id)).resolves.toEqual({
        sceneCount: 1,
        lineCount: 3,
        characterCount: 2,
        editedLineCount: 0,
        noteCount: 0,
        synthesizedCharacterCount: 0,
      });
    });
  });

  describe('recoverStuckExtractions', () => {
    it('re-queues a run whose job was lost, once', async () => {
      const { flow, extraction, clock } = createFlow();
      const actor = await createActor();
      await flow.startImport(actor, actor.workspaceId, upload());
      extraction.lose();

      clock.advance(GRACE_MS + 1);
      await expect(flow.recoverStuckExtractions({ graceMs: GRACE_MS })).resolves.toEqual({
        checked: 1,
        requeued: 1,
        failed: 0,
      });

      // The re-queued job is still pending: the next sweep leaves it alone.
      await expect(flow.recoverStuckExtractions({ graceMs: GRACE_MS })).resolves.toEqual({
        checked: 1,
        requeued: 0,
        failed: 0,
      });
    });

    it('leaves runs younger than the grace period alone', async () => {
      const { flow, extraction, clock } = createFlow();
      const actor = await createActor();
      await flow.startImport(actor, actor.workspaceId, upload());
      extraction.lose();

      clock.advance(GRACE_MS - 1);
      await expect(flow.recoverStuckExtractions({ graceMs: GRACE_MS })).resolves.toEqual({
        checked: 0,
        requeued: 0,
        failed: 0,
      });
    });

    it('fails a run whose job failed without telling the flow', async () => {
      const { flow, extraction, clock } = createFlow();
      const actor = await createActor();
      const { script } = await flow.startImport(actor, actor.workspaceId, upload());
      extraction.failRun(lastRun(extraction), 'job stalled more than allowable limit');

      clock.advance(GRACE_MS + 1);
      await expect(flow.recoverStuckExtractions({ graceMs: GRACE_MS })).resolves.toEqual({
        checked: 1,
        requeued: 0,
        failed: 1,
      });

      const row = await scriptRow(script.id);
      expect(row?.stage).toBe('failed');
      expect(row?.parseError).toBe('job stalled more than allowable limit');
    });

    it('fails a stuck script that has no PDF to extract', async () => {
      const { flow, clock } = createFlow();
      const actor = await createActor();
      const [row] = await db()
        .insert(scripts)
        .values({
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          title: 'Migrated',
          stage: 'extracting',
          stageEnteredAt: clock.now(),
        })
        .returning();

      clock.advance(GRACE_MS + 1);
      const report = await flow.recoverStuckExtractions({ graceMs: GRACE_MS });

      expect(report.failed).toBe(1);
      expect((await scriptRow(row?.id ?? ''))?.stage).toBe('failed');
    });

    it('ignores scripts that are not extracting', async () => {
      const { flow, extraction, clock } = createFlow();
      const actor = await createActor();
      await flow.startImport(actor, actor.workspaceId, upload());
      await flow.onExtractionCompleted(lastRun(extraction), extractionOf(PLAY));
      extraction.lose();

      clock.advance(GRACE_MS + 1);
      const report = await flow.recoverStuckExtractions({ graceMs: GRACE_MS });

      expect(report.checked).toBe(0);
    });
  });
  describe('synthesis', () => {
    const ALINA = 'azure:ro-RO-AlinaNeural';

    /** A script in review whose two roles are cast with Azure (Harpagon) and an offline voice (Élise). */
    async function castScript(budget = BUDGET) {
      const created = createFlow(budget);
      const actor = await createActor();
      const { script } = await created.flow.startImport(actor, actor.workspaceId, upload());
      await created.flow.onExtractionCompleted(lastRun(created.extraction), extractionOf(PLAY));

      const roles = await db().select().from(characters).where(eq(characters.scriptId, script.id));
      const roleId = (name: string): string => {
        const role = roles.find((candidate) => candidate.name === name);
        if (role === undefined) {
          throw new Error(`no role ${name}`);
        }
        return role.id;
      };

      await created.flow.castVoice(actor, script.id, roleId('Harpagon'), ALINA, 'in_review');
      await created.flow.castVoice(
        actor,
        script.id,
        roleId('Élise'),
        'piper:ro-alina',
        'in_review',
      );

      const rows = await db()
        .select({ id: lines.id, label: lines.speakerLabel })
        .from(lines)
        .innerJoin(scenes, eq(lines.sceneId, scenes.id))
        .where(eq(scenes.scriptId, script.id));
      const harpagonLine = rows.find((row) => row.label === 'HARPAGON');
      if (harpagonLine === undefined) {
        throw new Error('no Harpagon line');
      }

      return { ...created, actor, script, lineId: harpagonLine.id, roleId };
    }

    /** The run of the script's current synthesis. */
    async function currentRun(scriptId: string): Promise<RunRef> {
      const row = await scriptRow(scriptId);
      return { scriptId, runId: row?.runId ?? '' };
    }

    describe('estimateSynthesis', () => {
      it('counts only the Azure-voiced lines without up-to-date audio', async () => {
        const { flow, actor, script, lineId } = await castScript();

        // "Nimic, tată." is 12 characters.
        expect(await flow.estimateSynthesis(actor, script.id)).toEqual({
          lineCount: 1,
          characterCount: 12,
          remainingCharacters: BUDGET,
          percentOfRemaining: 2,
          fitsBudget: true,
        });

        await db().update(lines).set({ audioState: 'up_to_date' }).where(eq(lines.id, lineId));
        expect((await flow.estimateSynthesis(actor, script.id)).lineCount).toBe(0);

        await db().update(lines).set({ audioState: 'stale' }).where(eq(lines.id, lineId));
        expect((await flow.estimateSynthesis(actor, script.id)).characterCount).toBe(12);
      });

      it('says when the budget does not cover the run', async () => {
        const { flow, actor, script } = await castScript(5);
        const estimate = await flow.estimateSynthesis(actor, script.id);

        expect(estimate.fitsBudget).toBe(false);
        expect(estimate.percentOfRemaining).toBe(240);
      });

      it('is for the editor only', async () => {
        const { flow, actor, script } = await castScript();
        const member = await createMemberOf(actor);

        await expect(flow.estimateSynthesis(member, script.id)).rejects.toBeInstanceOf(
          ForbiddenError,
        );
      });
    });

    describe('readLineAudio', () => {
      it('serves the stored audio of an up-to-date line to any member', async () => {
        const { flow, actor, script, lineId, audioStore } = await castScript();
        const member = await createMemberOf(actor);
        audioStore.files.set('a'.repeat(32), Buffer.from('RIFF-wav'));
        await db()
          .update(lines)
          .set({ audioState: 'up_to_date', audioKey: 'a'.repeat(32) })
          .where(eq(lines.id, lineId));

        expect((await flow.readLineAudio(member, script.id, lineId)).toString()).toBe('RIFF-wav');
      });

      it('answers not found for a line whose audio is missing or stale', async () => {
        const { flow, actor, script, lineId, audioStore } = await castScript();
        audioStore.files.set('b'.repeat(32), Buffer.from('RIFF'));

        await expect(flow.readLineAudio(actor, script.id, lineId)).rejects.toBeInstanceOf(
          NotFoundError,
        );

        await db()
          .update(lines)
          .set({ audioState: 'stale', audioKey: 'b'.repeat(32) })
          .where(eq(lines.id, lineId));
        await expect(flow.readLineAudio(actor, script.id, lineId)).rejects.toBeInstanceOf(
          NotFoundError,
        );
      });

      it('answers not found when the store lost the file, or the line is in another script', async () => {
        const { flow, actor, script, lineId } = await castScript();
        await db()
          .update(lines)
          .set({ audioState: 'up_to_date', audioKey: 'c'.repeat(32) })
          .where(eq(lines.id, lineId));

        await expect(flow.readLineAudio(actor, script.id, lineId)).rejects.toBeInstanceOf(
          NotFoundError,
        );

        const other = await castScript();
        await expect(
          other.flow.readLineAudio(other.actor, other.script.id, lineId),
        ).rejects.toBeInstanceOf(NotFoundError);
      });

      it('is refused outside the workspace', async () => {
        const { flow, script, lineId } = await castScript();
        const stranger = await createActor();

        await expect(flow.readLineAudio(stranger, script.id, lineId)).rejects.toBeInstanceOf(
          NotFoundError,
        );
      });
    });

    describe('audioKeysInUse', () => {
      it('keeps only the audio of up-to-date lines', async () => {
        const { flow, lineId } = await castScript();
        const key = 'd'.repeat(32);
        const mark = (audioState: 'up_to_date' | 'stale' | 'none') =>
          db().update(lines).set({ audioState, audioKey: key }).where(eq(lines.id, lineId));

        await mark('up_to_date');
        expect(await flow.audioKeysInUse()).toContain(key);

        await mark('stale');
        expect(await flow.audioKeysInUse()).not.toContain(key);

        await mark('none');
        expect(await flow.audioKeysInUse()).not.toContain(key);
      });
    });

    describe('previewVoice', () => {
      it('counts what Azure billed against the budget', async () => {
        const { flow, actor, script, speech, usage } = await castScript();
        speech.billNext(29);

        await flow.previewVoice(actor, script.id, 'Bună ziua & Ţara noastră.', ALINA);

        expect((await usage.status('global')).used).toBe(29);
      });

      it('refuses without calling Azure when the budget is gone', async () => {
        const { flow, actor, script, speech } = await castScript(5);

        await expect(
          flow.previewVoice(actor, script.id, 'Prea lung.', ALINA),
        ).rejects.toBeInstanceOf(BudgetExhaustedError);
        expect(speech.previews).toHaveLength(0);
      });

      it('gives the characters back when the speech fails', async () => {
        const { flow, actor, script, speech, usage } = await castScript();
        speech.failNext('busy');

        await expect(flow.previewVoice(actor, script.id, 'Salut.', ALINA)).rejects.toBeInstanceOf(
          SpeechError,
        );
        expect((await usage.status('global')).used).toBe(0);
      });

      it('leaves offline and unknown voices to other routes', async () => {
        const { flow, actor, script } = await castScript();

        await expect(
          flow.previewVoice(actor, script.id, 'Salut.', 'piper:ro-alina'),
        ).rejects.toBeInstanceOf(BadRequestError);
        await expect(
          flow.previewVoice(actor, script.id, 'Salut.', 'azure:nobody'),
        ).rejects.toBeInstanceOf(BadRequestError);
      });
    });

    describe('submitForSynthesis', () => {
      it('moves to synthesizing under a new run and queues it', async () => {
        const { flow, actor, script, synthesis } = await castScript();
        const before = await scriptRow(script.id);

        const changed = await flow.submitForSynthesis(actor, script.id, 'in_review');

        expect(changed.script.stage).toBe('synthesizing');
        const after = await scriptRow(script.id);
        expect(after?.runId).not.toBe(before?.runId);
        expect(synthesis.runs).toEqual([{ scriptId: script.id, runId: after?.runId }]);
      });

      it('refuses when no line needs audio', async () => {
        const { flow, actor, script, lineId } = await castScript();
        await db().update(lines).set({ audioState: 'up_to_date' }).where(eq(lines.id, lineId));

        await expect(flow.submitForSynthesis(actor, script.id, 'in_review')).rejects.toBeInstanceOf(
          ConflictError,
        );
        expect((await scriptRow(script.id))?.stage).toBe('in_review');
      });

      it('is possible again from ready only once a line went stale', async () => {
        const { flow, actor, script, lineId } = await castScript();
        await flow.submitForSynthesis(actor, script.id, 'in_review');
        const run = await currentRun(script.id);
        await flow.onSynthesisProgress(run, lineId, 12, 'key');
        await flow.onSynthesisCompleted(run);

        await expect(flow.submitForSynthesis(actor, script.id, 'ready')).rejects.toBeInstanceOf(
          ConflictError,
        );
      });

      it('keeps the script when the queue is down, for recovery to pick up', async () => {
        const { flow, actor, script, synthesis, clock } = await castScript();
        synthesis.enqueue.mockRejectedValueOnce(new Error('Redis unreachable'));

        await flow.submitForSynthesis(actor, script.id, 'in_review');
        expect(synthesis.runs).toHaveLength(0);

        clock.advance(GRACE_MS + 1);
        const report = await flow.recoverStuckSynthesis({ graceMs: GRACE_MS });

        expect(report).toEqual({ checked: 1, requeued: 1, failed: 0 });
      });

      it('answers 409 to a client that saw another stage, and to members with 403', async () => {
        const { flow, actor, script } = await castScript();
        const member = await createMemberOf(actor);

        await expect(flow.submitForSynthesis(actor, script.id, 'ready')).rejects.toBeInstanceOf(
          StageConflictError,
        );
        await expect(
          flow.submitForSynthesis(member, script.id, 'in_review'),
        ).rejects.toBeInstanceOf(ForbiddenError);
      });

      it('lets only one of two simultaneous submits through', async () => {
        const { flow, actor, script, synthesis } = await castScript();

        const results = await withRowLocked(script.id, 2, () => [
          flow.submitForSynthesis(actor, script.id, 'in_review'),
          flow.submitForSynthesis(actor, script.id, 'in_review'),
        ]);

        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(synthesis.runs).toHaveLength(1);
      });

      it('makes a revision and a submit take turns', async () => {
        const { flow, actor, script, lineId } = await castScript();

        const results = await withRowLocked<unknown>(script.id, 2, () => [
          flow.submitForSynthesis(actor, script.id, 'in_review'),
          flow.reviseLine(actor, script.id, lineId, 'Altfel.', 'in_review'),
        ]);

        // Whichever got the lock first, the other saw `synthesizing` or a changed script: never both.
        const stage = (await scriptRow(script.id))?.stage;
        expect(stage).toBe('synthesizing');
        const revised = (await db().select().from(lines).where(eq(lines.id, lineId)))[0];
        const revisionWon = revised?.text === 'Altfel.';
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(
          revisionWon ? 2 : 1,
        );
      });
    });

    describe('reactions', () => {
      it('records each finished line with what Azure billed for it', async () => {
        const { flow, actor, script, lineId } = await castScript();
        await flow.submitForSynthesis(actor, script.id, 'in_review');
        const run = await currentRun(script.id);

        expect(await flow.isSynthesisRunCurrent(run)).toBe(true);
        await flow.onSynthesisProgress(run, lineId, 14, 'key');

        const [line] = await db().select().from(lines).where(eq(lines.id, lineId));
        expect(line?.audioState).toBe('up_to_date');
        expect(line?.synthesizedCharacters).toBe(14);
        expect((await flow.previewDelete(actor, script.id)).synthesizedCharacterCount).toBe(14);
      });

      it('moves to ready when the job completes, and ignores it a second time', async () => {
        const { flow, actor, script } = await castScript();
        await flow.submitForSynthesis(actor, script.id, 'in_review');
        const run = await currentRun(script.id);

        expect((await flow.onSynthesisCompleted(run)).kind).toBe('stage_changed');
        expect((await scriptRow(script.id))?.stage).toBe('ready');
        expect(await flow.onSynthesisCompleted(run)).toEqual({ kind: 'stale', run });
      });

      it('pauses for the budget and resumes under a new run', async () => {
        const { flow, actor, script, synthesis } = await castScript();
        await flow.submitForSynthesis(actor, script.id, 'in_review');
        const first = await currentRun(script.id);

        await flow.onSynthesisPaused(first, 'budget');
        expect((await scriptRow(script.id))?.stage).toBe('paused_budget');

        const resumed = await flow.resumeSynthesis(actor, script.id, 'paused_budget');
        expect(resumed.script.stage).toBe('synthesizing');
        expect((await currentRun(script.id)).runId).not.toBe(first.runId);
        expect(synthesis.runs).toHaveLength(2);
      });

      it('goes stale after a stop: no progress, completion or pause lands', async () => {
        const { flow, actor, script, lineId } = await castScript();
        await flow.submitForSynthesis(actor, script.id, 'in_review');
        const run = await currentRun(script.id);

        const stopped = await flow.stopSynthesis(actor, script.id, 'synthesizing');

        expect(stopped.script.stage).toBe('in_review');
        expect(await flow.isSynthesisRunCurrent(run)).toBe(false);
        expect(await flow.onSynthesisProgress(run, lineId, 12, 'key')).toEqual({
          kind: 'stale',
          run,
        });
        expect(await flow.onSynthesisCompleted(run)).toEqual({ kind: 'stale', run });
        expect(await flow.onSynthesisPaused(run, 'budget')).toEqual({ kind: 'stale', run });
        const [line] = await db().select().from(lines).where(eq(lines.id, lineId));
        expect(line?.audioState).toBe('none');
      });

      it('stops from a paused budget too, and keeps the finished audio', async () => {
        const { flow, actor, script, lineId } = await castScript();
        await flow.submitForSynthesis(actor, script.id, 'in_review');
        const run = await currentRun(script.id);
        await flow.onSynthesisProgress(run, lineId, 12, 'key');
        await flow.onSynthesisPaused(run, 'budget');

        await flow.stopSynthesis(actor, script.id, 'paused_budget');

        expect((await scriptRow(script.id))?.stage).toBe('in_review');
        const [line] = await db().select().from(lines).where(eq(lines.id, lineId));
        expect(line?.audioState).toBe('up_to_date');
      });

      it('refuses resume and stop from the wrong stage', async () => {
        const { flow, actor, script } = await castScript();

        await expect(flow.resumeSynthesis(actor, script.id, 'in_review')).rejects.toBeInstanceOf(
          ConflictError,
        );
        await expect(flow.stopSynthesis(actor, script.id, 'in_review')).rejects.toBeInstanceOf(
          ConflictError,
        );
      });
    });

    describe('recoverStuckSynthesis', () => {
      it('re-queues a lost run once, and leaves young ones alone', async () => {
        const { flow, actor, script, synthesis, clock } = await castScript();
        await flow.submitForSynthesis(actor, script.id, 'in_review');
        synthesis.lose();

        expect((await flow.recoverStuckSynthesis({ graceMs: GRACE_MS })).checked).toBe(0);

        clock.advance(GRACE_MS + 1);
        expect(await flow.recoverStuckSynthesis({ graceMs: GRACE_MS })).toEqual({
          checked: 1,
          requeued: 1,
          failed: 0,
        });
        expect((await flow.recoverStuckSynthesis({ graceMs: GRACE_MS })).requeued).toBe(0);
      });

      it('returns a run whose job failed for good to review', async () => {
        const { flow, actor, script, synthesis, clock } = await castScript();
        await flow.submitForSynthesis(actor, script.id, 'in_review');
        synthesis.failRun(await currentRun(script.id), 'Azure is unreachable');

        clock.advance(GRACE_MS + 1);
        const report = await flow.recoverStuckSynthesis({ graceMs: GRACE_MS });

        expect(report.failed).toBe(1);
        expect((await scriptRow(script.id))?.stage).toBe('in_review');
      });
    });
  });
});
