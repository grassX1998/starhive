import type {
  PreparedStatement,
  Row,
  StoreDatabase,
  TransactionManager,
} from './database.js'
import { nowIso } from './util.js'

/** Event appended to the outbox; serialized as JSON. */
export interface OutboxEventInput {
  readonly topic: string
  readonly payload: unknown
  /**
   * Higher values drain first (docs/21 §4.4: control messages outrank bulk
   * terminal traffic). Defaults to `0`; ties keep insertion order.
   */
  readonly priority?: number
}

/** Event handed to a drain handler. */
export interface OutboxEvent {
  readonly id: number
  readonly topic: string
  readonly payload: unknown
  readonly priority: number
  /** Attempts **before** this handler invocation. */
  readonly attempts: number
}

export interface OutboxDrainResult {
  readonly sent: number
  readonly failed: number
}

export interface OutboxDrainOptions {
  /** Maximum rows examined per pass; failures are retried on a later pass. */
  readonly limit?: number
  /**
   * Only consume rows for this topic. Other domains' pending rows are neither
   * selected nor counted as failures, so independent consumers cannot grow each
   * other's attempt counts.
   */
  readonly topic?: string
}

/**
 * A row that is visible for operations but will never be delivered again
 * (currently `legacy_unverified`). Payload is included so operators can
 * identify the originating task/device without replaying it.
 */
export interface OutboxBlockedRow {
  readonly id: number
  readonly topic: string
  readonly payload: unknown
  readonly status: string
  readonly attempts: number
  readonly lastError: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * At-least-once outbound stream.
 *
 * `append` is only legal inside {@link StoreService.withTx}, which is what makes
 * "business write + outbox row + audit row" one atomic commit. `drain` is the
 * consumer loop: a row is marked `done` only after the handler resolves. A
 * throwing handler leaves the row `pending` with an incremented attempt count,
 * so the next drain retries it.
 */
export class Outbox {
  readonly #tx: TransactionManager
  readonly #insert: PreparedStatement
  readonly #selectPending: PreparedStatement
  readonly #selectPendingByTopic: PreparedStatement
  readonly #markDone: PreparedStatement
  readonly #markFailed: PreparedStatement
  readonly #quarantineByTopic: PreparedStatement
  readonly #selectBlocked: PreparedStatement
  readonly #selectBlockedByTopic: PreparedStatement

  constructor(db: StoreDatabase, tx: TransactionManager) {
    this.#tx = tx
    this.#insert = db.prepare(`
      INSERT INTO outbox (topic, payload, priority, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', 0, ?, ?)
    `)
    this.#selectPending = db.prepare(`
      SELECT id, topic, payload, priority, attempts
      FROM outbox
      WHERE status = 'pending'
      ORDER BY priority DESC, id
      LIMIT ?
    `)
    this.#selectPendingByTopic = db.prepare(`
      SELECT id, topic, payload, priority, attempts
      FROM outbox
      WHERE status = 'pending' AND topic = ?
      ORDER BY priority DESC, id
      LIMIT ?
    `)
    this.#markDone = db.prepare(`
      UPDATE outbox
      SET status = 'done', attempts = attempts + 1, last_error = NULL, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `)
    this.#markFailed = db.prepare(`
      UPDATE outbox
      SET attempts = attempts + 1, last_error = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `)
    this.#quarantineByTopic = db.prepare(`
      UPDATE outbox
      SET status = 'legacy_unverified', last_error = ?, updated_at = ?
      WHERE topic = ? AND status = 'pending'
    `)
    this.#selectBlocked = db.prepare(`
      SELECT id, topic, payload, status, attempts, last_error, created_at, updated_at
      FROM outbox
      WHERE status = 'legacy_unverified'
      ORDER BY id
    `)
    this.#selectBlockedByTopic = db.prepare(`
      SELECT id, topic, payload, status, attempts, last_error, created_at, updated_at
      FROM outbox
      WHERE status = 'legacy_unverified' AND topic = ?
      ORDER BY id
    `)
  }

  /** Append one event. Returns the outbox row id. */
  append(event: OutboxEventInput): number {
    this.#tx.requireActive('outbox.append()')
    if (event.topic.length === 0) throw new Error('outbox event topic must not be empty')
    const priority = event.priority ?? 0
    if (!Number.isInteger(priority)) {
      throw new Error('outbox event priority must be an integer')
    }
    const payload = JSON.stringify(event.payload)
    if (payload === undefined) {
      throw new Error('outbox event payload must be JSON-serializable')
    }
    const now = nowIso()
    const result = this.#insert.run(event.topic, payload, priority, now, now)
    return Number(result.lastInsertRowid)
  }

  /**
   * Deliver pending rows in id order. Each row is attempted at most once per
   * pass; failed rows stay pending and are retried by a later call.
   *
   * With `topic`, only that topic's rows are examined: a plugin sharing the
   * table (e.g. transport) never throws on, retries, or marks another domain's
   * rows.
   */
  async drain(
    handler: (event: OutboxEvent) => void | Promise<void>,
    options: OutboxDrainOptions = {},
  ): Promise<OutboxDrainResult> {
    if (this.#tx.active) {
      throw new Error('outbox.drain() must run outside a transaction')
    }
    const limit = options.limit ?? 100
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error('outbox.drain() limit must be a positive integer')
    }
    const topic = options.topic
    if (topic !== undefined && topic.length === 0) {
      throw new Error('outbox.drain() topic must not be empty')
    }

    const rows = (
      topic === undefined
        ? this.#selectPending.all(limit)
        : this.#selectPendingByTopic.all(topic, limit)
    ) as Row[]
    let sent = 0
    let failed = 0

    for (const row of rows) {
      const event: OutboxEvent = {
        id: Number(row.id),
        topic: String(row.topic),
        payload: JSON.parse(String(row.payload)) as unknown,
        priority: Number(row.priority ?? 0),
        attempts: Number(row.attempts),
      }
      try {
        await handler(event)
        this.#markDone.run(nowIso(), event.id)
        sent += 1
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.#markFailed.run(message.slice(0, 2_000), nowIso(), event.id)
        failed += 1
      }
    }

    return { sent, failed }
  }

  /**
   * Permanently isolate pending rows of one topic as `legacy_unverified`.
   *
   * Used for rows whose authorship cannot be authenticated (the v1 transport
   * topic). Isolation is one-way: the rows stay readable via {@link listBlocked}
   * but are never selected by {@link drain} again.
   */
  quarantine(topic: string, reason: string, at = nowIso()): number {
    if (topic.length === 0) throw new Error('outbox quarantine topic must not be empty')
    return Number(this.#quarantineByTopic.run(reason.slice(0, 2_000), at, topic).changes)
  }

  /** Read-only view of isolated rows (optionally one topic), oldest first. */
  listBlocked(topic?: string): OutboxBlockedRow[] {
    const rows = (
      topic === undefined ? this.#selectBlocked.all() : this.#selectBlockedByTopic.all(topic)
    ) as Row[]
    return rows.map((row) => ({
      id: Number(row.id),
      topic: String(row.topic),
      payload: JSON.parse(String(row.payload)) as unknown,
      status: String(row.status),
      attempts: Number(row.attempts),
      lastError: row.last_error === null ? null : String(row.last_error),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }))
  }
}
