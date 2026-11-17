import { sql } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import { speechUsage } from '../db/schema/speech-usage.js';
import type { Clock } from '../ports/clock.js';
import type {
  BudgetStatus,
  Reservation,
  ReserveOutcome,
  UsageLedger,
} from '../ports/usage-ledger.js';

export interface PostgresUsageLedgerOptions {
  db: Database;
  clock: Clock;
  /** Characters an account may use per month. */
  monthlyBudget: number;
}

/** `YYYY-MM` of the UTC month `date` falls in. */
export function usagePeriod(date: Date): string {
  return date.toISOString().slice(0, 7);
}

export function createPostgresUsageLedger(options: PostgresUsageLedgerOptions): UsageLedger {
  const { db, clock, monthlyBudget } = options;

  async function usedIn(accountId: string, period: string): Promise<number> {
    const rows = await db
      .select({ used: speechUsage.usedCharacters })
      .from(speechUsage)
      .where(sql`${speechUsage.accountId} = ${accountId} and ${speechUsage.period} = ${period}`);
    return rows[0]?.used ?? 0;
  }

  return {
    async reserve(accountId, characters): Promise<ReserveOutcome> {
      const period = usagePeriod(clock.now());

      // One statement, so two concurrent reservations serialise on the row.
      // The SELECT guards the insert path (a first reservation above the
      // budget), the WHERE of the upsert guards the update path.
      const granted = await db.execute<{ used: number }>(sql`
        insert into speech_usage (account_id, period, used_characters)
        select ${accountId}, ${period}, ${characters}::int
        where ${characters}::int <= ${monthlyBudget}::int
        on conflict (account_id, period) do update
          set used_characters = speech_usage.used_characters + ${characters}::int,
              updated_at = now()
          where speech_usage.used_characters + ${characters}::int <= ${monthlyBudget}::int
        returning used_characters as used
      `);

      if (granted.length === 0) {
        const used = await usedIn(accountId, period);
        return { granted: false, remaining: Math.max(monthlyBudget - used, 0) };
      }

      return { granted: true, reservation: { accountId, period, characters } };
    },

    async release(reservation): Promise<void> {
      await adjust(reservation, -reservation.characters);
    },

    async settle(reservation, billedCharacters): Promise<void> {
      await adjust(reservation, billedCharacters - reservation.characters);
    },

    async status(accountId): Promise<BudgetStatus> {
      const period = usagePeriod(clock.now());
      const used = await usedIn(accountId, period);
      return { period, budget: monthlyBudget, used, remaining: Math.max(monthlyBudget - used, 0) };
    },
  };

  /** Moves the counter of the reservation's own month, never the current one. */
  async function adjust(reservation: Reservation, delta: number): Promise<void> {
    if (delta === 0) {
      return;
    }

    await db.execute(sql`
      update speech_usage
      set used_characters = greatest(used_characters + ${delta}::int, 0), updated_at = now()
      where account_id = ${reservation.accountId} and period = ${reservation.period}
    `);
  }
}
