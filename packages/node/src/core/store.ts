/**
 * Local node SQLite (docs/21 §1.2, §4.2): inbox-first durability, transport
 * dedupe, and the outbox used by `send()` for messageId-level send dedupe.
 *
 * The SQL handle never leaves this module. Runtime uses `node:sqlite`
 * (WAL + a simple ordered migration table) — no DSH storageDomain.
 *
 * @module @starhive/node/core/store
 */
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  canonicalJson,
  type DurableInboxStatus,
  type EnvelopeV2,
} from '@starhive/contracts'
import type { Envelope, EnvelopeType } from '@starhive/contracts'
import type { NodeCoreLogger } from './config.js'

export type InboxStatus = 'pending' | 'processed' | 'rejected' | 'failed'

export interface InboxRow {
  messageId: string
  type: EnvelopeType
  envelope: Envelope
  /** Envelope's own `sentAt` (when control sent it). */
  sentAt: string
  receivedAt: string
  status: InboxStatus
  processedAt?: string
}

/** v2 durable inbox row (same machine as control, oracle-plan §5.2). */
export interface DurableInboxRow {
  id: number
  receivedOrder: number
  peerDeviceId: string
  peerEnrollmentId: string
  admissionRevision: number | null
  messageId: string
  type: string
  envelope: EnvelopeV2
  envelopeDigest: string
  receivedAt: string
  status: DurableInboxStatus
  consumerId: string | null
  processingBootId: string | null
  retryCount: number
  nextAttemptAt: string | null
  lastErrorCode: string | null
  processedAt: string | null
}

export type DurableOutcome =
  | { readonly outcome: 'inserted'; readonly rowId: number }
  | { readonly outcome: 'duplicate'; readonly rowId: number }
  | { readonly outcome: 'conflict'; readonly existingDigest: string }

export interface OutboxRow {
  messageId: string
  type: EnvelopeType
  envelope: Envelope
  createdAt: string
  /** Set once the frame was handed to the socket (at-least-once, not ack-based). */
  deliveredAt?: string
  /** Last socket write attempt (v2; not delivery evidence). */
  lastSentAt?: string
  /** Durable peer ack (v2); the only completion evidence. */
  ackedAt?: string
  attempts: number
}

export interface Migration {
  version: number
  name: string
  up: readonly string[]
}

