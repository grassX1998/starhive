/**
 * Wire frames that node-core itself owns (not part of `@starhive/contracts`).
 *
 * The contracts package defines business envelopes only; delivery acknowledgers
 * and rejection reports are transport-level frames. They deliberately use a
 * `kind` discriminator so they can never be mistaken for an `Envelope` (which
 * is discriminated by `type` + versioned `v`).
 *
 * @module @starhive/node/core/protocol
 */
import type {
  Envelope,
  EnvelopeOfType,
  EnvelopeRejection,
  EnvelopeType,
} from '@starhive/contracts'
import type { RawData } from 'ws'

/** Outbound envelope draft: node-core fills `messageId`/`correlationId`/`sentAt`. */
export type EnvelopeDraft = {
  [T in EnvelopeType]: {
    type: T
    payload: EnvelopeOfType<T>['payload']
    messageId?: string
    correlationId?: string
    sentAt?: string
    deadline?: string
  }
}[EnvelopeType]

/**
 * Rejection reasons produced by node-core on top of the contracts parser.
 *
 * - `unregistered_type` — envelope is valid but this node has no handler for it.
 * - `handler_error` — the registered handler threw; the inbox row is `failed`.
 */
export type NodeRejection =
  | EnvelopeRejection
  | { ok: false; code: 'unregistered_type'; type: EnvelopeType }
  | { ok: false; code: 'handler_error'; type: EnvelopeType; message: string }

/** Ack sent only after the inbox row is durably committed. */
export interface TransportAckFrame {
  kind: 'transport.ack'
  messageId: string
  at: string
  /** `true` when the same messageId was already in the inbox (ack is repeated). */
  duplicate: boolean
}

/** Structured rejection; `error` carries the parser's structured result. */
export interface TransportRejectFrame {
  kind: 'transport.reject'
  at: string
  messageId?: string
  error: NodeRejection
}

export type TransportControlFrame = TransportAckFrame | TransportRejectFrame

/** Narrow an untrusted frame to a node-core transport control frame. */
export function isTransportControlFrame(
  value: unknown,
): value is TransportControlFrame {
  if (typeof value !== 'object' || value === null) return false
  const kind = (value as Record<string, unknown>).kind
  return kind === 'transport.ack' || kind === 'transport.reject'
}

/** The envelope JSON persisted in SQLite (kept as one column for auditability). */
export function serializeEnvelope(envelope: Envelope): string {
  return JSON.stringify(envelope)
}

/** Normalise a `ws` message payload to UTF-8 text. */
export function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  return Buffer.from(data).toString('utf8')
}

/** Parse one untrusted wire frame; `undefined` means "not JSON". */
export function parseJsonFrame(data: RawData): unknown {
  try {
    return JSON.parse(rawDataToString(data)) as unknown
  } catch {
    return undefined
  }
}
