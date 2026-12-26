import { randomUUID } from 'node:crypto';

import {
  canRunStep,
  isMeteredVoice,
  isReviewStage,
  type Character,
  type Gender,
  type Line,
  type LossSummary,
  type Script,
  type ScriptFlowStep,
  type ScriptStage,
  type SynthesisEstimate,
  type WorkspacePermission,
} from '@osvald/shared';
import { and, count, eq, inArray, lt, sql } from 'drizzle-orm';

import type { Database, Executor } from '../db/client.js';
import { characters } from '../db/schema/characters.js';
import { lines } from '../db/schema/lines.js';
import { scenes } from '../db/schema/scenes.js';
import { scripts, type ScriptRow } from '../db/schema/scripts.js';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';
import type { ParsedScript } from '../parsing/script-parser.js';
import type { AudioStore } from '../ports/audio-store.js';
import type { Clock } from '../ports/clock.js';
import type { ExtractionQueue, RunRef } from '../ports/extraction-queue.js';
import type { SourceFileStore } from '../ports/source-file-store.js';
import type { PreviewSpeech, SpeechPort } from '../ports/speech.js';
import type { SpeechAccountResolver } from '../ports/speech-account.js';
import type { SynthesisQueue } from '../ports/synthesis-queue.js';
import type { UsageLedger } from '../ports/usage-ledger.js';
import type { VoiceCatalog } from '../ports/voice-catalog.js';
import { countLineNotes, keepLineNotes } from '../services/line-note.service.js';
import {
  countPendingSynthesis,
  findLineAudio,
  listAudioKeys,
  nextPendingSynthesisLine,
  type PendingSynthesisLine,
  countRevisedLines,
  insertScript,
  mapScriptRow,
  resetCharacterAudio,
  reviseLineText,
  saveParseResult,
  setCharacterGender,
  setCharacterVoice,
  sumSynthesizedCharacters,
} from '../services/script.service.js';
import { authorizeScript, authorizeWorkspace, type Actor } from './authorization.js';

export type { Actor } from './authorization.js';
export type { RunRef } from '../ports/extraction-queue.js';

/** A PDF the upload route has already streamed to disk. */
export interface UploadedPdf {
  fileName: string;
  storedPath: string;
  title: string;
  author: string | null;
  description: string | null;
}

export interface ExtractionResult {
  parsed: ParsedScript;
  genderByName: ReadonlyMap<string, Gender>;
}

export interface ExtractionError {
  message: string;
}

/** A command or reaction moved the script into stage `S`. */
export interface StageChanged<S extends ScriptStage> {
  kind: 'stage_changed';
  script: Script & { stage: S };
}

export interface CharacterUpdated {
  kind: 'character_updated';
  character: Character;
}

export interface LineRevised {
  kind: 'line_revised';
  line: Line;
}

/** A reaction for a run that is no longer current (reparsed, deleted, already handled). */
export interface StaleReaction {
  kind: 'stale';
  run: RunRef;
}

export interface RecoveryReport {
  /** Runs that sat in `extracting` past the grace period. */
  checked: number;
  /** Runs whose job was missing and has been queued again. */
  requeued: number;
  /** Runs whose job had failed for good without telling the flow. */
  failed: number;
}

/** The script changed between reading it and writing it. */
export class StageConflictError extends ConflictError {
  constructor(scriptId: string) {
    super(`Script "${scriptId}" changed in the meantime; reload it and try again`);
    this.name = 'StageConflictError';
  }
}

/** The month's character budget cannot cover what was asked. */
export class BudgetExhaustedError extends ConflictError {
  constructor(remaining: number) {
    super(`This month's speech budget has ${remaining} character(s) left, not enough for that`);
    this.name = 'BudgetExhaustedError';
  }
}

