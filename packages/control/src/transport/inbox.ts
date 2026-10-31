/**
 * control-side inbox (docs/21 §4.2, oracle-plan §5.2).
 *
 * Two generations live side by side:
 *
 * - `transport_inbox` is the v1 table. It only proves "this messageId was seen";
 *   rows have no authenticated peer, so they are never trusted as work again.
 * - `transport_durable_inbox` is the v2 table. It stores the authenticated
 *   peer/enrollment/admission revision at receive time (never from payload), a
 *   canonical envelope digest, receive order and the full consumption state
 *   machine `pending → processing → processed | rejected | retry_wait |
 *   recovery_required`. The unique key is `(peer_device_id, message_id)` so two
 *   devices cannot collide on a messageId.
 *
 * The v1 table is migrated once: pending/failed rows become
 * `legacy_unverified` and are never replayed. Processed v1 rows stay readable in
 * the old table only.
 *
 * @module @starhive/control/transport/inbox
 */
import { createHash } from 'node:crypto'
import {
  canonicalJson,
  type DurableInboxStatus,
  type EnvelopeV2,
} from '@starhive/contracts'
import type { Envelope } from '@starhive/contracts'
import type { Migration, RepositoryHandle, StoreService } from '../core/store/index.js'

/** Repository name registered with the single-writer store. */
export const TRANSPORT_INBOX_REPOSITORY = 'transport'

/** Table owned by this repository; migrations are namespaced by plugin. */
export const TRANSPORT_INBOX_TABLE = 'transport_inbox'

/** v2 durable inbox; the only table drained for business work. */
export const TRANSPORT_DURABLE_INBOX_TABLE = 'transport_durable_inbox'

/** v1 status kept for the legacy table only. */
export type TransportInboxStatus = 'pending' | 'processed' | 'failed'

/** One v2 durable row as returned by {@link TransportInbox}. */
export interface DurableInboxRow {
  readonly id: number
  /** Receive order (monotonic per database). */
  readonly receivedOrder: number
  readonly peerDeviceId: string
  readonly peerEnrollmentId: string
  readonly admissionRevision: number | null
  /** Authenticated channel that delivered the message (`node` by default). */
  readonly channel: string
  /** Boot identity declared at register. */
  readonly bootId: string
  /** Admission epoch of the delivering connection. */
  readonly connectionEpoch: string
  readonly messageId: string
  readonly type: string
  readonly envelope: EnvelopeV2
  readonly envelopeDigest: string
  readonly receivedAt: string
  readonly status: DurableInboxStatus
  readonly consumerId: string | null
  readonly processingBootId: string | null
  readonly retryCount: number
  readonly nextAttemptAt: string | null
  readonly lastErrorCode: string | null
  readonly processedAt: string | null
}

/** Outcome of committing one inbound durable envelope. */
export type DurableCommitResult =
  | { readonly outcome: 'inserted'; readonly rowId: number }
  | { readonly outcome: 'duplicate'; readonly rowId: number }
  | { readonly outcome: 'conflict'; readonly existingDigest: string }

