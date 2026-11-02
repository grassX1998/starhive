/**
 * Supervisor-local SQLite state (gateway-plan §7.1, WP06).
 *
 * `state/supervisor.db` has exactly one writer: the supervisor process. It
 * reuses node-core's durable inbox/outbox tables/migrations (same recovery
 * machine as the business broker) and adds only supervisor-owned tables:
 *
 * - `supervisor_intent` — one local mutation intent per operationId, with the
 *   public requestHash for idempotency and a private journal column;
 * - `supervisor_mutation_lock` — a single-row per-device mutation slot;
 * - `supervisor_meta` — small scalars (last applied identity generation, …).
 *
 * Nothing here is a remote command queue: commands arrive through the durable
 * inbox and are reduced into intents by the handler.
 *
 * @module @starhive/node/supervisor/state-store
 */
import type {
  EnvelopeV2,
  MaintenanceCommandPayload,
  MaintenanceOperationKind,
} from '@starhive/contracts'
import type { NodeCoreLogger } from '../core/config.js'
import { NodeStore, type Migration } from '../core/store.js'

/** Supervisor tables start above core's 1..3 namespace. */
export const SUPERVISOR_MIGRATIONS: readonly Migration[] = [
  {
    version: 100,
    name: 'supervisor-intents',
    up: [
      `CREATE TABLE IF NOT EXISTS supervisor_intent (
         operation_id           TEXT NOT NULL PRIMARY KEY,
         request_hash           TEXT NOT NULL,
         kind                   TEXT NOT NULL,
         expected_current_digest TEXT,
         target_digest          TEXT,
         manifest_digest        TEXT,
         expected_state_version INTEGER NOT NULL,
         maintenance_epoch      TEXT NOT NULL,
         approval_revision      INTEGER NOT NULL,
         identity_generation    INTEGER NOT NULL,
         state                  TEXT NOT NULL,
         phase_seq              INTEGER NOT NULL DEFAULT 0,
         journal                TEXT NOT NULL DEFAULT '{}',
         created_at             TEXT NOT NULL,
         updated_at             TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS supervisor_intent_state_idx
         ON supervisor_intent (state)`,
      `CREATE TABLE IF NOT EXISTS supervisor_mutation_lock (
         id           INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
         operation_id TEXT,
         acquired_at  TEXT
       )`,
      `INSERT OR IGNORE INTO supervisor_mutation_lock (id, operation_id, acquired_at)
         VALUES (1, NULL, NULL)`,
      `CREATE TABLE IF NOT EXISTS supervisor_meta (
         key   TEXT NOT NULL PRIMARY KEY,
         value TEXT NOT NULL
       )`,
    ],
  },
]

export interface SupervisorIntent {
  readonly operationId: string
  readonly requestHash: string
  readonly kind: MaintenanceOperationKind
  readonly expectedCurrentDigest: string | null
  readonly targetDigest: string | null
  readonly manifestDigest: string | null
  readonly expectedStateVersion: number
  readonly maintenanceEpoch: string
  readonly approvalRevision: number
  readonly identityGeneration: number
  readonly state: string
  readonly phaseSeq: number
  readonly journal: Readonly<Record<string, unknown>>
  readonly createdAt: string
  readonly updatedAt: string
}

export type IntentRegistration =
  | { readonly outcome: 'inserted'; readonly intent: SupervisorIntent }
  | { readonly outcome: 'duplicate'; readonly intent: SupervisorIntent }
  | { readonly outcome: 'conflict'; readonly intent: SupervisorIntent }
  | { readonly outcome: 'locked'; readonly holder: string }

function nowIso(): string {
  return new Date().toISOString()
}

function parseJournal(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || value.length === 0) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** Scalar/JSON journal values only; never secrets or terminal bytes. */
function serializeJournal(value: Readonly<Record<string, unknown>> | undefined): string {
  return JSON.stringify(value ?? {})
}

/** Release digests that may still be rolled back across the current schema. */
export const RELEASE_COMPATIBILITY_META = 'releaseCompatibility'

/**
 * Schema version the broker last reported on its own ready marker. This is the
 * only source of the device's current schema version: upgrade/rollback gates
 * and compatibility-map writes all read it, never a locally defaulted value.
 */
export const BROKER_STATE_VERSION_META = 'stateVersion'

/**
 * Intent states that no longer need restart recovery. `recovery_required`,
 * `awaiting_connection`, `activating`, … stay active by design (§7.7).
 */
export const TERMINAL_INTENT_STATES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'rolled_back',
  'rollback_failed',
])

export class SupervisorStore extends NodeStore {
  constructor(options: { path: string; logger?: NodeCoreLogger }) {
    super({
      path: options.path,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      extraMigrations: SUPERVISOR_MIGRATIONS,
    })
    // Activation journals are the one place where an fsync'd commit matters:
    // the device may lose power between "journal written" and the switch.
    this.db.exec('PRAGMA synchronous = FULL')
  }

