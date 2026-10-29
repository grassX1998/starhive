/**
 * Local lease + receipt ledger for node-exec (docs/21 §4.2, §4.3).
 *
 * The ledger is the crash-recovery source of truth: a `started`/`running` row
 * with no live execution after restart becomes `uncertainty`, never an automatic
 * retry. Receipts are keyed `(taskId, kind)` and their messageId is derived
 * deterministically from `taskId + attemptId + kind`, so re-sending the same
 * evidence after a reconnect cannot mint a second wire identity. The fencing
 * token is retained locally (docs/21 §4.2: attemptId is the M1 wire authority).
 *
 * SQLite is opened on its own file so node-core's store handle remains private
 * to node-core; both use WAL and a short busy timeout.
 *
 * @module @starhive/node/exec/lease-store
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  projectedEventSchema,
  receiptEvidenceSchema,
  type AttemptId,
  type ProjectedEvent,
  type ReceiptEvidence,
  type TaskId,
} from '@starhive/contracts'
import { ExecError } from './errors.js'
import type { ExecLogger, ExecMode, ExecResultSummary } from './types.js'

export type LeaseStatus =
  | 'started'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'uncertain'

/** Terminal receipt kinds this ledger can hold (one per task). */
export type StoredReceiptKind =
  | 'started'
  | 'result'
  | 'stop'
  | 'cancel_before_execution'
  | 'uncertainty'

export interface LeaseRow {
  taskId: string
  attemptId: string
  token: number
  runtime: string
  mode: ExecMode
  status: LeaseStatus
  dispatchMessageId?: string
  startedAt: string
  updatedAt: string
  resultSummary?: ExecResultSummary
}

export interface ReceiptRow {
  taskId: string
  attemptId: string
  kind: StoredReceiptKind
  messageId: string
  evidence: ReceiptEvidence
  createdAt: string
}

export type ClaimFailure =
  | 'no_lease'
  | 'stale_attempt'
  | 'already_terminal'
  | 'illegal_evidence'

export type ClaimResult =
  | { ok: true; lease: LeaseRow; receipt: ReceiptRow }
  | { ok: false; reason: ClaimFailure; status?: LeaseStatus }

export type RevokeResult =
  | { ok: true; lease: LeaseRow; receipt: ReceiptRow }
  | { ok: false; reason: ClaimFailure; status?: LeaseStatus }

export interface StreamCursorRow {
  streamId: string
  epoch: number
  seq: number
  updatedAt: string
}

const MIGRATIONS: readonly { version: number; name: string; up: readonly string[] }[] = [
  {
    version: 1,
    name: 'exec-lease-receipts',
    up: [
      `CREATE TABLE IF NOT EXISTS exec_leases (
         task_id             TEXT NOT NULL PRIMARY KEY,
         attempt_id          TEXT NOT NULL,
         token               INTEGER NOT NULL CHECK (token > 0),
         runtime             TEXT NOT NULL,
         mode                TEXT NOT NULL
                             CHECK (mode IN ('dsh', 'command', 'unsupported', 'pending')),
         status              TEXT NOT NULL
                             CHECK (status IN ('started', 'running', 'succeeded',
                                               'failed', 'cancelled', 'uncertain')),
         dispatch_message_id TEXT,
         started_at          TEXT NOT NULL,
         updated_at          TEXT NOT NULL,
         result_summary      TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS exec_leases_status_idx ON exec_leases (status)`,
      `CREATE TABLE IF NOT EXISTS exec_receipts (
         task_id    TEXT NOT NULL,
         attempt_id TEXT NOT NULL,
         kind       TEXT NOT NULL
                    CHECK (kind IN ('started', 'result', 'stop',
                                    'cancel_before_execution', 'uncertainty')),
         message_id TEXT NOT NULL UNIQUE,
         evidence   TEXT NOT NULL,
         created_at TEXT NOT NULL,
         PRIMARY KEY (task_id, kind)
       )`,
      `CREATE TABLE IF NOT EXISTS exec_stream_cursors (
         stream_id  TEXT NOT NULL PRIMARY KEY,
         epoch      INTEGER NOT NULL DEFAULT 0,
         seq        INTEGER NOT NULL,
         updated_at TEXT NOT NULL
       )`,
    ],
  },
  {
    version: 2,
    name: 'exec-stream-events',
    up: [
      // Durable projection used by sync.reconcile. The live `event.batch`
      // outbox can be lost ("sent" is not an ack); this ledger is the source
      // that lets a reconnecting control re-read a contiguous range.
      `CREATE TABLE IF NOT EXISTS exec_stream_events (
         stream_id   TEXT NOT NULL,
         epoch       INTEGER NOT NULL,
         seq         INTEGER NOT NULL,
         type        TEXT NOT NULL,
         occurred_at TEXT NOT NULL,
         data        TEXT NOT NULL,
         PRIMARY KEY (stream_id, epoch, seq)
       )`,
      `CREATE INDEX IF NOT EXISTS exec_stream_events_seq_idx
         ON exec_stream_events (stream_id, epoch, seq)`,
    ],
  },
]