export interface ScriptProductionFlowDeps {
  db: Database;
  extractionQueue: ExtractionQueue;
  sourceFiles: SourceFileStore;
  /** The voices a role may be cast with. */
  voices: VoiceCatalog;
  /** Azure speech: stored lines and previews. */
  speech: SpeechPort;
  /** The stored audio of lines, which rehearsals play. */
  audioStore: AudioStore;
  /** Counts what speech has spent of the month's budget. */
  usage: UsageLedger;
  /** Which account a workspace's speech is billed to. */
  speechAccounts: SpeechAccountResolver;
  synthesisQueue: SynthesisQueue;
  clock: Clock;
  logger: Logger;
  /** Run id generator; tests pin it. */
  newRunId?: () => string;
}

/** What the stage moved from, used as the condition of the update. */
interface ExpectedState {
  id: string;
  stage: ScriptStage;
  runId: string;
}

function stageChanged<S extends ScriptStage>(row: ScriptRow, stage: S): StageChanged<S> {
  return { kind: 'stage_changed', script: { ...mapScriptRow(row), stage } };
}

function stale(run: RunRef): StaleReaction {
  return { kind: 'stale', run };
}

/**
 * The production flow of a script: import → review → synthesis → rehearsal.
 *
 * Commands come from people and reactions (`on…`) come from jobs. Both save and
 * answer at once with the new stage, never with the result of the work. Every
 * method follows the same steps:
 *
 *   1. authorize the actor;
 *   2. for a command that changes a script, check that the client saw the current stage
 *      (`expectedStage`, else 409), then the transition against `SCRIPT_TRANSITIONS`;
 *   3. do the work through the ports;
 *   4. change the stage with `UPDATE … WHERE stage = <expected> AND run_id = <expected>`.
 *
 * The stage saved in Postgres is the thread of the flow. A reaction whose run id
 * is no longer the script's is ignored, so an old job cannot overwrite a newer
 * reparse.
 */
export class ScriptProductionFlow {
  private readonly db: Database;
  private readonly extractionQueue: ExtractionQueue;
  private readonly sourceFiles: SourceFileStore;
  private readonly voices: VoiceCatalog;
  private readonly speech: SpeechPort;
  private readonly audioStore: AudioStore;
  private readonly usage: UsageLedger;
  private readonly speechAccounts: SpeechAccountResolver;
  private readonly synthesisQueue: SynthesisQueue;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly newRunId: () => string;

  constructor(deps: ScriptProductionFlowDeps) {
    this.db = deps.db;
    this.extractionQueue = deps.extractionQueue;
    this.sourceFiles = deps.sourceFiles;
    this.voices = deps.voices;
    this.speech = deps.speech;
    this.audioStore = deps.audioStore;
    this.usage = deps.usage;
    this.speechAccounts = deps.speechAccounts;
    this.synthesisQueue = deps.synthesisQueue;
    this.clock = deps.clock;
    this.logger = deps.logger;
    this.newRunId = deps.newRunId ?? randomUUID;
  }

  /* ------------------------------------------------------------------------ */
  /* Commands                                                                 */
  /* ------------------------------------------------------------------------ */

  /** Refuses an import before the caller stores anything; `startImport` checks again. */
  async assertCanImport(actor: Actor, workspaceId: string): Promise<void> {
    await authorizeWorkspace(this.db, actor, workspaceId, 'script:import');
  }

  async startImport(
    actor: Actor,
    workspaceId: string,
    file: UploadedPdf,
  ): Promise<StageChanged<'extracting'>> {
    await authorizeWorkspace(this.db, actor, workspaceId, 'script:import');

    const now = this.clock.now();
    const row = await insertScript(this.db, {
      workspaceId,
      userId: actor.userId,
      title: file.title,
      author: file.author,
      description: file.description,
      sourceFileName: file.fileName,
      sourceFilePath: file.storedPath,
      stage: 'extracting',
      stageEnteredAt: now,
      runId: this.newRunId(),
    });

    await this.enqueueExtraction(row, file.storedPath);
    return stageChanged(row, 'extracting');
  }

  /** What a reparse would replace. Manual genders survive it and are not counted. */
  async previewReparse(actor: Actor, scriptId: string): Promise<LossSummary> {
    const row = await this.authorize(actor, scriptId, 'script:reparse');
    return this.lossSummary(row.id);
  }

