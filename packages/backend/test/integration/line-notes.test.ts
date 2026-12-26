import { lineNoteListResponseSchema, saveLineNoteResponseSchema } from '@osvald/shared';
import type { FastifyInstance } from 'fastify';
import { asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Database } from '../../src/db/client.js';
import { lineNotes } from '../../src/db/schema/line-notes.js';
import { lines } from '../../src/db/schema/lines.js';
import { scenes } from '../../src/db/schema/scenes.js';
import { scripts } from '../../src/db/schema/scripts.js';
import { parseScriptText } from '../../src/parsing/script-parser.js';
import {
  bearer,
  createTestApp,
  createTestUser,
  seedParsedScript,
  type TestApp,
  type TestUser,
} from '../helpers/app.js';
import { addMember, tryCreateTestDatabase } from '../helpers/database.js';

/** Personal notes on lines: private to their author, and kept through a reparse. */

const database = await tryCreateTestDatabase();

afterAll(async () => {
  await database?.close();
});

function db(): Database {
  if (database === null) {
    throw new Error('test database unavailable');
  }
  return database.db;
}

const EMPTY = { intention: null, movement: null, emphasis: null };
const NOTE = { intention: 'o ironizez', movement: 'spre fereastră', emphasis: '«tată»' };

describe.skipIf(database === null)('line notes', () => {
  let test: TestApp;
  let app: FastifyInstance;
  let editor: TestUser;
  let member: TestUser;
  let scriptId: string;
  let lineId: string;

  beforeEach(async () => {
    await database?.truncate();
    test = await createTestApp(db());
    app = test.app;
    editor = await createTestUser(app, db());
    member = await createTestUser(app, db());
    await addMember(db(), editor.workspaceId, member.id);
    const seeded = await seedParsedScript(db(), {
      workspaceId: editor.workspaceId,
      sourceFilePath: '/uploads/avarul.pdf',
    });
    scriptId = seeded.scriptId;
    lineId = seeded.dialogueLineId;
  });

  afterEach(async () => {
    await test.close();
  });

  function put(user: TestUser, payload: object, line = lineId, script = scriptId) {
    return app.inject({
      method: 'PUT',
      url: `/scripts/${script}/lines/${line}/note`,
      headers: bearer(user.token),
      payload,
    });
  }

  function get(user: TestUser) {
    return app.inject({
      method: 'GET',
      url: `/scripts/${scriptId}/notes`,
      headers: bearer(user.token),
    });
  }

  async function notesOf(user: TestUser) {
    const response = await get(user);
    expect(response.statusCode).toBe(200);
    return lineNoteListResponseSchema.parse(response.json()).items;
  }

  /** Reparses the script and completes the extraction with `play`. */
  async function reparseInto(play: string): Promise<void> {
    await app.scriptFlow.reparse({ userId: editor.id }, scriptId, 'in_review');
    const run = test.extraction.jobs.at(-1);
    if (run === undefined) {
      throw new Error('no extraction job was queued');
    }
    await app.scriptFlow.onExtractionCompleted(run, {
      parsed: parseScriptText(play),
      genderByName: new Map(),
    });
  }

  function currentLines() {
    return db()
      .select({ id: lines.id, text: lines.text })
      .from(lines)
      .innerJoin(scenes, eq(lines.sceneId, scenes.id))
      .where(eq(scenes.scriptId, scriptId))
      .orderBy(asc(lines.orderIndex));
  }

  it('requires a bearer token', async () => {
    const list = await app.inject({ method: 'GET', url: `/scripts/${scriptId}/notes` });
    const save = await app.inject({
      method: 'PUT',
      url: `/scripts/${scriptId}/lines/${lineId}/note`,
      payload: NOTE,
    });

    expect([list.statusCode, save.statusCode]).toEqual([401, 401]);
  });

  it('saves, replaces and deletes a note', async () => {
    const saved = await put(member, NOTE);
    expect(saved.statusCode).toBe(200);
    expect(saveLineNoteResponseSchema.parse(saved.json()).note).toMatchObject({ ...NOTE, lineId });

    await put(member, { ...EMPTY, intention: 'mă tem' });
    expect(await notesOf(member)).toMatchObject([{ ...EMPTY, intention: 'mă tem', lineId }]);

    const cleared = await put(member, EMPTY);
    expect(cleared.json()).toEqual({ note: null });
    expect(await db().$count(lineNotes)).toBe(0);

    // Clearing a note that is not there is not an error.
    expect((await put(member, EMPTY)).statusCode).toBe(200);
  });

  it('keeps each actor’s notes to themselves, even from the editor', async () => {
    await put(member, NOTE);
    expect(await notesOf(editor)).toEqual([]);

    await put(editor, { ...EMPTY, movement: 'rămân pe loc' });
    await put(editor, EMPTY);
    expect(await notesOf(member)).toMatchObject([NOTE]);
  });

  it('answers 404 outside the workspace and for a line of another script', async () => {
    const stranger = await createTestUser(app, db());
    const other = await seedParsedScript(db(), { workspaceId: editor.workspaceId });

    expect((await get(stranger)).statusCode).toBe(404);
    expect((await put(stranger, NOTE)).statusCode).toBe(404);
    expect((await put(member, NOTE, other.dialogueLineId)).statusCode).toBe(404);
    expect(await db().$count(lineNotes)).toBe(0);
  });

  it('refuses a note that is too long or incomplete', async () => {
    expect((await put(member, { ...NOTE, intention: 'a'.repeat(501) })).statusCode).toBe(400);
    expect((await put(member, { intention: 'x' })).statusCode).toBe(400);
  });

  it('takes notes while the script is being extracted again', async () => {
    await db().update(scripts).set({ stage: 'extracting' }).where(eq(scripts.id, scriptId));

    expect((await put(member, NOTE)).statusCode).toBe(200);
  });

  it('counts everyone’s notes in the loss summary', async () => {
    await put(member, NOTE);
    await put(editor, NOTE);

    const summary = await app.scriptFlow.previewReparse({ userId: editor.id }, scriptId);
    expect(summary.noteCount).toBe(2);
  });

  it('moves notes to identical lines on a reparse, even after a correction', async () => {
    const actor = { userId: editor.id };
    await put(member, NOTE);
    await put(editor, { ...EMPTY, movement: 'mă ridic' });
    await app.scriptFlow.reviseLine(actor, scriptId, lineId, 'Corectat.', 'in_review');

    await reparseInto('ACTUL 1\nSCENA 1\n\nÉLISE: Replică nouă.\nHARPAGON: Nimic, tată.\n');

    const target = (await currentLines()).find((line) => line.text === 'Nimic, tată.');
    expect(target).toBeDefined();
    expect(target?.id).not.toBe(lineId);
    expect(await notesOf(member)).toMatchObject([{ ...NOTE, lineId: target?.id }]);
    expect(await notesOf(editor)).toMatchObject([{ movement: 'mă ridic', lineId: target?.id }]);
  });

  it('drops the notes of lines that came out different', async () => {
    await put(member, NOTE);

    await reparseInto('ACTUL 1\nSCENA 1\n\nHARPAGON: Cu totul altceva.\n');

    expect(await currentLines()).not.toHaveLength(0);
    expect(await notesOf(member)).toEqual([]);
  });

  it('refuses a note whose line a reparse replaced while it waited', async () => {
    let pending: ReturnType<typeof put> | undefined;

    await db().transaction(async (tx) => {
      await tx.select().from(scripts).where(eq(scripts.id, scriptId)).for('update');
      pending = put(member, NOTE);
      // `inject` starts only once something waits on it.
      const settled = pending.then(() => 'answered');
      const outcome = await Promise.race([
        settled,
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 300)),
      ]);
      expect(outcome).toBe('waiting');
      await tx.delete(scenes).where(eq(scenes.scriptId, scriptId));
    });

    expect((await pending)?.statusCode).toBe(404);
  });
});
