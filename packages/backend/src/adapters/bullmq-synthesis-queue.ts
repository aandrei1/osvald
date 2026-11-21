import type { RunRef } from '../ports/extraction-queue.js';
import type { SynthesisEnqueueOutcome, SynthesisQueue } from '../ports/synthesis-queue.js';
import { SCRIPT_SYNTHESIS_JOB_NAME } from '../queue/jobs/script-synthesis.js';
import type { QueueRegistry } from '../queue/queues.js';
import { extractionJobId } from './bullmq-extraction-queue.js';

type ScriptSynthesisQueue = Pick<QueueRegistry['scriptSynthesis'], 'add' | 'getJob'>;

/** `SynthesisQueue` on the `script-synthesis` BullMQ queue; same job-id scheme as extraction. */
export function createBullmqSynthesisQueue(queue: ScriptSynthesisQueue): SynthesisQueue {
  return {
    async enqueue(run: RunRef): Promise<SynthesisEnqueueOutcome> {
      const jobId = extractionJobId(run);
      const existing = await queue.getJob(jobId);

      if (existing !== undefined) {
        // As for extraction: BullMQ ignores an `add` whose id exists, so only a
        // finished job may be replaced.
        if ((await existing.getState()) !== 'completed') {
          return 'already_queued';
        }
        await existing.remove();
      }

      await queue.add(
        SCRIPT_SYNTHESIS_JOB_NAME,
        { scriptId: run.scriptId, runId: run.runId },
        { jobId },
      );
      return 'added';
    },

    async failureOf(run: RunRef): Promise<string | null> {
      const existing = await queue.getJob(extractionJobId(run));

      if (existing === undefined || (await existing.getState()) !== 'failed') {
        return null;
      }

      return existing.failedReason.length > 0
        ? existing.failedReason
        : 'The synthesis job failed without a reason';
    },
  };
}