  /**
   * Extracts the stored PDF again under a new run id.
   *
   * The current lines stay until the new extraction completes. Text the editor
   * corrected by hand is lost then, which `previewReparse` warns about.
   */
  async reparse(
    actor: Actor,
    scriptId: string,
    expectedStage: ScriptStage,
  ): Promise<StageChanged<'extracting'>> {
    const row = await this.authorize(actor, scriptId, 'script:reparse');
    this.assertSeen(row, expectedStage);
    this.assertCanRun('reparse', row);

    if (row.sourceFilePath === null) {
      throw new BadRequestError('This script has no stored source file, so it cannot be re-parsed');
    }

    const updated = await this.changeStage(this.db, row, 'extracting', {
      runId: this.newRunId(),
      parseError: null,
    });

    await this.enqueueExtraction(updated, row.sourceFilePath);
    return stageChanged(updated, 'extracting');
  }

  async previewDelete(actor: Actor, scriptId: string): Promise<LossSummary> {
    const row = await this.authorize(actor, scriptId, 'script:delete');
    return this.lossSummary(row.id);
  }

  /** Removes the script and everything parsed from it; a running job's reaction then goes stale. */
  async delete(actor: Actor, scriptId: string, expectedStage: ScriptStage): Promise<void> {
    const row = await this.authorize(actor, scriptId, 'script:delete');
    this.assertSeen(row, expectedStage);
    this.assertCanRun('delete', row);

    // Conditional like every other command: a stage change between the read and
    // the delete (a reaction, another device) is a 409, not a silent delete.
    const deleted = await this.db
      .delete(scripts)
      .where(
        and(eq(scripts.id, row.id), eq(scripts.stage, row.stage), eq(scripts.runId, row.runId)),
      )
      .returning({ id: scripts.id });

    if (deleted.length === 0) {
      throw new StageConflictError(row.id);
    }

    if (row.sourceFilePath !== null) {
      await this.sourceFiles.remove(row.sourceFilePath);
    }
  }

  /**
   * Corrects a role's gender; `manual` keeps it through every reparse. Only
   * while the script is in review or ready.
   */
  async confirmGender(
    actor: Actor,
    scriptId: string,
    characterId: string,
    gender: Gender,
    expectedStage: ScriptStage,
  ): Promise<CharacterUpdated> {
    const row = await this.authorize(actor, scriptId, 'script:edit');

    const character = await this.db.transaction(async (tx) => {
      await this.lockForReview(tx, row.id, expectedStage);
      return setCharacterGender(tx, row.id, characterId, gender);
    });

    return { kind: 'character_updated', character };
  }

  /**
   * Saves a corrected text for one line, in `in_review` or `ready`. In `ready`
   * the line's audio turns stale; the script stays `ready`, and the next
   * submit regenerates only what changed.
   */
  async reviseLine(
    actor: Actor,
    scriptId: string,
    lineId: string,
    text: string,
    expectedStage: ScriptStage,
  ): Promise<LineRevised> {
    const row = await this.authorize(actor, scriptId, 'script:edit');

    const line = await this.db.transaction(async (tx) => {
      await this.lockForReview(tx, row.id, expectedStage);
      return reviseLineText(tx, row.id, lineId, text);
    });

    return { kind: 'line_revised', line };
  }

  /**
   * Casts a role with a voice, or clears it with `null`. The voice must be one
   * the speech service offers. Casting a different voice in `ready` turns the
   * role's generated audio stale.
   */
  async castVoice(
    actor: Actor,
    scriptId: string,
    characterId: string,
    voiceId: string | null,
    expectedStage: ScriptStage,
  ): Promise<CharacterUpdated> {
    const row = await this.authorize(actor, scriptId, 'script:edit');

    if (voiceId !== null && !(await this.voices.has(voiceId))) {
      throw new BadRequestError(`"${voiceId}" is not a voice the speech service offers`);
    }

    const character = await this.db.transaction(async (tx) => {
      await this.lockForReview(tx, row.id, expectedStage);

      const cast = await setCharacterVoice(tx, row.id, characterId, voiceId);
      if (cast.changed) {
        await resetCharacterAudio(tx, row.id, characterId, voiceId);
      }

      return cast.character;
    });

    return { kind: 'character_updated', character };
  }

