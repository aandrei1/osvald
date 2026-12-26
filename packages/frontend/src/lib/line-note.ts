import {
  LINE_NOTE_KINDS,
  type LineNote,
  type LineNoteContent,
  type LineNoteKind,
} from '@osvald/shared';

/** Wording and display rules for personal notes, testable without mounting a page. */

export const LINE_NOTE_LABELS: Record<LineNoteKind, string> = {
  intention: 'Intention',
  movement: 'Movement',
  emphasis: 'Emphasis',
};

export const LINE_NOTE_HINTS: Record<LineNoteKind, string> = {
  intention: 'What do I want from them?',
  movement: 'Where do I go, what do I do?',
  emphasis: 'Which words do I stress?',
};

/** What the form holds: text fields have no `null`, an empty one is `''`. */
export type LineNoteDraft = Record<LineNoteKind, string>;

export function draftFrom(note: LineNote | null): LineNoteDraft {
  return {
    intention: note?.intention ?? '',
    movement: note?.movement ?? '',
    emphasis: note?.emphasis ?? '',
  };
}

export function contentFrom(draft: LineNoteDraft): LineNoteContent {
  const field = (kind: LineNoteKind): string | null => draft[kind].trim() || null;
  return {
    intention: field('intention'),
    movement: field('movement'),
    emphasis: field('emphasis'),
  };
}

export interface LineNoteEntry {
  kind: LineNoteKind;
  label: string;
  text: string;
}

/**
 * The parts of a note to show under a line.
 *
 * While the actor's own text is hidden, the emphasis is held back with it: it
 * quotes the very words they are trying to remember.
 */
export function noteEntries(note: LineNote | null, isTextHidden: boolean): LineNoteEntry[] {
  return LINE_NOTE_KINDS.flatMap((kind) => {
    const text = note?.[kind] ?? null;
    return text === null || (isTextHidden && kind === 'emphasis')
      ? []
      : [{ kind, label: LINE_NOTE_LABELS[kind], text }];
  });
}
