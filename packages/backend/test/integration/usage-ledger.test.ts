import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { createPostgresUsageLedger } from '../../src/adapters/postgres-usage-ledger.js';
import type { Database } from '../../src/db/client.js';
import type { UsageLedger } from '../../src/ports/usage-ledger.js';
import { tryCreateTestDatabase } from '../helpers/database.js';
import { createFakeClock } from '../helpers/fakes.js';

/** The ledger's guarantees are SQL's, so these run on the real schema. */

const database = await tryCreateTestDatabase();

afterAll(async () => {
  await database?.close();
});

beforeEach(async () => {
  await database?.truncate();
});

function db(): Database {
  if (database === null) {
    throw new Error('test database unavailable');
  }
  return database.db;
}

const BUDGET = 100;

function setup(budget = BUDGET): {
  ledger: UsageLedger;
  clock: ReturnType<typeof createFakeClock>;
} {
  const clock = createFakeClock(new Date('2026-11-17T10:00:00.000Z'));
  return { ledger: createPostgresUsageLedger({ db: db(), clock, monthlyBudget: budget }), clock };
}

describe.skipIf(database === null)('UsageLedger', () => {
  it('grants reservations up to the budget and refuses the one that does not fit', async () => {
    const { ledger } = setup();

    expect((await ledger.reserve('global', 60)).granted).toBe(true);
    expect(await ledger.reserve('global', 41)).toEqual({ granted: false, remaining: 40 });
    expect((await ledger.reserve('global', 40)).granted).toBe(true);
    expect((await ledger.status('global')).remaining).toBe(0);
  });

  it('refuses a first reservation that is above the whole budget', async () => {
    const { ledger } = setup();

    expect(await ledger.reserve('global', BUDGET + 1)).toEqual({
      granted: false,
      remaining: BUDGET,
    });
    expect((await ledger.status('global')).used).toBe(0);
  });

  it('never passes the budget when reservations run at the same time', async () => {
    const { ledger } = setup();

    const outcomes = await Promise.all(
      Array.from({ length: 30 }, () => ledger.reserve('global', 7)),
    );
    const granted = outcomes.filter((outcome) => outcome.granted).length;

    expect(granted).toBe(14); // 14 × 7 = 98 ≤ 100 < 105
    expect((await ledger.status('global')).used).toBe(98);
  });

  it('gives the characters back on release, so a failed call costs nothing', async () => {
    const { ledger } = setup();
    const outcome = await ledger.reserve('global', 80);
    if (!outcome.granted) {
      throw new Error('expected a reservation');
    }

    await ledger.release(outcome.reservation);

    expect((await ledger.status('global')).used).toBe(0);
    expect((await ledger.reserve('global', 100)).granted).toBe(true);
  });

  it('settles to what the provider billed, even a little above the reservation', async () => {
    const { ledger } = setup();
    const outcome = await ledger.reserve('global', 25);
    if (!outcome.granted) {
      throw new Error('expected a reservation');
    }

    await ledger.settle(outcome.reservation, 29);

    expect((await ledger.status('global')).used).toBe(29);
  });

  it('keeps accounts apart', async () => {
    const { ledger } = setup();

    await ledger.reserve('global', 100);

    expect((await ledger.reserve('workspace-key', 100)).granted).toBe(true);
  });

  it('starts a fresh month at midnight UTC', async () => {
    const { ledger, clock } = setup();
    await ledger.reserve('global', 100);

    clock.advance(Date.parse('2026-12-01T00:00:00.000Z') - clock.now().getTime());

    expect(await ledger.status('global')).toMatchObject({
      period: '2026-12',
      used: 0,
      remaining: 100,
    });
    expect((await ledger.reserve('global', 100)).granted).toBe(true);
  });

  it('releases into the month the reservation was made in, not the current one', async () => {
    const { ledger, clock } = setup();
    const outcome = await ledger.reserve('global', 60);
    if (!outcome.granted) {
      throw new Error('expected a reservation');
    }
    clock.advance(Date.parse('2026-12-01T00:00:00.000Z') - clock.now().getTime());
    await ledger.reserve('global', 10);

    await ledger.release(outcome.reservation);

    expect((await ledger.status('global')).used).toBe(10);
  });
});
