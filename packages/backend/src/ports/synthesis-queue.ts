import type { RunRef } from './extraction-queue.js';

/** `added` when a job was created, `already_queued` when the run already had one. */
export type SynthesisEnqueueOutcome = 'added' | 'already_queued';

/**
 * Where synthesis work is handed off (BullMQ in production), like `ExtractionQueue`:
 * enqueueing is idempotent per run, so recovery can queue a stuck run again.
 *
 * The job reads the lines to generate from Postgres and reports back through
 * the flow (`onSynthesisProgress`, `onSynthesisCompleted`, `onSynthesisPaused`).
 */
export interface SynthesisQueue {
  enqueue(run: RunRef): Promise<SynthesisEnqueueOutcome>;
  /** Why the run's job failed for good, or `null` when it did not (or is unknown). */
  failureOf(run: RunRef): Promise<string | null>;
}
