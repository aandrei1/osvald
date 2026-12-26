import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  like,
  ne,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  isMeteredVoice,
  METERED_VOICE_PREFIX,
  type Character,
  type Gender,
  type Line,
  type SceneWithLines,
  type Script,
  type ScriptDetail,
  type ScriptListResponse,
} from '@osvald/shared';

import type { ParsedScript } from '../parsing/script-parser.js';
import type { Database, Executor } from '../db/client.js';
import { toIsoDateTime } from '../db/mappers.js';
import { characters, type CharacterRow, type NewCharacterRow } from '../db/schema/characters.js';
import { lines, type LineRow, type NewLineRow } from '../db/schema/lines.js';
import { scenes, type NewSceneRow, type SceneRow } from '../db/schema/scenes.js';
import { scripts, type NewScriptRow, type ScriptRow } from '../db/schema/scripts.js';
import { workspaceMembers } from '../db/schema/workspaces.js';
import { authorizeWorkspace } from '../flows/authorization.js';
import { NotFoundError } from '../lib/errors.js';

/* -------------------------------------------------------------------------- */
/* Row → DTO mapping                                                          */
/* (timestamps become ISO strings, nullability is made explicit)               */
/* -------------------------------------------------------------------------- */

export function mapScriptRow(row: ScriptRow): Script {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    title: row.title,
    author: row.author,
    description: row.description,
    stage: row.stage,
    stageEnteredAt: toIsoDateTime(row.stageEnteredAt),
    sourceFileName: row.sourceFileName,
    pageCount: row.pageCount,
    parseError: row.parseError,
    createdAt: toIsoDateTime(row.createdAt),
    updatedAt: toIsoDateTime(row.updatedAt),
  };
}

export function mapLineRow(row: LineRow): Line {
  return {
    id: row.id,
    sceneId: row.sceneId,
    characterId: row.characterId,
    orderIndex: row.orderIndex,
    type: row.type,
    speakerLabel: row.speakerLabel,
    text: row.text,
    originalText: row.originalText,
    audioState: row.audioState,
    createdAt: toIsoDateTime(row.createdAt),
    updatedAt: toIsoDateTime(row.updatedAt),
  };
}

export function mapSceneRowWithLines(row: SceneRow & { lines: LineRow[] }): SceneWithLines {
  return {
    id: row.id,
    scriptId: row.scriptId,
    orderIndex: row.orderIndex,
    number: row.number,
    title: row.title,
    synopsis: row.synopsis,
    pageStart: row.pageStart,
    pageEnd: row.pageEnd,
    createdAt: toIsoDateTime(row.createdAt),
    updatedAt: toIsoDateTime(row.updatedAt),
    lines: row.lines.map(mapLineRow),
  };
}

export function mapCharacterRow(row: CharacterRow): Character {
  return {
    id: row.id,
    scriptId: row.scriptId,
    name: row.name,
    description: row.description,
    aliases: row.aliases,
    gender: row.gender,
    genderSource: row.genderSource,
    voiceId: row.voiceId,
    createdAt: toIsoDateTime(row.createdAt),
    updatedAt: toIsoDateTime(row.updatedAt),
  };
}

/* -------------------------------------------------------------------------- */
/* Queries                                                                    */
/* -------------------------------------------------------------------------- */

export interface ListScriptsOptions {
  limit: number;
  offset: number;
  workspaceId: string;
  /** Reader; must be a member of the workspace. */
  userId: string;
}

/** Scripts in any workspace the user belongs to. */
function visibleTo(db: Database, userId: string): SQL {
  return inArray(
    scripts.workspaceId,
    db
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, userId)),
  );
}

/** One workspace's library, newest first. A non-member gets a 404. */
export async function listScripts(
  db: Database,
  options: ListScriptsOptions,
): Promise<ScriptListResponse> {
  await authorizeWorkspace(db, { userId: options.userId }, options.workspaceId, 'script:read');
  const where = eq(scripts.workspaceId, options.workspaceId);

  const [rows, total] = await Promise.all([
    db
      .select()
      .from(scripts)
      .where(where)
      .orderBy(desc(scripts.createdAt))
      .limit(options.limit)
      .offset(options.offset),
    db.$count(scripts, where),
  ]);

  return { items: rows.map(mapScriptRow), total };
}

