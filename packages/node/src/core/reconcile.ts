/**
 * `sync.reconcile` request handling for node-core (docs/21 §4.2).
 *
 * node-core owns the wire shape: a valid `sync.reconcile` envelope is a request
 * when it carries `streams`/`maxEvents`, and a response otherwise. The durable
 * event source (the node-exec ledger) is registered by the owning plugin via
 * {@link ReconcileSource}; node-core itself never reads transcripts.
 *
 * If no source is registered, or the source throws, every requested stream is
 * reported as an explicit gap. A gap is always better than guessing a cursor.
 *
 * @module @starhive/node/core/reconcile
 */
import type {
  EventGap,
  ReconcileRequestPayload,
  ReconcileResponsePayload,
} from '@starhive/contracts'

/** Durable event source supplied by node-exec (or a future stream owner). */
export type ReconcileSource = (
  request: ReconcileRequestPayload,
) => ReconcileResponsePayload | Promise<ReconcileResponsePayload>

/** True when a `sync.reconcile` payload is a request rather than a response. */
export function isReconcileRequest(
  payload: unknown,
): payload is ReconcileRequestPayload {
  if (typeof payload !== 'object' || payload === null) return false
  const record = payload as Record<string, unknown>
  return Array.isArray(record.streams) && typeof record.maxEvents === 'number'
}

/** A response that honestly declares every requested range unavailable. */
export function unavailableResponse(
  request: ReconcileRequestPayload,
  reason: string,
): ReconcileResponsePayload {
  const gaps: EventGap[] = request.streams.map((stream) => ({
    streamId: stream.streamId,
    fromSeq: stream.fromSeq,
    // No known upper bound: a degenerate hole at the requested start.
    toSeq: stream.fromSeq,
    reason,
  }))
  return { events: [], nextCursors: [], gaps }
}