  /**
   * The stored audio of a line, for the rehearsal to play. Any member may read it.
   * Only up-to-date audio is served: a stale line is read with an offline voice,
   * and the stored file under its old key no longer matches the text.
   */
  async readLineAudio(actor: Actor, scriptId: string, lineId: string): Promise<Buffer> {
    await this.authorize(actor, scriptId, 'script:read');

    const stored = await findLineAudio(this.db, scriptId, lineId);
    if (stored === null) {
      throw new NotFoundError('Line', lineId);
    }
    if (stored.audioState !== 'up_to_date' || stored.audioKey === null) {
      throw new NotFoundError('Audio of line', lineId);
    }

    const audio = await this.audioStore.read(stored.audioKey);
    if (audio === null) {
      throw new NotFoundError('Audio of line', lineId);
    }
    return audio;
  }

  /** What generating the missing and stale audio would spend, against what is left this month. */
  async estimateSynthesis(actor: Actor, scriptId: string): Promise<SynthesisEstimate> {
    const row = await this.authorize(actor, scriptId, 'script:synthesize');
    const pending = await countPendingSynthesis(this.db, row.id);
    const { remaining } = await this.usage.status(
      await this.speechAccounts.accountFor(row.workspaceId),
    );

    return {
      lineCount: pending.lineCount,
      characterCount: pending.characterCount,
      remainingCharacters: remaining,
      percentOfRemaining:
        pending.characterCount === 0
          ? 0
          : remaining === 0
            ? 100
            : Math.ceil((pending.characterCount / remaining) * 100),
      fitsBudget: pending.characterCount <= remaining,
    };
  }

  /**
   * Speaks a text with an Azure voice, for listening only. The characters count
   * against the month's budget like a stored line's do; offline voices need
   * no command (`/tts/speak` serves them).
   */
  async previewVoice(
    actor: Actor,
    scriptId: string,
    text: string,
    voiceId: string,
  ): Promise<PreviewSpeech> {
    const row = await this.authorize(actor, scriptId, 'script:synthesize');

    if (!isMeteredVoice(voiceId)) {
      throw new BadRequestError(
        `"${voiceId}" is not an Azure voice; offline voices use /tts/speak`,
      );
    }
    if (!(await this.voices.has(voiceId))) {
      throw new BadRequestError(`"${voiceId}" is not a voice the speech service offers`);
    }

    const accountId = await this.speechAccounts.accountFor(row.workspaceId);
    const reserved = await this.usage.reserve(accountId, text.length);

    if (!reserved.granted) {
      throw new BudgetExhaustedError(reserved.remaining);
    }

    try {
      const preview = await this.speech.preview(text, voiceId);
      await this.usage.settle(reserved.reservation, preview.billedCharacters);
      return preview;
    } catch (error) {
      await this.usage.release(reserved.reservation);
      throw error;
    }
  }

  /**
   * Starts generating the audio of every Azure-voiced line that has none or
   * has a stale one, in the background. Allowed from `in_review`, and from
   * `ready` when something changed.
   *
   * The script row is locked first, so a revision and a submit take turns: the
   * run starts on the lines as they are at that moment.
   */
  async submitForSynthesis(
    actor: Actor,
    scriptId: string,
    expectedStage: ScriptStage,
  ): Promise<StageChanged<'synthesizing'>> {
    const row = await this.authorize(actor, scriptId, 'script:synthesize');

    const updated = await this.db.transaction(async (tx) => {
      const locked = await this.lockScript(tx, row.id, expectedStage);
      this.assertCanRun('submitForSynthesis', locked);

      const pending = await countPendingSynthesis(tx, row.id);
      if (pending.lineCount === 0) {
        throw new ConflictError('No line with an Azure voice needs audio');
      }

      return this.changeStage(tx, locked, 'synthesizing', { runId: this.newRunId() });
    });

    await this.enqueueSynthesis(updated);
    return stageChanged(updated, 'synthesizing');
  }