  /**
   * Atomically register an intent and take the device mutation lock.
   *
   * - same operationId + same requestHash → `duplicate` (same operation);
   * - same operationId + different hash → `conflict` (never overwritten);
   * - another operation holds the lock → `locked` (the new intent is not stored).
   */
  registerIntent(
    command: MaintenanceCommandPayload,
    at = nowIso(),
  ): IntentRegistration {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.getIntent(command.operationId)
      if (existing !== undefined) {
        this.db.exec('COMMIT')
        return {
          outcome: existing.requestHash === command.requestHash ? 'duplicate' : 'conflict',
          intent: existing,
        }
      }

      const holder = this.mutationLockHolder()
      if (holder !== undefined && holder !== command.operationId) {
        this.db.exec('ROLLBACK')
        return { outcome: 'locked', holder }
      }

      this.db
        .prepare(
          `INSERT INTO supervisor_intent
             (operation_id, request_hash, kind, expected_current_digest, target_digest,
              manifest_digest, expected_state_version, maintenance_epoch, approval_revision,
              identity_generation, state, phase_seq, journal, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', 0, ?, ?, ?)`,
        )
        .run(
          command.operationId,
          command.requestHash,
          command.kind,
          command.expectedCurrentDigest,
          command.targetDigest,
          command.manifestDigest,
          command.expectedStateVersion,
          command.maintenanceEpoch,
          command.approvalRevision,
          command.identityGeneration,
          serializeJournal(
            command.rotationPolicy === undefined
              ? undefined
              : { rotationPolicy: command.rotationPolicy },
          ),
          at,
          at,
        )
      this.db
        .prepare(
          `UPDATE supervisor_mutation_lock SET operation_id = ?, acquired_at = ? WHERE id = 1`,
        )
        .run(command.operationId, at)
      const intent = this.getIntent(command.operationId)
      if (intent === undefined) throw new Error('intent insert was not visible')
      this.db.exec('COMMIT')
      return { outcome: 'inserted', intent }
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // transaction already rolled back
      }
      throw error
    }
  }

  getIntent(operationId: string): SupervisorIntent | undefined {
    const row = this.db
      .prepare('SELECT * FROM supervisor_intent WHERE operation_id = ?')
      .get(operationId)
    if (row === undefined) return undefined
    return {
      operationId: String(row.operation_id),
      requestHash: String(row.request_hash),
      kind: String(row.kind) as MaintenanceOperationKind,
      expectedCurrentDigest: row.expected_current_digest === null
        ? null
        : String(row.expected_current_digest),
      targetDigest: row.target_digest === null ? null : String(row.target_digest),
      manifestDigest: row.manifest_digest === null ? null : String(row.manifest_digest),
      expectedStateVersion: Number(row.expected_state_version),
      maintenanceEpoch: String(row.maintenance_epoch),
      approvalRevision: Number(row.approval_revision),
      identityGeneration: Number(row.identity_generation),
      state: String(row.state),
      phaseSeq: Number(row.phase_seq),
      journal: parseJournal(row.journal),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }

  listIntents(): SupervisorIntent[] {
    return this.db
      .prepare('SELECT operation_id FROM supervisor_intent ORDER BY created_at, operation_id')
      .all()
      .map((row) => this.getIntent(String(row.operation_id)))
      .filter((intent): intent is SupervisorIntent => intent !== undefined)
  }

  /** WP08 hook: persist a phase transition (phaseSeq must be monotonic). */
  recordIntentPhase(
    operationId: string,
    state: string,
    phaseSeq: number,
    journal?: Readonly<Record<string, unknown>>,
    at = nowIso(),
  ): boolean {
    const current = this.getIntent(operationId)
    if (current === undefined) return false
    if (phaseSeq < current.phaseSeq) return false
    this.db
      .prepare(
        `UPDATE supervisor_intent
         SET state = ?, phase_seq = ?, journal = ?, updated_at = ?
         WHERE operation_id = ?`,
      )
      .run(
        state,
        phaseSeq,
        serializeJournal(journal ?? current.journal),
        at,
        operationId,
      )
    return true
  }

  mutationLockHolder(): string | undefined {
    const row = this.db
      .prepare('SELECT operation_id FROM supervisor_mutation_lock WHERE id = 1')
      .get()
    return row === undefined || row.operation_id === null
      ? undefined
      : String(row.operation_id)
  }

  /**
   * Persist a phase transition and force the SQLite WAL to disk.
   *
   * Used for the activation journal: it must be durable before launch-state is
   * rewritten, otherwise a power cut could switch the runtime without any
   * recovery record. Not for download progress (that is volatile by design).
   */
  recordIntentPhaseDurably(
    operationId: string,
    state: string,
    phaseSeq: number,
    journal: Readonly<Record<string, unknown>>,
    at = nowIso(),
  ): boolean {
    const applied = this.recordIntentPhase(operationId, state, phaseSeq, journal, at)
    if (!applied) return false
    // `checkpoint(FULL)` truncates+fsyncs the WAL and syncs the main database.
    this.db.exec('PRAGMA wal_checkpoint(FULL)')
    return true
  }

  /** Mutation-lock holder's persisted kind/state, for IPC status diagnostics. */
  activeIntents(): SupervisorIntent[] {
    return this.listIntents().filter((intent) => !TERMINAL_INTENT_STATES.has(intent.state))
  }

  /**
   * Close a rollback in one SQLite transaction: terminal intent state + its
   * durable `maintenance.result` envelope + the mutation-lock release.
   *
   * The old sequence (terminal commit, then outbox insert, then unlock) had a
   * crash window where control could never receive the terminal fact. Here the
   * lock holder must still be this operation; a mismatch is refused instead of
   * overwriting another operation's evidence.
   *
   * Returns `false` when the intent is missing, the phase sequence regressed,
   * or the mutation lock belongs to someone else. Nothing is written then.
   */
  finalizeIntentWithReceipt(options: {
    readonly operationId: string
    readonly state: string
    readonly phaseSeq: number
    readonly journal: Readonly<Record<string, unknown>>
    readonly envelope: EnvelopeV2
    readonly at?: string
  }): boolean {
    const at = options.at ?? nowIso()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const current = this.getIntent(options.operationId)
      if (
        current === undefined ||
        options.phaseSeq < current.phaseSeq ||
        this.mutationLockHolder() !== options.operationId
      ) {
        this.db.exec('ROLLBACK')
        return false
      }
      this.db
        .prepare(
          `UPDATE supervisor_intent
           SET state = ?, phase_seq = ?, journal = ?, updated_at = ?
           WHERE operation_id = ?`,
        )
        .run(
          options.state,
          options.phaseSeq,
          serializeJournal(options.journal),
          at,
          options.operationId,
        )
      this.insertOutboxV2(options.envelope, at)
      this.releaseMutationLock(options.operationId, at)
      // With synchronous=FULL the COMMIT itself is durable; the checkpoint only
      // truncates the WAL and cannot reopen the terminal/receipt window.
      this.db.exec('COMMIT')
      this.db.exec('PRAGMA wal_checkpoint(FULL)')
      return true
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // transaction already rolled back
      }
      throw error
    }
  }

  /**
   * Persist the schema version the broker reported on its ready marker.
   *
   * Returns `true` only when a valid non-negative safe integer was written.
   * The ready marker is the sole runtime proof of the schema the device
   * actually runs; callers must not invent a default when it is absent.
   */
  recordBrokerStateVersion(stateVersion: number | undefined): boolean {
    if (
      stateVersion === undefined ||
      !Number.isSafeInteger(stateVersion) ||
      stateVersion < 0
    ) {
      return false
    }
    this.setMeta(BROKER_STATE_VERSION_META, String(stateVersion))
    return true
  }

  /** Current device schema version, as last reported by the broker's marker. */
  brokerStateVersion(): number | undefined {
    const raw = this.getMeta(BROKER_STATE_VERSION_META)
    if (raw === undefined) return undefined
    const value = Number(raw)
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }

  /**
   * Record the highest state version a release was observed running with.
   * Rollback only proceeds when the current schema version is covered.
   */
  recordReleaseCompatibility(releaseDigest: string, stateVersion: number): void {
    const map = this.releaseCompatibility()
    const previous = map[releaseDigest]
    if (previous !== undefined && previous >= stateVersion) return
    map[releaseDigest] = stateVersion
    this.setMeta(RELEASE_COMPATIBILITY_META, JSON.stringify(map))
  }

  releaseCompatibility(): Record<string, number> {
    const raw = this.getMeta(RELEASE_COMPATIBILITY_META)
    if (raw === undefined) return {}
    try {
      const parsed = JSON.parse(raw) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
      const map: Record<string, number> = {}
      for (const [digest, value] of Object.entries(parsed)) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
          map[digest] = value
        }
      }
      return map
    } catch {
      return {}
    }
  }

  releaseMutationLock(operationId: string, at = nowIso()): boolean {
    const result = this.db
      .prepare(
        `UPDATE supervisor_mutation_lock
         SET operation_id = NULL, acquired_at = NULL
         WHERE id = 1 AND operation_id = ?`,
      )
      .run(operationId)
    void at
    return Number(result.changes) === 1
  }

  getMeta(key: string): string | undefined {
    const row = this.db
      .prepare('SELECT value FROM supervisor_meta WHERE key = ?')
      .get(key)
    return row === undefined ? undefined : String(row.value)
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO supervisor_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value)
  }
}
