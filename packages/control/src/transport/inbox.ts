/**
 * control-side inbox (docs/21 §4.2).
 *
 * Every valid inbound business envelope is persisted **before** the transport
 * ack is sent, mirroring `@starhive/node/core/store`'s inbox. `message_id` is
 * the primary key and insertion uses `INSERT OR IGNORE`, so a retransmitted
 * envelope is acknowledged as a duplicate and never dispatched twice.
 *
 * `device.register` / `device.heartbeat` stay ephemeral: they are per-connection
 * liveness, not work, and the in-memory registry (plus `onDeviceSeen`) owns them.
 *
 * @module @starhive/control/transport/inbox
 */
import type { Envelope } from '@starhive/contracts'
import type { Migration, RepositoryHandle, StoreService } from '../core/store/index.js'

/** Repository name registered with the single-writer store. */
export const TRANSPORT_INBOX_REPOSITORY = 'transport'

/** Table owned by this repository; migrations are namespaced by plugin. */
export const TRANSPORT_INBOX_TABLE = 'transport_inbox'

export type TransportInboxStatus = 'pending' | 'processed' | 'failed'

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
} as const

function nowIso(): string {
  return new Date().toISOString()
}

/**
 * Thin domain wrapper over the registered statements (no raw SQL handle leaks).
 *
 * `insert` returns `false` when the messageId was already present, which is
 * exactly the `duplicate` flag sent back in `transport.ack`.
 */
export class TransportInbox {
  readonly #repo: RepositoryHandle<typeof TRANSPORT_INBOX_STATEMENTS>

  constructor(store: StoreService) {
    this.#repo = store.registerRepository(TRANSPORT_INBOX_REPOSITORY, {
      migrations: TRANSPORT_INBOX_MIGRATIONS,
      statements: TRANSPORT_INBOX_STATEMENTS,
    })
  }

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
}
