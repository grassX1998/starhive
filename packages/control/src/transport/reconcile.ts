/**
 * control-side stream cursor bookkeeping for `sync.reconcile` (docs/21 §4.2).
 *
 * The cursor is the last event that was durably received for one stream, so a
 * reconnect asks the node for `fromSeq = cursor.seq + 1`. Cursors are
 * process-local in M3 (transport holds no domain state); the durability that
 * matters is the per-device transcript on the node, which the response re-reads.
 *
 * Gaps are collected separately and never fold into a cursor: a response with
 * gaps is surfaced by {@link ReconcileTracker.getGaps} so projections can mark
 * the hole explicitly.
 *
 * @module @starhive/control/transport/reconcile
 */
import {
  streamCursorSchema,
  type DeviceId,
  type EventBatchPayload,
  type EventGap,
  type ProjectedEvent,
  type ReconcileRequestPayload,
  type ReconcileResponsePayload,
  type ReconcileStreamCursor,
  type StreamCursor,
} from '@starhive/contracts'

interface TrackedStream {
  seq: number
  epoch: number
}

/** Encode the same opaque `{streamId, seq}` cursor node-exec emits. */
export function encodeStreamCursor(streamId: string, seq: number): StreamCursor {
  return streamCursorSchema.parse(JSON.stringify({ streamId, seq }))
}

/** Decode a cursor; foreign or malformed values are ignored, never guessed. */
export function decodeStreamCursor(
  cursor: string,
): { streamId: string; seq: number } | undefined {
  try {
    const parsed = JSON.parse(cursor) as { streamId?: unknown; seq?: unknown }
    if (typeof parsed.streamId !== 'string' || typeof parsed.seq !== 'number') return undefined
    if (!Number.isInteger(parsed.seq) || parsed.seq < 0) return undefined
    return { streamId: parsed.streamId, seq: parsed.seq }
  } catch {
    return undefined
  }
}

export interface TrackedCursorView {
  streamId: string
  seq: number
  epoch: number
}

export class ReconcileTracker {
  /** Last durably received seq per device/stream. */
  readonly #streams = new Map<DeviceId, Map<string, TrackedStream>>()
  /** Explicit holes reported for a device, in arrival order. */
  readonly #gaps = new Map<DeviceId, EventGap[]>()
  /** Last connection that registered each device (reconnect detection). */
  readonly #connections = new Map<DeviceId, number>()

  /**
   * Record a device registration. Returns `true` when this is a new connection
   * (first sighting or a reconnect), i.e. when reconcile should be attempted.
   */
  noteConnection(deviceId: DeviceId, connectionId: number): boolean {
    const previous = this.#connections.get(deviceId)
    this.#connections.set(deviceId, connectionId)
    return previous !== connectionId
  }

  /** Advance cursors from a live `event.batch`. Duplicates are harmless. */
  noteEventBatch(deviceId: DeviceId, payload: EventBatchPayload): void {
    const byStream = new Map<string, ProjectedEvent[]>()
    for (const event of payload.events) {
      const list = byStream.get(event.streamId) ?? []
      list.push(event)
      byStream.set(event.streamId, list)
    }

    if (payload.nextCursor !== undefined) {
      const decoded = decodeStreamCursor(payload.nextCursor)
      if (decoded !== undefined) {
        const stream = this.#streamsFor(deviceId).get(decoded.streamId)
        const epoch =
          byStream.get(decoded.streamId)?.at(-1)?.epoch ?? stream?.epoch ?? 0
        if (stream === undefined || decoded.seq >= stream.seq) {
          this.#setStream(deviceId, decoded.streamId, decoded.seq, epoch)
        }
      }
    } else {
      for (const [streamId, events] of byStream) {
        const current = this.#streamsFor(deviceId).get(streamId)
        let seq = current?.seq ?? -1
        let epoch = current?.epoch ?? 0
        for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
          if (event.seq === seq + 1) {
            seq = event.seq
            epoch = event.epoch
          }
        }
        if (seq >= 0) this.#setStream(deviceId, streamId, seq, epoch)
      }
    }
  }

  /** Apply a reconcile response: advance cursors and collect explicit gaps. */
  applyResponse(
    deviceId: DeviceId,
    response: ReconcileResponsePayload,
  ): ProjectedEvent[] {
    for (const cursor of response.nextCursors) {
      this.#applyCursor(deviceId, cursor)
    }
    if (response.gaps !== undefined && response.gaps.length > 0) {
      const stored = this.#gaps.get(deviceId) ?? []
      stored.push(...response.gaps)
      this.#gaps.set(deviceId, stored)
    }
    return [...response.events]
  }

  /** Streams to ask for on reconnect, each one from the next expected seq. */
  pendingRequests(deviceId: DeviceId): ReconcileRequestPayload['streams'] {
    const streams = this.#streams.get(deviceId)
    if (streams === undefined) return []
    return [...streams.entries()]
      .map(([streamId, stream]) => ({ streamId, fromSeq: stream.seq + 1 }))
      .sort((a, b) => a.streamId.localeCompare(b.streamId))
  }

  /** Current cursor view (last durably received seq per stream). */
  listCursors(deviceId: DeviceId): TrackedCursorView[] {
    const streams = this.#streams.get(deviceId)
    if (streams === undefined) return []
    return [...streams.entries()]
      .map(([streamId, stream]) => ({ streamId, seq: stream.seq, epoch: stream.epoch }))
      .sort((a, b) => a.streamId.localeCompare(b.streamId))
  }

  /** Explicit holes observed for this device (never silently spliced). */
  getGaps(deviceId: DeviceId): EventGap[] {
    return [...(this.#gaps.get(deviceId) ?? [])]
  }

  #applyCursor(deviceId: DeviceId, cursor: ReconcileStreamCursor): void {
    const decoded = decodeStreamCursor(cursor.cursor)
    if (decoded === undefined) return
    if (decoded.streamId !== cursor.streamId) return
    const current = this.#streamsFor(deviceId).get(cursor.streamId)
    this.#setStream(
      deviceId,
      cursor.streamId,
      Math.max(decoded.seq, current?.seq ?? -1),
      current?.epoch ?? 0,
    )
  }

  #streamsFor(deviceId: DeviceId): Map<string, TrackedStream> {
    let streams = this.#streams.get(deviceId)
    if (streams === undefined) {
      streams = new Map()
      this.#streams.set(deviceId, streams)
    }
    return streams
  }

  #setStream(deviceId: DeviceId, streamId: string, seq: number, epoch: number): void {
    this.#streamsFor(deviceId).set(streamId, { seq, epoch })
  }
}
