import { describe, expect, it } from 'vitest';

import { isEmptyNote, lineNoteContentSchema, MAX_LINE_NOTE_LENGTH } from './line-note.js';

const EMPTY = { intention: null, movement: null, emphasis: null };

describe('lineNoteContentSchema', () => {
  it('trims each field and keeps null for an empty one', () => {
    expect(lineNoteContentSchema.parse({ ...EMPTY, intention: '  o ironizez  ' })).toEqual({
      ...EMPTY,
      intention: 'o ironizez',
    });
  });

  it.each([
    ['blank text', { ...EMPTY, movement: '   ' }],
    ['text over the limit', { ...EMPTY, emphasis: 'a'.repeat(MAX_LINE_NOTE_LENGTH + 1) }],
    ['a missing field', { intention: 'x', movement: null }],
  ])('refuses %s', (_case, body) => {
    expect(lineNoteContentSchema.safeParse(body).success).toBe(false);
  });
});

describe('isEmptyNote', () => {
  it('is true only when every field is null', () => {
    expect(isEmptyNote(EMPTY)).toBe(true);
    expect(isEmptyNote({ ...EMPTY, emphasis: '«tată»' })).toBe(false);
  });
});