  /**
   * Stops a running or paused synthesis and returns to review. Audio already
   * generated stays. The run id changes, so the job notices at its next check
   * and its late reactions go stale.
   */
  async stopSynthesis(
    actor: Actor,
    scriptId: string,
    expectedStage: ScriptStage,
  ): Promise<StageChanged<'in_review'>> {
    const row = await this.authorize(actor, scriptId, 'script:synthesize');
    this.assertSeen(row, expectedStage);
    this.assertCanRun('stopSynthesis', row);

    const updated = await this.changeStage(this.db, row, 'in_review', { runId: this.newRunId() });
    return stageChanged(updated, 'in_review');
  }

  /** Continues a synthesis that paused for the budget (e.g. after the month turned). */
  async resumeSynthesis(
    actor: Actor,
    scriptId: string,
    expectedStage: ScriptStage,
  ): Promise<StageChanged<'synthesizing'>> {
    const row = await this.authorize(actor, scriptId, 'script:synthesize');
    this.assertSeen(row, expectedStage);
    this.assertCanRun('resumeSynthesis', row);

    const updated = await this.changeStage(this.db, row, 'synthesizing', {
      runId: this.newRunId(),
    });

    await this.enqueueSynthesis(updated);
    return stageChanged(updated, 'synthesizing');
  }

  /* ------------------------------------------------------------------------ */
  /* Reactions                                                                */
  /* ------------------------------------------------------------------------ */

  /** Whether `run` is still the script's work in progress; jobs check it before heavy work. */
  async isRunCurrent(run: RunRef): Promise<boolean> {
    const [row] = await this.db
      .select({ stage: scripts.stage })
      .from(scripts)
      .where(and(eq(scripts.id, run.scriptId), eq(scripts.runId, run.runId)));

    return row !== undefined && row.stage === 'extracting';
  }

  /** Saves the lines and moves the script to review, in one transaction. */
  async onExtractionCompleted(
    run: RunRef,
    result: ExtractionResult,
  ): Promise<StageChanged<'in_review'> | StaleReaction> {
    return this.db.transaction(async (tx) => {
      const pageCount = result.parsed.stats.pageCount;

      // The conditional update goes first: it takes the row lock, so a
      // concurrent reparse waits for this transaction instead of interleaving.
      const row = await this.tryChangeStage(tx, run, 'onExtractionCompleted', 'in_review', {
        parseError: null,
        pageCount: pageCount > 0 ? pageCount : null,
      });

      if (row === null) {
        return stale(run);
      }

      await keepLineNotes(tx, run.scriptId, () =>
        saveParseResult(tx, run.scriptId, result.parsed, { genderByName: result.genderByName }),
      );

      return stageChanged(row, 'in_review');
    });
  }

  /** Records why extraction gave up. Jobs call it only after their last attempt. */
  async onExtractionFailed(
    run: RunRef,
    error: ExtractionError,
  ): Promise<StageChanged<'failed'> | StaleReaction> {
    const row = await this.tryChangeStage(this.db, run, 'onExtractionFailed', 'failed', {
      parseError: error.message,
    });

    return row === null ? stale(run) : stageChanged(row, 'failed');
  }

  /** Whether `run` is still the script's synthesis; the job checks it before every call to Azure. */
  async isSynthesisRunCurrent(run: RunRef): Promise<boolean> {
    const [row] = await this.db
      .select({ stage: scripts.stage })
      .from(scripts)
      .where(and(eq(scripts.id, run.scriptId), eq(scripts.runId, run.runId)));

    return row !== undefined && row.stage === 'synthesizing';
  }

