import { describe, expect, it } from 'vitest';

import { suspicionsOf, type ReviewableLine } from './line-review.js';

function dialogue(text: string, overrides: Partial<ReviewableLine> = {}): ReviewableLine {
  return {
    type: 'dialogue',
    text,
    characterId: '0b6f2a52-3c1d-4e5f-8a9b-0c1d2e3f4a5b',
    originalText: null,
    ...overrides,
  };
}

describe('suspicionsOf', () => {
  it('leaves ordinary Romanian dialogue alone', () => {
    expect(suspicionsOf(dialogue('Ah! Ce mai faci, tată? („Bine”, zise el.)'))).toEqual([]);
    expect(suspicionsOf(dialogue('Pe la ora 5, dar nu — 10 % din noi vin.'))).toEqual([]);
  });

  it('flags a dialogue line whose speaker was not matched', () => {
    expect(suspicionsOf(dialogue('Nimic.', { characterId: null }))).toEqual(['unassigned_speaker']);
  });

  it('does not expect a character on a stage direction', () => {
    expect(
      suspicionsOf({ ...dialogue('(Valère intră.)'), type: 'direction', characterId: null }),
    ).toEqual([]);
  });

  it('flags text without a letter', () => {
    expect(suspicionsOf(dialogue('— 12 —'))).toContain('no_letters');
  });

  it.each([
    ['stray_symbols', 'Nimic | tată'],
    ['stray_symbols', 'Nimic � tată'],
    ['digit_in_word', 'Nimic, t0ată.'],
    ['spaced_letters', 'Ce m ă r e a ț ă idee.'],
    ['mid_word_capital', 'Nimic, tAtă.'],
    ['legacy_diacritics', 'Nimic, tatǎ.'],
    ['legacy_diacritics', 'Şi ţine.'],
  ] as const)('flags %s in "%s"', (expected, text) => {
    expect(suspicionsOf(dialogue(text))).toContain(expected);
  });

  it('stops judging the text once the editor revised the line', () => {
    expect(suspicionsOf(dialogue('Nimic | tată', { originalText: 'Nimic I tată' }))).toEqual([]);
    expect(
      suspicionsOf(dialogue('Nimic | tată', { originalText: 'x', characterId: null })),
    ).toEqual(['unassigned_speaker']);
  });
});
