/**
 * core-policy's tables, registered with the single-writer store (docs/21 §1.1).
 *
 * - `policy_principals`: the authenticated-subject registry.
 * - `policy_grants`: Grant = subject × scope × validity × uses × attempt.
 *
 * AgentDefinition data (including peerPolicy) is *not* stored here; the agents
 * domain owns it and supplies it through `AgentDefinitionProvider`.
 *
 * @module @starhive/control/core/policy/repository
 */
import type { Migration } from '../store/index.js'

export const POLICY_REPOSITORY = 'core/policy'

export const POLICY_MIGRATIONS: readonly Migration[] = [
  {
    id: 'policy/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE policy_principals (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('web_user', 'mainagent_session', 'agent', 'flow_run')),
          principal_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE policy_grants (
          grant_id TEXT PRIMARY KEY,
          subject TEXT NOT NULL,
          principal_json TEXT NOT NULL,
          action TEXT NOT NULL,
          scope_json TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          max_uses INTEGER NOT NULL CHECK (max_uses > 0),
          uses_remaining INTEGER NOT NULL CHECK (uses_remaining >= 0),
          issued_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'exhausted')),
          revoked_at TEXT,
          revoke_reason TEXT
        ) STRICT;

        CREATE INDEX policy_grants_subject ON policy_grants (subject);
        CREATE INDEX policy_grants_status ON policy_grants (status, expires_at);
      `)
    },
  },
]

/**
 * Statements available on the restricted handle.
 *
 * `consume_grant` is the atomic gate: the conditional UPDATE only decrements an
 * active, unexpired, non-exhausted Grant bound to the same attempt. `changes`
 * is the authority — callers never do read-then-write.
 */
export const POLICY_STATEMENTS = {
  upsert_principal: `
    INSERT INTO policy_principals (id, kind, principal_json, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      principal_json = excluded.principal_json,
      last_seen_at = excluded.last_seen_at
  `,
  get_principal: 'SELECT * FROM policy_principals WHERE id = ?',
  insert_grant: `
    INSERT INTO policy_grants (
      grant_id, subject, principal_json, action, scope_json, attempt_id,
      max_uses, uses_remaining, issued_at, expires_at, status, revoked_at, revoke_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL)
  `,
  get_grant: 'SELECT * FROM policy_grants WHERE grant_id = ?',
  consume_grant: `
    UPDATE policy_grants
    SET uses_remaining = uses_remaining - 1,
        status = CASE WHEN uses_remaining - 1 <= 0 THEN 'exhausted' ELSE 'active' END
    WHERE grant_id = ?
      AND status = 'active'
      AND uses_remaining > 0
      AND attempt_id = ?
      AND expires_at > ?
  `,
  revoke_grant: `
    UPDATE policy_grants
    SET status = 'revoked', revoked_at = ?, revoke_reason = ?
    WHERE grant_id = ? AND status = 'active'
  `,
} as const

export type PolicyStatementName = keyof typeof POLICY_STATEMENTS