  /**
   * What the synthesis job renders next, with the account to bill, or `null`
   * when the run is no longer current or nothing is left (`remainingLines` 0).
   */
  async nextSynthesisLine(run: RunRef): Promise<{
    line: PendingSynthesisLine | null;
    remainingLines: number;
    accountId: string;
  } | null> {
    const [row] = await this.db
      .select({ stage: scripts.stage, workspaceId: scripts.workspaceId })
      .from(scripts)
      .where(and(eq(scripts.id, run.scriptId), eq(scripts.runId, run.runId)));

    if (row === undefined || row.stage !== 'synthesizing') {
      return null;
    }

    return {
      ...(await nextPendingSynthesisLine(this.db, run.scriptId)),
      accountId: await this.speechAccounts.accountFor(row.workspaceId),
    };
  }

  /** The keys of all stored audio still in use; the prune job keeps exactly these. */
  audioKeysInUse(): Promise<string[]> {
    return listAudioKeys(this.db);
  }

  /**
   * One line's audio is in the store. Marks it `up_to_date` and adds what
   * Azure billed to the line's running total.
   */
  async onSynthesisProgress(
    run: RunRef,
    lineId: string,
    billedCharacters: number,
    audioKey: string,
  ): Promise<{ kind: 'line_synthesized' } | StaleReaction> {
    return this.db.transaction(async (tx) => {
      // The lock makes progress and a stop (or a new run) take turns.
      const [current] = await tx
        .select({ stage: scripts.stage })
        .from(scripts)
        .where(and(eq(scripts.id, run.scriptId), eq(scripts.runId, run.runId)))
        .for('update');

      if (current === undefined || current.stage !== 'synthesizing') {
        return stale(run);
      }

      const sceneIds = tx
        .select({ id: scenes.id })
        .from(scenes)
        .where(eq(scenes.scriptId, run.scriptId));

      const updated = await tx
        .update(lines)
        .set({
          audioState: 'up_to_date',
          audioKey,
          synthesizedCharacters: sql`${lines.synthesizedCharacters} + ${billedCharacters}`,
          updatedAt: this.clock.now(),
        })
        .where(and(eq(lines.id, lineId), inArray(lines.sceneId, sceneIds)))
        .returning({ id: lines.id });

      if (updated.length === 0) {
        throw new NotFoundError('Line', lineId);
      }

      return { kind: 'line_synthesized' } as const;
    });
  }

  /** Every Azure-voiced line has audio. */
  async onSynthesisCompleted(run: RunRef): Promise<StageChanged<'ready'> | StaleReaction> {
    const row = await this.tryChangeStage(this.db, run, 'onSynthesisCompleted', 'ready', {});
    return row === null ? stale(run) : stageChanged(row, 'ready');
  }

  /** The month's budget cannot cover the next line; the editor resumes later or stops. */
  async onSynthesisPaused(
    run: RunRef,
    _reason: 'budget',
  ): Promise<StageChanged<'paused_budget'> | StaleReaction> {
    const row = await this.tryChangeStage(this.db, run, 'onSynthesisPaused', 'paused_budget', {});
    return row === null ? stale(run) : stageChanged(row, 'paused_budget');
  }

  /**
   * The job gave up (Azure unreachable past its retries). Back to review so the
   * editor can submit again; lines already done stay done.
   */
  async onSynthesisFailed(
    run: RunRef,
    error: { message: string },
  ): Promise<StageChanged<'in_review'> | StaleReaction> {
    const row = await this.tryChangeStage(this.db, run, 'onSynthesisFailed', 'in_review', {});

    if (row === null) {
      return stale(run);
    }

    // TODO: [Mesaj de eroare] Show the editor why synthesis stopped; for now it is only logged.
    this.logger.warn(`synthesis of script ${run.scriptId} failed: ${error.message}`);
    return stageChanged(row, 'in_review');
  }

