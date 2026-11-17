import type { SynthesisQueue } from '../ports/synthesis-queue.js';

/**
 * Stand-in until the synthesis job exists: accepts runs and does nothing, so a
 * submitted script waits in `synthesizing` (and can be stopped).
 *
 * TODO: [4.6] Replace with the BullMQ adapter and the generation job.
 */
export const pendingSynthesisQueue: SynthesisQueue = {
  enqueue: async () => 'added',
  failureOf: async () => null,
};