/** Durable inbox schema, applied through `StoreService.registerRepository`. */
export const TRANSPORT_INBOX_MIGRATIONS: readonly Migration[] = [
  {
    id: 'transport/0001-inbox',
    up({ exec }) {
      exec(`
        CREATE TABLE ${TRANSPORT_INBOX_TABLE} (
          message_id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          envelope TEXT NOT NULL,
          sent_at TEXT NOT NULL,
          received_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'processed', 'failed')),
          processed_at TEXT
        ) STRICT;

        CREATE INDEX transport_inbox_status ON ${TRANSPORT_INBOX_TABLE} (status);
      `)
    },
  },
  {
    id: 'transport/0002-durable-inbox-v2',
    up({ exec }) {
      exec(`
        CREATE TABLE ${TRANSPORT_DURABLE_INBOX_TABLE} (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          peer_device_id TEXT NOT NULL,
          peer_enrollment_id TEXT NOT NULL,
          admission_revision INTEGER,
          message_id TEXT NOT NULL,
          type TEXT NOT NULL,
          envelope TEXT NOT NULL,
          envelope_digest TEXT NOT NULL,
          received_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN (
              'pending', 'processing', 'processed', 'rejected',
              'retry_wait', 'recovery_required', 'legacy_unverified'
            )),
          consumer_id TEXT,
          processing_boot_id TEXT,
          retry_count INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT,
          last_error_code TEXT,
          processed_at TEXT,
          UNIQUE (peer_device_id, message_id)
        ) STRICT;

        CREATE INDEX transport_durable_inbox_due
          ON ${TRANSPORT_DURABLE_INBOX_TABLE} (status, id);
        CREATE INDEX transport_durable_inbox_peer
          ON ${TRANSPORT_DURABLE_INBOX_TABLE} (peer_device_id, message_id);

        -- v1 rows have no authenticated peer: isolate, never replay.
        INSERT OR IGNORE INTO ${TRANSPORT_DURABLE_INBOX_TABLE}
          (peer_device_id, peer_enrollment_id, admission_revision, message_id,
           type, envelope, envelope_digest, received_at, status)
        SELECT '', '', NULL, message_id, type, envelope, '', received_at, 'legacy_unverified'
        FROM ${TRANSPORT_INBOX_TABLE}
        WHERE status IN ('pending', 'failed');
      `)
    },
  },
  {
    /**
     * Historical tty queues (oracle-plan §2.5): v1 tty bytes never become work
     * again. Deleting SQLite rows is not a media erase; backups/SSD copies are
     * reported as residual by the migration assertion script.
     */
    id: 'transport/0003-tty-queue-purge',
    up({ exec }) {
      exec(`
        DELETE FROM ${TRANSPORT_INBOX_TABLE} WHERE type LIKE 'tty.%';
        DELETE FROM ${TRANSPORT_DURABLE_INBOX_TABLE} WHERE type LIKE 'tty.%';
        DELETE FROM outbox
          WHERE topic IN ('transport.envelope', 'transport.envelope.v2')
            AND payload LIKE '%"type":"tty.%';
      `)
    },
  },
  {
    /**
     * WP02: persist the authenticated peer context with durable work. The
     * connection may be gone by drain time, so epoch/channel/bootId must be
     * carried by the row instead of re-derived from the live socket.
     */
    id: 'transport/0004-durable-peer-context',
    up({ exec }) {
      exec(`
        ALTER TABLE ${TRANSPORT_DURABLE_INBOX_TABLE}
          ADD COLUMN channel TEXT NOT NULL DEFAULT 'node';
        ALTER TABLE ${TRANSPORT_DURABLE_INBOX_TABLE}
          ADD COLUMN boot_id TEXT NOT NULL DEFAULT '';
        ALTER TABLE ${TRANSPORT_DURABLE_INBOX_TABLE}
          ADD COLUMN connection_epoch TEXT NOT NULL DEFAULT '';
      `)
    },
  },
  {
    /**
     * v1 outbox rows predate authenticated authorship. They are isolated with
     * the same semantics as v1 inbox rows: readable, never replayed, and never
     * promoted to a current v2 admission revision.
     */
    id: 'transport/0005-legacy-outbox-isolation',
    up({ exec }) {
      exec(`
        UPDATE outbox
        SET status = 'legacy_unverified',
            last_error = 'LEGACY_OUTBOX_UNVERIFIED',
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE topic = 'transport.envelope' AND status = 'pending';
      `)
    },
  },
]
/** Every statement the transport domain may execute against its inbox. */
export const TRANSPORT_INBOX_STATEMENTS = {
  insertInbox: `
    INSERT OR IGNORE INTO ${TRANSPORT_INBOX_TABLE}
      (message_id, type, envelope, sent_at, received_at, status)
    VALUES (?, ?, ?, ?, ?, 'pending')
  `,
  markProcessed: `
    UPDATE ${TRANSPORT_INBOX_TABLE}
    SET status = 'processed', processed_at = ?
    WHERE message_id = ?
  `,
  markFailed: `
    UPDATE ${TRANSPORT_INBOX_TABLE}
    SET status = 'failed', processed_at = ?
    WHERE message_id = ?
  `,
  purgeLegacyTty: `DELETE FROM ${TRANSPORT_INBOX_TABLE} WHERE type LIKE 'tty.%'`,
  purgeDurableTty: `DELETE FROM ${TRANSPORT_DURABLE_INBOX_TABLE} WHERE type LIKE 'tty.%'`,
  purgeOutboxTty: `
    DELETE FROM outbox
    WHERE topic IN ('transport.envelope', 'transport.envelope.v2')
      AND payload LIKE '%"type":"tty.%'
  `,
  insertDurable: `
    INSERT OR IGNORE INTO ${TRANSPORT_DURABLE_INBOX_TABLE}
      (peer_device_id, peer_enrollment_id, admission_revision, message_id,
       type, envelope, envelope_digest, received_at, status,
       channel, boot_id, connection_epoch)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
  `,
  getDurableByKey: `
    SELECT * FROM ${TRANSPORT_DURABLE_INBOX_TABLE}
    WHERE peer_device_id = ? AND message_id = ?
  `,
  getDurableById: `
    SELECT * FROM ${TRANSPORT_DURABLE_INBOX_TABLE} WHERE id = ?
  `,
  listDurableDue: `
    SELECT * FROM ${TRANSPORT_DURABLE_INBOX_TABLE}
    WHERE status = 'pending'
       OR (status = 'retry_wait'
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
       OR (status = 'processing'
           AND (processing_boot_id IS NULL OR processing_boot_id <> ?))
    ORDER BY id
    LIMIT ?
  `,
  claimDurable: `
    UPDATE ${TRANSPORT_DURABLE_INBOX_TABLE}
    SET status = 'processing', consumer_id = ?, processing_boot_id = ?,
        next_attempt_at = NULL
    WHERE id = ?
      AND status IN ('pending', 'retry_wait', 'processing')
  `,
  markDurableProcessed: `
    UPDATE ${TRANSPORT_DURABLE_INBOX_TABLE}
    SET status = 'processed', processed_at = ?, processing_boot_id = NULL,
        next_attempt_at = NULL, last_error_code = NULL
    WHERE id = ?
  `,
  markDurableRejected: `
    UPDATE ${TRANSPORT_DURABLE_INBOX_TABLE}
    SET status = 'rejected', processed_at = ?, processing_boot_id = NULL,
        next_attempt_at = NULL, last_error_code = ?
    WHERE id = ?
  `,
  markDurableRetry: `
    UPDATE ${TRANSPORT_DURABLE_INBOX_TABLE}
    SET status = 'retry_wait', retry_count = retry_count + 1,
        next_attempt_at = ?, processing_boot_id = NULL, last_error_code = ?
    WHERE id = ?
  `,
  markDurableRecovery: `
    UPDATE ${TRANSPORT_DURABLE_INBOX_TABLE}
    SET status = 'recovery_required', processing_boot_id = NULL,
        next_attempt_at = NULL, last_error_code = ?
    WHERE id = ?
  `,
  listDurableBlocked: `
    SELECT * FROM ${TRANSPORT_DURABLE_INBOX_TABLE}
    WHERE status IN ('recovery_required', 'legacy_unverified')
    ORDER BY id
  `,
  countDurableByStatus: `
    SELECT COUNT(*) AS count FROM ${TRANSPORT_DURABLE_INBOX_TABLE} WHERE status = ?
  `,
  countDurable: `SELECT COUNT(*) AS count FROM ${TRANSPORT_DURABLE_INBOX_TABLE}`,
} as const