  /**
   * Re-queues extractions that have sat in `extracting` longer than
   * `graceMs`. Run by the periodic recovery job.
   *
   * Enqueueing is idempotent per run, so a run whose job is still waiting or
   * running is left alone. A run whose job failed for good without reaching
   * `onExtractionFailed` (a worker that crashed past BullMQ's stall limit) is
   * failed here instead.
   */
  async recoverStuckExtractions(options: { graceMs: number }): Promise<RecoveryReport> {
    const cutoff = new Date(this.clock.now().getTime() - options.graceMs);
    const report: RecoveryReport = { checked: 0, requeued: 0, failed: 0 };

    const stuck = await this.db
      .select({ id: scripts.id, runId: scripts.runId, sourceFilePath: scripts.sourceFilePath })
      .from(scripts)
      .where(and(eq(scripts.stage, 'extracting'), lt(scripts.stageEnteredAt, cutoff)));

    for (const script of stuck) {
      report.checked += 1;
      const run: RunRef = { scriptId: script.id, runId: script.runId };

      const failure =
        script.sourceFilePath === null
          ? 'This script has no stored source file to extract'
          : await this.extractionQueue.failureOf(run);

      if (failure !== null) {
        const outcome = await this.onExtractionFailed(run, { message: failure });
        if (outcome.kind === 'stage_changed') {
          report.failed += 1;
        }
        continue;
      }

      if (script.sourceFilePath !== null) {
        const outcome = await this.extractionQueue.enqueue({
          ...run,
          filePath: script.sourceFilePath,
        });
        if (outcome === 'added') {
          report.requeued += 1;
        }
      }
    }

    return report;
  }

  /**
   * The same recovery for `synthesizing`: a run whose job is gone is queued
   * again, and one whose job failed for good goes back to review.
   */
  async recoverStuckSynthesis(options: { graceMs: number }): Promise<RecoveryReport> {
    const cutoff = new Date(this.clock.now().getTime() - options.graceMs);
    const report: RecoveryReport = { checked: 0, requeued: 0, failed: 0 };

    const stuck = await this.db
      .select({ id: scripts.id, runId: scripts.runId })
      .from(scripts)
      .where(and(eq(scripts.stage, 'synthesizing'), lt(scripts.stageEnteredAt, cutoff)));

    for (const script of stuck) {
      report.checked += 1;
      const run: RunRef = { scriptId: script.id, runId: script.runId };

      const failure = await this.synthesisQueue.failureOf(run);
      if (failure !== null) {
        const outcome = await this.onSynthesisFailed(run, { message: failure });
        if (outcome.kind === 'stage_changed') {
          report.failed += 1;
        }
        continue;
      }

      if ((await this.synthesisQueue.enqueue(run)) === 'added') {
        report.requeued += 1;
      }
    }

    return report;
  }

  /* ------------------------------------------------------------------------ */
  /* Steps shared by every method                                             */
  /* ------------------------------------------------------------------------ */

  /**
   * Loads the script if the actor's workspace role allows `permission`. A
   * script outside the actor's workspaces answers 404, like a missing one.
   */
  private async authorize(
    actor: Actor,
    scriptId: string,
    permission: WorkspacePermission,
  ): Promise<ScriptRow> {
    return authorizeScript(this.db, actor, scriptId, permission);
  }

  /**
   * Locks the script row and checks, on the locked row, that the client saw its
   * current stage. The lock makes a revision and a submit take turns, so a line
   * cannot change under a synthesis that has just started.
   */
  private async lockScript(
    tx: Executor,
    scriptId: string,
    expectedStage: ScriptStage,
  ): Promise<ScriptRow> {
    const [current] = await tx.select().from(scripts).where(eq(scripts.id, scriptId)).for('update');

    if (current === undefined) {
      throw new NotFoundError('Script', scriptId);
    }

    if (current.stage !== expectedStage) {
      throw new StageConflictError(scriptId);
    }

    return current;
  }

  /** `lockScript`, and the script must be in a stage where text, genders and voices may change. */
  private async lockForReview(
    tx: Executor,
    scriptId: string,
    expectedStage: ScriptStage,
  ): Promise<void> {
    const current = await this.lockScript(tx, scriptId, expectedStage);

    if (!isReviewStage(current.stage)) {
      throw new ConflictError(
        `Text, genders and voices cannot be changed while the script is ${current.stage}`,
      );
    }
  }

  /** The client acted on a stage it saw; if the script has moved on, it must reload first. */
  private assertSeen(row: ScriptRow, expectedStage: ScriptStage): void {
    if (row.stage !== expectedStage) {
      throw new StageConflictError(row.id);
    }
  }

