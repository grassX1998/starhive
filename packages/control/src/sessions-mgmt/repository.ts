/**
 * sessions-mgmt tables (docs/21 §1.3「会话管理」).
 *
 * - `sm_projects`: starhive 会话管理项目（独立概念，不挂 Scenario）。只有
 *   id/name/createdAt；删除项目 = 解绑成员，绝不归档会话。
 * - `sm_session_project`: 会话单归属。`native_session_id` 是主键，所以一个
 *   原生 session 最多属于一个项目。
 * - `sm_clock_resets`: restore / unstar 的追加事件流。7 天自动归档读每类
 *   事件的**最新**一条，从而让"恢复/取消星标"把时钟重新起算。
 *
 * @module @starhive/control/sessions-mgmt/repository
 */
import type { Migration } from '../core/store/index.js'

export const SESSIONS_MGMT_REPOSITORY = 'sessions-mgmt'

export const SM_PROJECTS_TABLE = 'sm_projects'
export const SM_SESSION_PROJECT_TABLE = 'sm_session_project'
export const SM_CLOCK_RESETS_TABLE = 'sm_clock_resets'

export const SESSIONS_MGMT_MIGRATIONS: readonly Migration[] = [
  {
    id: 'sessions-mgmt/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE ${SM_PROJECTS_TABLE} (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX sm_projects_name ON ${SM_PROJECTS_TABLE} (name);

        CREATE TABLE ${SM_SESSION_PROJECT_TABLE} (
          native_session_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES ${SM_PROJECTS_TABLE} (id) ON DELETE CASCADE,
          assigned_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX sm_session_project_project ON ${SM_SESSION_PROJECT_TABLE} (project_id);

        CREATE TABLE ${SM_CLOCK_RESETS_TABLE} (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          native_session_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('restore', 'unstar')),
          occurred_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX sm_clock_resets_session
          ON ${SM_CLOCK_RESETS_TABLE} (native_session_id, occurred_at DESC, id DESC);
      `)
    },
  },
]

export const SESSIONS_MGMT_STATEMENTS = {
  // projects
  get_project: `SELECT * FROM ${SM_PROJECTS_TABLE} WHERE id = ?`,
  list_projects: `SELECT * FROM ${SM_PROJECTS_TABLE} ORDER BY created_at, id`,
  upsert_project: `
    INSERT INTO ${SM_PROJECTS_TABLE} (id, name, created_at)
    VALUES (?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name
  `,
  delete_project: `DELETE FROM ${SM_PROJECTS_TABLE} WHERE id = ?`,
  // session → project (single ownership)
  get_session_project: `
    SELECT * FROM ${SM_SESSION_PROJECT_TABLE} WHERE native_session_id = ?
  `,
  list_session_projects: `SELECT * FROM ${SM_SESSION_PROJECT_TABLE}`,
  count_session_projects_by_project: `
    SELECT COUNT(*) AS binding_count FROM ${SM_SESSION_PROJECT_TABLE} WHERE project_id = ?
  `,
  upsert_session_project: `
    INSERT INTO ${SM_SESSION_PROJECT_TABLE} (native_session_id, project_id, assigned_at)
    VALUES (?, ?, ?)
    ON CONFLICT (native_session_id) DO UPDATE SET
      project_id = excluded.project_id,
      assigned_at = excluded.assigned_at
  `,
  delete_session_project: `
    DELETE FROM ${SM_SESSION_PROJECT_TABLE} WHERE native_session_id = ?
  `,
  delete_session_projects_by_project: `
    DELETE FROM ${SM_SESSION_PROJECT_TABLE} WHERE project_id = ?
  `,
  // clock resets (append-only)
  insert_clock_reset: `
    INSERT INTO ${SM_CLOCK_RESETS_TABLE} (native_session_id, kind, occurred_at)
    VALUES (?, ?, ?)
  `,
  list_clock_resets: `
    SELECT * FROM ${SM_CLOCK_RESETS_TABLE} ORDER BY occurred_at DESC, id DESC
  `,
  list_clock_resets_for_session: `
    SELECT * FROM ${SM_CLOCK_RESETS_TABLE}
    WHERE native_session_id = ?
    ORDER BY occurred_at DESC, id DESC
  `,
} as const

export type SessionsMgmtStatementName = keyof typeof SESSIONS_MGMT_STATEMENTS
