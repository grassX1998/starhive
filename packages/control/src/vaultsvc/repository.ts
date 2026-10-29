/**
 * vaultsvc-domain tables registered with the single-writer store (docs/21 §1.1).
 *
 * The vault package stores secrets; control only keeps references:
 * - `vault_credentials`: CredentialRef registry (`cred_` ↔ vault ref).
 * - `vault_grants`: policy Grant ↔ vault capability bridge, bound to an attempt.
 * - `vault_deferred`: locked-wait queue entries for Tasks that need a Grant.
 *
 * @module @starhive/control/vaultsvc/repository
 */
import type { Migration } from '../core/store/index.js'

export const VAULTSVC_REPOSITORY = 'vaultsvc'
export const VAULT_CREDENTIALS_TABLE = 'vault_credentials'
export const VAULT_GRANTS_TABLE = 'vault_grants'
export const VAULT_DEFERRED_TABLE = 'vault_deferred'

export const VAULTSVC_MIGRATIONS: readonly Migration[] = [
  {
    id: 'vaultsvc/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE ${VAULT_CREDENTIALS_TABLE} (
          cred_id TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('high', 'low', 'token')),
          note TEXT,
          delivery_form TEXT NOT NULL CHECK (delivery_form IN ('proxy', 'env_injection', 'short_lived')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE ${VAULT_GRANTS_TABLE} (
          grant_id TEXT PRIMARY KEY,
          vault_grant_id TEXT NOT NULL,
          cred_id TEXT NOT NULL REFERENCES ${VAULT_CREDENTIALS_TABLE} (cred_id),
          attempt_id TEXT NOT NULL,
          task_id TEXT,
          subject TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'exhausted')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX vault_grants_cred ON ${VAULT_GRANTS_TABLE} (cred_id);
        CREATE INDEX vault_grants_status ON ${VAULT_GRANTS_TABLE} (status);

        CREATE TABLE ${VAULT_DEFERRED_TABLE} (
          deferred_id TEXT PRIMARY KEY,
          cred_id TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          task_id TEXT,
          principal_json TEXT NOT NULL,
          subject TEXT NOT NULL,
          scope_json TEXT,
          uses INTEGER NOT NULL CHECK (uses > 0),
          expires_at TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('waiting', 'resumed', 'failed')),
          grant_id TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX vault_deferred_status ON ${VAULT_DEFERRED_TABLE} (status, task_id);
      `)
    },
  },
]

/**
 * Statements available on the restricted handle. `set_deferred_terminal` is the
 * tasks-subscription cleanup: a terminal Task must not leave a waiting row.
 */
export const VAULTSVC_STATEMENTS = {
  insert_credential: `
    INSERT INTO ${VAULT_CREDENTIALS_TABLE}
      (cred_id, label, kind, note, delivery_form, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `,
  update_credential: `
    UPDATE ${VAULT_CREDENTIALS_TABLE}
    SET label = ?, kind = ?, note = ?, delivery_form = ?, updated_at = ?
    WHERE cred_id = ?
  `,
  get_credential: `SELECT * FROM ${VAULT_CREDENTIALS_TABLE} WHERE cred_id = ?`,
  list_credentials: `SELECT * FROM ${VAULT_CREDENTIALS_TABLE} ORDER BY created_at, cred_id`,
  count_credentials: `SELECT COUNT(*) AS count FROM ${VAULT_CREDENTIALS_TABLE}`,

  insert_grant: `
    INSERT INTO ${VAULT_GRANTS_TABLE}
      (grant_id, vault_grant_id, cred_id, attempt_id, task_id, subject, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `,
  get_grant: `SELECT * FROM ${VAULT_GRANTS_TABLE} WHERE grant_id = ?`,
  list_grants: `SELECT * FROM ${VAULT_GRANTS_TABLE} ORDER BY created_at, grant_id`,
  set_grant_status: `
    UPDATE ${VAULT_GRANTS_TABLE} SET status = ?, updated_at = ? WHERE grant_id = ?
  `,
  count_active_grants: `
    SELECT COUNT(*) AS count FROM ${VAULT_GRANTS_TABLE} WHERE status = 'active'
  `,
  count_active_grants_for_cred: `
    SELECT COUNT(*) AS count
    FROM ${VAULT_GRANTS_TABLE}
    WHERE cred_id = ? AND status = 'active'
  `,

  insert_deferred: `
    INSERT INTO ${VAULT_DEFERRED_TABLE}
      (deferred_id, cred_id, attempt_id, task_id, principal_json, subject, scope_json,
       uses, expires_at, status, grant_id, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', NULL, NULL, ?, ?)
  `,
  list_waiting_deferred: `
    SELECT * FROM ${VAULT_DEFERRED_TABLE} WHERE status = 'waiting' ORDER BY created_at, deferred_id
  `,
  count_waiting_deferred: `
    SELECT COUNT(*) AS count FROM ${VAULT_DEFERRED_TABLE} WHERE status = 'waiting'
  `,
  finish_deferred: `
    UPDATE ${VAULT_DEFERRED_TABLE}
    SET status = ?, grant_id = ?, error = ?, updated_at = ?
    WHERE deferred_id = ? AND status = 'waiting'
  `,
  set_deferred_terminal: `
    UPDATE ${VAULT_DEFERRED_TABLE}
    SET status = 'failed', error = ?, updated_at = ?
    WHERE task_id = ? AND status = 'waiting'
  `,
} as const

export type VaultsvcStatementName = keyof typeof VAULTSVC_STATEMENTS
