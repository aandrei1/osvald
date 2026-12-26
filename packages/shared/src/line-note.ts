import { z } from 'zod';

import { idSchema, isoDateTimeSchema } from './common.js';

/**
 * An actor's personal notes on a line, shown while they rehearse.
 *
 * Notes are private: only their author ever reads them, not even the editor.
 * Each actor has at most one note per line, with a field for each kind.
 */

/** What a note can say: the intention, the movement on stage, the words to stress. */
export const LINE_NOTE_KINDS = ['intention', 'movement', 'emphasis'] as const;
export type LineNoteKind = (typeof LINE_NOTE_KINDS)[number];

/** Longest text of one field; a note is a reminder to glance at, not an essay. */
export const MAX_LINE_NOTE_LENGTH = 500;

const noteTextSchema = z.string().trim().min(1).max(MAX_LINE_NOTE_LENGTH).nullable();

/**
 * Body of `PUT /scripts/:id/lines/:lineId/note`: the whole note, `null` for an
 * empty field. A note with every field `null` is deleted.
 */
export const lineNoteContentSchema = z.object({
  intention: noteTextSchema,
  movement: noteTextSchema,
  emphasis: noteTextSchema,
} satisfies Record<LineNoteKind, typeof noteTextSchema>);
export type LineNoteContent = z.infer<typeof lineNoteContentSchema>;

export const lineNoteSchema = lineNoteContentSchema.extend({
  lineId: idSchema,
  updatedAt: isoDateTimeSchema,
});
export type LineNote = z.infer<typeof lineNoteSchema>;

/** The caller's own notes on one script. */
export const lineNoteListResponseSchema = z.object({
  items: z.array(lineNoteSchema),
});
export type LineNoteListResponse = z.infer<typeof lineNoteListResponseSchema>;

/** The note as saved, or `null` when saving it empty deleted it. */
export const saveLineNoteResponseSchema = z.object({
  note: lineNoteSchema.nullable(),
});
export type SaveLineNoteResponse = z.infer<typeof saveLineNoteResponseSchema>;

/** Whether a note says nothing, i.e. saving it means deleting it. */
export function isEmptyNote(content: LineNoteContent): boolean {
  return LINE_NOTE_KINDS.every((kind) => content[kind] === null);
}
