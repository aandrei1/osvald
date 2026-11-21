import type { Character, Line, SceneWithLines, SynthesisEstimate } from '@osvald/shared';
import { describe, expect, it } from 'vitest';

import {
  describeEstimate,
  estimateSecondsLeft,
  formatDuration,
  linesNeedingAudio,
} from './synthesis';

const ISO = '2026-10-18T12:00:00.000Z';

function character(id: string, voiceId: string | null): Character {
  return {
    id,
    scriptId: 'script-1',
    name: id,
    description: null,
    aliases: [],
    gender: 'unknown',
    genderSource: 'auto',
    voiceId,
    createdAt: ISO,
    updatedAt: ISO,
  };
}

function line(id: string, overrides: Partial<Line> = {}): Line {
  return {
    id,
    sceneId: 'scene-1',
    characterId: 'abigail',
    orderIndex: 0,
    type: 'dialogue',
    speakerLabel: null,
    text: 'x',
    originalText: null,
    audioState: 'none',
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function scene(lines: Line[]): SceneWithLines {
  return {
    id: 'scene-1',
    scriptId: 'script-1',
    orderIndex: 0,
    number: '1',
    title: '1',
    synopsis: null,
    pageStart: null,
    pageEnd: null,
    createdAt: ISO,
    updatedAt: ISO,
    lines,
  };
}

describe('linesNeedingAudio', () => {
  const characters = [
    character('abigail', 'azure:ro-RO-AlinaNeural'),
    character('proctor', 'piper:ro-mihai'),
    character('mary', null),
  ];

  it('counts the Azure-voiced lines whose audio is missing or stale', () => {
    const lines = [
      line('a', { audioState: 'none' }),
      line('b', { audioState: 'stale' }),
      line('c', { audioState: 'up_to_date' }),
    ];

    expect(linesNeedingAudio({ characters, scenes: [scene(lines)] }).map((l) => l.id)).toEqual([
      'a',
      'b',
    ]);
  });

  it('ignores offline and uncast roles, directions and lines without a role', () => {
    const lines = [
      line('offline', { characterId: 'proctor' }),
      line('uncast', { characterId: 'mary' }),
      line('direction', { type: 'direction' }),
      line('nobody', { characterId: null }),
    ];

    expect(linesNeedingAudio({ characters, scenes: [scene(lines)] })).toEqual([]);
  });
});

describe('estimateSecondsLeft', () => {
  const baseline = { at: 1_000, remainingLines: 10 };

  it('extrapolates the pace seen so far', () => {
    // 4 lines in 20 s: 5 s per line, 6 lines left.
    expect(estimateSecondsLeft(baseline, 21_000, 6)).toBe(30);
  });

  it('has no estimate before a line has finished', () => {
    expect(estimateSecondsLeft(baseline, 21_000, 10)).toBeNull();
  });

  it('has no estimate when no time has passed', () => {
    expect(estimateSecondsLeft(baseline, 1_000, 6)).toBeNull();
  });
});

describe('formatDuration', () => {
  it('rounds seconds to five and minutes to the minute', () => {
    expect(formatDuration(2)).toBe('about 5 s');
    expect(formatDuration(43)).toBe('about 45 s');
    expect(formatDuration(200)).toBe('about 3 min');
  });
});

describe('describeEstimate', () => {
  const estimate: SynthesisEstimate = {
    lineCount: 3,
    characterCount: 1_234,
    remainingCharacters: 450_000,
    percentOfRemaining: 1,
    fitsBudget: true,
  };

  it('states the characters and the share of what is left', () => {
    expect(describeEstimate(estimate)).toEqual([
      '3 lines, 1,234 characters: 1% of the 450,000 characters left this month.',
    ]);
  });

  it('warns when the run will pause part-way', () => {
    const messages = describeEstimate({ ...estimate, percentOfRemaining: 240, fitsBudget: false });

    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatch(/pause part-way/);
  });

  it('says so when no line needs audio', () => {
    expect(describeEstimate({ ...estimate, lineCount: 0, characterCount: 0 })).toEqual([
      'No line needs audio right now.',
    ]);
  });
});
