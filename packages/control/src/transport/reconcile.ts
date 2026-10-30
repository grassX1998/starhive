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
import type { Migration, RepositoryHandle, StoreService } from '../core/store/index.js'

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

// ---------------------------------------------------------------------------
// Durable, transactional reconcile projection (oracle-plan §5.2)
// ---------------------------------------------------------------------------

/** Repository name for the durable cursor/projection tables. */
export const RECONCILE_REPOSITORY = 'transport.reconcile'

/** Cursors and events are persisted per authenticated peer. */
export const RECONCILE_MIGRATIONS: readonly Migration[] = [
  {
    id: 'transport/0003-reconcile-projection',
    up({ exec }) {
      exec(`
        CREATE TABLE transport_reconcile_cursor (
          peer_device_id TEXT NOT NULL,
          stream_id TEXT NOT NULL,
          last_seq INTEGER NOT NULL DEFAULT -1,
          epoch INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (peer_device_id, stream_id)
        ) STRICT;

        CREATE TABLE transport_reconcile_event (
          peer_device_id TEXT NOT NULL,
          stream_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          epoch INTEGER NOT NULL,
          event_json TEXT NOT NULL,
          received_at TEXT NOT NULL,
          PRIMARY KEY (peer_device_id, stream_id, seq)
        ) STRICT;
      `)
    },
  },
]

export const RECONCILE_STATEMENTS = {
  insertEvent: `
    INSERT OR IGNORE INTO transport_reconcile_event
      (peer_device_id, stream_id, seq, epoch, event_json, received_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
  getEvent: `
    SELECT seq, epoch FROM transport_reconcile_event
    WHERE peer_device_id = ? AND stream_id = ? AND seq = ?
  `,
  getCursor: `
    SELECT last_seq, epoch FROM transport_reconcile_cursor
    WHERE peer_device_id = ? AND stream_id = ?
  `,
  upsertCursor: `
    INSERT INTO transport_reconcile_cursor
      (peer_device_id, stream_id, last_seq, epoch, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (peer_device_id, stream_id)
    DO UPDATE SET last_seq = excluded.last_seq, epoch = excluded.epoch,
                  updated_at = excluded.updated_at
  `,
  listCursors: `
    SELECT stream_id, last_seq, epoch FROM transport_reconcile_cursor
    WHERE peer_device_id = ?
    ORDER BY stream_id
  `,
  countEvents: `
    SELECT COUNT(*) AS count FROM transport_reconcile_event
    WHERE peer_device_id = ? AND stream_id = ?
  `,
} as const

export interface DurableCursorView {
  readonly streamId: string
  readonly seq: number
  readonly epoch: number
}

export interface ProjectionResult {
  readonly inserted: number
  readonly duplicates: number
  readonly cursors: readonly DurableCursorView[]
}

export interface ApplyBatchOptions {
  /**
   * Runs **inside the same store transaction** (e.g. mark the inbox row
   * `processed`). A throw rolls back dedupe, projection and cursor together.
   */
  readonly complete?: () => void
  readonly receivedAt?: string
}

function nowIso(): string {
  return new Date().toISOString()
}

/**
 * Durable event dedupe + contiguous cursor advance.
 *
 * The only path that may advance a cursor: events are first persisted, then the
 * cursor walks forward one seq at a time while the next event exists. Replayed
 * batches are deduped and cannot jump a hole.
 */
export class DurableReconcileProjector {
  readonly #store: StoreService
  readonly #repo: RepositoryHandle<typeof RECONCILE_STATEMENTS>

  constructor(store: StoreService) {
    this.#store = store
    this.#repo = store.registerRepository(RECONCILE_REPOSITORY, {
      migrations: RECONCILE_MIGRATIONS,
      statements: RECONCILE_STATEMENTS,
    })
  }

  /** Apply one `event.batch` atomically with its completion callback. */
  applyBatch(
    peerDeviceId: string,
    payload: EventBatchPayload,
    options: ApplyBatchOptions = {},
  ): ProjectionResult {
    return this.#store.withTx(() => {
      const receivedAt = options.receivedAt ?? nowIso()
      let inserted = 0
      let duplicates = 0
      const streamIds = new Set<string>()

      for (const event of payload.events) {
        streamIds.add(event.streamId)
        const result = this.#repo.run(
          'insertEvent',
          peerDeviceId,
          event.streamId,
          event.seq,
          event.epoch,
          JSON.stringify(event),
          receivedAt,
        )
        if (Number(result.changes) === 1) inserted += 1
        else duplicates += 1
      }

      const cursors: DurableCursorView[] = []
      for (const streamId of [...streamIds].sort()) {
        const current = this.#repo.get('getCursor', peerDeviceId, streamId)
        let seq = current === undefined ? -1 : Number(current.last_seq)
        let epoch = current === undefined ? 0 : Number(current.epoch)

        for (;;) {
          const next = this.#repo.get('getEvent', peerDeviceId, streamId, seq + 1)
          if (next === undefined) break
          seq = Number(next.seq)
          epoch = Number(next.epoch)
        }

        if (current === undefined || seq > Number(current.last_seq)) {
          this.#repo.run(
            'upsertCursor',
            peerDeviceId,
            streamId,
            seq,
            epoch,
            receivedAt,
          )
        }
        cursors.push({ streamId, seq, epoch })
      }

      options.complete?.()
      return { inserted, duplicates, cursors }
    })
  }

  getCursor(peerDeviceId: string, streamId: string): DurableCursorView | undefined {
    const row = this.#repo.get('getCursor', peerDeviceId, streamId)
    return row === undefined
      ? undefined
      : {
          streamId,
          seq: Number(row.last_seq),
          epoch: Number(row.epoch),
        }
  }

  listCursors(peerDeviceId: string): DurableCursorView[] {
    return this.#repo.all('listCursors', peerDeviceId).map((row) => ({
      streamId: String(row.stream_id),
      seq: Number(row.last_seq),
      epoch: Number(row.epoch),
    }))
  }

  countEvents(peerDeviceId: string, streamId: string): number {
    const row = this.#repo.get('countEvents', peerDeviceId, streamId)
    return Number(row?.count ?? 0)
  }
}
