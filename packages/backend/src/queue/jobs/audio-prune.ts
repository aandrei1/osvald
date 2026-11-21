import type { ScriptProductionFlow } from '../../flows/script-production-flow.js';
import type { Logger } from '../../lib/logger.js';
import type { AudioStore } from '../../ports/audio-store.js';

/** Periodic cleanup of stored audio that no line points to any more. */
export const AUDIO_PRUNE_QUEUE = 'audio-prune';
export const AUDIO_PRUNE_SCHEDULER_ID = 'prune-unused-audio';

export interface AudioPruneContext {
  flow: ScriptProductionFlow;
  store: AudioStore;
  logger: Logger;
}

/**
 * Deletes what the database does not list. The TTS service spares very recent
 * files, so a line finished while this ran is safe. An unreadable list throws
 * before anything is deleted; an empty list is only sent when no line has audio.
 */
export async function processAudioPruneJob(ctx: AudioPruneContext): Promise<number> {
  const removed = await ctx.store.prune(await ctx.flow.audioKeysInUse());

  if (removed > 0) {
    ctx.logger.info(`audio prune: ${removed} unused file(s) removed`);
  }
  return removed;
}
