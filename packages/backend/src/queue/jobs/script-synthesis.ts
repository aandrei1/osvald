import { idSchema } from '@osvald/shared';
import { type Job } from 'bullmq';
import { z } from 'zod';

import type { ScriptProductionFlow } from '../../flows/script-production-flow.js';
import type { Logger } from '../../lib/logger.js';
import type { RunRef } from '../../ports/extraction-queue.js';
import { SpeechError, type SpeechPort } from '../../ports/speech.js';
import type { UsageLedger } from '../../ports/usage-ledger.js';

/** Queue name used by the API (producer) and the worker (consumer). */
export const SCRIPT_SYNTHESIS_QUEUE = 'script-synthesis';
export const SCRIPT_SYNTHESIS_JOB_NAME = 'synthesize-script';

export const scriptSynthesisJobDataSchema = z.object({
  scriptId: idSchema,
  /** The run this job belongs to; stopping or resuming gives the script a new one. */
  runId: idSchema,
});
export type ScriptSynthesisJobData = z.infer<typeof scriptSynthesisJobDataSchema>;

export interface ScriptSynthesisJobResult {
  outcome: 'completed' | 'paused_budget' | 'stale';
  /** Lines rendered by this attempt (earlier attempts' lines are not counted). */
  lineCount: number;
  billedCharacters: number;
  durationMs: number;
}

/** What `job.updateProgress` carries while a run is going. */
export interface SynthesisProgress {
  doneLines: number;
  remainingLines: number;
  billedCharacters: number;
  /** From this attempt's real pace; `null` until a line has been timed. */
  etaSeconds: number | null;
}

export interface ScriptSynthesisContext {
  flow: ScriptProductionFlow;
  speech: SpeechPort;
  usage: UsageLedger;
  logger: Logger;
  /** Waits out Azure's throttling; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Longest wait for one throttled call, in seconds. */
  maxBusyWaitSeconds?: number;
  /** Throttled answers tolerated on one line before the attempt fails. */
  maxBusyRetries?: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function codePoints(text: string): number {
  return [...text].length;
}

/**
 * Renders the Azure-voiced lines of one run, one at a time, in reading order.
 *
 * Each pass asks the flow for the next pending line, so the job needs no state
 * of its own: a retry or a recovery re-queue simply continues where the
 * database says it is, and a line already in the store costs no characters.
 * For every line:
 *
 *   1. the run must still be `synthesizing` (the flow answers `null` if not);
 *   2. the line's characters are reserved against the monthly budget, and a
 *      refusal pauses the run (`paused_budget`) instead of failing it;
 *   3. the TTS service renders into the store; throttling (`busy`) waits and
 *      tries again, anything else releases the reservation and fails the attempt;
 *   4. the reservation settles to what Azure billed, and the line is reported.
 *
 * A failure is reported through `onSynthesisFailed` only after BullMQ's last
 * attempt, so the script stays `synthesizing` while it retries.
 */
export async function processScriptSynthesisJob(
  job: Job<ScriptSynthesisJobData, ScriptSynthesisJobResult>,
  ctx: ScriptSynthesisContext,
): Promise<ScriptSynthesisJobResult> {
  const run: RunRef = scriptSynthesisJobDataSchema.parse(job.data);
  const sleep = ctx.sleep ?? defaultSleep;
  const now = ctx.now ?? Date.now;
  const startedAt = now();
  let lineCount = 0;
  let billedTotal = 0;

  const result = (outcome: ScriptSynthesisJobResult['outcome']): ScriptSynthesisJobResult => ({
    outcome,
    lineCount,
    billedCharacters: billedTotal,
    durationMs: now() - startedAt,
  });

  try {
    for (;;) {
      const next = await ctx.flow.nextSynthesisLine(run);

      if (next === null) {
        return result('stale');
      }

      if (next.line === null) {
        const reaction = await ctx.flow.onSynthesisCompleted(run);
        return result(reaction.kind === 'stale' ? 'stale' : 'completed');
      }

      const { line, accountId } = next;
      const reserved = await ctx.usage.reserve(accountId, codePoints(line.text));

      if (!reserved.granted) {
        const reaction = await ctx.flow.onSynthesisPaused(run, 'budget');
        return result(reaction.kind === 'stale' ? 'stale' : 'paused_budget');
      }

      let stored;
      try {
        stored = await storeWithBackoff(ctx, sleep, line.text, line.voiceId);
      } catch (error) {
        await ctx.usage.release(reserved.reservation);
        throw error;
      }

      await ctx.usage.settle(reserved.reservation, stored.billedCharacters);
      const reaction = await ctx.flow.onSynthesisProgress(
        run,
        line.lineId,
        stored.billedCharacters,
        stored.key,
      );

      if (reaction.kind === 'stale') {
        return result('stale');
      }

      lineCount += 1;
      billedTotal += stored.billedCharacters;

      const remainingLines = next.remainingLines - 1;
      const elapsedSeconds = (now() - startedAt) / 1000;
      const progress: SynthesisProgress = {
        doneLines: lineCount,
        remainingLines,
        billedCharacters: billedTotal,
        etaSeconds: Math.round((elapsedSeconds / lineCount) * remainingLines),
      };
      await job.updateProgress(progress);
    }
  } catch (error) {
    if (isLastAttempt(job)) {
      const message = error instanceof Error ? error.message : 'Synthesis failed';
      await ctx.flow.onSynthesisFailed(run, { message });
    }
    throw error;
  }
}

async function storeWithBackoff(
  ctx: ScriptSynthesisContext,
  sleep: (ms: number) => Promise<void>,
  text: string,
  voiceId: string,
): Promise<{ key: string; billedCharacters: number }> {
  const maxRetries = ctx.maxBusyRetries ?? 5;
  const maxWait = ctx.maxBusyWaitSeconds ?? 30;

  for (let attempt = 0; ; attempt += 1) {
    try {
      const { key, billedCharacters } = await ctx.speech.store(text, voiceId);
      return { key, billedCharacters };
    } catch (error) {
      if (!(error instanceof SpeechError) || error.kind !== 'busy' || attempt >= maxRetries) {
        throw error;
      }
      const wait = Math.min(error.retryAfterSeconds ?? 2 ** attempt, maxWait);
      ctx.logger.debug(`speech is busy, waiting ${wait}s`);
      await sleep(wait * 1000);
    }
  }
}

function isLastAttempt(job: Job<ScriptSynthesisJobData, ScriptSynthesisJobResult>): boolean {
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}
