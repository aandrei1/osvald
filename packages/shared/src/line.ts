import { z } from 'zod';

import { idSchema, isoDateTimeSchema } from './common.js';
import { expectedStageSchema } from './script-stage.js';

/**
 * A `Line` is the smallest unit of a script: either spoken text or a stage
 * direction. Both variants share one row shape so playback and cheatsheets can
 * walk a single ordered list.
 */

export const lineTypeSchema = z.enum(['dialogue', 'direction']);
export type LineType = z.infer<typeof lineTypeSchema>;

/**
 * Whether a line's stored Azure audio matches its text and voice.
 *
 * `none` = nothing generated yet (or the line uses an offline voice),
 * `up_to_date` = the audio was made from the current text and voice,
 * `stale` = the text or the voice changed since, so the audio must be made again.
 */
export const AUDIO_STATES = ['none', 'up_to_date', 'stale'] as const;
export const audioStateSchema = z.enum(AUDIO_STATES);
export type AudioState = z.infer<typeof audioStateSchema>;

/** Longest line the editor can save; the TTS service refuses anything longer. */
export const MAX_LINE_TEXT_LENGTH = 2_000;

export const lineSchema = z.object({
  id: idSchema,
  sceneId: idSchema,
  /** Speaking character. `null` for `direction` lines and for unassigned speakers. */
  characterId: idSchema.nullable(),
  /** 0-based position of the line inside its scene. */
  orderIndex: z.number().int().nonnegative(),
  type: lineTypeSchema,
  /** Name exactly as printed in the source PDF, e.g. `HAMLET` or `1st GRAVEDIGGER`. */
  speakerLabel: z.string().nullable(),
  text: z.string(),
  /**
   * The text as extracted, kept once the editor revises the line. `null` for a
   * line nobody touched, and again if the editor restores the original.
   */
  originalText: z.string().nullable(),
  audioState: audioStateSchema,
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type Line = z.infer<typeof lineSchema>;

/** Payload accepted when manually creating/replacing a line (no ids, no timestamps). */
export const lineInputSchema = lineSchema.omit({
  id: true,
  originalText: true,
  audioState: true,
  createdAt: true,
  updatedAt: true,
});
export type LineInput = z.infer<typeof lineInputSchema>;

/** Body of `PATCH /scripts/:id/lines/:lineId`: the corrected text of a line. */
export const reviseLineBodySchema = expectedStageSchema.extend({
  text: z.string().trim().min(1).max(MAX_LINE_TEXT_LENGTH),
});
export type ReviseLineBody = z.infer<typeof reviseLineBodySchema>;

export const lineParamsSchema = z.object({
  id: idSchema,
  lineId: idSchema,
});
export type LineParams = z.infer<typeof lineParamsSchema>;
