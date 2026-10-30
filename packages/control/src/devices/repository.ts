/**
 * devices domain tables, registered with the single-writer store (docs/21 §1.1).
 *
 * Durable facts live here:
 *   - `devices`: identity, display name, merged capabilities, last sighting;
 *   - `device_enrollments`: approval state machine, revision, SSH target and
 *     public certificate identity (private keys never reach control storage);
 *   - `deployment_operations`: idempotent deployment acceptance, phase/state,
 *     request hash, release digests and bounded step results;
 *   - `device_tools`: the last reported install/auth/connectivity facts;
 *   - `device_workspaces`: registered canonical remote workspaces.
 *
 * `online`, `dispatchable`, connection phase and metrics freshness are read
 * projections and are never stored (docs/21 §3, oracle-plan §3.3).
 *
 * @module @starhive/control/devices/repository
 */
import type { Migration } from '../core/store/index.js'

/** Repository name registered with the single-writer store. */
export const DEVICES_REPOSITORY = 'devices'

/** Table owned by this repository; migrations are namespaced by plugin. */
export const DEVICES_TABLE = 'devices'
export const DEVICE_ENROLLMENTS_TABLE = 'device_enrollments'
export const DEPLOYMENT_OPERATIONS_TABLE = 'deployment_operations'
export const DEVICE_TOOLS_TABLE = 'device_tools'
export const DEVICE_WORKSPACES_TABLE = 'device_workspaces'

/** Deployment states that still occupy a device's mutation slot. */
export const ACTIVE_DEPLOYMENT_STATES = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
  'rolling_back',
] as const

const ACTIVE_STATE_LIST = ACTIVE_DEPLOYMENT_STATES.map((state) => `'${state}'`).join(', ')

