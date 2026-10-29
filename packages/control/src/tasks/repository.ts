/**
 * tasks-domain tables registered with the single-writer store (docs/21 §1.1).
 *
 * - `tasks`: acceptance record + current status/delivery/fact flags.
 * - `task_attempts`: one row per dispatch with a monotonic fencing token.
 *
 * The `(caller_scope, request_key)` unique constraint is the acceptance
 * idempotency gate: a retry with the same hash returns the original row, and a
 * different hash is rejected by the service before insert.
 *
 * @module @starhive/control/tasks/repository
 */
import type { Migration } from '../core/store/index.js'

export const TASKS_REPOSITORY = 'tasks'
export const TASKS_TABLE = 'tasks'
export const TASK_ATTEMPTS_TABLE = 'task_attempts'

export const TASKS_MIGRATIONS: readonly Migration[] = [
  {
    id: 'tasks/0001-tasks',
    up({ exec }) {
      exec(`
        CREATE TABLE ${TASKS_TABLE} (
          task_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('job', 'message')),
          runtime TEXT NOT NULL CHECK (runtime IN ('dsh', 'tty')),
          status TEXT NOT NULL
            CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'uncertain')),
          delivery TEXT NOT NULL
            CHECK (delivery IN ('pending', 'sent', 'acked')),
          cancel_requested INTEGER NOT NULL DEFAULT 0
            CHECK (cancel_requested IN (0, 1)),
          stalled INTEGER NOT NULL DEFAULT 0
            CHECK (stalled IN (0, 1)),
          attempt_id TEXT NOT NULL,
          attempt_token INTEGER NOT NULL CHECK (attempt_token > 0),
          caller_scope TEXT NOT NULL,
          request_key TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          root_interaction_id TEXT NOT NULL,
          reply_to_task_id TEXT,
          dispatch_target_json TEXT NOT NULL,
          principal_json TEXT NOT NULL,
          origin_json TEXT NOT NULL,
          peer_policy_json TEXT,
          snapshot_json TEXT NOT NULL,
          prompt TEXT NOT NULL,
          deadline TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (caller_scope, request_key)
        ) STRICT;

        CREATE INDEX tasks_status ON ${TASKS_TABLE} (status);
        CREATE INDEX tasks_attempt ON ${TASKS_TABLE} (attempt_id);
        CREATE INDEX tasks_stalled ON ${TASKS_TABLE} (status, stalled, deadline);

        CREATE TABLE ${TASK_ATTEMPTS_TABLE} (
          attempt_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES ${TASKS_TABLE} (task_id),
          token INTEGER NOT NULL CHECK (token > 0),
          state TEXT NOT NULL CHECK (state IN ('dispatched', 'started', 'finished')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (task_id, token)
        ) STRICT;

        CREATE INDEX task_attempts_task ON ${TASK_ATTEMPTS_TABLE} (task_id, token);
      `)
    },
  },
  {
    id: 'tasks/0002-dispatch-outbox-row',
    up({ exec }) {
      // Link the accepted Task to the transport outbox row carrying its
      // dispatch envelope, so delivery observations can be matched by row id.
      exec(`
        ALTER TABLE ${TASKS_TABLE} ADD COLUMN outbox_row_id INTEGER;
        CREATE INDEX tasks_outbox_row ON ${TASKS_TABLE} (outbox_row_id);
      `)
    },
  },
]

/**
 * Every statement the tasks domain may execute.
 *
 * `transition` carries the current status in its WHERE clause as an optimistic
 * guard: the service already checked `canApplyReceipt()`, and a mismatched row
 * means another writer won the race, so `changes` is authoritative.
 */
export const TASKS_STATEMENTS = {
  insert_task: `
    INSERT INTO ${TASKS_TABLE} (
      task_id, kind, runtime, status, delivery, cancel_requested, stalled,
      attempt_id, attempt_token, caller_scope, request_key, request_hash,
      root_interaction_id, reply_to_task_id, dispatch_target_json,
      principal_json, origin_json, peer_policy_json, snapshot_json, prompt,
      deadline, outbox_row_id, created_at, updated_at
    ) VALUES (
      ?, ?, ?, 'queued', 'pending', 0, 0,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?
    )
  `,
  insert_attempt: `
    INSERT INTO ${TASK_ATTEMPTS_TABLE} (
      attempt_id, task_id, token, state, created_at, updated_at
    ) VALUES (?, ?, ?, 'dispatched', ?, ?)
  `,
  find_by_request_key: `
    SELECT * FROM ${TASKS_TABLE} WHERE caller_scope = ? AND request_key = ?
  `,
  get_task: `SELECT * FROM ${TASKS_TABLE} WHERE task_id = ?`,
  find_by_outbox_row_id: `
    SELECT * FROM ${TASKS_TABLE} WHERE outbox_row_id = ?
  `,
  get_attempt: `SELECT * FROM ${TASK_ATTEMPTS_TABLE} WHERE attempt_id = ?`,
  list_attempts: `
    SELECT * FROM ${TASK_ATTEMPTS_TABLE} WHERE task_id = ? ORDER BY token
  `,
  next_token: `
    SELECT COALESCE(MAX(token), 0) AS max_token
    FROM ${TASK_ATTEMPTS_TABLE} WHERE task_id = ?
  `,
  list_tasks: `SELECT * FROM ${TASKS_TABLE} ORDER BY created_at DESC, task_id DESC`,
  transition: `
    UPDATE ${TASKS_TABLE}
    SET status = ?, delivery = 'acked', updated_at = ?
    WHERE task_id = ? AND status = ?
  `,
  set_cancel_requested: `
    UPDATE ${TASKS_TABLE}
    SET cancel_requested = 1, updated_at = ?
    WHERE task_id = ?
  `,
  /** Delivery evidence from transport: pending → sent (idempotent). */
  set_delivery_sent: `
    UPDATE ${TASKS_TABLE}
    SET delivery = 'sent', updated_at = ?
    WHERE task_id = ? AND delivery = 'pending'
  `,
  /**
   * Delivery evidence from transport: → acked (idempotent). `pending` is also
   * accepted so a missed `sent` observation cannot strand the row.
   */
  set_delivery_acked: `
    UPDATE ${TASKS_TABLE}
    SET delivery = 'acked', updated_at = ?
    WHERE task_id = ? AND delivery != 'acked'
  `,
  set_stalled: `
    UPDATE ${TASKS_TABLE}
    SET stalled = 1, updated_at = ?
    WHERE task_id = ? AND stalled = 0
  `,
  update_attempt_state: `
    UPDATE ${TASK_ATTEMPTS_TABLE}
    SET state = ?, updated_at = ?
    WHERE attempt_id = ?
  `,
  list_due_stalled: `
    SELECT task_id, attempt_id, deadline FROM ${TASKS_TABLE}
    WHERE status = 'queued'
      AND stalled = 0
      AND delivery = 'pending'
      AND deadline IS NOT NULL
      AND deadline <= ?
    ORDER BY created_at, task_id
  `,
} as const

export type TasksStatementName = keyof typeof TASKS_STATEMENTS
