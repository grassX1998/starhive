/**
 * flow-domain tables (docs/21 §1.1, §3, §3.11).
 *
 * - `flow_definitions`: immutable `(id, version)` revisions. Updating a
 *   definition inserts a new revision; an existing `(id, version)` is never
 *   mutated, which is what makes "Run 保存配置快照" meaningful.
 * - `flow_runs`: frozen snapshot JSON + hash + lifecycle status.
 * - `flow_step_attempts`: one row per step index (M3 has no retries), carrying
 *   the Task/Todo correlation ids used by the terminal/decision callbacks.
 * - `flow_triggers`: one active persisted trigger per definition id; the row
 *   survives restarts so catch-up can compare `last_fired_at` with the clock.
 *
 * @module @starhive/control/flow/repository
 */
import type { Migration } from '../core/store/index.js'

export const FLOW_REPOSITORY = 'flow'
export const FLOW_DEFINITIONS_TABLE = 'flow_definitions'
export const FLOW_RUNS_TABLE = 'flow_runs'
export const FLOW_STEP_ATTEMPTS_TABLE = 'flow_step_attempts'
export const FLOW_TRIGGERS_TABLE = 'flow_triggers'

export const FLOW_MIGRATIONS: readonly Migration[] = [
  {
    id: 'flow/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE ${FLOW_DEFINITIONS_TABLE} (
          id TEXT NOT NULL,
          version TEXT NOT NULL,
          name TEXT NOT NULL,
          kind TEXT NOT NULL
            CHECK (kind IN ('automation', 'review', 'memory_maint')),
          step_defs_json TEXT NOT NULL,
          trigger_json TEXT,
          scenario_ids_json TEXT NOT NULL,
          config_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (id, version)
        ) STRICT;

        CREATE INDEX flow_definitions_id ON ${FLOW_DEFINITIONS_TABLE} (id, created_at);

        CREATE TABLE ${FLOW_RUNS_TABLE} (
          id TEXT PRIMARY KEY,
          definition_id TEXT NOT NULL,
          definition_version TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          snapshot_hash TEXT NOT NULL,
          status TEXT NOT NULL
            CHECK (status IN ('pending', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled')),
          inputs_json TEXT NOT NULL,
          trigger_id TEXT,
          error TEXT,
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT
        ) STRICT;

        CREATE INDEX flow_runs_definition ON ${FLOW_RUNS_TABLE} (definition_id);
        CREATE INDEX flow_runs_status ON ${FLOW_RUNS_TABLE} (status);

        CREATE TABLE ${FLOW_STEP_ATTEMPTS_TABLE} (
          flow_run_id TEXT NOT NULL REFERENCES ${FLOW_RUNS_TABLE} (id) ON DELETE CASCADE,
          step_index INTEGER NOT NULL CHECK (step_index >= 0),
          status TEXT NOT NULL
            CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'skipped', 'uncertain')),
          task_id TEXT,
          todo_id TEXT,
          error TEXT,
          started_at TEXT,
          finished_at TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (flow_run_id, step_index)
        ) STRICT;

        CREATE INDEX flow_step_attempts_task ON ${FLOW_STEP_ATTEMPTS_TABLE} (task_id);
        CREATE INDEX flow_step_attempts_todo ON ${FLOW_STEP_ATTEMPTS_TABLE} (todo_id);

        CREATE TABLE ${FLOW_TRIGGERS_TABLE} (
          id TEXT PRIMARY KEY,
          definition_id TEXT NOT NULL UNIQUE,
          definition_version TEXT NOT NULL,
          trigger_json TEXT NOT NULL,
          last_fired_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `)
    },
  },
]

export const FLOW_STATEMENTS = {
  // definitions
  get_definition: `
    SELECT * FROM ${FLOW_DEFINITIONS_TABLE} WHERE id = ? AND version = ?
  `,
  latest_definition: `
    SELECT * FROM ${FLOW_DEFINITIONS_TABLE}
    WHERE id = ?
    ORDER BY rowid DESC
    LIMIT 1
  `,
  list_definitions: `SELECT * FROM ${FLOW_DEFINITIONS_TABLE} ORDER BY rowid`,
  list_definition_versions: `
    SELECT * FROM ${FLOW_DEFINITIONS_TABLE} WHERE id = ? ORDER BY rowid
  `,
  insert_definition: `
    INSERT INTO ${FLOW_DEFINITIONS_TABLE} (
      id, version, name, kind, step_defs_json, trigger_json,
      scenario_ids_json, config_hash, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  delete_definition_version: `
    DELETE FROM ${FLOW_DEFINITIONS_TABLE} WHERE id = ? AND version = ?
  `,
  delete_definition_all: `DELETE FROM ${FLOW_DEFINITIONS_TABLE} WHERE id = ?`,

  // runs
  insert_run: `
    INSERT INTO ${FLOW_RUNS_TABLE} (
      id, definition_id, definition_version, snapshot_json, snapshot_hash,
      status, inputs_json, trigger_id, error, started_at, updated_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)
  `,
  get_run: `SELECT * FROM ${FLOW_RUNS_TABLE} WHERE id = ?`,
  list_runs: `SELECT * FROM ${FLOW_RUNS_TABLE} ORDER BY started_at DESC, id DESC`,
  set_run_status: `
    UPDATE ${FLOW_RUNS_TABLE}
    SET status = ?, error = ?, updated_at = ?, finished_at = ?
    WHERE id = ?
  `,

  // step attempts
  insert_attempt: `
    INSERT INTO ${FLOW_STEP_ATTEMPTS_TABLE} (
      flow_run_id, step_index, status, task_id, todo_id, error,
      started_at, finished_at, updated_at
    ) VALUES (?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, ?)
  `,
  list_attempts: `
    SELECT * FROM ${FLOW_STEP_ATTEMPTS_TABLE}
    WHERE flow_run_id = ?
    ORDER BY step_index
  `,
  get_attempt: `
    SELECT * FROM ${FLOW_STEP_ATTEMPTS_TABLE}
    WHERE flow_run_id = ? AND step_index = ?
  `,
  find_attempt_by_task: `
    SELECT * FROM ${FLOW_STEP_ATTEMPTS_TABLE} WHERE task_id = ?
  `,
  find_attempt_by_todo: `
    SELECT * FROM ${FLOW_STEP_ATTEMPTS_TABLE} WHERE todo_id = ?
  `,
  set_attempt_running: `
    UPDATE ${FLOW_STEP_ATTEMPTS_TABLE}
    SET status = 'running', task_id = ?, todo_id = ?, started_at = ?, updated_at = ?
    WHERE flow_run_id = ? AND step_index = ?
  `,
  /** Finish from running/pending/uncertain (uncertain → human resolution). */
  finish_attempt: `
    UPDATE ${FLOW_STEP_ATTEMPTS_TABLE}
    SET status = ?, error = ?, finished_at = ?, updated_at = ?
    WHERE flow_run_id = ? AND step_index = ?
      AND status IN ('pending', 'running', 'uncertain')
  `,
  mark_attempt_uncertain: `
    UPDATE ${FLOW_STEP_ATTEMPTS_TABLE}
    SET status = 'uncertain', error = ?, updated_at = ?
    WHERE flow_run_id = ? AND step_index = ?
      AND status IN ('pending', 'running', 'uncertain')
  `,
  skip_pending_after: `
    UPDATE ${FLOW_STEP_ATTEMPTS_TABLE}
    SET status = 'skipped', updated_at = ?, finished_at = ?
    WHERE flow_run_id = ? AND step_index > ? AND status = 'pending'
  `,

  // triggers
  insert_trigger: `
    INSERT INTO ${FLOW_TRIGGERS_TABLE} (
      id, definition_id, definition_version, trigger_json,
      last_fired_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, ?, ?)
  `,
  /** Republishing keeps the trigger id and last-fired baseline. */
  upsert_trigger: `
    INSERT INTO ${FLOW_TRIGGERS_TABLE} (
      id, definition_id, definition_version, trigger_json,
      last_fired_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, ?, ?)
    ON CONFLICT(definition_id) DO UPDATE SET
      definition_version = excluded.definition_version,
      trigger_json = excluded.trigger_json,
      updated_at = excluded.updated_at
  `,
  get_trigger: `SELECT * FROM ${FLOW_TRIGGERS_TABLE} WHERE id = ?`,
  list_triggers: `SELECT * FROM ${FLOW_TRIGGERS_TABLE} ORDER BY created_at, id`,
  delete_trigger_by_definition: `
    DELETE FROM ${FLOW_TRIGGERS_TABLE} WHERE definition_id = ?
  `,
  set_trigger_fired: `
    UPDATE ${FLOW_TRIGGERS_TABLE}
    SET last_fired_at = ?, updated_at = ?
    WHERE id = ?
  `,
} as const

export type FlowStatementName = keyof typeof FLOW_STATEMENTS