/** Deterministic receipt identity: one wire message per (task, attempt, kind). */
export function receiptMessageId(
  taskId: string,
  attemptId: string,
  kind: StoredReceiptKind,
): string {
  return `receipt:${taskId}:${attemptId}:${kind}`
}

function nowIso(): string {
  return new Date().toISOString()
}

function toNumber(value: unknown): number {
  return Number(value ?? 0)
}

function parseSummary(raw: unknown): ExecResultSummary | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    return JSON.parse(raw) as ExecResultSummary
  } catch {
    return undefined
  }
}

function rowToLease(row: Record<string, unknown>): LeaseRow {
  const resultSummary = parseSummary(row.result_summary)
  return {
    taskId: String(row.task_id),
    attemptId: String(row.attempt_id),
    token: toNumber(row.token),
    runtime: String(row.runtime),
    mode: String(row.mode) as ExecMode,
    status: String(row.status) as LeaseStatus,
    ...(row.dispatch_message_id == null
      ? {}
      : { dispatchMessageId: String(row.dispatch_message_id) }),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    ...(resultSummary === undefined ? {} : { resultSummary }),
  }
}

function rowToProjectedEvent(row: Record<string, unknown>): ProjectedEvent {
  let data: unknown
  try {
    data = JSON.parse(String(row.data))
  } catch {
    data = {}
  }
  return projectedEventSchema.parse({
    streamId: String(row.stream_id),
    epoch: toNumber(row.epoch),
    seq: toNumber(row.seq),
    type: String(row.type),
    occurredAt: String(row.occurred_at),
    data: typeof data === 'object' && data !== null && !Array.isArray(data) ? data : {},
  })
}

function rowToReceipt(row: Record<string, unknown>): ReceiptRow {  const evidence = receiptEvidenceSchema.safeParse(JSON.parse(String(row.evidence)))
  if (!evidence.success) {
    throw new ExecError('invalid_dispatch', `stored receipt evidence is invalid: ${String(row.task_id)}`)
  }
  return {
    taskId: String(row.task_id),
    attemptId: String(row.attempt_id),
    kind: String(row.kind) as StoredReceiptKind,
    messageId: String(row.message_id),
    evidence: evidence.data,
    createdAt: String(row.created_at),
  }
}

export interface ExecStoreOptions {
  path: string
  logger?: ExecLogger
}