/**
 * Ordered, append-only migrations. Never edit a shipped migration; add a new one.
 * Version 1 is the M0 inbox/outbox schema.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'inbox-outbox',
    up: [
      // `message_id` is the PRIMARY KEY, i.e. the messageId uniqueness constraint.
      `CREATE TABLE IF NOT EXISTS inbox (
         message_id   TEXT NOT NULL PRIMARY KEY,
         type         TEXT NOT NULL,
         envelope     TEXT NOT NULL,
         sent_at      TEXT NOT NULL,
         received_at  TEXT NOT NULL,
         status       TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'processed', 'rejected', 'failed')),
         processed_at TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS inbox_status_idx ON inbox (status)`,
      `CREATE TABLE IF NOT EXISTS outbox (
         message_id TEXT NOT NULL PRIMARY KEY,
         type       TEXT NOT NULL,
         envelope   TEXT NOT NULL,
         created_at TEXT NOT NULL,
         sent_at    TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS outbox_unsent_idx ON outbox (sent_at)`,
    ],
  },
  {
    /**
     * v2 durable recovery (oracle-plan §5.2):
     * - outbox gains lastSentAt/ackedAt/attempts; only a peer ack completes it;
     * - inbox gains authenticated peer identity and the consumption state machine;
     * - v1 pending/failed rows are isolated as `legacy_unverified`, never replayed.
     */
    version: 2,
    name: 'durable-recovery-v2',
    up: [
      `ALTER TABLE outbox ADD COLUMN last_sent_at TEXT`,
      `ALTER TABLE outbox ADD COLUMN acked_at TEXT`,
      `ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
      `CREATE INDEX IF NOT EXISTS outbox_acked_idx ON outbox (acked_at)`,
      `CREATE TABLE IF NOT EXISTS inbox_v2 (
         id                    INTEGER PRIMARY KEY AUTOINCREMENT,
         peer_device_id        TEXT NOT NULL,
         peer_enrollment_id    TEXT NOT NULL,
         admission_revision    INTEGER,
         message_id            TEXT NOT NULL,
         type                  TEXT NOT NULL,
         envelope              TEXT NOT NULL,
         envelope_digest       TEXT NOT NULL,
         received_at           TEXT NOT NULL,
         status                TEXT NOT NULL DEFAULT 'pending'
                               CHECK (status IN (
                                 'pending', 'processing', 'processed', 'rejected',
                                 'retry_wait', 'recovery_required', 'legacy_unverified'
                               )),
         consumer_id           TEXT,
         processing_boot_id    TEXT,
         retry_count           INTEGER NOT NULL DEFAULT 0,
         next_attempt_at       TEXT,
         last_error_code       TEXT,
         processed_at          TEXT,
         UNIQUE (peer_device_id, message_id)
       )`,
      `CREATE INDEX IF NOT EXISTS inbox_v2_due ON inbox_v2 (status, id)`,
      `INSERT OR IGNORE INTO inbox_v2
         (peer_device_id, peer_enrollment_id, admission_revision, message_id,
          type, envelope, envelope_digest, received_at, status)
       SELECT 'control', '', NULL, message_id, type, envelope, '', received_at,
              'legacy_unverified'
       FROM inbox WHERE status IN ('pending', 'failed')`,
    ],
  },
  {
    /**
     * Historical tty queues (oracle-plan §2.5): terminal bytes must never be
     * replayed or read back. Deleting rows is not a media erase; WAL/backups/
     * SSD copies remain a documented residual.
     */
    version: 3,
    name: 'tty-queue-purge',
    up: [
      `DELETE FROM inbox WHERE type LIKE 'tty.%'`,
      `DELETE FROM outbox WHERE type LIKE 'tty.%'`,
      `DELETE FROM inbox_v2 WHERE type LIKE 'tty.%'`,
    ],
  },
]

export interface NodeStoreOptions {
  path: string
  logger?: NodeCoreLogger
  /**
   * Additional ordered migrations appended to the core set (supervisor.db).
   * The base inbox/outbox schema is shared, so both stores use the same
   * durability primitives with one writer per database file.
   */
  extraMigrations?: readonly Migration[]
}

function nowIso(): string {
  return new Date().toISOString()
}

function applyMigrations(
  db: DatabaseSync,
  logger?: NodeCoreLogger,
  extraMigrations: readonly Migration[] = [],
): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER NOT NULL PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`)

  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => Number(row.version)),
  )

  const allMigrations = [...MIGRATIONS, ...extraMigrations]
  for (const migration of [...allMigrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue

    db.exec('BEGIN')
    try {
      for (const statement of migration.up) db.exec(statement)
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, nowIso())
      db.exec('COMMIT')
      logger?.info('[starhive-node-core] applied migration', {
        version: migration.version,
        name: migration.name,
      })
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

function rowToInbox(row: Record<string, unknown>): InboxRow {
  const processedAt = row.processed_at
  return {
    messageId: String(row.message_id),
    type: String(row.type) as EnvelopeType,
    envelope: JSON.parse(String(row.envelope)) as Envelope,
    sentAt: String(row.sent_at),
    receivedAt: String(row.received_at),
    status: String(row.status) as InboxStatus,
    ...(processedAt == null ? {} : { processedAt: String(processedAt) }),
  }
}

function rowToOutbox(row: Record<string, unknown>): OutboxRow {
  const deliveredAt = row.sent_at
  const lastSentAt = row.last_sent_at
  const ackedAt = row.acked_at
  return {
    messageId: String(row.message_id),
    type: String(row.type) as EnvelopeType,
    envelope: JSON.parse(String(row.envelope)) as Envelope,
    createdAt: String(row.created_at),
    ...(deliveredAt == null ? {} : { deliveredAt: String(deliveredAt) }),
    ...(lastSentAt == null ? {} : { lastSentAt: String(lastSentAt) }),
    ...(ackedAt == null ? {} : { ackedAt: String(ackedAt) }),
    attempts: Number(row.attempts ?? 0),
  }
}

function rowToDurableInbox(row: Record<string, unknown>): DurableInboxRow {
  return {
    id: Number(row.id),
    receivedOrder: Number(row.id),
    peerDeviceId: String(row.peer_device_id),
    peerEnrollmentId: String(row.peer_enrollment_id),
    admissionRevision:
      row.admission_revision === null || row.admission_revision === undefined
        ? null
        : Number(row.admission_revision),
    messageId: String(row.message_id),
    type: String(row.type),
    envelope: JSON.parse(String(row.envelope)) as EnvelopeV2,
    envelopeDigest: String(row.envelope_digest ?? ''),
    receivedAt: String(row.received_at),
    status: String(row.status) as DurableInboxStatus,
    consumerId: row.consumer_id === null ? null : String(row.consumer_id),
    processingBootId:
      row.processing_boot_id === null ? null : String(row.processing_boot_id),
    retryCount: Number(row.retry_count ?? 0),
    nextAttemptAt: row.next_attempt_at === null ? null : String(row.next_attempt_at),
    lastErrorCode: row.last_error_code === null ? null : String(row.last_error_code),
    processedAt: row.processed_at === null ? null : String(row.processed_at),
  }
}

function envelopeDigest(envelope: unknown): string {
  return createHash('sha256').update(canonicalJson(envelope), 'utf8').digest('hex')
}

export class NodeStore {
  protected readonly db: DatabaseSync
  private closed = false

  constructor(options: NodeStoreOptions) {
    if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true })
    this.db = new DatabaseSync(options.path)
    // WAL keeps readers (future UI/diagnostics) from blocking the single writer.
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    applyMigrations(this.db, options.logger, options.extraMigrations)
  }

  // -------------------------------------------------------------------------
  // inbox
  // -------------------------------------------------------------------------

  /** `INSERT OR IGNORE`: returns `false` when the messageId was already present. */
  insertInbox(envelope: Envelope, receivedAt = nowIso()): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO inbox (message_id, type, envelope, sent_at, received_at, status)
         VALUES (?, ?, ?, ?, ?, 'pending')`,
      )
      .run(
        envelope.messageId,
        envelope.type,
        JSON.stringify(envelope),
        envelope.sentAt,
        receivedAt,
      )
    return Number(result.changes) === 1
  }

  hasInbox(messageId: string): boolean {
    return this.db
      .prepare('SELECT 1 AS present FROM inbox WHERE message_id = ?')
      .get(messageId) !== undefined
  }

  getInbox(messageId: string): InboxRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM inbox WHERE message_id = ?')
      .get(messageId)
    return row === undefined ? undefined : rowToInbox(row)
  }

  listInbox(): InboxRow[] {
    return this.db
      .prepare('SELECT * FROM inbox ORDER BY received_at, message_id')
      .all()
      .map(rowToInbox)
  }

  inboxCount(status?: InboxStatus): number {
    const row =
      status === undefined
        ? this.db.prepare('SELECT COUNT(*) AS count FROM inbox').get()
        : this.db.prepare('SELECT COUNT(*) AS count FROM inbox WHERE status = ?').get(status)
    return Number(row?.count ?? 0)
  }

  /** Status update is the only mutation of an inbox row; envelope bytes stay immutable. */
  setInboxStatus(messageId: string, status: InboxStatus, at = nowIso()): void {
    this.db
      .prepare('UPDATE inbox SET status = ?, processed_at = ? WHERE message_id = ?')
      .run(status, status === 'pending' ? null : at, messageId)
  }

  // -------------------------------------------------------------------------
  // outbox (send-side messageId dedupe; flushed on connect/reconnect)
  // -------------------------------------------------------------------------

  /** `INSERT OR IGNORE`: returns `false` when this messageId was already queued. */
  insertOutbox(envelope: Envelope, createdAt = nowIso()): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox (message_id, type, envelope, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(envelope.messageId, envelope.type, JSON.stringify(envelope), createdAt)
    return Number(result.changes) === 1
  }

  getOutbox(messageId: string): OutboxRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM outbox WHERE message_id = ?')
      .get(messageId)
    return row === undefined ? undefined : rowToOutbox(row)
  }

  listUnsentOutbox(): OutboxRow[] {
    return this.db
      .prepare('SELECT * FROM outbox WHERE sent_at IS NULL ORDER BY created_at, message_id')
      .all()
      .map(rowToOutbox)
  }

  hasUnsentOutbox(): boolean {
    return this.db
      .prepare('SELECT 1 AS present FROM outbox WHERE sent_at IS NULL LIMIT 1')
      .get() !== undefined
  }

  markOutboxSent(messageId: string, deliveredAt = nowIso()): void {
    this.db
      .prepare('UPDATE outbox SET sent_at = ? WHERE message_id = ?')
      .run(deliveredAt, messageId)
  }

  outboxCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM outbox').get()
    return Number(row?.count ?? 0)
  }

  // -------------------------------------------------------------------------
  // v2 durable inbox (authenticated peer + consumption state machine)
  // -------------------------------------------------------------------------

  /**
   * Persist one authenticated inbound v2 envelope. Duplicate keys with the same
   * canonical body are `duplicate`; a different body is `conflict`.
   */
  commitDurableInbox(
    peerDeviceId: string,
    peerEnrollmentId: string,
    admissionRevision: number | null,
    envelope: EnvelopeV2,
    receivedAt = nowIso(),
  ): DurableOutcome {
    const stored = JSON.stringify(envelope)
    const digest = envelopeDigest(envelope)
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO inbox_v2
           (peer_device_id, peer_enrollment_id, admission_revision, message_id,
            type, envelope, envelope_digest, received_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      )
      .run(
        peerDeviceId,
        peerEnrollmentId,
        admissionRevision,
        envelope.messageId,
        envelope.type,
        stored,
        digest,
        receivedAt,
      )
    if (Number(result.changes) === 1) {
      return { outcome: 'inserted', rowId: Number(result.lastInsertRowid) }
    }
    const existing = this.getDurableInbox(peerDeviceId, envelope.messageId)
    if (existing === undefined) {
      throw new Error('durable inbox insert was ignored but no existing row was found')
    }
    if (existing.envelopeDigest === digest) {
      return { outcome: 'duplicate', rowId: existing.id }
    }
    return { outcome: 'conflict', existingDigest: existing.envelopeDigest }
  }

  getDurableInbox(peerDeviceId: string, messageId: string): DurableInboxRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM inbox_v2 WHERE peer_device_id = ? AND message_id = ?')
      .get(peerDeviceId, messageId)
    return row === undefined ? undefined : rowToDurableInbox(row)
  }

  getDurableInboxById(id: number): DurableInboxRow | undefined {
    const row = this.db.prepare('SELECT * FROM inbox_v2 WHERE id = ?').get(id)
    return row === undefined ? undefined : rowToDurableInbox(row)
  }

  listDueDurableInbox(
    processingBootId: string,
    at = nowIso(),
    limit = 100,
  ): DurableInboxRow[] {
    return this.db
      .prepare(
        `SELECT * FROM inbox_v2
         WHERE status = 'pending'
            OR (status = 'retry_wait'
                AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
            OR (status = 'processing'
                AND (processing_boot_id IS NULL OR processing_boot_id <> ?))
         ORDER BY id
         LIMIT ?`,
      )
      .all(at, processingBootId, limit)
      .map(rowToDurableInbox)
  }

  claimDurableInbox(id: number, consumerId: string, bootId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE inbox_v2
         SET status = 'processing', consumer_id = ?, processing_boot_id = ?,
             next_attempt_at = NULL
         WHERE id = ? AND status IN ('pending', 'retry_wait', 'processing')`,
      )
      .run(consumerId, bootId, id)
    return Number(result.changes) === 1
  }

  markDurableInboxProcessed(id: number, at = nowIso()): void {
    this.db
      .prepare(
        `UPDATE inbox_v2
         SET status = 'processed', processed_at = ?, processing_boot_id = NULL,
             next_attempt_at = NULL, last_error_code = NULL
         WHERE id = ?`,
      )
      .run(at, id)
  }

  markDurableInboxRejected(id: number, code: string, at = nowIso()): void {
    this.db
      .prepare(
        `UPDATE inbox_v2
         SET status = 'rejected', processed_at = ?, processing_boot_id = NULL,
             next_attempt_at = NULL, last_error_code = ?
         WHERE id = ?`,
      )
      .run(at, code, id)
  }

  scheduleDurableInboxRetry(id: number, code: string, nextAttemptAt: string): void {
    this.db
      .prepare(
        `UPDATE inbox_v2
         SET status = 'retry_wait', retry_count = retry_count + 1,
             next_attempt_at = ?, processing_boot_id = NULL, last_error_code = ?
         WHERE id = ?`,
      )
      .run(nextAttemptAt, code, id)
  }

  markDurableInboxRecoveryRequired(id: number, code: string): void {
    this.db
      .prepare(
        `UPDATE inbox_v2
         SET status = 'recovery_required', processing_boot_id = NULL,
             next_attempt_at = NULL, last_error_code = ?
         WHERE id = ?`,
      )
      .run(code, id)
  }

  listBlockedDurableInbox(): DurableInboxRow[] {
    return this.db
      .prepare(
        `SELECT * FROM inbox_v2
         WHERE status IN ('recovery_required', 'legacy_unverified')
         ORDER BY id`,
      )
      .all()
      .map(rowToDurableInbox)
  }

  countDurableInbox(status?: DurableInboxStatus): number {
    const row =
      status === undefined
        ? this.db.prepare('SELECT COUNT(*) AS count FROM inbox_v2').get()
        : this.db
            .prepare('SELECT COUNT(*) AS count FROM inbox_v2 WHERE status = ?')
            .get(status)
    return Number(row?.count ?? 0)
  }

  // -------------------------------------------------------------------------
  // v2 ack-driven outbox
  // -------------------------------------------------------------------------

  /** Queue an outbound durable envelope; volatile types must not reach here. */
  insertOutboxV2(envelope: EnvelopeV2, createdAt = nowIso()): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox (message_id, type, envelope, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(envelope.messageId, envelope.type, JSON.stringify(envelope), createdAt)
    return Number(result.changes) === 1
  }

  /**
   * Rows still awaiting the peer's durable ack. A socket write does not complete
   * them: `last_sent_at` is deliberately ignored here.
   */
  listUnackedOutbox(): OutboxRow[] {
    return this.db
      .prepare('SELECT * FROM outbox WHERE acked_at IS NULL ORDER BY created_at, message_id')
      .all()
      .map(rowToOutbox)
  }

  hasUnackedOutbox(): boolean {
    return (
      this.db
        .prepare('SELECT 1 AS present FROM outbox WHERE acked_at IS NULL LIMIT 1')
        .get() !== undefined
    )
  }

  /** Record a socket write attempt (not delivery evidence). */
  markOutboxAttempt(messageId: string, at = nowIso()): void {
    this.db
      .prepare(
        `UPDATE outbox SET last_sent_at = ?, attempts = attempts + 1 WHERE message_id = ?`,
      )
      .run(at, messageId)
  }

  /** Complete a durable row only after the authenticated peer acked it. */
  markOutboxAcked(messageId: string, at = nowIso()): void {
    this.db
      .prepare('UPDATE outbox SET acked_at = ? WHERE message_id = ? AND acked_at IS NULL')
      .run(at, messageId)
  }

  /**
   * Storage-layer purge for known tty queues (v1 inbox/outbox, v2 inbox).
   * Removes rows/bodies only; it does NOT erase WAL/backups/SSD copies.
   */
  purgeTtyQueue(): { inbox: number; outbox: number; durableInbox: number } {
    const inbox = Number(
      this.db.prepare("DELETE FROM inbox WHERE type LIKE 'tty.%'").run().changes,
    )
    const outbox = Number(
      this.db.prepare("DELETE FROM outbox WHERE type LIKE 'tty.%'").run().changes,
    )
    const durableInbox = Number(
      this.db.prepare("DELETE FROM inbox_v2 WHERE type LIKE 'tty.%'").run().changes,
    )
    return { inbox, outbox, durableInbox }
  }

  // -------------------------------------------------------------------------
  // diagnostics / lifecycle
  // -------------------------------------------------------------------------

  /** Applied migration versions, for startup assertions and tests. */
  appliedMigrations(): { version: number; name: string; appliedAt: string }[] {
    return this.db
      .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version')
      .all()
      .map((row) => ({
        version: Number(row.version),
        name: String(row.name),
        appliedAt: String(row.applied_at),
      }))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
