import {
  isEmptyNote,
  type Line,
  type LineNote,
  type LineNoteContent,
  type LineNoteListResponse,
} from '@osvald/shared';
import { and, asc, count, eq, sql } from 'drizzle-orm';

import type { Database, Executor } from '../db/client.js';
import { toIsoDateTime } from '../db/mappers.js';
import { lineNotes, type LineNoteRow, type NewLineNoteRow } from '../db/schema/line-notes.js';
import { lines } from '../db/schema/lines.js';
import { scenes } from '../db/schema/scenes.js';
import { scripts } from '../db/schema/scripts.js';
import { authorizeScript, type Actor } from '../flows/authorization.js';
import { NotFoundError } from '../lib/errors.js';

/**
 * Actors' personal notes on lines.
 *
 * Any member may keep notes on a script they can read, in every stage. Each
 * query is limited to the actor's own rows; nobody reads anyone else's.
 */

function mapLineNoteRow(row: LineNoteRow): LineNote {
  return {
    lineId: row.lineId,
    intention: row.intention,
    movement: row.movement,
    emphasis: row.emphasis,
    updatedAt: toIsoDateTime(row.updatedAt),
  };
}

/** The actor's own notes on a script. */
export async function listLineNotes(
  db: Database,
  actor: Actor,
  scriptId: string,
): Promise<LineNoteListResponse> {
  await authorizeScript(db, actor, scriptId, 'script:read');

  const rows = await db
    .select({ note: lineNotes })
    .from(lineNotes)
    .innerJoin(lines, eq(lineNotes.lineId, lines.id))
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .where(and(eq(scenes.scriptId, scriptId), eq(lineNotes.userId, actor.userId)))
    .orderBy(asc(scenes.orderIndex), asc(lines.orderIndex));

  return { items: rows.map((row) => mapLineNoteRow(row.note)) };
}

/** Replaces the actor's note on a line; an empty one is deleted and answers `null`. */
export async function saveLineNote(
  db: Database,
  actor: Actor,
  scriptId: string,
  lineId: string,
  content: LineNoteContent,
): Promise<LineNote | null> {
  return db.transaction(async (tx) => {
    await authorizeScript(tx, actor, scriptId, 'script:read');

    // Waits for a reparse that is replacing the lines. The line is looked up
    // afterwards, so the note is either carried over or refused, never lost.
    await tx.select({ id: scripts.id }).from(scripts).where(eq(scripts.id, scriptId)).for('share');

    const [line] = await tx
      .select({ id: lines.id })
      .from(lines)
      .innerJoin(scenes, eq(lines.sceneId, scenes.id))
      .where(and(eq(lines.id, lineId), eq(scenes.scriptId, scriptId)));

    if (line === undefined) {
      throw new NotFoundError('Line', lineId);
    }

    if (isEmptyNote(content)) {
      await tx
        .delete(lineNotes)
        .where(and(eq(lineNotes.userId, actor.userId), eq(lineNotes.lineId, lineId)));
      return null;
    }

    const [row] = await tx
      .insert(lineNotes)
      .values({ ...content, userId: actor.userId, lineId })
      .onConflictDoUpdate({
        target: [lineNotes.userId, lineNotes.lineId],
        set: { ...content, updatedAt: new Date() },
      })
      .returning();

    if (row === undefined) {
      throw new Error('Upsert into "line_notes" returned no row');
    }

    return mapLineNoteRow(row);
  });
}

/** How many notes, from every member, sit on a script's lines. Only the number is shared. */
export async function countLineNotes(executor: Executor, scriptId: string): Promise<number> {
  const [row] = await executor
    .select({ value: count() })
    .from(lineNotes)
    .innerJoin(lines, eq(lineNotes.lineId, lines.id))
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .where(eq(scenes.scriptId, scriptId));

  return row?.value ?? 0;
}

/* -------------------------------------------------------------------------- */
/* Reparse                                                                    */
/* -------------------------------------------------------------------------- */

/** A line as extracted, which is what two extractions of a script can be compared by. */
export type ExtractedLine = Pick<Line, 'id' | 'type' | 'speakerLabel' | 'text'>;

function groupIdsByContent(items: ExtractedLine[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();

  for (const { id, type, speakerLabel, text } of items) {
    const key = JSON.stringify([type, speakerLabel, text]);
    const ids = groups.get(key);
    if (ids === undefined) {
      groups.set(key, [id]);
    } else {
      ids.push(id);
    }
  }

  return groups;
}

/**
 * Pairs the lines of two extractions, both in reading order: old id → new id.
 *
 * Lines pair up when type, speaker and text are identical. Repeated lines
 * ("Da.") pair in order, but only if they occur as often as before: otherwise
 * there is no telling which is which, and a note on the wrong line is worse
 * than none.
 */
export function matchExtractedLines(
  before: ExtractedLine[],
  after: ExtractedLine[],
): Map<string, string> {
  const afterByContent = groupIdsByContent(after);
  const pairs = new Map<string, string>();

  for (const [key, oldIds] of groupIdsByContent(before)) {
    const newIds = afterByContent.get(key);
    if (newIds?.length !== oldIds.length) {
      continue;
    }

    for (const [index, oldId] of oldIds.entries()) {
      const newId = newIds[index];
      if (newId !== undefined) {
        pairs.set(oldId, newId);
      }
    }
  }

  return pairs;
}

/** Lines in reading order, with the extracted text even where the editor revised it. */
async function listExtractedLines(tx: Executor, scriptId: string): Promise<ExtractedLine[]> {
  return tx
    .select({
      id: lines.id,
      type: lines.type,
      speakerLabel: lines.speakerLabel,
      text: sql<string>`coalesce(${lines.originalText}, ${lines.text})`,
    })
    .from(lines)
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .where(eq(scenes.scriptId, scriptId))
    .orderBy(asc(scenes.orderIndex), asc(lines.orderIndex));
}

/** Postgres caps the parameters of one statement; keep well below it. */
const INSERT_CHUNK_SIZE = 500;

/**
 * Runs `replaceLines`, which deletes and re-creates the script's lines, and
 * moves everyone's notes to the new lines that came out identical. Notes on
 * lines that changed go with them. The caller holds the script's row lock.
 */
export async function keepLineNotes(
  tx: Executor,
  scriptId: string,
  replaceLines: () => Promise<unknown>,
): Promise<void> {
  const notes = await tx
    .select({ note: lineNotes })
    .from(lineNotes)
    .innerJoin(lines, eq(lineNotes.lineId, lines.id))
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .where(eq(scenes.scriptId, scriptId));

  if (notes.length === 0) {
    await replaceLines();
    return;
  }

  const before = await listExtractedLines(tx, scriptId);
  await replaceLines();
  const newIdByOldId = matchExtractedLines(before, await listExtractedLines(tx, scriptId));

  const kept: NewLineNoteRow[] = notes.flatMap(({ note }) => {
    const lineId = newIdByOldId.get(note.lineId);
    return lineId === undefined ? [] : [{ ...note, lineId }];
  });

  for (let index = 0; index < kept.length; index += INSERT_CHUNK_SIZE) {
    await tx.insert(lineNotes).values(kept.slice(index, index + INSERT_CHUNK_SIZE));
  }
}
