/**
 * Gateway/enrollment persistence owned by the control store (gateway-plan §2,
 * §3, §4, §7.5, §9.1).
 *
 * The `gateways` domain is deliberately separate from `devices`: a gateway has
 * its own route/deployment facts and must never be represented by a fabricated
 * device row. Tables added here are all forward-only; `device_enrollments`,
 * `deployment_operations` and the transport outbox/inbox are left in place.
 *
 * Tables:
 *   - `gateways`: deployment mode/state, owner instance, route config and
 *     optional SSH management target;
 *   - `enrollment_tickets`: public selector + fixed-length secret hash, plus
 *     the single-use state machine. Consumption is a conditional UPDATE, and a
 *     trigger makes every terminal state irreversible (no "unused" reuse);
 *   - `enrollment_claims`: attempt/install slot, P-256 SPKI pin, challenge and
 *     issued identity generation; `(controlInstanceId, installId)` is unique;
 *   - `identity_generations`: per-device generation sequence with unique serial
 *     and at most one `current` row.
 *
 * The ticket secret itself never reaches this schema: only `secret_hash`.
 *
 * @module @starhive/control/gateways/repository
 */
import {
  CLAIM_STATES,
  GATEWAY_DEPLOYMENT_MODES,
  GATEWAY_STATES,
  IDENTITY_GENERATION_STATES,
  TICKET_PURPOSES,
  TICKET_STATES,
} from '@starhive/contracts'
import type { Migration } from '../core/store/index.js'

/** Repository name registered with the single-writer store. */
export const GATEWAYS_REPOSITORY = 'gateways'

export const GATEWAYS_TABLE = 'gateways'
export const ENROLLMENT_TICKETS_TABLE = 'enrollment_tickets'
export const ENROLLMENT_CLAIMS_TABLE = 'enrollment_claims'
export const IDENTITY_GENERATIONS_TABLE = 'identity_generations'

function sqlList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(', ')
}

const DEPLOYMENT_MODE_LIST = sqlList(GATEWAY_DEPLOYMENT_MODES)
const GATEWAY_STATE_LIST = sqlList(GATEWAY_STATES)
const TICKET_PURPOSE_LIST = sqlList(TICKET_PURPOSES)
const TICKET_STATE_LIST = sqlList(TICKET_STATES)
const CLAIM_STATE_LIST = sqlList(CLAIM_STATES)
const IDENTITY_STATE_LIST = sqlList(IDENTITY_GENERATION_STATES)