/** Script + nested scenes/lines/characters, via Drizzle's relational query API. */
export async function getScriptDetail(
  db: Database,
  scriptId: string,
  userId: string,
): Promise<ScriptDetail> {
  const row = await db.query.scripts.findFirst({
    where: and(eq(scripts.id, scriptId), visibleTo(db, userId)),
    with: {
      scenes: {
        orderBy: (scene, { asc }) => [asc(scene.orderIndex)],
        with: {
          lines: {
            orderBy: (line, { asc }) => [asc(line.orderIndex)],
          },
        },
      },
      characters: {
        orderBy: (character, { asc }) => [asc(character.name)],
      },
    },
  });

  if (row === undefined) {
    // Deliberately the same answer as "does not exist": a 403 would confirm
    // that a script id outside the caller's workspaces is real.
    throw new NotFoundError('Script', scriptId);
  }

  return {
    ...mapScriptRow(row),
    scenes: row.scenes.map(mapSceneRowWithLines),
    characters: row.characters.map(mapCharacterRow),
  };
}

/** A new script row. Its stage and run come from `ScriptProductionFlow` (or the seed). */
export type InsertScriptInput = Pick<
  NewScriptRow,
  | 'workspaceId'
  | 'userId'
  | 'title'
  | 'author'
  | 'description'
  | 'sourceFileName'
  | 'sourceFilePath'
  | 'pageCount'
  | 'stage'
  | 'stageEnteredAt'
  | 'runId'
>;

export async function insertScript(
  executor: Executor,
  input: InsertScriptInput,
): Promise<ScriptRow> {
  const [row] = await executor.insert(scripts).values(input).returning();

  if (row === undefined) {
    throw new Error('Insert into "scripts" returned no row');
  }

  return row;
}

/* -------------------------------------------------------------------------- */
/* Parse result import                                                        */
/* -------------------------------------------------------------------------- */

export interface SaveParseResultSummary {
  sceneCount: number;
  characterCount: number;
  lineCount: number;
}

/** Postgres rejects very large multi-row inserts; chunk the line bulk insert. */
const INSERT_CHUNK_SIZE = 500;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];

  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }

  return chunks;
}

/**
 * Replaces a script's scenes, characters and lines with a parse result.
 *
 * Runs on the caller's transaction, so the stage change and the lines land
 * together (see `ScriptProductionFlow.onExtractionCompleted`): a script is never
 * left half-parsed. The delete at the top makes it idempotent (lines go with
 * their scenes via `ON DELETE CASCADE`).
 *
 * A gender the editor set by hand and a voice they cast are carried over by
 * character name; every other gender comes from `genderByName`, the
 * classifier's fresh guess. Text they revised is not: the new extraction
 * replaces it, which is what the reparse warning says.
 */
export async function saveParseResult(
  tx: Executor,
  scriptId: string,
  parsed: ParsedScript,
  options: { genderByName?: ReadonlyMap<string, Gender> } = {},
): Promise<SaveParseResultSummary> {
  const previous = await tx
    .select({
      name: characters.name,
      gender: characters.gender,
      genderSource: characters.genderSource,
      voiceId: characters.voiceId,
    })
    .from(characters)
    .where(eq(characters.scriptId, scriptId));
  const manualGenderByName = new Map(
    previous.filter((row) => row.genderSource === 'manual').map((row) => [row.name, row.gender]),
  );
  const voiceByName = new Map(
    previous.flatMap((row) => (row.voiceId === null ? [] : [[row.name, row.voiceId] as const])),
  );

  await tx.delete(scenes).where(eq(scenes.scriptId, scriptId));
  await tx.delete(characters).where(eq(characters.scriptId, scriptId));

  const characterIdsByName = new Map<string, string>();

  if (parsed.characters.length > 0) {
    const characterValues: NewCharacterRow[] = parsed.characters.map((character) => {
      const manual = manualGenderByName.get(character.name);

      return {
        scriptId,
        name: character.name,
        description: character.description,
        aliases: character.aliases,
        gender: manual ?? options.genderByName?.get(character.name) ?? 'unknown',
        genderSource: manual === undefined ? 'auto' : 'manual',
        voiceId: voiceByName.get(character.name) ?? null,
      };
    });

    const insertedCharacters = await tx
      .insert(characters)
      .values(characterValues)
      .returning({ id: characters.id, name: characters.name });

    for (const inserted of insertedCharacters) {
      characterIdsByName.set(inserted.name, inserted.id);
    }
  }

  const sceneValues: NewSceneRow[] = parsed.scenes.map((scene, orderIndex) => ({
    scriptId,
    orderIndex,
    number: scene.number.slice(0, 64),
    title: scene.title.slice(0, 300),
    synopsis: null,
    pageStart: scene.pageStart,
    pageEnd: scene.pageEnd,
  }));

  let lineCount = 0;

  if (sceneValues.length > 0) {
    const insertedScenes = await tx
      .insert(scenes)
      .values(sceneValues)
      .returning({ id: scenes.id, orderIndex: scenes.orderIndex });

    const sceneIdsByOrder = new Map(insertedScenes.map((scene) => [scene.orderIndex, scene.id]));

    const lineValues: NewLineRow[] = [];

    for (const [sceneIndex, scene] of parsed.scenes.entries()) {
      const sceneId = sceneIdsByOrder.get(sceneIndex);
      if (sceneId === undefined) {
        continue;
      }

      for (const [orderIndex, line] of scene.lines.entries()) {
        lineValues.push({
          sceneId,
          characterId:
            line.characterName === null
              ? null
              : (characterIdsByName.get(line.characterName) ?? null),
          orderIndex,
          type: line.type,
          speakerLabel: line.speakerLabel,
          text: line.text,
        });
      }
    }

    for (const batch of chunk(lineValues, INSERT_CHUNK_SIZE)) {
      await tx.insert(lines).values(batch);
    }

    lineCount = lineValues.length;
  }

  return {
    sceneCount: sceneValues.length,
    characterCount: parsed.characters.length,
    lineCount,
  };
}

