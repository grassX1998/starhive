/**
 * todo-domain table (docs/21 §1.1, §3).
 *
 * M1 only persists proposals; the decision state machine lands in M2.
 * `dedup_key` is the idempotency gate: a repeated proposal returns the original
 * row instead of creating a second todo.
 *
 * @module @starhive/control/todo/repository
 */
import type { Migration } from '../core/store/index.js'

export const TODO_REPOSITORY = 'todo'
export const TODO_TABLE = 'todo'

export const TODO_MIGRATIONS: readonly Migration[] = [
  {
    id: 'todo/0001-proposals',
    up({ exec }) {
      exec(`
        CREATE TABLE ${TODO_TABLE} (
          id TEXT PRIMARY KEY,
          subject TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          dedup_key TEXT NOT NULL UNIQUE,
          proposed_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX todo_proposed_at ON ${TODO_TABLE} (proposed_at);
      `)
    },
  },
]

export const TODO_STATEMENTS = {
  insert_todo: `
    INSERT INTO ${TODO_TABLE}
      (id, subject, title, body, dedup_key, proposed_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `,
  get_by_dedup_key: `SELECT * FROM ${TODO_TABLE} WHERE dedup_key = ?`,
  get_todo: `SELECT * FROM ${TODO_TABLE} WHERE id = ?`,
  list_todos: `SELECT * FROM ${TODO_TABLE} ORDER BY proposed_at DESC, id DESC`,
} as const

export type TodoStatementName = keyof typeof TODO_STATEMENTS
