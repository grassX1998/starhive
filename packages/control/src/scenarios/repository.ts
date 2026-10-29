/**
 * scenarios-domain tables (docs/21 §1.1, §3).
 *
 * - `scenarios`: name/description, resource reference list and the optional
 *   many-to-many Flow link (INV-1). `projectIds` is deliberately **not** stored
 *   here; it is derived from `projects.scenario_id` so the two sides cannot
 *   drift.
 * - `projects`: thin review targets bound to one scenario.
 * - `scenario_resources`: M1 thin resource registration (`res_` id + optional
 *   description + device attribution placeholder).
 *
 * @module @starhive/control/scenarios/repository
 */
import type { Migration } from '../core/store/index.js'

export const SCENARIOS_REPOSITORY = 'scenarios'

export const SCENARIOS_TABLE = 'scenarios'
export const PROJECTS_TABLE = 'projects'
export const SCENARIO_RESOURCES_TABLE = 'scenario_resources'

export const SCENARIOS_MIGRATIONS: readonly Migration[] = [
  {
    id: 'scenarios/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE ${SCENARIOS_TABLE} (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT,
          resource_refs_json TEXT NOT NULL,
          flow_ids_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX scenarios_name ON ${SCENARIOS_TABLE} (name);

        CREATE TABLE ${PROJECTS_TABLE} (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          repo_path TEXT,
          scenario_id TEXT NOT NULL REFERENCES ${SCENARIOS_TABLE} (id) ON DELETE RESTRICT,
          last_reviewed_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX projects_scenario ON ${PROJECTS_TABLE} (scenario_id);

        CREATE TABLE ${SCENARIO_RESOURCES_TABLE} (
          id TEXT PRIMARY KEY,
          description TEXT,
          device_id TEXT,
          created_at TEXT NOT NULL
        ) STRICT;
      `)
    },
  },
]

export const SCENARIOS_STATEMENTS = {
  // scenarios
  get_scenario: `SELECT * FROM ${SCENARIOS_TABLE} WHERE id = ?`,
  list_scenarios: `SELECT * FROM ${SCENARIOS_TABLE} ORDER BY rowid`,
  upsert_scenario: `
    INSERT INTO ${SCENARIOS_TABLE} (
      id, name, description, resource_refs_json, flow_ids_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      resource_refs_json = excluded.resource_refs_json,
      flow_ids_json = excluded.flow_ids_json,
      updated_at = excluded.updated_at
  `,
  delete_scenario: `DELETE FROM ${SCENARIOS_TABLE} WHERE id = ?`,
  // projects
  get_project: `SELECT * FROM ${PROJECTS_TABLE} WHERE id = ?`,
  list_projects: `SELECT * FROM ${PROJECTS_TABLE} ORDER BY rowid`,
  list_projects_by_scenario: `
    SELECT * FROM ${PROJECTS_TABLE} WHERE scenario_id = ?
    ORDER BY rowid
  `,
  count_projects_by_scenario: `
    SELECT COUNT(*) AS project_count FROM ${PROJECTS_TABLE} WHERE scenario_id = ?
  `,
  upsert_project: `
    INSERT INTO ${PROJECTS_TABLE} (
      id, name, repo_path, scenario_id, last_reviewed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      repo_path = excluded.repo_path,
      scenario_id = excluded.scenario_id,
      last_reviewed_at = excluded.last_reviewed_at,
      updated_at = excluded.updated_at
  `,
  delete_project: `DELETE FROM ${PROJECTS_TABLE} WHERE id = ?`,
  // resources (M1 thin form)
  get_resource: `SELECT * FROM ${SCENARIO_RESOURCES_TABLE} WHERE id = ?`,
  list_resources: `SELECT * FROM ${SCENARIO_RESOURCES_TABLE} ORDER BY rowid`,
  upsert_resource: `
    INSERT INTO ${SCENARIO_RESOURCES_TABLE} (
      id, description, device_id, created_at
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      description = excluded.description,
      device_id = excluded.device_id
  `,
} as const

export type ScenariosStatementName = keyof typeof SCENARIOS_STATEMENTS