/** Sets a role's gender by hand; `manual` keeps it through every reparse. */
export async function setCharacterGender(
  db: Executor,
  scriptId: string,
  characterId: string,
  gender: Gender,
): Promise<Character> {
  const [row] = await db
    .update(characters)
    .set({ gender, genderSource: 'manual', updatedAt: new Date() })
    .where(and(eq(characters.id, characterId), eq(characters.scriptId, scriptId)))
    .returning();

  if (row === undefined) {
    throw new NotFoundError('Character', characterId);
  }

  return mapCharacterRow(row);
}

/** Casts a role with a voice (or clears it with `null`) and reports whether it changed. */
export async function setCharacterVoice(
  executor: Executor,
  scriptId: string,
  characterId: string,
  voiceId: string | null,
): Promise<{ character: Character; changed: boolean }> {
  const [current] = await executor
    .select({ voiceId: characters.voiceId })
    .from(characters)
    .where(and(eq(characters.id, characterId), eq(characters.scriptId, scriptId)))
    .for('update');

  if (current === undefined) {
    throw new NotFoundError('Character', characterId);
  }

  const [row] = await executor
    .update(characters)
    .set({ voiceId, updatedAt: new Date() })
    .where(eq(characters.id, characterId))
    .returning();

  if (row === undefined) {
    throw new NotFoundError('Character', characterId);
  }

  return { character: mapCharacterRow(row), changed: current.voiceId !== voiceId };
}

/**
 * Brings the role's lines in line with a newly cast voice.
 *
 * Another Azure voice means audio made with the old one must be generated
 * again (`up_to_date` → `stale`). A switch to an offline voice, or to none,
 * means no Azure audio is wanted for these lines any more, so they go back to
 * `none`; their characters stay counted in `synthesizedCharacters`.
 */
export async function resetCharacterAudio(
  executor: Executor,
  scriptId: string,
  characterId: string,
  voiceId: string | null,
): Promise<void> {
  const sceneIds = executor
    .select({ id: scenes.id })
    .from(scenes)
    .where(eq(scenes.scriptId, scriptId));

  const stillMetered = voiceId !== null && isMeteredVoice(voiceId);

  await executor
    .update(lines)
    .set({ audioState: stillMetered ? 'stale' : 'none', updatedAt: new Date() })
    .where(
      and(
        eq(lines.characterId, characterId),
        stillMetered ? eq(lines.audioState, 'up_to_date') : ne(lines.audioState, 'none'),
        inArray(lines.sceneId, sceneIds),
      ),
    );
}

/** What a synthesis run would generate: Azure-voiced lines whose audio is missing or stale. */
export async function countPendingSynthesis(
  executor: Executor,
  scriptId: string,
): Promise<{ lineCount: number; characterCount: number }> {
  const [row] = await executor
    .select({
      lineCount: count(),
      characterCount: sql<number>`coalesce(sum(char_length(${lines.text})), 0)::int`,
    })
    .from(lines)
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .innerJoin(characters, eq(lines.characterId, characters.id))
    .where(
      and(
        eq(scenes.scriptId, scriptId),
        eq(lines.type, 'dialogue'),
        ne(lines.audioState, 'up_to_date'),
        like(characters.voiceId, `${METERED_VOICE_PREFIX}%`),
      ),
    );

  return { lineCount: row?.lineCount ?? 0, characterCount: row?.characterCount ?? 0 };
}

/** One line the synthesis job has to render next. */
export interface PendingSynthesisLine {
  lineId: string;
  text: string;
  voiceId: string;
}

/**
 * The next Azure-voiced line (in reading order) whose audio is missing or
 * stale, or `null` when none is left, with how many remain including it.
 * Uses the same filter as `countPendingSynthesis`, so the job and the estimate
 * agree on what "pending" means.
 */
