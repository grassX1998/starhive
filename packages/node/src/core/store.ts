/**
 * Local node SQLite (docs/21 §1.2, §4.2): inbox-first durability, transport
 * dedupe, and the outbox used by `send()` for messageId-level send dedupe.
 *
 * The SQL handle never leaves this module. Runtime uses `node:sqlite`
 * (WAL + a simple ordered migration table) — no DSH storageDomain.
 *
 * @module @starhive/node/core/store
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

export interface OutboxRow {
  messageId: string
  type: EnvelopeType
  envelope: Envelope
  createdAt: string
  /** Set once the frame was handed to the socket (at-least-once, not ack-based). */
  deliveredAt?: string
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
]

export interface NodeStoreOptions {
  path: string
  logger?: NodeCoreLogger
}

function nowIso(): string {
  return new Date().toISOString()
}

function applyMigrations(db: DatabaseSync, logger?: NodeCoreLogger): void {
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

  for (const migration of [...MIGRATIONS].sort((a, b) => a.version - b.version)) {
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
  return {
    messageId: String(row.message_id),
    type: String(row.type) as EnvelopeType,
    envelope: JSON.parse(String(row.envelope)) as Envelope,
    createdAt: String(row.created_at),
    ...(deliveredAt == null ? {} : { deliveredAt: String(deliveredAt) }),
  }
}

export class NodeStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(options: NodeStoreOptions) {
    if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true })
    this.db = new DatabaseSync(options.path)
    // WAL keeps readers (future UI/diagnostics) from blocking the single writer.
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    applyMigrations(this.db, options.logger)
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
