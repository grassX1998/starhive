/**
 * todo-domain table (docs/21 §1.1, §3).
 *
 * M1 persisted proposals; M2 adds the decision state machine columns. The
 * upgrade is a second migration so existing M1 databases keep their rows
 * (`status`/`subject_kind` default to `proposed`/`system`).
 *
 * `dedup_key` is the idempotency gate: a repeated proposal returns the original
 * row instead of creating a second todo. `dispatched_task_ids_json` is the only
 * Todo→Task link; there is no reverse field on Task (INV-2).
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
  {
    id: 'todo/0002-decisions',
    up({ exec }) {
      exec(`
        ALTER TABLE ${TODO_TABLE} ADD COLUMN status TEXT NOT NULL DEFAULT 'proposed'
          CHECK (status IN ('proposed', 'accepted', 'rejected', 'deferred', 'dismissed'));
        ALTER TABLE ${TODO_TABLE} ADD COLUMN subject_kind TEXT NOT NULL DEFAULT 'system'
          CHECK (subject_kind IN ('device', 'agent', 'scenario', 'project', 'roadmap', 'review', 'system'));
        ALTER TABLE ${TODO_TABLE} ADD COLUMN subject_id TEXT;
        ALTER TABLE ${TODO_TABLE} ADD COLUMN decided_at TEXT;
        ALTER TABLE ${TODO_TABLE} ADD COLUMN decided_by TEXT;
        ALTER TABLE ${TODO_TABLE} ADD COLUMN prompt_supplement TEXT;
        ALTER TABLE ${TODO_TABLE} ADD COLUMN dispatched_task_ids_json TEXT NOT NULL DEFAULT '[]';

        CREATE INDEX todo_status ON ${TODO_TABLE} (status);
        CREATE INDEX todo_subject_kind ON ${TODO_TABLE} (subject_kind);
      `)
    },
  },
  {
    id: 'todo/0003-roadmap',
    up({ exec }) {
      exec(`
        ALTER TABLE ${TODO_TABLE} ADD COLUMN scenario_id TEXT;
        ALTER TABLE ${TODO_TABLE} ADD COLUMN flow_ref TEXT;
        ALTER TABLE ${TODO_TABLE} ADD COLUMN delivered INTEGER NOT NULL DEFAULT 0
          CHECK (delivered IN (0, 1));

        CREATE INDEX todo_scenario_id ON ${TODO_TABLE} (scenario_id);
        CREATE INDEX todo_flow_ref ON ${TODO_TABLE} (flow_ref);
      `)
    },
  },
]

export const TODO_STATEMENTS = {
  insert_todo: `
    INSERT INTO ${TODO_TABLE}
      (id, subject, subject_kind, subject_id, title, body, dedup_key, proposed_at,
       status, decided_at, decided_by, prompt_supplement, dispatched_task_ids_json,
       scenario_id, flow_ref, delivered, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  get_by_dedup_key: `SELECT * FROM ${TODO_TABLE} WHERE dedup_key = ?`,
  get_todo: `SELECT * FROM ${TODO_TABLE} WHERE id = ?`,
  list_todos: `SELECT * FROM ${TODO_TABLE} ORDER BY proposed_at DESC, id DESC`,
  decide_todo: `
    UPDATE ${TODO_TABLE}
    SET status = ?, decided_at = ?, decided_by = ?, prompt_supplement = ?
    WHERE id = ? AND status = ?
  `,
  set_dispatched_tasks: `
    UPDATE ${TODO_TABLE}
    SET dispatched_task_ids_json = ?
    WHERE id = ?
  `,
} as const

export type TodoStatementName = keyof typeof TODO_STATEMENTS
