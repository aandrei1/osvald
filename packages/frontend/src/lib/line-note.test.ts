import type { LineNote } from '@osvald/shared';
import { describe, expect, it } from 'vitest';

import { contentFrom, draftFrom, noteEntries } from './line-note';

const NOTE: LineNote = {
  lineId: 'line-1',
  intention: 'o ironizez',
  movement: null,
  emphasis: '«tată»',
  updatedAt: '2026-12-26T12:00:00.000Z',
};

describe('draftFrom and contentFrom', () => {
  it('turn missing fields into empty text and back', () => {
    const draft = draftFrom(NOTE);

    expect(draft).toEqual({ intention: 'o ironizez', movement: '', emphasis: '«tată»' });
    expect(contentFrom({ ...draft, movement: '  ' })).toEqual({
      intention: 'o ironizez',
      movement: null,
      emphasis: '«tată»',
    });
  });
});

describe('noteEntries', () => {
  it('lists only the fields that say something', () => {
    expect(noteEntries(NOTE, false).map((entry) => entry.kind)).toEqual(['intention', 'emphasis']);
    expect(noteEntries(null, false)).toEqual([]);
  });

  it('holds the emphasis back while the line is hidden', () => {
    expect(noteEntries(NOTE, true).map((entry) => entry.kind)).toEqual(['intention']);
  });
});
