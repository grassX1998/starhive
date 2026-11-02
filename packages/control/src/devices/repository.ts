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
/** Identity rotation facts owned by the devices domain (§7.5). */
export const DEVICE_IDENTITY_ROTATIONS_TABLE = 'device_identity_rotations'
/** Bootstrap recovery-purpose claims; keyed by the original install slot. */
export const DEVICE_IDENTITY_RECOVERIES_TABLE = 'device_identity_recoveries'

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
  // OTA-only outcomes from contracts `OTA_ACTIVE_OPERATION_STATES`: both keep
  // the slot until an explicit resolution, so a second mutation cannot start.
  'recovery_required',
  'awaiting_final_receipt',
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
  {
    id: 'devices/0004-ssh-targets-credentials',
    up({ exec }) {
      exec(`
        -- One normalized (host, port, username) slot belongs to one device.
        -- The UNIQUE constraint is the atomic placeholder for concurrent
        -- registrations; a second writer gets SQLITE_CONSTRAINT, never a
        -- silently shared install directory.
        CREATE TABLE device_targets (
          device_id TEXT PRIMARY KEY,
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          username TEXT NOT NULL,
          auth_mode TEXT NOT NULL,
          ssh_target_ref TEXT,
          host_key_fingerprint TEXT,
          host_key_verified INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (host, port, username)
        ) STRICT;

        -- Ciphertext components are stored separately; AAD is the device id.
        -- No plaintext password, request hash or comparison value is stored.
        CREATE TABLE device_ssh_credentials (
          device_id TEXT PRIMARY KEY,
          nonce TEXT NOT NULL,
          ciphertext TEXT NOT NULL,
          tag TEXT NOT NULL,
          algorithm TEXT NOT NULL,
          revision INTEGER NOT NULL,
          last_request_key TEXT NOT NULL,
          last_request_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `)
    },
  },
  {
    id: 'devices/0005-ota-operation-fields',
    up({ exec }) {
      // Additive only: the classic columns and the SSH path stay readable.
      // OTA-specific facts are separate so `request_key`/`request_hash`
      // idempotency and the existing operation projection are unchanged.
      exec(`
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN identity_generation INTEGER;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN approval_revision INTEGER;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN maintenance_epoch TEXT;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN expected_current_digest TEXT;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN target_digest TEXT;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN manifest_digest TEXT;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN expected_state_version INTEGER;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN phase_seq INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN cleanup_state TEXT;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN deadline TEXT;
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN force INTEGER NOT NULL DEFAULT 0;
      `)
    },
  },
  {
    id: 'devices/0006-identity-lifecycle',
    up({ exec }) {
      // Rotation: one row per web_user operation. `generation` is reserved and
      // pinned (spki/der/serial) before issuance so a crash can never leave an
      // issued certificate without a durable generation pin.
      exec(`
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE}
          ADD COLUMN rotation_policy TEXT
          CHECK (rotation_policy IS NULL OR rotation_policy IN ('keep-key', 'new-key'));

        CREATE TABLE ${DEVICE_IDENTITY_ROTATIONS_TABLE} (
          operation_id TEXT PRIMARY KEY,
          device_id TEXT NOT NULL,
          previous_generation INTEGER NOT NULL,
          generation INTEGER NOT NULL,
          enrollment_id TEXT NOT NULL,
          spki_sha256 TEXT NOT NULL,
          spki_der_b64 TEXT NOT NULL,
          serial TEXT NOT NULL,
          policy TEXT NOT NULL CHECK (policy IN ('keep-key', 'new-key')),
          state TEXT NOT NULL
            CHECK (state IN ('key-pending', 'issued', 'current', 'retired', 'failed')),
          certificate_pem TEXT,
          not_after TEXT,
          overlap_until TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (device_id, generation)
        ) STRICT;
        CREATE INDEX device_identity_rotations_state
          ON ${DEVICE_IDENTITY_ROTATIONS_TABLE} (device_id, state);

        -- A recovery claim is a devices-domain fact: the gateways claim table
        -- is unique per (control instance, install slot), and a repair of the
        -- same install must not mint a second device or overwrite that slot.
        CREATE TABLE ${DEVICE_IDENTITY_RECOVERIES_TABLE} (
          attempt_id TEXT PRIMARY KEY,
          ticket_id TEXT NOT NULL UNIQUE,
          control_instance_id TEXT NOT NULL,
          install_id TEXT NOT NULL,
          device_id TEXT NOT NULL,
          previous_enrollment_id TEXT NOT NULL,
          enrollment_id TEXT NOT NULL,
          previous_revision INTEGER NOT NULL,
          generation INTEGER NOT NULL,
          spki_sha256 TEXT NOT NULL,
          spki_der_b64 TEXT NOT NULL,
          serial TEXT NOT NULL,
          challenge_id TEXT NOT NULL,
          state TEXT NOT NULL
            CHECK (state IN ('pending', 'issued', 'failed', 'expired')),
          certificate_pem TEXT,
          not_after TEXT,
          expires_at TEXT NOT NULL,
          issued_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX device_identity_recoveries_device
          ON ${DEVICE_IDENTITY_RECOVERIES_TABLE} (device_id);
      `)
    },
  },
  {
    id: 'devices/0007-uninstall-result-only',
    up({ exec }) {
      // §7.6: an uninstall hands the identity over to a result-only scope and,
      // after the authenticated receipt, closes ordinary business forever.
      // Approval state is untouched so the last receipt is never blocked by a
      // premature global revoke.
      exec(`
        ALTER TABLE ${DEVICE_ENROLLMENTS_TABLE}
          ADD COLUMN result_only_operation_id TEXT;
        ALTER TABLE ${DEVICE_ENROLLMENTS_TABLE}
          ADD COLUMN result_only_expires_at TEXT;
        ALTER TABLE ${DEVICE_ENROLLMENTS_TABLE}
          ADD COLUMN business_closed_at TEXT;
      `)
    },
  },
  {
    id: 'devices/0008-retire-ssh-registration',
    up({ exec }) {
      // Tier 1 hard retirement (oracle-design §8.4/§11.3): drop the credential
      // ciphertext and target slot tables. No password or hash is retained;
      // the audit row records only that the retirement completed. Historical
      // `ssh_target_ref` columns stay readable for audit but are never written
      // or resolved again by product code.
      exec(`
        DROP TABLE IF EXISTS device_ssh_credentials;
        DROP TABLE IF EXISTS device_targets;
        INSERT INTO audit_log (actor, action, subject, detail, created_at)
        VALUES (
          'system:devices',
          'device.ssh-registration.retired',
          'repository:devices',
          '{"tables":["device_targets","device_ssh_credentials"],"note":"device SSH registration retired; no password, hash or private key retained"}',
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        );
      `)
    },
  },
  {
    id: 'devices/0009-device-state-version',
    up({ exec }) {
      // The broker's own ready marker (max applied migration in its store) is
      // the only authoritative schema fact. OTA commands carry it as the
      // optimistic `expectedStateVersion`; NULL means the device never reported.
      exec(`
        ALTER TABLE ${DEVICES_TABLE} ADD COLUMN state_version INTEGER;
      `)
    },
  },
  {
    id: 'devices/0010-operation-device-finalized',
    up({ exec }) {
      // Control settles upgrade/rollback from the target broker becoming
      // active, then pushes a metadata-only reconcile so the supervisor can
      // retire the intent and release its mutation lock. The timestamp records
      // the device's terminal acknowledgement; NULL keeps the operation in the
      // startup/reconnect resend set (a lost frame must not leave the lock).
      exec(`
        ALTER TABLE ${DEPLOYMENT_OPERATIONS_TABLE} ADD COLUMN device_finalized_at TEXT;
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
  /** Authoritative device schema fact reported by the broker/OTA channel. */
  set_device_state_version: `
    UPDATE ${DEVICES_TABLE}
    SET state_version = ?, updated_at = ?
    WHERE id = ?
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
  /** §7.6 result-only window; only one uninstall operation may hold it. */
  set_enrollment_result_only: `
    UPDATE ${DEVICE_ENROLLMENTS_TABLE}
    SET result_only_operation_id = ?, result_only_expires_at = ?, updated_at = ?
    WHERE enrollment_id = ?
  `,
  /** Permanent business closure after an authenticated uninstall result. */
  close_enrollment_business: `
    UPDATE ${DEVICE_ENROLLMENTS_TABLE}
    SET business_closed_at = ?, updated_at = ?
    WHERE enrollment_id = ?
  `,

  get_operation: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE} WHERE id = ?
  `,
  get_operation_by_key: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE} WHERE request_key = ?
  `,
  latest_install_operation_for_device: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE}
    WHERE device_id = ? AND kind = 'install'
    ORDER BY rowid DESC
    LIMIT 1
  `,
  latest_operation_for_device: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE}
    WHERE device_id = ?
    ORDER BY rowid DESC
    LIMIT 1
  `,
  /** Latest operation that actually ran/activated a release (current source). */
  latest_settled_operation_for_device: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE}
    WHERE device_id = ? AND state IN ('succeeded', 'awaiting_connection', 'activating')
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
  /**
   * Settled upgrade/rollback rows whose terminal fact has not yet been
   * acknowledged by the device. A control restart must resend the reconcile:
   * otherwise the supervisor keeps the mutation lock until it reconnects.
   */
  list_pending_settlement_operations: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE}
    WHERE state = 'succeeded' AND device_finalized_at IS NULL
      AND kind IN ('upgrade', 'rollback')
    ORDER BY rowid DESC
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
  /** OTA projection update: state/phase/phaseSeq/cleanup/error in one write. */
  update_operation_projection: `
    UPDATE ${DEPLOYMENT_OPERATIONS_TABLE}
    SET state = ?, phase = ?, phase_seq = ?, cleanup_state = ?,
        error_json = ?, updated_at = ?
    WHERE id = ?
  `,
  /** Record the maintenance epoch a command was actually queued under. */
  set_operation_maintenance_epoch: `
    UPDATE ${DEPLOYMENT_OPERATIONS_TABLE}
    SET maintenance_epoch = ?, updated_at = ?
    WHERE id = ?
  `,
  /** Persist the explicit rotation policy chosen at acceptance. */
  set_operation_rotation_policy: `
    UPDATE ${DEPLOYMENT_OPERATIONS_TABLE}
    SET rotation_policy = ?, updated_at = ?
    WHERE id = ?
  `,
  list_active_operations_for_device: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE}
    WHERE device_id = ? AND state IN (${ACTIVE_STATE_LIST})
    ORDER BY rowid ASC
  `,
  /**
   * Reconcile rows for one device: still-active operations plus settled
   * upgrade/rollback rows the device has not acknowledged yet. One ordered
   * payload drives both dispatch recovery and the post-settle completion.
   */
  list_reconcile_operations_for_device: `
    SELECT * FROM ${DEPLOYMENT_OPERATIONS_TABLE}
    WHERE device_id = ?
      AND (
        state IN (${ACTIVE_STATE_LIST})
        OR (state = 'succeeded' AND device_finalized_at IS NULL
            AND kind IN ('upgrade', 'rollback'))
      )
    ORDER BY rowid ASC
  `,
  /** Record the device's terminal acknowledgement of a settled operation. */
  mark_operation_device_finalized: `
    UPDATE ${DEPLOYMENT_OPERATIONS_TABLE}
    SET device_finalized_at = ?
    WHERE id = ? AND device_finalized_at IS NULL
  `,
  /** OTA-only facts; classic columns keep their existing update path. */
  update_operation_ota: `
    UPDATE ${DEPLOYMENT_OPERATIONS_TABLE}
    SET identity_generation = ?, approval_revision = ?, maintenance_epoch = ?,
        expected_current_digest = ?, target_digest = ?, manifest_digest = ?,
        expected_state_version = ?, phase_seq = ?, cleanup_state = ?,
        deadline = ?, force = ?, updated_at = ?
    WHERE id = ?
  `,
  set_operation_cleanup_state: `
    UPDATE ${DEPLOYMENT_OPERATIONS_TABLE}
    SET cleanup_state = ?, updated_at = ?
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

  // Identity rotation (§7.5)
  insert_identity_rotation: `
    INSERT INTO ${DEVICE_IDENTITY_ROTATIONS_TABLE}
      (operation_id, device_id, previous_generation, generation, enrollment_id,
       spki_sha256, spki_der_b64, serial, policy, state, certificate_pem,
       not_after, overlap_until, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)
  `,
  get_identity_rotation: `
    SELECT * FROM ${DEVICE_IDENTITY_ROTATIONS_TABLE} WHERE operation_id = ?
  `,
  get_identity_rotation_by_generation: `
    SELECT * FROM ${DEVICE_IDENTITY_ROTATIONS_TABLE}
    WHERE device_id = ? AND generation = ?
  `,
  latest_identity_rotation: `
    SELECT * FROM ${DEVICE_IDENTITY_ROTATIONS_TABLE}
    WHERE device_id = ?
    ORDER BY generation DESC
    LIMIT 1
  `,
  mark_identity_rotation_issued: `
    UPDATE ${DEVICE_IDENTITY_ROTATIONS_TABLE}
    SET state = 'issued', certificate_pem = ?, not_after = ?, overlap_until = ?,
        updated_at = ?
    WHERE operation_id = ? AND state = 'key-pending'
  `,
  mark_identity_rotation_current: `
    UPDATE ${DEVICE_IDENTITY_ROTATIONS_TABLE}
    SET state = 'current', overlap_until = NULL, updated_at = ?
    WHERE operation_id = ? AND state = 'issued'
  `,
  /**
   * The outgoing generation keeps an explicit overlap deadline so admission
   * can accept its certificate only inside that window.
   */
  retire_identity_rotation: `
    UPDATE ${DEVICE_IDENTITY_ROTATIONS_TABLE}
    SET state = 'retired', overlap_until = ?, updated_at = ?
    WHERE device_id = ? AND generation = ?
  `,
  insert_retired_identity_rotation: `
    INSERT INTO ${DEVICE_IDENTITY_ROTATIONS_TABLE}
      (operation_id, device_id, previous_generation, generation, enrollment_id,
       spki_sha256, spki_der_b64, serial, policy, state, certificate_pem,
       not_after, overlap_until, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'retired', NULL, ?, ?, ?, ?)
    ON CONFLICT(device_id, generation) DO UPDATE SET
      state = 'retired', overlap_until = excluded.overlap_until,
      updated_at = excluded.updated_at
  `,
  find_retired_identity_rotation: `
    SELECT * FROM ${DEVICE_IDENTITY_ROTATIONS_TABLE}
    WHERE device_id = ? AND state = 'retired' AND spki_sha256 = ?
    ORDER BY generation DESC
    LIMIT 1
  `,
  fail_identity_rotation: `
    UPDATE ${DEVICE_IDENTITY_ROTATIONS_TABLE}
    SET state = 'failed', updated_at = ?
    WHERE operation_id = ? AND state IN ('key-pending', 'issued')
  `,
  list_identity_rotations: `
    SELECT * FROM ${DEVICE_IDENTITY_ROTATIONS_TABLE}
    WHERE device_id = ?
    ORDER BY generation ASC
  `,

  // Bootstrap recovery claims (§7.5, §13)
  insert_identity_recovery: `
    INSERT INTO ${DEVICE_IDENTITY_RECOVERIES_TABLE}
      (attempt_id, ticket_id, control_instance_id, install_id, device_id,
       previous_enrollment_id, enrollment_id, previous_revision, generation,
       spki_sha256, spki_der_b64, serial, challenge_id, state, expires_at,
       created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
  `,
  get_identity_recovery: `
    SELECT * FROM ${DEVICE_IDENTITY_RECOVERIES_TABLE} WHERE attempt_id = ?
  `,
  get_identity_recovery_by_ticket: `
    SELECT * FROM ${DEVICE_IDENTITY_RECOVERIES_TABLE} WHERE ticket_id = ?
  `,
  mark_identity_recovery_issued: `
    UPDATE ${DEVICE_IDENTITY_RECOVERIES_TABLE}
    SET state = 'issued', certificate_pem = ?, not_after = ?, issued_at = ?,
        updated_at = ?
    WHERE attempt_id = ? AND state = 'pending'
  `,
  fail_identity_recovery: `
    UPDATE ${DEVICE_IDENTITY_RECOVERIES_TABLE}
    SET state = 'failed', updated_at = ?
    WHERE attempt_id = ? AND state = 'pending'
  `,
  expire_identity_recovery: `
    UPDATE ${DEVICE_IDENTITY_RECOVERIES_TABLE}
    SET state = 'expired', updated_at = ?
    WHERE attempt_id = ? AND state = 'pending'
  `,
} as const

export type DevicesStatementName = keyof typeof DEVICES_STATEMENTS
