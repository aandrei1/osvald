import type { Line, SceneWithLines } from '@osvald/shared';
import { describe, expect, it } from 'vitest';

import {
  countRevised,
  countStale,
  countSuspects,
  NO_FILTER,
  reviewGroups,
  takeRows,
} from './review';

const ISO = '2026-10-18T12:00:00.000Z';

function line(id: string, characterId: string | null, text: string, overrides: Partial<Line> = {}) {
  return {
    id,
    sceneId: 'scene-1',
    characterId,
    orderIndex: 0,
    type: characterId === null ? 'direction' : 'dialogue',
    speakerLabel: null,
    text,
    originalText: null,
    audioState: 'none',
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  } satisfies Line;
}

function scene(id: string, lines: Line[]): SceneWithLines {
  return {
    id,
    scriptId: 'script-1',
    orderIndex: 0,
    number: id,
    title: id,
    synopsis: null,
    pageStart: null,
    pageEnd: null,
    createdAt: ISO,
    updatedAt: ISO,
    lines,
  };
}

const scenes = [
  scene('s1', [
    line('a', 'harpagon', 'Nimic, tată.'),
    line('b', null, '(Valère intră.)'),
    line('c', 'elise', 'Nimic | tată'),
  ]),
  scene('s2', [line('d', 'harpagon', 'Aici.', { audioState: 'stale', originalText: 'Aic1.' })]),
];

describe('reviewGroups', () => {
  it('keeps every line with no filter', () => {
    const groups = reviewGroups(scenes, NO_FILTER);

    expect(groups.map((group) => group.rows.map((row) => row.line.id))).toEqual([
      ['a', 'b', 'c'],
      ['d'],
    ]);
  });

  it('narrows to the suspect lines and says why', () => {
    const groups = reviewGroups(scenes, { ...NO_FILTER, suspectOnly: true });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.rows.map((row) => [row.line.id, row.suspicions])).toEqual([
      ['c', ['stray_symbols']],
    ]);
  });

  it('narrows to one character, leaving stage directions out', () => {
    const groups = reviewGroups(scenes, { ...NO_FILTER, characterId: 'harpagon' });

    expect(groups.flatMap((group) => group.rows.map((row) => row.line.id))).toEqual(['a', 'd']);
  });

  it('narrows to one scene and drops scenes left empty', () => {
    expect(reviewGroups(scenes, { ...NO_FILTER, sceneId: 's2' }).map((g) => g.scene.id)).toEqual([
      's2',
    ]);
    expect(reviewGroups(scenes, { ...NO_FILTER, sceneId: 's2', characterId: 'elise' })).toEqual([]);
  });
});

describe('counts', () => {
  it('counts suspect, revised and stale lines over the whole script', () => {
    expect(countSuspects(scenes)).toBe(1);
    expect(countRevised(scenes)).toBe(1);
    expect(countStale(scenes)).toBe(1);
  });
});

describe('takeRows', () => {
  it('cuts across groups and reports what it left out', () => {
    const { groups, hidden } = takeRows(reviewGroups(scenes, NO_FILTER), 2);

    expect(groups.map((group) => group.rows.length)).toEqual([2]);
    expect(hidden).toBe(2);
  });

  it('keeps everything when the limit is large enough', () => {
    const { groups, hidden } = takeRows(reviewGroups(scenes, NO_FILTER), 100);

    expect(groups.flatMap((group) => group.rows)).toHaveLength(4);
    expect(hidden).toBe(0);
  });
});
