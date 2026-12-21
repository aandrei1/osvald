import { apiErrorSchema } from '@osvald/shared';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import type { Database } from '../../src/db/client.js';
import { bearer, createTestApp, createTestUser, type TestApp } from '../helpers/app.js';
import { tryCreateTestDatabase } from '../helpers/database.js';

/** The two routes worth abusing: password guessing and CPU-bound speech. */
const database = await tryCreateTestDatabase();

afterAll(async () => {
  await database?.close();
});

beforeEach(async () => {
  await database?.truncate();
});

function db(): Database {
  if (database === null) {
    throw new Error('integration database is not available');
  }
  return database.db;
}

const ORIGIN = 'http://localhost:5173';

function login(test: TestApp) {
  return test.app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { origin: ORIGIN },
    payload: { email: 'nobody@example.com', password: 'wrong-password' },
  });
}

/** A metered voice is refused before the speech service is called, and still counts. */
function speak(test: TestApp, token: string) {
  return test.app.inject({
    method: 'POST',
    url: '/tts/speak',
    headers: bearer(token),
    payload: { text: 'Nimic.', voiceId: 'azure:ro-RO-AlinaNeural' },
  });
}

describe.skipIf(database === null)('rate limits', () => {
  it('stops the eleventh sign-in attempt in a minute, readably for the browser', async () => {
    const test = await createTestApp(db());

    try {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        expect((await login(test)).statusCode).toBe(401);
      }

      const refused = await login(test);

      expect(refused.statusCode).toBe(429);
      expect(apiErrorSchema.parse(refused.json()).message).toContain('retry in');
      // Without the CORS header the app would see a network failure instead.
      expect(refused.headers['access-control-allow-origin']).toBe(ORIGIN);
    } finally {
      await test.close();
    }
  });

  it('limits speech per user, not per address', async () => {
    const test = await createTestApp(db());

    try {
      const busy = await createTestUser(test.app, db());
      const other = await createTestUser(test.app, db());

      for (let request = 0; request < 120; request += 1) {
        expect((await speak(test, busy.token)).statusCode).toBe(400);
      }

      expect((await speak(test, busy.token)).statusCode).toBe(429);
      expect((await speak(test, other.token)).statusCode).toBe(400);
    } finally {
      await test.close();
    }
  });
});
