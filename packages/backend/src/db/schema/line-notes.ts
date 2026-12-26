import { sql } from 'drizzle-orm';
import { check, index, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { lines } from './lines.js';
import { users } from './users.js';

/** An actor's private note on a line; at most one per actor and line. */
export const lineNotes = pgTable(
  'line_notes',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** A reparse replaces the lines, so it moves the notes over (see `line-note.service.ts`). */
    lineId: uuid('line_id')
      .notNull()
      .references(() => lines.id, { onDelete: 'cascade' }),
    intention: text('intention'),
    movement: text('movement'),
    emphasis: text('emphasis'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.lineId] }),
    // The primary key starts with the user; deleting a line needs its own way in.
    index('line_notes_line_id_idx').on(table.lineId),
    check(
      'line_notes_not_empty',
      sql`num_nonnulls(${table.intention}, ${table.movement}, ${table.emphasis}) > 0`,
    ),
  ],
);

export type LineNoteRow = typeof lineNotes.$inferSelect;
export type NewLineNoteRow = typeof lineNotes.$inferInsert;
