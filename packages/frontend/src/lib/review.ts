import { suspicionsOf, type Line, type LineSuspicion, type SceneWithLines } from '@osvald/shared';

/**
 * Selectors for the review screen: which lines to show, and how many need a
 * look. Plain functions over the open script, like `lib/script.ts`.
 */

export interface ReviewFilter {
  /** Only lines with at least one hint from `suspicionsOf`. */
  suspectOnly: boolean;
  /** Only this character's dialogue; stage directions are left out. */
  characterId: string | null;
  /** Only this scene. */
  sceneId: string | null;
}

export const NO_FILTER: ReviewFilter = { suspectOnly: false, characterId: null, sceneId: null };

export interface ReviewRow {
  line: Line;
  suspicions: LineSuspicion[];
}

export interface ReviewGroup {
  scene: Pick<SceneWithLines, 'id' | 'number' | 'title'>;
  rows: ReviewRow[];
}

/** The scenes' lines that pass `filter`, grouped by scene; scenes left empty are dropped. */
export function reviewGroups(
  scenes: readonly SceneWithLines[],
  filter: ReviewFilter,
): ReviewGroup[] {
  const groups: ReviewGroup[] = [];

  for (const scene of scenes) {
    if (filter.sceneId !== null && scene.id !== filter.sceneId) {
      continue;
    }

    const rows: ReviewRow[] = [];

    for (const line of scene.lines) {
      if (filter.characterId !== null && line.characterId !== filter.characterId) {
        continue;
      }

      const suspicions = suspicionsOf(line);
      if (filter.suspectOnly && suspicions.length === 0) {
        continue;
      }

      rows.push({ line, suspicions });
    }

    if (rows.length > 0) {
      groups.push({ scene: { id: scene.id, number: scene.number, title: scene.title }, rows });
    }
  }

  return groups;
}

/** Lines that deserve a second look, over the whole script. */
export function countSuspects(scenes: readonly SceneWithLines[]): number {
  return scenes.reduce(
    (total, scene) => total + scene.lines.filter((line) => suspicionsOf(line).length > 0).length,
    0,
  );
}

/** Lines the editor revised, over the whole script. */
export function countRevised(scenes: readonly SceneWithLines[]): number {
  return scenes.reduce(
    (total, scene) => total + scene.lines.filter((line) => line.originalText !== null).length,
    0,
  );
}

/** Lines whose generated audio no longer matches, over the whole script. */
export function countStale(scenes: readonly SceneWithLines[]): number {
  return scenes.reduce(
    (total, scene) => total + scene.lines.filter((line) => line.audioState === 'stale').length,
    0,
  );
}

/** Rows to render at once; the screen offers "show more" past it. */
export const REVIEW_PAGE_SIZE = 150;

/** Keeps the first `limit` rows across the groups, and says how many were left out. */
export function takeRows(
  groups: readonly ReviewGroup[],
  limit: number,
): { groups: ReviewGroup[]; hidden: number } {
  const kept: ReviewGroup[] = [];
  let remaining = limit;
  let hidden = 0;

  for (const group of groups) {
    if (remaining <= 0) {
      hidden += group.rows.length;
      continue;
    }

    const rows = group.rows.slice(0, remaining);
    remaining -= rows.length;
    hidden += group.rows.length - rows.length;
    kept.push({ scene: group.scene, rows });
  }

  return { groups: kept, hidden };
}