/** Durable device row schema. */
export const DEVICES_MIGRATIONS: readonly Migration[] = [
  {
    id: 'devices/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE ${DEVICES_TABLE} (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          capabilities_json TEXT NOT NULL,
          last_seen_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX devices_last_seen ON ${DEVICES_TABLE} (last_seen_at);
      `)
    },
  },
  {
    id: 'devices/0002-approval-deployment',
    up({ exec }) {
      exec(`
        CREATE TABLE ${DEVICE_ENROLLMENTS_TABLE} (
          enrollment_id TEXT PRIMARY KEY,
          device_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          state TEXT NOT NULL,
          origin TEXT NOT NULL,
          ssh_target_ref TEXT,
          toolchain_manifest_id TEXT,
          spki_sha256 TEXT,
          serial TEXT,
          not_after TEXT,
          remote_home TEXT,
          allowed_roots_json TEXT NOT NULL DEFAULT '[]',
          requested_at TEXT NOT NULL,
          decided_at TEXT,
          reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (device_id, revision)
        ) STRICT;

        CREATE INDEX device_enrollments_device
          ON ${DEVICE_ENROLLMENTS_TABLE} (device_id, revision);

        CREATE TABLE ${DEPLOYMENT_OPERATIONS_TABLE} (
          id TEXT PRIMARY KEY,
          device_id TEXT NOT NULL,
          enrollment_id TEXT,
          kind TEXT NOT NULL,
          request_key TEXT NOT NULL UNIQUE,
          request_hash TEXT NOT NULL,
          state TEXT NOT NULL,
          phase TEXT NOT NULL,
          release_digest TEXT,
          previous_release_digest TEXT,
          ssh_target_ref TEXT,
          toolchain_manifest_id TEXT,
          purge INTEGER NOT NULL DEFAULT 0,
          steps_json TEXT NOT NULL,
          error_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX deployment_operations_device
          ON ${DEPLOYMENT_OPERATIONS_TABLE} (device_id, id);

        CREATE TABLE ${DEVICE_TOOLS_TABLE} (
          device_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          version TEXT,
          installed INTEGER NOT NULL,
          auth_state TEXT NOT NULL,
          model_connectivity TEXT NOT NULL,
          checked_at TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (device_id, kind)
        ) STRICT;

        CREATE TABLE ${DEVICE_WORKSPACES_TABLE} (
          id TEXT PRIMARY KEY,
          device_id TEXT NOT NULL,
          canonical_path TEXT NOT NULL,
          display_path TEXT NOT NULL,
          root_id TEXT NOT NULL,
          fs_dev TEXT NOT NULL,
          fs_ino TEXT NOT NULL,
          last_used_at TEXT NOT NULL,
          UNIQUE (device_id, canonical_path)
        ) STRICT;

        CREATE INDEX device_workspaces_device
          ON ${DEVICE_WORKSPACES_TABLE} (device_id, last_used_at);

        -- Historical rows are never auto-approved: give every pre-existing
        -- device a pending enrollment so the v2 DTO stays total.
        INSERT INTO ${DEVICE_ENROLLMENTS_TABLE}
          (enrollment_id, device_id, revision, state, origin, ssh_target_ref,
           toolchain_manifest_id, spki_sha256, serial, not_after, remote_home,
           allowed_roots_json, requested_at, decided_at, reason, created_at, updated_at)
        SELECT
          'enr_legacy_' || id, id, 1, 'pending', 'observed', NULL,
          NULL, NULL, NULL, NULL, NULL,
          '[]', created_at, NULL, NULL, created_at, updated_at
        FROM ${DEVICES_TABLE} AS d
        WHERE NOT EXISTS (
          SELECT 1 FROM ${DEVICE_ENROLLMENTS_TABLE} AS e WHERE e.device_id = d.id
        );
      `)
    },
  },
  {
    id: 'devices/0003-reboot-persistent',
    up({ exec }) {
      exec(`
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE}
          ADD COLUMN reboot_persistent INTEGER;
      `)
    },
  },
]

/** Every statement the devices domain may execute. */
export const DEVICES_STATEMENTS = {
  get_device: `SELECT * FROM ${DEVICES_TABLE} WHERE id = ?`,
  list_devices: `SELECT * FROM ${DEVICES_TABLE} ORDER BY id`,
  /** New device row created by `devices/enroll` (self/seen use their upserts). */
  insert_device: `
    INSERT INTO ${DEVICES_TABLE}
      (id, name, capabilities_json, last_seen_at, created_at, updated_at)
    VALUES (?, ?, ?, NULL, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      updated_at = excluded.updated_at
  `,
  /** Sighting upsert: the durable display name is owned by self-registration. */
  upsert_seen: `
    INSERT INTO ${DEVICES_TABLE}
      (id, name, capabilities_json, last_seen_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      capabilities_json = excluded.capabilities_json,
      last_seen_at = excluded.last_seen_at,
      updated_at = excluded.updated_at
  `,
  /** Self-registration: idempotent, refreshes the configured name/capabilities. */
  upsert_self: `
    INSERT INTO ${DEVICES_TABLE}
      (id, name, capabilities_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      capabilities_json = excluded.capabilities_json,
      updated_at = excluded.updated_at
  `,

  find_latest_enrollment: `
    SELECT * FROM ${DEVICE_ENROLLMENTS_TABLE}
    WHERE device_id = ?
    ORDER BY revision DESC
    LIMIT 1
  `,
  get_enrollment: `
    SELECT * FROM ${DEVICE_ENROLLMENTS_TABLE} WHERE enrollment_id = ?
  `,
  insert_enrollment: `
    INSERT INTO ${DEVICE_ENROLLMENTS_TABLE}
      (enrollment_id, device_id, revision, state, origin, ssh_target_ref,
       toolchain_manifest_id, spki_sha256, serial, not_after, remote_home,
       allowed_roots_json, requested_at, decided_at, reason, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
  `,
  update_enrollment_state: `
    UPDATE ${DEVICE_ENROLLMENTS_TABLE}
    SET state = ?, revision = ?, decided_at = ?, reason = ?, updated_at = ?
    WHERE enrollment_id = ?
  `,
  /** Deployment/rotation facts: identity pins and the probed remote roots. */
  update_enrollment_identity: `
    UPDATE ${DEVICE_ENROLLMENTS_TABLE}
    SET spki_sha256 = ?, serial = ?, not_after = ?, remote_home = ?,
        allowed_roots_json = ?, updated_at = ?
    WHERE enrollment_id = ?
  `,
  rotate_enrollment_identity: `
    UPDATE ${DEVICE_ENROLLMENTS_TABLE}
    SET revision = ?, spki_sha256 = ?, serial = ?, not_after = ?, updated_at = ?
    WHERE enrollment_id = ?
  `,

  get_operation: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE} WHERE id = ?
  `,
  get_operation_by_key: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE} WHERE request_key = ?
  `,
  latest_operation_for_device: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE}
    WHERE device_id = ?
    ORDER BY rowid DESC
    LIMIT 1
  `,
  find_active_operation: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE}
    WHERE device_id = ? AND state IN (${ACTIVE_STATE_LIST})
    ORDER BY rowid DESC
    LIMIT 1
  `,
  list_unsettled_operations: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE}
    WHERE state IN (${ACTIVE_STATE_LIST})
    ORDER BY rowid ASC
    LIMIT ?
  `,
  insert_operation: `
    INSERT INTO ${DEPLOYMENT_OPERATIONS_TABLE}
      (id, device_id, enrollment_id, kind, request_key, request_hash, state, phase,
       release_digest, previous_release_digest, ssh_target_ref, toolchain_manifest_id,
       purge, steps_json, error_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
  `,
  update_operation: `
    UPDATE ${DEPLOYMENT_OPERATIONS_TABLE}
    SET state = ?, phase = ?, release_digest = ?, previous_release_digest = ?,
        steps_json = ?, error_json = ?, updated_at = ?
    WHERE id = ?
  `,
  set_operation_reboot_persistent: `
    UPDATE ${DEPLOYMENT_OPERATIONS_TABLE}
    SET reboot_persistent = ?, updated_at = ?
    WHERE id = ?
  `,

  list_tools: `
    SELECT * FROM ${DEVICE_TOOLS_TABLE} WHERE device_id = ? ORDER BY kind
  `,
  upsert_tool: `
    INSERT INTO ${DEVICE_TOOLS_TABLE}
      (device_id, kind, version, installed, auth_state, model_connectivity, checked_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, kind) DO UPDATE SET
      version = excluded.version,
      installed = excluded.installed,
      auth_state = excluded.auth_state,
      model_connectivity = excluded.model_connectivity,
      checked_at = excluded.checked_at,
      updated_at = excluded.updated_at
  `,

  list_workspaces: `
    SELECT * FROM ${DEVICE_WORKSPACES_TABLE}
    WHERE device_id = ?
    ORDER BY last_used_at DESC
    LIMIT ?
  `,
  get_workspace_by_path: `
    SELECT * FROM ${DEVICE_WORKSPACES_TABLE}
    WHERE device_id = ? AND canonical_path = ?
  `,
  upsert_workspace: `
    INSERT INTO ${DEVICE_WORKSPACES_TABLE}
      (id, device_id, canonical_path, display_path, root_id, fs_dev, fs_ino, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, canonical_path) DO UPDATE SET
      display_path = excluded.display_path,
      root_id = excluded.root_id,
      fs_dev = excluded.fs_dev,
      fs_ino = excluded.fs_ino,
      last_used_at = excluded.last_used_at
  `,
} as const

export type DevicesStatementName = keyof typeof DEVICES_STATEMENTS