/** Synchronous SQLite ledger; the handle never leaves this module. */
export class ExecStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(options: ExecStoreOptions) {
    if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true })
    this.db = new DatabaseSync(options.path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.applyMigrations(options.logger)
  }

  private applyMigrations(logger?: ExecLogger): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS exec_migrations (
      version    INTEGER NOT NULL PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`)
    const applied = new Set(
      this.db
        .prepare('SELECT version FROM exec_migrations')
        .all()
        .map((row) => toNumber(row.version)),
    )
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue
      this.transaction(() => {
        for (const statement of migration.up) this.db.exec(statement)
        this.db
          .prepare('INSERT INTO exec_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, nowIso())
      })
      logger?.info('[starhive-node-exec] applied lease migration', {
        version: migration.version,
        name: migration.name,
      })
    }
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // The original error is the useful one.
      }
      throw error
    }
  }

  appliedMigrations(): { version: number; name: string; appliedAt: string }[] {
    return this.db
      .prepare('SELECT version, name, applied_at FROM exec_migrations ORDER BY version')
      .all()
      .map((row) => ({
        version: toNumber(row.version),
        name: String(row.name),
        appliedAt: String(row.applied_at),
      }))
  }

  // -------------------------------------------------------------------------
  // leases
  // -------------------------------------------------------------------------

  hasLease(taskId: string): boolean {
    return this.db.prepare('SELECT 1 AS present FROM exec_leases WHERE task_id = ?').get(taskId) !== undefined
  }

  getLease(taskId: string): LeaseRow | undefined {
    const row = this.db.prepare('SELECT * FROM exec_leases WHERE task_id = ?').get(taskId)
    return row === undefined ? undefined : rowToLease(row)
  }

  listLeases(): LeaseRow[] {
    return this.db
      .prepare('SELECT * FROM exec_leases ORDER BY started_at, task_id')
      .all()
      .map(rowToLease)
  }

  /** Rows that were executing (or about to) when the previous process died. */
  listRecoverable(): LeaseRow[] {
    return this.db
      .prepare(`SELECT * FROM exec_leases WHERE status IN ('started', 'running') ORDER BY started_at`)
      .all()
      .map(rowToLease)
  }

  /**
   * Create the lease for a new attempt, or return the existing one.
   *
   * The caller has already checked that no terminal receipt exists, so an
   * existing row here means a concurrent duplicate dispatch; no new attempt is
   * minted.
   */
  createLease(input: {
    taskId: string
    attemptId: string
    runtime: string
    mode: ExecMode
    dispatchMessageId?: string
  }): LeaseRow {
    return this.transaction(() => {
      const existing = this.getLease(input.taskId)
      if (existing !== undefined) return existing
      const max = this.db
        .prepare('SELECT COALESCE(MAX(token), 0) AS max_token FROM exec_leases WHERE task_id = ?')
        .get(input.taskId)
      const token = toNumber(max?.max_token) + 1
      const at = nowIso()
      this.db
        .prepare(
          `INSERT INTO exec_leases
             (task_id, attempt_id, token, runtime, mode, status, dispatch_message_id, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'started', ?, ?, ?)`,
        )
        .run(
          input.taskId,
          input.attemptId,
          token,
          input.runtime,
          input.mode,
          input.dispatchMessageId ?? null,
          at,
          at,
        )
      const lease = this.getLease(input.taskId)
      if (lease === undefined) throw new ExecError('command_failed', 'lease insert failed')
      return lease
    })
  }

  /** Flip `started` to `running`; returns false when the attempt is stale. */
  markRunning(taskId: string, attemptId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE exec_leases SET status = 'running', updated_at = ?
         WHERE task_id = ? AND attempt_id = ? AND status = 'started'`,
      )
      .run(nowIso(), taskId, attemptId)
    return toNumber(result.changes) === 1
  }

  /**
   * Claim one terminal transition atomically and persist its receipt.
   *
   * Allowed edges mirror docs/21 §4.3: result/stop/uncertainty come from
   * started/running; cancel-before-execution only from started. `uncertain` is
   * itself a sink here — resolution belongs to control (human/verification).
   */
  claimTerminal(input: {
    taskId: string
    attemptId: string
    evidence: ReceiptEvidence
    summary?: ExecResultSummary
  }): ClaimResult {
    return this.transaction((): ClaimResult => {
      const lease = this.getLease(input.taskId)
      if (lease === undefined) return { ok: false, reason: 'no_lease' }
      if (lease.attemptId !== input.attemptId) {
        return { ok: false, reason: 'stale_attempt', status: lease.status }
      }
      if (!isExecuting(lease.status)) {
        return { ok: false, reason: 'already_terminal', status: lease.status }
      }
      const next = nextStatus(lease.status, input.evidence)
      if (next === undefined) {
        return { ok: false, reason: 'illegal_evidence', status: lease.status }
      }
      const at = nowIso()
      this.db
        .prepare(
          `UPDATE exec_leases SET status = ?, updated_at = ?, result_summary = ?
           WHERE task_id = ? AND attempt_id = ?`,
        )
        .run(
          next,
          at,
          input.summary === undefined ? null : JSON.stringify(input.summary),
          input.taskId,
          input.attemptId,
        )
      const receipt = this.insertReceipt({
        taskId: input.taskId,
        attemptId: input.attemptId,
        kind: receiptKind(input.evidence),
        evidence: input.evidence,
        at,
      })
      const updated = this.getLease(input.taskId)
      if (updated === undefined) throw new ExecError('command_failed', 'lease disappeared during claim')
      return { ok: true, lease: updated, receipt }
    })
  }

  /**
   * Persist a cancellation that arrived before execution started.
   *
   * With no lease the revocation row itself is the durable marker a late
   * dispatch consults. With a `started` lease the same attempt is cancelled
   * atomically. A `running`/terminal/uncertain lease is not revocable this way.
   */
  revokeBeforeExecution(input: {
    taskId: string
    attemptId: string
    reason?: string
  }): RevokeResult {
    return this.transaction((): RevokeResult => {
      const at = nowIso()
      let lease = this.getLease(input.taskId)
      if (lease !== undefined) {
        if (lease.attemptId !== input.attemptId) {
          return { ok: false, reason: 'stale_attempt', status: lease.status }
        }
        if (lease.status !== 'started') {
          const existing = this.getReceipt(input.taskId, 'cancel_before_execution')
          if (existing !== undefined) {
            return { ok: true, lease, receipt: existing }
          }
          return { ok: false, reason: 'already_terminal', status: lease.status }
        }
        this.db
          .prepare(
            `UPDATE exec_leases SET status = 'cancelled', updated_at = ?, result_summary = ?
             WHERE task_id = ? AND attempt_id = ?`,
          )
          .run(
            at,
            JSON.stringify({ mode: lease.mode, error: input.reason ?? 'cancel_before_execution' }),
            input.taskId,
            input.attemptId,
          )
        lease = this.getLease(input.taskId)
      } else {
        const token = toNumber(
          this.db
            .prepare('SELECT COALESCE(MAX(token), 0) AS max_token FROM exec_leases WHERE task_id = ?')
            .get(input.taskId)?.max_token,
        ) + 1
        this.db
          .prepare(
            `INSERT INTO exec_leases
               (task_id, attempt_id, token, runtime, mode, status, dispatch_message_id, started_at, updated_at, result_summary)
             VALUES (?, ?, ?, 'unknown', 'pending', 'cancelled', NULL, ?, ?, ?)`,
          )
          .run(
            input.taskId,
            input.attemptId,
            token,
            at,
            at,
            JSON.stringify({ mode: 'pending', error: input.reason ?? 'cancel_before_execution' }),
          )
        lease = this.getLease(input.taskId)
      }
      if (lease === undefined) throw new ExecError('command_failed', 'revocation lease missing')
      const receipt = this.insertReceipt({
        taskId: input.taskId,
        attemptId: input.attemptId,
        kind: 'cancel_before_execution',
        evidence: { kind: 'cancel_before_execution' },
        at,
      })
      return { ok: true, lease, receipt }
    })
  }

  // -------------------------------------------------------------------------
  // receipts
  // -------------------------------------------------------------------------

  /** Persist one non-transition receipt (`started`); idempotent by (task, kind). */
  recordReceipt(input: {
    taskId: string
    attemptId: string
    kind: StoredReceiptKind
    evidence: ReceiptEvidence
  }): ReceiptRow {
    return this.insertReceipt({ ...input, at: nowIso() })
  }

  getReceipt(taskId: string, kind: StoredReceiptKind): ReceiptRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM exec_receipts WHERE task_id = ? AND kind = ?')
      .get(taskId, kind)
    return row === undefined ? undefined : rowToReceipt(row)
  }

  listReceipts(taskId: string): ReceiptRow[] {
    return this.db
      .prepare('SELECT * FROM exec_receipts WHERE task_id = ? ORDER BY created_at, kind')
      .all(taskId)
      .map(rowToReceipt)
  }

  /** The single terminal receipt (result/stop/cancel-before/uncertainty). */
  getTerminalReceipt(taskId: string): ReceiptRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM exec_receipts
         WHERE task_id = ? AND kind IN ('result', 'stop', 'cancel_before_execution', 'uncertainty')
         ORDER BY created_at LIMIT 1`,
      )
      .get(taskId)
    return row === undefined ? undefined : rowToReceipt(row)
  }

  private insertReceipt(input: {
    taskId: string
    attemptId: string
    kind: StoredReceiptKind
    evidence: ReceiptEvidence
    at: string
  }): ReceiptRow {
    const messageId = receiptMessageId(input.taskId, input.attemptId, input.kind)
    this.db
      .prepare(
        `INSERT OR IGNORE INTO exec_receipts
           (task_id, attempt_id, kind, message_id, evidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.attemptId,
        input.kind,
        messageId,
        JSON.stringify(input.evidence),
        input.at,
      )
    const stored = this.getReceipt(input.taskId, input.kind)
    if (stored === undefined) throw new ExecError('command_failed', 'receipt insert failed')
    return stored
  }

  // -------------------------------------------------------------------------
  // stream cursors (event.batch)
  // -------------------------------------------------------------------------

  getStreamCursor(streamId: string): StreamCursorRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM exec_stream_cursors WHERE stream_id = ?')
      .get(streamId)
    if (row === undefined) return undefined
    return {
      streamId: String(row.stream_id),
      epoch: toNumber(row.epoch),
      seq: toNumber(row.seq),
      updatedAt: String(row.updated_at),
    }
  }

  setStreamCursor(streamId: string, seq: number, epoch: number): void {
    this.db
      .prepare(
        `INSERT INTO exec_stream_cursors (stream_id, epoch, seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(stream_id) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq,
                                              updated_at = excluded.updated_at`,
      )
      .run(streamId, epoch, seq, nowIso())
  }

  // -------------------------------------------------------------------------
  // projected events (sync.reconcile source)
  // -------------------------------------------------------------------------

  /** Persist projected events before they are sent; re-insertion is a no-op. */
  appendStreamEvents(events: readonly ProjectedEvent[]): void {
    if (events.length === 0) return
    const statement = this.db.prepare(
      `INSERT OR IGNORE INTO exec_stream_events
         (stream_id, epoch, seq, type, occurred_at, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    this.db.exec('BEGIN')
    try {
      for (const event of events) {
        statement.run(
          event.streamId,
          event.epoch,
          event.seq,
          event.type,
          event.occurredAt,
          JSON.stringify(event.data),
        )
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Epoch most recently recorded for a stream (the cursor winner if present). */
  latestStreamEpoch(streamId: string): number | undefined {
    const cursor = this.getStreamCursor(streamId)
    if (cursor !== undefined) return cursor.epoch
    const row = this.db
      .prepare('SELECT MAX(epoch) AS epoch FROM exec_stream_events WHERE stream_id = ?')
      .get(streamId)
    return row?.epoch == null ? undefined : toNumber(row.epoch)
  }

  /** Candidate range from `fromSeq`, ordered by sequence. */
  listStreamEvents(
    streamId: string,
    fromSeq: number,
    limit: number,
    epoch?: number,
  ): ProjectedEvent[] {
    if (limit <= 0) return []
    const rows =
      epoch === undefined
        ? this.db
            .prepare(
              `SELECT stream_id, epoch, seq, type, occurred_at, data
                 FROM exec_stream_events
                WHERE stream_id = ? AND seq >= ?
                ORDER BY epoch, seq LIMIT ?`,
            )
            .all(streamId, fromSeq, limit)
        : this.db
            .prepare(
              `SELECT stream_id, epoch, seq, type, occurred_at, data
                 FROM exec_stream_events
                WHERE stream_id = ? AND epoch = ? AND seq >= ?
                ORDER BY seq LIMIT ?`,
            )
            .all(streamId, epoch, fromSeq, limit)
    return rows.map((row) => rowToProjectedEvent(row))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

function isExecuting(status: LeaseStatus): boolean {
  return status === 'started' || status === 'running'
}

function nextStatus(status: LeaseStatus, evidence: ReceiptEvidence): LeaseStatus | undefined {
  switch (evidence.kind) {
    case 'result':
      return evidence.outcome
    case 'stop':
      return 'cancelled'
    case 'uncertainty':
      return 'uncertain'
    case 'cancel_before_execution':
      return status === 'started' ? 'cancelled' : undefined
    default:
      // `started` and `resolution` are not terminal transitions on the node.
      return undefined
  }
}

function receiptKind(evidence: ReceiptEvidence): StoredReceiptKind {
  switch (evidence.kind) {
    case 'started':
      return 'started'
    case 'result':
      return 'result'
    case 'stop':
      return 'stop'
    case 'cancel_before_execution':
      return 'cancel_before_execution'
    case 'uncertainty':
      return 'uncertainty'
    case 'resolution':
      throw new ExecError('invalid_dispatch', 'node-exec must not emit a resolution receipt')
  }
}