function nowIso(): string {
  return new Date().toISOString()
}

/** Canonical digest so retransmits compare structurally, not byte-for-byte. */
export function envelopeDigest(envelope: unknown): string {
  return createHash('sha256').update(canonicalJson(envelope), 'utf8').digest('hex')
}

function asString(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

function rowToDurable(row: Record<string, unknown>): DurableInboxRow {
  return {
    id: Number(row.id),
    receivedOrder: Number(row.id),
    peerDeviceId: String(row.peer_device_id),
    peerEnrollmentId: String(row.peer_enrollment_id),
    admissionRevision:
      row.admission_revision === null || row.admission_revision === undefined
        ? null
        : Number(row.admission_revision),
    channel: asString(row.channel) || 'node',
    bootId: asString(row.boot_id),
    connectionEpoch: asString(row.connection_epoch),
    messageId: String(row.message_id),
    type: String(row.type),
    envelope: JSON.parse(String(row.envelope)) as EnvelopeV2,
    envelopeDigest: asString(row.envelope_digest),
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

/** Input to {@link TransportInbox.commitDurable}. */
export interface DurableCommitInput {
  readonly peerDeviceId: string
  readonly peerEnrollmentId: string
  readonly admissionRevision: number | null
  /** Authenticated channel; defaults to `node` for compatibility. */
  readonly channel?: string
  readonly bootId?: string
  readonly connectionEpoch?: string
  readonly envelope: EnvelopeV2
  readonly receivedAt?: string
}

/**
 * Thin domain wrapper over the registered statements (no raw SQL handle leaks).
 */
export class TransportInbox {
  readonly #repo: RepositoryHandle<typeof TRANSPORT_INBOX_STATEMENTS>

  constructor(store: StoreService) {
    // An in-process restart (cold gateway rebuild over the same store) reuses
    // the already-registered repository; migrations stay applied once.
    this.#repo = store.hasRepository(TRANSPORT_INBOX_REPOSITORY)
      ? (store.repo(TRANSPORT_INBOX_REPOSITORY) as RepositoryHandle<
          typeof TRANSPORT_INBOX_STATEMENTS
        >)
      : store.registerRepository(TRANSPORT_INBOX_REPOSITORY, {
          migrations: TRANSPORT_INBOX_MIGRATIONS,
          statements: TRANSPORT_INBOX_STATEMENTS,
        })
  }

  // -------------------------------------------------------------------------
  // v1 (read/append only; never trusted as work)
  // -------------------------------------------------------------------------

  /** `INSERT OR IGNORE`: `false` when this messageId was already durable. */
  insert(envelope: Envelope, receivedAt = nowIso()): boolean {
    const payload = JSON.stringify(envelope)
    if (payload === undefined) {
      throw new Error('transport inbox envelope must be JSON-serializable')
    }
    const result = this.#repo.run(
      'insertInbox',
      envelope.messageId,
      envelope.type,
      payload,
      envelope.sentAt,
      receivedAt,
    )
    return Number(result.changes) === 1
  }

  markProcessed(messageId: string, at = nowIso()): void {
    this.#repo.run('markProcessed', at, messageId)
  }

  markFailed(messageId: string, at = nowIso()): void {
    this.#repo.run('markFailed', at, messageId)
  }

  // -------------------------------------------------------------------------
  // v2 durable
  // -------------------------------------------------------------------------

  /**
   * Persist one authenticated inbound envelope.
   *
   * A repeated `(peerDeviceId, messageId)` with the same canonical envelope is a
   * `duplicate` (the caller still acks, but never dispatches again); a different
   * body is a `conflict` and must be rejected as `MESSAGE_ID_CONFLICT`.
   */
  commitDurable(input: DurableCommitInput): DurableCommitResult {
    const payload = JSON.stringify(input.envelope)
    if (payload === undefined) {
      throw new Error('transport durable envelope must be JSON-serializable')
    }
    const digest = envelopeDigest(input.envelope)
    const result = this.#repo.run(
      'insertDurable',
      input.peerDeviceId,
      input.peerEnrollmentId,
      input.admissionRevision,
      input.envelope.messageId,
      input.envelope.type,
      payload,
      digest,
      input.receivedAt ?? nowIso(),
      input.channel ?? 'node',
      input.bootId ?? '',
      input.connectionEpoch ?? '',
    )
    if (Number(result.changes) === 1) {
      return { outcome: 'inserted', rowId: Number(result.lastInsertRowid) }
    }

    const existing = this.#repo.get(
      'getDurableByKey',
      input.peerDeviceId,
      input.envelope.messageId,
    )
    if (existing === undefined) {
      throw new Error('durable insert was ignored but no existing row was found')
    }
    const row = rowToDurable(existing)
    if (row.envelopeDigest === digest) return { outcome: 'duplicate', rowId: row.id }
    return { outcome: 'conflict', existingDigest: row.envelopeDigest }
  }

  getDurable(peerDeviceId: string, messageId: string): DurableInboxRow | undefined {
    const row = this.#repo.get('getDurableByKey', peerDeviceId, messageId)
    return row === undefined ? undefined : rowToDurable(row)
  }

  getDurableById(id: number): DurableInboxRow | undefined {
    const row = this.#repo.get('getDurableById', id)
    return row === undefined ? undefined : rowToDurable(row)
  }

  /**
   * Rows eligible for a drain pass, in receive order: pending, due retry_wait,
   * and processing left by a previous boot.
   */
  listDueDurable(
    processingBootId: string,
    at = nowIso(),
    limit = 100,
  ): DurableInboxRow[] {
    return this.#repo
      .all('listDurableDue', at, processingBootId, limit)
      .map((row) => rowToDurable(row))
  }

  claimDurable(id: number, consumerId: string, bootId: string): boolean {
    const result = this.#repo.run('claimDurable', consumerId, bootId, id)
    return Number(result.changes) === 1
  }

  markDurableProcessed(id: number, at = nowIso()): void {
    this.#repo.run('markDurableProcessed', at, id)
  }

  markDurableRejected(id: number, code: string, at = nowIso()): void {
    this.#repo.run('markDurableRejected', at, code, id)
  }

  scheduleDurableRetry(id: number, code: string, nextAttemptAt: string): void {
    this.#repo.run('markDurableRetry', nextAttemptAt, code, id)
  }

  markDurableRecoveryRequired(id: number, code: string): void {
    this.#repo.run('markDurableRecovery', code, id)
  }

  /** Blocked rows exposed as diagnostics (never silently marked processed). */
  listDurableBlocked(): DurableInboxRow[] {
    return this.#repo.all('listDurableBlocked').map((row) => rowToDurable(row))
  }

  countDurable(status?: DurableInboxStatus): number {
    const row =
      status === undefined
        ? this.#repo.get('countDurable')
        : this.#repo.get('countDurableByStatus', status)
    return Number(row?.count ?? 0)
  }

  /**
   * Storage-layer purge for known tty queues (v1 inbox, v2 inbox, outbox rows).
   * This removes rows/bodies; it does NOT erase WAL/backups/SSD copies.
   */
  purgeTtyQueue(): { legacyInbox: number; durableInbox: number; outbox: number } {
    return {
      legacyInbox: Number(this.#repo.run('purgeLegacyTty').changes),
      durableInbox: Number(this.#repo.run('purgeDurableTty').changes),
      outbox: Number(this.#repo.run('purgeOutboxTty').changes),
    }
  }
}