/** Forward-only schema for the gateways domain. */
export const GATEWAYS_MIGRATIONS: readonly Migration[] = [
  {
    id: 'gateways/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE ${GATEWAYS_TABLE} (
          gateway_id TEXT PRIMARY KEY,
          deployment_mode TEXT NOT NULL
            CHECK (deployment_mode IN (${DEPLOYMENT_MODE_LIST})),
          state TEXT NOT NULL CHECK (state IN (${GATEWAY_STATE_LIST})),
          owner_control_instance_id TEXT NOT NULL,
          route_id TEXT NOT NULL,
          listeners_json TEXT NOT NULL,
          limits_json TEXT NOT NULL,
          host TEXT,
          ssh_user TEXT,
          ssh_port INTEGER,
          last_checked_at TEXT,
          error_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (owner_control_instance_id, route_id)
        ) STRICT;

        CREATE INDEX gateways_route ON ${GATEWAYS_TABLE} (route_id);

        CREATE TABLE ${ENROLLMENT_TICKETS_TABLE} (
          ticket_id TEXT PRIMARY KEY,
          secret_hash TEXT NOT NULL CHECK (length(secret_hash) = 64),
          purpose TEXT NOT NULL CHECK (purpose IN (${TICKET_PURPOSE_LIST})),
          state TEXT NOT NULL CHECK (state IN (${TICKET_STATE_LIST})),
          control_instance_id TEXT NOT NULL,
          route_id TEXT NOT NULL,
          device_id TEXT,
          enrollment_id TEXT,
          approval_revision INTEGER,
          install_id TEXT,
          claim_id TEXT,
          created_by TEXT NOT NULL,
          issued_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (purpose = 'join'
            OR (device_id IS NOT NULL AND enrollment_id IS NOT NULL
                AND approval_revision IS NOT NULL AND install_id IS NOT NULL))
        ) STRICT;

        CREATE INDEX enrollment_tickets_state
          ON ${ENROLLMENT_TICKETS_TABLE} (state, expires_at);
        CREATE INDEX enrollment_tickets_device
          ON ${ENROLLMENT_TICKETS_TABLE} (device_id);

        -- Device slot is (controlInstanceId, installId); a recovery attempt
        -- for the same install reuses the claim instead of creating a device.
        CREATE TABLE ${ENROLLMENT_CLAIMS_TABLE} (
          attempt_id TEXT PRIMARY KEY,
          install_id TEXT NOT NULL,
          control_instance_id TEXT NOT NULL,
          ticket_id TEXT NOT NULL UNIQUE,
          spki_sha256 TEXT NOT NULL,
          spki_der_b64 TEXT NOT NULL,
          claim_state TEXT NOT NULL CHECK (claim_state IN (${CLAIM_STATE_LIST})),
          challenge_id TEXT,
          device_id TEXT,
          enrollment_id TEXT,
          identity_generation INTEGER,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          issued_at TEXT,
          updated_at TEXT NOT NULL,
          UNIQUE (control_instance_id, install_id)
        ) STRICT;

        CREATE INDEX enrollment_claims_spki
          ON ${ENROLLMENT_CLAIMS_TABLE} (control_instance_id, spki_sha256);

        CREATE TABLE ${IDENTITY_GENERATIONS_TABLE} (
          device_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          enrollment_id TEXT NOT NULL,
          serial TEXT NOT NULL UNIQUE,
          spki_sha256 TEXT NOT NULL,
          not_after TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN (${IDENTITY_STATE_LIST})),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (device_id, generation)
        ) STRICT;

        CREATE INDEX identity_generations_state
          ON ${IDENTITY_GENERATIONS_TABLE} (device_id, state);
        -- At most one current generation per device; rotation promotes only
        -- after the successor certificate is confirmed.
        CREATE UNIQUE INDEX identity_generations_one_current
          ON ${IDENTITY_GENERATIONS_TABLE} (device_id) WHERE state = 'current';
      `)
    },
  },
  {
    id: 'gateways/0002-terminal-guards',
    up({ exec }) {
      // A consumed/revoked/expired ticket can never return to `issued`, and an
      // issued/failed/expired claim cannot be re-opened. There is no code path
      // that resets a ticket after a process restart.
      exec(`
        CREATE TRIGGER enrollment_tickets_terminal_guard
        BEFORE UPDATE OF state ON ${ENROLLMENT_TICKETS_TABLE}
        WHEN OLD.state IN ('consumed', 'revoked', 'expired')
          AND NEW.state <> OLD.state
        BEGIN
          SELECT RAISE(ABORT, 'ENROLLMENT_TICKET_TERMINAL');
        END;

        CREATE TRIGGER enrollment_claims_terminal_guard
        BEFORE UPDATE OF claim_state ON ${ENROLLMENT_CLAIMS_TABLE}
        WHEN OLD.claim_state IN ('issued', 'failed', 'expired')
          AND NEW.claim_state <> OLD.claim_state
        BEGIN
          SELECT RAISE(ABORT, 'ENROLLMENT_CLAIM_TERMINAL');
        END;
      `)
    },
  },
  {
    id: 'gateways/0003-control-instance',
    up({ exec }) {
      // The durable tenant identity is bound to the CA public key. There is at
      // most one row; a restored CA keeps the id, a new CA must be adopted
      // explicitly (never generated behind an existing instance).
      exec(`
        CREATE TABLE control_instance (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          instance_id TEXT NOT NULL UNIQUE,
          ca_fingerprint_sha256 TEXT NOT NULL
            CHECK (length(ca_fingerprint_sha256) = 64),
          created_at TEXT NOT NULL,
          adopted_from TEXT
        ) STRICT;

        -- Serial numbers are reserved by the database before OpenSSL runs.
        -- This replaces the shared -CAcreateserial file as the concurrency
        -- gate: two signers can never be handed the same serial.
        CREATE TABLE identity_serials (
          serial TEXT PRIMARY KEY,
          device_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          reserved_at TEXT NOT NULL
        ) STRICT;

        -- Public certificate material is persisted so a lost response can be
        -- reproduced byte-for-byte without re-signing a different serial.
        ALTER TABLE ${ENROLLMENT_CLAIMS_TABLE} ADD COLUMN certificate_pem TEXT;
        ALTER TABLE ${ENROLLMENT_CLAIMS_TABLE} ADD COLUMN operation_id TEXT;
      `)
    },
  },
  {
    id: 'gateways/0004-deployment-facts',
    up({ exec }) {
      // Deployment facts stay in the gateways table: they do not occupy a
      // device mutation slot and never fabricate a deviceId (§4). The release
      // links mirror the on-target `current`/`previous` symlinks so a control
      // restart can report and roll back without re-deriving them.
      exec(`
        ALTER TABLE ${GATEWAYS_TABLE} ADD COLUMN current_release_digest TEXT;
        ALTER TABLE ${GATEWAYS_TABLE} ADD COLUMN previous_release_digest TEXT;
        ALTER TABLE ${GATEWAYS_TABLE} ADD COLUMN reboot_persistent INTEGER;
        ALTER TABLE ${GATEWAYS_TABLE} ADD COLUMN identity_file TEXT;
        ALTER TABLE ${GATEWAYS_TABLE} ADD COLUMN host_key_fingerprint TEXT;
        ALTER TABLE ${GATEWAYS_TABLE} ADD COLUMN last_status_json TEXT;

        CREATE TABLE gateway_operations (
          operation_id TEXT PRIMARY KEY,
          gateway_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('create', 'deploy', 'upgrade', 'rollback', 'set-config')),
          caller_scope TEXT NOT NULL,
          request_key TEXT NOT NULL,
          request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
          state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed')),
          from_release_digest TEXT,
          to_release_digest TEXT,
          error_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (caller_scope, request_key)
        ) STRICT;

        CREATE INDEX gateway_operations_gateway
          ON gateway_operations (gateway_id, created_at DESC);
      `)
    },
  },
  {
    id: 'gateways/0005-recovery-intent',
    up({ exec }) {
      // The recovery intent is frozen before any target-side side effect. A
      // running operation without one (pre-0005 rows) is never guessed from
      // the gateway row alone: recovery fails closed with RECOVERY_REQUIRED.
      exec(`
        ALTER TABLE gateway_operations ADD COLUMN owner_control_instance_id TEXT;
        ALTER TABLE gateway_operations ADD COLUMN stage TEXT;
        ALTER TABLE gateway_operations ADD COLUMN config_hash TEXT;
        ALTER TABLE gateway_operations ADD COLUMN rollback_target_digest TEXT;
        ALTER TABLE gateway_operations ADD COLUMN intent_json TEXT;
        ALTER TABLE gateway_operations ADD COLUMN recovery_attempts INTEGER NOT NULL DEFAULT 0;

        CREATE INDEX gateway_operations_state
          ON gateway_operations (state, created_at ASC);
      `)
    },
  },
]

/** Every statement the gateways domain may execute. */
export const GATEWAYS_STATEMENTS = {
  get_gateway: `SELECT * FROM ${GATEWAYS_TABLE} WHERE gateway_id = ?`,
  list_gateways: `SELECT * FROM ${GATEWAYS_TABLE} ORDER BY gateway_id`,
  find_gateway_by_route: `
    SELECT * FROM ${GATEWAYS_TABLE}
    WHERE owner_control_instance_id = ? AND route_id = ?
  `,
  insert_gateway: `
    INSERT INTO ${GATEWAYS_TABLE}
      (gateway_id, deployment_mode, state, owner_control_instance_id, route_id,
       listeners_json, limits_json, host, ssh_user, ssh_port, host_key_fingerprint,
       created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  update_gateway_state: `
    UPDATE ${GATEWAYS_TABLE}
    SET state = ?, last_checked_at = ?, error_code = ?, updated_at = ?
    WHERE gateway_id = ?
  `,
  update_gateway_config: `
    UPDATE ${GATEWAYS_TABLE}
    SET route_id = ?, listeners_json = ?, limits_json = ?, updated_at = ?
    WHERE gateway_id = ?
  `,
  update_gateway_deployment: `
    UPDATE ${GATEWAYS_TABLE}
    SET current_release_digest = ?, previous_release_digest = ?,
        reboot_persistent = ?, last_status_json = ?, updated_at = ?
    WHERE gateway_id = ?
  `,
  update_gateway_error: `
    UPDATE ${GATEWAYS_TABLE}
    SET state = ?, error_code = ?, last_status_json = ?, updated_at = ?
    WHERE gateway_id = ?
  `,
  /** SSH identity is stored as a path only; key material never enters SQL. */
  update_gateway_identity_file: `
    UPDATE ${GATEWAYS_TABLE}
    SET identity_file = ?, updated_at = ?
    WHERE gateway_id = ?
  `,

  get_gateway_operation: `
    SELECT * FROM gateway_operations WHERE operation_id = ?
  `,
  get_gateway_operation_by_request: `
    SELECT * FROM gateway_operations WHERE caller_scope = ? AND request_key = ?
  `,
  list_gateway_operations: `
    SELECT * FROM gateway_operations
    WHERE gateway_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `,
  insert_gateway_operation: `
    INSERT INTO gateway_operations
      (operation_id, gateway_id, kind, caller_scope, request_key, request_hash,
       state, from_release_digest, to_release_digest, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)
  `,
  finish_gateway_operation: `
    UPDATE gateway_operations
    SET state = ?, error_code = ?, updated_at = ?
    WHERE operation_id = ? AND state = 'running'
  `,
  /** Freeze the recovery intent before any target-side side effect. */
  set_gateway_operation_intent: `
    UPDATE gateway_operations
    SET to_release_digest = ?, owner_control_instance_id = ?, stage = ?,
        config_hash = ?, rollback_target_digest = ?, intent_json = ?, updated_at = ?
    WHERE operation_id = ? AND state = 'running'
  `,
  update_gateway_operation_stage: `
    UPDATE gateway_operations
    SET stage = ?, intent_json = ?, recovery_attempts = recovery_attempts + 1, updated_at = ?
    WHERE operation_id = ? AND state = 'running'
  `,
  get_gateway_operation_by_gateway_running: `
    SELECT * FROM gateway_operations
    WHERE gateway_id = ? AND state = 'running'
    ORDER BY created_at DESC
    LIMIT 1
  `,
  list_running_gateway_operations: `
    SELECT * FROM gateway_operations
    WHERE state = 'running'
    ORDER BY created_at ASC
    LIMIT ?
  `,
  list_busy_gateways: `
    SELECT * FROM ${GATEWAYS_TABLE}
    WHERE state IN ('deploying', 'upgrading')
    ORDER BY gateway_id
  `,

  get_ticket: `SELECT * FROM ${ENROLLMENT_TICKETS_TABLE} WHERE ticket_id = ?`,
  list_tickets: `
    SELECT * FROM ${ENROLLMENT_TICKETS_TABLE}
    WHERE control_instance_id = ?
    ORDER BY created_at DESC
  `,
  list_expiring_tickets: `
    SELECT * FROM ${ENROLLMENT_TICKETS_TABLE}
    WHERE state = 'issued' AND expires_at <= ?
    ORDER BY expires_at ASC
  `,
  count_unused_tickets: `
    SELECT COUNT(*) AS n FROM ${ENROLLMENT_TICKETS_TABLE}
    WHERE control_instance_id = ? AND state = 'issued'
  `,
  count_recent_tickets: `
    SELECT COUNT(*) AS n FROM ${ENROLLMENT_TICKETS_TABLE}
    WHERE control_instance_id = ? AND created_at >= ?
  `,
  insert_ticket: `
    INSERT INTO ${ENROLLMENT_TICKETS_TABLE}
      (ticket_id, secret_hash, purpose, state, control_instance_id, route_id,
       device_id, enrollment_id, approval_revision, install_id, created_by,
       issued_at, expires_at, created_at, updated_at)
    VALUES (?, ?, ?, 'issued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  /**
   * Atomic single-use consumption. Only an unexpired `issued` row changes, so
   * two connections racing on the same ticket cannot both observe a winner.
   * The caller compares the fixed-length hash in constant time before calling;
   * this predicate keeps the state transition atomic regardless.
   */
  consume_ticket: `
    UPDATE ${ENROLLMENT_TICKETS_TABLE}
    SET state = 'consumed', claim_id = ?, consumed_at = ?, updated_at = ?
    WHERE ticket_id = ? AND secret_hash = ? AND state = 'issued' AND expires_at > ?
  `,
  revoke_ticket: `
    UPDATE ${ENROLLMENT_TICKETS_TABLE}
    SET state = 'revoked', revoked_at = ?, updated_at = ?
    WHERE ticket_id = ? AND state = 'issued'
  `,
  expire_tickets: `
    UPDATE ${ENROLLMENT_TICKETS_TABLE}
    SET state = 'expired', updated_at = ?
    WHERE state = 'issued' AND expires_at <= ?
  `,

  get_claim: `SELECT * FROM ${ENROLLMENT_CLAIMS_TABLE} WHERE attempt_id = ?`,
  get_claim_by_ticket: `
    SELECT * FROM ${ENROLLMENT_CLAIMS_TABLE} WHERE ticket_id = ?
  `,
  get_claim_by_install_slot: `
    SELECT * FROM ${ENROLLMENT_CLAIMS_TABLE}
    WHERE control_instance_id = ? AND install_id = ?
  `,
  insert_claim: `
    INSERT INTO ${ENROLLMENT_CLAIMS_TABLE}
      (attempt_id, install_id, control_instance_id, ticket_id, spki_sha256,
       spki_der_b64, claim_state, challenge_id, created_at, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
  `,
  /**
   * Claim created by the bootstrap listener. Device/enrollment/generation are
   * assigned in the same transaction, before any certificate exists, so a
   * crash between "ticket consumed" and "certificate returned" resumes the
   * *same* claim instead of minting another device.
   */
  insert_claim_bound: `
    INSERT INTO ${ENROLLMENT_CLAIMS_TABLE}
      (attempt_id, install_id, control_instance_id, ticket_id, spki_sha256,
       spki_der_b64, claim_state, challenge_id, device_id, enrollment_id,
       identity_generation, operation_id, created_at, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  mark_claim_issued: `
    UPDATE ${ENROLLMENT_CLAIMS_TABLE}
    SET claim_state = 'issued', device_id = ?, enrollment_id = ?,
        identity_generation = ?, issued_at = ?, updated_at = ?
    WHERE attempt_id = ? AND claim_state = 'pending'
  `,
  /** Issuance commit: certificate + state move together in one transaction. */
  mark_claim_issued_with_certificate: `
    UPDATE ${ENROLLMENT_CLAIMS_TABLE}
    SET claim_state = 'issued', issued_at = ?, certificate_pem = ?, updated_at = ?
    WHERE attempt_id = ? AND claim_state = 'pending'
  `,
  mark_claim_failed: `
    UPDATE ${ENROLLMENT_CLAIMS_TABLE}
    SET claim_state = 'failed', updated_at = ?
    WHERE attempt_id = ? AND claim_state = 'pending'
  `,
  expire_claim: `
    UPDATE ${ENROLLMENT_CLAIMS_TABLE}
    SET claim_state = 'expired', updated_at = ?
    WHERE attempt_id = ? AND claim_state = 'pending'
  `,
  fail_claim: `
    UPDATE ${ENROLLMENT_CLAIMS_TABLE}
    SET claim_state = 'failed', updated_at = ?
    WHERE attempt_id = ? AND claim_state = 'pending'
  `,

  get_control_instance: `
    SELECT * FROM control_instance WHERE singleton = 1
  `,
  insert_control_instance: `
    INSERT INTO control_instance
      (singleton, instance_id, ca_fingerprint_sha256, created_at, adopted_from)
    VALUES (1, ?, ?, ?, ?)
  `,
  /** Returns 1 when this serial was reserved; 0 on a concurrent collision. */
  reserve_identity_serial: `
    INSERT OR IGNORE INTO identity_serials (serial, device_id, generation, reserved_at)
    VALUES (?, ?, ?, ?)
  `,

  get_identity_generation: `
    SELECT * FROM ${IDENTITY_GENERATIONS_TABLE}
    WHERE device_id = ? AND generation = ?
  `,
  latest_identity_generation: `
    SELECT * FROM ${IDENTITY_GENERATIONS_TABLE}
    WHERE device_id = ?
    ORDER BY generation DESC
    LIMIT 1
  `,
  current_identity_generation: `
    SELECT * FROM ${IDENTITY_GENERATIONS_TABLE}
    WHERE device_id = ? AND state = 'current'
    LIMIT 1
  `,
  list_identity_generations: `
    SELECT * FROM ${IDENTITY_GENERATIONS_TABLE}
    WHERE device_id = ?
    ORDER BY generation ASC
  `,
  max_identity_generation: `
    SELECT COALESCE(MAX(generation), 0) AS generation
    FROM ${IDENTITY_GENERATIONS_TABLE}
    WHERE device_id = ?
  `,
  insert_identity_generation: `
    INSERT INTO ${IDENTITY_GENERATIONS_TABLE}
      (device_id, generation, enrollment_id, serial, spki_sha256, not_after,
       state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  set_identity_generation_state: `
    UPDATE ${IDENTITY_GENERATIONS_TABLE}
    SET state = ?, updated_at = ?
    WHERE device_id = ? AND generation = ?
  `,
  mark_identity_generation_issued: `
    UPDATE ${IDENTITY_GENERATIONS_TABLE}
    SET state = 'issued', not_after = ?, updated_at = ?
    WHERE device_id = ? AND generation = ? AND state = 'pending'
  `,
} as const

export type GatewaysStatementName = keyof typeof GATEWAYS_STATEMENTS