  private assertCanRun(step: ScriptFlowStep, row: ScriptRow): void {
    if (!canRunStep(step, row.stage)) {
      throw new ConflictError(`"${step}" is not possible while the script is ${row.stage}`);
    }
  }

  /** Conditional stage change for a command; a lost race becomes a 409. */
  private async changeStage(
    executor: Executor,
    expected: ExpectedState,
    to: ScriptStage,
    changes: { runId?: string; parseError?: string | null } = {},
  ): Promise<ScriptRow> {
    const now = this.clock.now();
    const [row] = await executor
      .update(scripts)
      .set({ ...changes, stage: to, stageEnteredAt: now, updatedAt: now })
      .where(
        and(
          eq(scripts.id, expected.id),
          eq(scripts.stage, expected.stage),
          eq(scripts.runId, expected.runId),
        ),
      )
      .returning();

    if (row === undefined) {
      throw new StageConflictError(expected.id);
    }

    return row;
  }

  /**
   * Conditional stage change for a reaction: only the current run, only from a
   * stage the step allows. Returns `null` when the reaction is stale.
   */
  private async tryChangeStage(
    executor: Executor,
    run: RunRef,
    step:
      | 'onExtractionCompleted'
      | 'onExtractionFailed'
      | 'onSynthesisCompleted'
      | 'onSynthesisPaused'
      | 'onSynthesisFailed',
    to: ScriptStage,
    changes: { parseError?: string | null; pageCount?: number | null },
  ): Promise<ScriptRow | null> {
    const [current] = await executor
      .select({ stage: scripts.stage })
      .from(scripts)
      .where(and(eq(scripts.id, run.scriptId), eq(scripts.runId, run.runId)))
      .for('update');

    if (current === undefined || !canRunStep(step, current.stage)) {
      return null;
    }

    const now = this.clock.now();
    const [row] = await executor
      .update(scripts)
      .set({ ...changes, stage: to, stageEnteredAt: now, updatedAt: now })
      .where(
        and(
          eq(scripts.id, run.scriptId),
          eq(scripts.runId, run.runId),
          eq(scripts.stage, current.stage),
        ),
      )
      .returning();

    return row ?? null;
  }

  /**
   * Hands the run to the queue. A failure here is logged, not thrown: the
   * stage is already saved, and the recovery job queues the run again.
   */
  private async enqueueExtraction(row: ScriptRow, filePath: string): Promise<void> {
    try {
      await this.extractionQueue.enqueue({ scriptId: row.id, runId: row.runId, filePath });
    } catch (error) {
      this.logger.warn(
        `could not queue the extraction of script ${row.id}; the recovery job will retry`,
        error,
      );
    }
  }

  /** Like `enqueueExtraction`: a failure is logged, and the recovery job queues the run again. */
  private async enqueueSynthesis(row: ScriptRow): Promise<void> {
    try {
      await this.synthesisQueue.enqueue({ scriptId: row.id, runId: row.runId });
    } catch (error) {
      this.logger.warn(
        `could not queue the synthesis of script ${row.id}; the recovery job will retry`,
        error,
      );
    }
  }

  private async lossSummary(scriptId: string): Promise<LossSummary> {
    const [
      sceneCount,
      characterCount,
      editedLineCount,
      noteCount,
      synthesizedCharacterCount,
      [lineRow],
    ] = await Promise.all([
      this.db.$count(scenes, eq(scenes.scriptId, scriptId)),
      this.db.$count(characters, eq(characters.scriptId, scriptId)),
      countRevisedLines(this.db, scriptId),
      countLineNotes(this.db, scriptId),
      sumSynthesizedCharacters(this.db, scriptId),
      this.db
        .select({ value: count() })
        .from(lines)
        .innerJoin(scenes, eq(lines.sceneId, scenes.id))
        .where(eq(scenes.scriptId, scriptId)),
    ]);

    return {
      sceneCount,
      lineCount: lineRow?.value ?? 0,
      characterCount,
      editedLineCount,
      noteCount,
      synthesizedCharacterCount,
    };
  }
}
