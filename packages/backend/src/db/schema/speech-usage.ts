import { check, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/** Characters billed by the speech provider, per account and UTC month. */
export const speechUsage = pgTable(
  'speech_usage',
  {
    accountId: text('account_id').notNull(),
    /** `YYYY-MM`, UTC. */
    period: text('period').notNull(),
    usedCharacters: integer('used_characters').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.period] }),
    check('speech_usage_used_characters_nonnegative', sql`${table.usedCharacters} >= 0`),
  ],
);
