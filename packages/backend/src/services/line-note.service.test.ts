import { describe, expect, it } from 'vitest';

import { matchExtractedLines, type ExtractedLine } from './line-note.service.js';

function line(id: string, text: string, speakerLabel: string | null = 'HARPAGON'): ExtractedLine {
  return { id, text, speakerLabel, type: speakerLabel === null ? 'direction' : 'dialogue' };
}

describe('matchExtractedLines', () => {
  it('pairs identical lines wherever they moved', () => {
    const pairs = matchExtractedLines(
      [line('a1', 'Afară!'), line('a2', 'Nu.')],
      [line('b0', 'Replică nouă.'), line('b2', 'Nu.'), line('b1', 'Afară!')],
    );

    expect([...pairs]).toEqual([
      ['a1', 'b1'],
      ['a2', 'b2'],
    ]);
  });

  it('does not pair the same words of another speaker or a direction', () => {
    const pairs = matchExtractedLines(
      [line('a1', 'Da.'), line('a2', 'Iese.', null)],
      [line('b1', 'Da.', 'ÉLISE'), line('b2', 'Iese.')],
    );

    expect(pairs.size).toBe(0);
  });

  it('pairs repeated lines in order, unless their number changed', () => {
    const before = [line('a1', 'Da.'), line('a2', 'Da.')];

    expect([...matchExtractedLines(before, [line('b1', 'Da.'), line('b2', 'Da.')])]).toEqual([
      ['a1', 'b1'],
      ['a2', 'b2'],
    ]);
    expect(matchExtractedLines(before, [line('b1', 'Da.')]).size).toBe(0);
  });
});
