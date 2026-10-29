/**
 * transport-level control frames (mirrors `@starhive/node/core/protocol`).
 *
 * They use a `kind` discriminator so they can never be mistaken for an
 * `Envelope` (discriminated by `type` + versioned `v`). The two sides share the
 * wire shape but not code: node must not import control (D-2) and transport
 * frames have no business meaning, so they stay out of `@starhive/contracts`.
 *
 * @module @starhive/control/transport/protocol
 */
import type { EnvelopeRejection } from '@starhive/contracts'

/** Ack sent after the gateway has accepted an inbound envelope. */
export interface TransportAckFrame {
  kind: 'transport.ack'
  messageId: string
  at: string
  /** `true` when the same messageId was already seen on this connection. */
  duplicate: boolean
}

/** Structured rejection; `error` carries the parser's structured result. */
export interface TransportRejectFrame {
  kind: 'transport.reject'
  at: string
  messageId?: string
  error: EnvelopeRejection
}

export type TransportControlFrame = TransportAckFrame | TransportRejectFrame

/** Narrow an untrusted frame to a transport control frame. */
export function isTransportControlFrame(
  value: unknown,
): value is TransportControlFrame {
  if (typeof value !== 'object' || value === null) return false
  const kind = (value as Record<string, unknown>).kind
  return kind === 'transport.ack' || kind === 'transport.reject'
}

/** Best-effort messageId for a rejection when the envelope was malformed. */
export function extractMessageId(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const messageId = (raw as Record<string, unknown>).messageId
  return typeof messageId === 'string' && messageId.length > 0 ? messageId : undefined
}
