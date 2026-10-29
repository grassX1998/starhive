/**
 * review-domain tables (docs/21 §1.1, §3, §4.6).
 *
 * Two tables keep the review domain thin over flow/todo:
 * - `review_configs`: the extra `kind=review` configuration keyed by the flow
 *   definition id. Republishing a revision updates the row, never creates a
 *   second review identity;
 * - `review_results`: one parsed `reviewResultSchema` per (FlowRun, target).
 *   `dedup_key = review:<target>:<window>` is UNIQUE, which is the mechanical
 *   guarantee behind 需求#7/INV-4 periodic dedupe: rerunning the same window
 *   returns the existing result instead of creating a second Todo.
 *
 * @module @starhive/control/review/repository
 */
import type { Migration } from '../core/store/index.js'

export const REVIEW_REPOSITORY = 'review'
export const REVIEW_CONFIGS_TABLE = 'review_configs'
export const REVIEW_RESULTS_TABLE = 'review_results'

export const REVIEW_MIGRATIONS: readonly Migration[] = [
  {
    id: 'review/0001-configs-results',
    up({ exec }) {
      exec(`
        CREATE TABLE ${REVIEW_CONFIGS_TABLE} (
          definition_id TEXT PRIMARY KEY,
          definition_version TEXT NOT NULL,
          name TEXT NOT NULL,
          targets_json TEXT NOT NULL,
          expert_agent_def_id TEXT NOT NULL,
          expert_device_id TEXT NOT NULL,
          evidence_sources_json TEXT NOT NULL,
          schedule_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE ${REVIEW_RESULTS_TABLE} (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          flow_run_id TEXT NOT NULL,
          definition_id TEXT NOT NULL,
          definition_version TEXT NOT NULL,
          target_key TEXT NOT NULL,
          window_key TEXT NOT NULL,
          dedup_key TEXT NOT NULL UNIQUE,
          evidence_sufficient INTEGER NOT NULL CHECK (evidence_sufficient IN (0, 1)),
          conclusion TEXT NOT NULL CHECK (conclusion IN ('可评估', '不可评估')),
          result_json TEXT NOT NULL,
          todo_id TEXT,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX review_results_definition
          ON ${REVIEW_RESULTS_TABLE} (definition_id, created_at);
        CREATE INDEX review_results_run
          ON ${REVIEW_RESULTS_TABLE} (flow_run_id);
      `)
    },
  },
]

export const REVIEW_STATEMENTS = {
  upsert_config: `
    INSERT INTO ${REVIEW_CONFIGS_TABLE}
      (definition_id, definition_version, name, targets_json, expert_agent_def_id,
       expert_device_id, evidence_sources_json, schedule_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (definition_id) DO UPDATE SET
      definition_version = excluded.definition_version,
      name = excluded.name,
      targets_json = excluded.targets_json,
      expert_agent_def_id = excluded.expert_agent_def_id,
      expert_device_id = excluded.expert_device_id,
      evidence_sources_json = excluded.evidence_sources_json,
      schedule_json = excluded.schedule_json,
      updated_at = excluded.updated_at
  `,
  get_config: `SELECT * FROM ${REVIEW_CONFIGS_TABLE} WHERE definition_id = ?`,
  list_configs: `SELECT * FROM ${REVIEW_CONFIGS_TABLE} ORDER BY created_at DESC, definition_id`,
  insert_result: `
    INSERT INTO ${REVIEW_RESULTS_TABLE}
      (flow_run_id, definition_id, definition_version, target_key, window_key,
       dedup_key, evidence_sufficient, conclusion, result_json, todo_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  get_result_by_dedup: `SELECT * FROM ${REVIEW_RESULTS_TABLE} WHERE dedup_key = ?`,
  list_results_by_run: `
    SELECT * FROM ${REVIEW_RESULTS_TABLE} WHERE flow_run_id = ? ORDER BY id
  `,
  list_results: `SELECT * FROM ${REVIEW_RESULTS_TABLE} ORDER BY created_at DESC, id DESC`,
} as const

export type ReviewStatementName = keyof typeof REVIEW_STATEMENTS