export async function nextPendingSynthesisLine(
  executor: Executor,
  scriptId: string,
): Promise<{ line: PendingSynthesisLine | null; remainingLines: number }> {
  const pending = and(
    eq(scenes.scriptId, scriptId),
    eq(lines.type, 'dialogue'),
    ne(lines.audioState, 'up_to_date'),
    like(characters.voiceId, `${METERED_VOICE_PREFIX}%`),
  );

  const [next] = await executor
    .select({ lineId: lines.id, text: lines.text, voiceId: characters.voiceId })
    .from(lines)
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .innerJoin(characters, eq(lines.characterId, characters.id))
    .where(pending)
    .orderBy(asc(scenes.orderIndex), asc(lines.orderIndex))
    .limit(1);

  if (next === undefined || next.voiceId === null) {
    return { line: null, remainingLines: 0 };
  }

  const [total] = await executor
    .select({ lineCount: count() })
    .from(lines)
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .innerJoin(characters, eq(lines.characterId, characters.id))
    .where(pending);

  return {
    line: { lineId: next.lineId, text: next.text, voiceId: next.voiceId },
    remainingLines: total?.lineCount ?? 1,
  };
}

/** The stored audio of one line of a script, or `null` when the line is not in it. */
export async function findLineAudio(
  executor: Executor,
  scriptId: string,
  lineId: string,
): Promise<{ audioKey: string | null; audioState: Line['audioState'] } | null> {
  const [row] = await executor
    .select({ audioKey: lines.audioKey, audioState: lines.audioState })
    .from(lines)
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .where(and(eq(lines.id, lineId), eq(scenes.scriptId, scriptId)))
    .limit(1);

  return row ?? null;
}

/**
 * Every key the TTS store must keep: the audio of lines that can still play it.
 * A `stale` or `none` line keeps its old key, which nothing serves; going back
 * to that text or voice synthesises it again once the file has been pruned.
 */
export async function listAudioKeys(executor: Executor): Promise<string[]> {
  const rows = await executor
    .select({ audioKey: lines.audioKey })
    .from(lines)
    .where(and(eq(lines.audioState, 'up_to_date'), isNotNull(lines.audioKey)));

  return rows.flatMap((row) => (row.audioKey === null ? [] : [row.audioKey]));
}

/** Azure characters billed so far for the script's audio, including audio since made stale. */
export async function sumSynthesizedCharacters(
  executor: Executor,
  scriptId: string,
): Promise<number> {
  const [row] = await executor
    .select({ total: sql<number>`coalesce(sum(${lines.synthesizedCharacters}), 0)::int` })
    .from(lines)
    .innerJoin(scenes, eq(lines.sceneId, scenes.id))
    .where(eq(scenes.scriptId, scriptId));

  return row?.total ?? 0;
}

/**
 * Saves the editor's text for a line.
 *
 * The extracted text is kept in `originalText` as long as the revision differs
 * from it, so the review screen can show what changed and the reparse warning
 * can count the lines that would lose a correction. Audio generated from the
 * old text becomes stale.
 */
export async function reviseLineText(
  executor: Executor,
  scriptId: string,
  lineId: string,
  text: string,
): Promise<Line> {
  const sceneIds = executor
    .select({ id: scenes.id })
    .from(scenes)
    .where(eq(scenes.scriptId, scriptId));

  const [current] = await executor
    .select()
    .from(lines)
    .where(and(eq(lines.id, lineId), inArray(lines.sceneId, sceneIds)))
    .for('update');

  if (current === undefined) {
    throw new NotFoundError('Line', lineId);
  }

  if (current.text === text) {
    return mapLineRow(current);
  }

  const extracted = current.originalText ?? current.text;

  const [row] = await executor
    .update(lines)
    .set({
      text,
      originalText: text === extracted ? null : extracted,
      audioState: current.audioState === 'up_to_date' ? 'stale' : current.audioState,
      updatedAt: new Date(),
    })
    .where(eq(lines.id, lineId))
    .returning();

  if (row === undefined) {
    throw new NotFoundError('Line', lineId);
  }

  return mapLineRow(row);
}

/** Lines whose text the editor revised. */
export async function countRevisedLines(executor: Executor, scriptId: string): Promise<number> {
  const sceneIds = executor
    .select({ id: scenes.id })
    .from(scenes)
    .where(eq(scenes.scriptId, scriptId));

  return executor.$count(
    lines,
    and(isNotNull(lines.originalText), inArray(lines.sceneId, sceneIds)),
  );
}

/*
 * TODO(scripts): updateScript (title/author metadata).
 */
