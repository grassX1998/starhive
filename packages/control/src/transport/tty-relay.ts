/**
 * control-side tty relay (docs/21 §1.1 transport row, §4.4).
 *
 * The relay is deliberately opaque: it never decodes terminal bytes or
 * interprets frame semantics. It only stores incoming `tty.stream` batches in a
 * bounded per-stream buffer, counts them, and hands them to consumers.
 *
 * Two consumer shapes exist:
 * - **pull** (`read`): the M3 web client polls with a cursor. Falling behind the
 *   bounded buffer is safe: the relay returns an explicit gap instead of
 *   silently splicing frames.
 * - **push** (`subscribe`): one callback handle per observer. Delivery runs on a
 *   low-priority scheduled flush, so synchronous control traffic (tty input,
 *   task receipts) is handled first. A listener that cannot keep up gets its
 *   backlog trimmed and a gap marker delivered before the surviving frames.
 *
 * The cursor is `{streamId, generation, seq}` from the contracts package. A
 * generation change (tmux `%exit` / bridge reconnect) invalidates the cursor:
 * consumers must reset and take a fresh snapshot, never replay across epochs.
 *
 * @module @starhive/control/transport/tty-relay
 */
import type { TtyFrame, TtyStreamCursor, TtyStreamPayload } from '@starhive/contracts'

const DEFAULT_MAX_FRAMES_PER_STREAM = 2_048
const DEFAULT_MAX_PENDING_FRAMES = 512
/** Per-stream memory bound (oracle-plan §2.5); overflow becomes a gap. */
const DEFAULT_MAX_BYTES_PER_STREAM = 1024 * 1024
const DEFAULT_MAX_PENDING_BYTES = 1024 * 1024

export interface TtyRelayOptions {
  /** Retained frames per `(deviceId, streamId)`; oldest frames are dropped. */
  readonly maxFramesPerStream?: number
  /** Per-subscriber backlog before the oldest frames are dropped. */
  readonly maxPendingFrames?: number
  /** Serialized byte bound for one stream buffer (default 1 MiB). */
  readonly maxBytesPerStream?: number
  /** Serialized byte bound for one subscriber backlog (default 1 MiB). */
  readonly maxPendingBytes?: number
  /** Low-priority delivery scheduler; defaults to `setImmediate`. */
  readonly scheduleFlush?: (flush: () => void) => void
}

export interface TtyRelayGap {
  readonly fromSeq: number
  readonly toSeq: number
}

export interface TtyRelayIngestResult {
  readonly deviceId: string
  readonly streamId: string
  readonly frames: number
  readonly droppedFrames: number
}

export interface TtyRelayStreamView {
  readonly deviceId: string
  readonly streamId: string
  readonly paneId: string
  readonly generation: number
  readonly firstSeq: number
  readonly lastSeq: number
  readonly frames: number
  readonly batches: number
  readonly droppedFrames: number
  readonly bytes: number
  readonly subscribers: number
  readonly lastSeenAt: string
}

export interface TtyRelayReadResult {
  readonly frames: TtyFrame[]
  readonly cursor?: TtyStreamCursor
  /** Frames were dropped inside the requested range (explicit, never silent). */
  readonly gap?: TtyRelayGap
  /** The cursor belongs to a previous generation: reset + snapshot required. */
  readonly reset: boolean
}

export interface TtyRelayBatch {
  readonly frames: TtyFrame[]
  readonly cursor?: TtyStreamCursor
  readonly gap?: TtyRelayGap
}

export type TtyRelayListener = (batch: TtyRelayBatch) => void | Promise<void>

export interface TtyRelayStats {
  readonly streams: number
  readonly frames: number
  readonly batches: number
  readonly droppedFrames: number
  readonly subscribers: number
}

interface StreamBuffer {
  readonly deviceId: string
  readonly streamId: string
  readonly frames: TtyFrame[]
  paneId: string
  generation: number
  firstSeq: number
  lastSeq: number
  batches: number
  droppedFrames: number
  bytes: number
  gapFrom?: number
  gapTo?: number
  lastSeenAt: string
  readonly subscribers: Set<Subscription>
}

interface Subscription {
  readonly listener: TtyRelayListener
  readonly pending: TtyFrame[]
  pendingBytes: number
  gapFrom?: number
  gapTo?: number
  scheduled: boolean
  flushing: boolean
  closed: boolean
}

function nowIso(): string {
  return new Date().toISOString()
}

function streamKey(deviceId: string, streamId: string): string {
  return `${deviceId}\u0000${streamId}`
}

/** Serialized size of one frame; the relay never decodes terminal bytes. */
function frameBytes(frame: TtyFrame): number {
  return Buffer.byteLength(JSON.stringify(frame), 'utf8')
}

function frameCursor(frame: TtyFrame): TtyStreamCursor {
  return {
    streamId: frame.streamId,
    generation: frame.generation,
    seq: frame.seq,
  }
}

function makeGapFrame(frame: TtyFrame, gap: TtyRelayGap): TtyFrame {
  return {
    streamId: frame.streamId,
    generation: frame.generation,
    paneId: frame.paneId,
    // The gap occupies the last dropped sequence, keeping the stream monotonic.
    seq: gap.toSeq,
    kind: 'control',
    event: 'gap',
    fromSeq: gap.fromSeq,
    toSeq: gap.toSeq,
  } as TtyFrame
}

/**
 * Bounded, opaque buffer set keyed by device + stream.
 *
 * Instances are owned by the transport gateway. `ingest` is synchronous so the
 * inbound ack path never waits on terminal consumers.
 */
export class TtyRelay {
  readonly maxFramesPerStream: number
  readonly maxPendingFrames: number
  readonly maxBytesPerStream: number
  readonly maxPendingBytes: number

  readonly #scheduleFlush: (flush: () => void) => void
  readonly #streams = new Map<string, StreamBuffer>()

  constructor(options: TtyRelayOptions = {}) {
    this.maxFramesPerStream = options.maxFramesPerStream ?? DEFAULT_MAX_FRAMES_PER_STREAM
    this.maxPendingFrames = options.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES
    this.maxBytesPerStream = options.maxBytesPerStream ?? DEFAULT_MAX_BYTES_PER_STREAM
    this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES
    if (!Number.isInteger(this.maxFramesPerStream) || this.maxFramesPerStream < 1) {
      throw new Error('tty relay maxFramesPerStream must be a positive integer')
    }
    if (!Number.isInteger(this.maxPendingFrames) || this.maxPendingFrames < 1) {
      throw new Error('tty relay maxPendingFrames must be a positive integer')
    }
    if (!Number.isInteger(this.maxBytesPerStream) || this.maxBytesPerStream < 1) {
      throw new Error('tty relay maxBytesPerStream must be a positive integer')
    }
    if (!Number.isInteger(this.maxPendingBytes) || this.maxPendingBytes < 1) {
      throw new Error('tty relay maxPendingBytes must be a positive integer')
    }
    this.#scheduleFlush =
      options.scheduleFlush ??
      ((flush) => {
        const immediate = (globalThis as { setImmediate?: (fn: () => void) => unknown })
          .setImmediate
        if (typeof immediate === 'function') immediate(flush)
        else setTimeout(flush, 0)
      })
  }

  /** Store one validated `tty.stream` payload; contents stay opaque. */
  ingest(deviceId: string, payload: TtyStreamPayload): TtyRelayIngestResult {
    const first = payload.frames[0]
    if (first === undefined) {
      return { deviceId, streamId: '', frames: 0, droppedFrames: 0 }
    }
    const stream = this.#streamFor(deviceId, payload.cursor.streamId)
    const generationChanged = stream.generation !== payload.cursor.generation
    if (generationChanged) {
      // A new bridge epoch resets the stream. Consumers learn this from their
      // cursor (`read` returns reset) and must re-snapshot.
      stream.frames.length = 0
      stream.bytes = 0
      stream.gapFrom = undefined
      stream.gapTo = undefined
      stream.generation = payload.cursor.generation
      stream.firstSeq = -1
      stream.lastSeq = -1
    }

    stream.batches += 1
    stream.lastSeenAt = nowIso()
    stream.paneId = first.paneId
    stream.generation = first.generation
    for (const frame of payload.frames) {
      stream.frames.push(frame)
      stream.bytes += frameBytes(frame)
      if (stream.firstSeq < 0 || frame.seq < stream.firstSeq) stream.firstSeq = frame.seq
      if (frame.seq > stream.lastSeq) stream.lastSeq = frame.seq
    }
    stream.lastSeenAt = nowIso()

    const dropped = this.#trim(stream)
    for (const subscriber of stream.subscribers) {
      this.#enqueue(subscriber, payload.frames)
    }
    return {
      deviceId,
      streamId: stream.streamId,
      frames: payload.frames.length,
      droppedFrames: dropped,
    }
  }

  /** Read buffered frames after `cursor` (or from the oldest retained frame). */
  read(deviceId: string, streamId: string, cursor?: TtyStreamCursor): TtyRelayReadResult {
    const stream = this.#streams.get(streamKey(deviceId, streamId))
    if (stream === undefined) {
      return { frames: [], reset: cursor !== undefined }
    }
    if (cursor !== undefined && cursor.generation !== stream.generation) {
      return { frames: [], reset: true, ...this.#cursorOf(stream) }
    }

    const fromSeq = cursor === undefined ? -1 : cursor.seq
    const frames: TtyFrame[] = []
    let gap: TtyRelayGap | undefined

    const gapFrom = stream.gapFrom
    const gapTo = stream.gapTo
    if (gapFrom !== undefined && gapTo !== undefined && gapTo > fromSeq) {
      const effectiveFrom = Math.max(gapFrom, fromSeq + 1)
      if (effectiveFrom <= gapTo) {
        gap = { fromSeq: effectiveFrom, toSeq: gapTo }
      }
    }

    for (const frame of stream.frames) {
      if (frame.seq > fromSeq) frames.push(frame)
    }

    const cursorOut = this.#cursorOf(stream)
    const reset = false
    if (gap !== undefined) {
      const template = frames.find((frame) => frame.seq > gap.toSeq) ?? stream.frames.at(-1)
      if (template !== undefined) {
        frames.unshift(makeGapFrame(template, gap))
      }
    }
    return {
      frames,
      reset,
      ...(cursorOut === undefined ? {} : { cursor: cursorOut }),
      ...(gap === undefined ? {} : { gap }),
    }
  }

  /**
   * Push handle for one observer. Delivery is scheduled on the low-priority
   * queue; the returned function unsubscribes and drops any pending backlog.
   */
  subscribe(deviceId: string, streamId: string, listener: TtyRelayListener): () => void {
    const stream = this.#streamFor(deviceId, streamId)
    const subscription: Subscription = {
      listener,
      pending: [],
      pendingBytes: 0,
      scheduled: false,
      flushing: false,
      closed: false,
    }
    stream.subscribers.add(subscription)
    return () => {
      if (subscription.closed) return
      subscription.closed = true
      subscription.pending.length = 0
      subscription.pendingBytes = 0
      subscription.gapFrom = undefined
      subscription.gapTo = undefined
      stream.subscribers.delete(subscription)
    }
  }

  /** Diagnostics/UI projection: known streams, newest activity per stream. */
  listStreams(deviceId?: string): TtyRelayStreamView[] {
    const views: TtyRelayStreamView[] = []
    for (const stream of this.#streams.values()) {
      if (deviceId !== undefined && stream.deviceId !== deviceId) continue
      const last = stream.frames.at(-1)
      views.push({
        deviceId: stream.deviceId,
        streamId: stream.streamId,
        paneId: last?.paneId ?? stream.paneId,
        generation: stream.generation,
        firstSeq: stream.firstSeq,
        lastSeq: stream.lastSeq,
        frames: stream.frames.length,
        batches: stream.batches,
        droppedFrames: stream.droppedFrames,
        bytes: stream.bytes,
        subscribers: stream.subscribers.size,
        lastSeenAt: stream.lastSeenAt,
      })
    }
    return views.sort((a, b) => {
      const device = a.deviceId.localeCompare(b.deviceId)
      return device !== 0 ? device : a.streamId.localeCompare(b.streamId)
    })
  }

  stats(): TtyRelayStats {
    let frames = 0
    let batches = 0
    let droppedFrames = 0
    let subscribers = 0
    for (const stream of this.#streams.values()) {
      frames += stream.frames.length
      batches += stream.batches
      droppedFrames += stream.droppedFrames
      subscribers += stream.subscribers.size
    }
    return { streams: this.#streams.size, frames, batches, droppedFrames, subscribers }
  }

  /** Drop every buffer and subscription (gateway stop / test reset). */
  clear(): void {
    for (const stream of this.#streams.values()) {
      for (const subscriber of stream.subscribers) {
        subscriber.closed = true
        subscriber.pending.length = 0
        subscriber.pendingBytes = 0
      }
      stream.subscribers.clear()
    }
    this.#streams.clear()
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  #streamFor(deviceId: string, streamId: string): StreamBuffer {
    const key = streamKey(deviceId, streamId)
    let stream = this.#streams.get(key)
    if (stream === undefined) {
      stream = {
        deviceId,
        streamId,
        frames: [],
        paneId: '',
        generation: 0,
        firstSeq: -1,
        lastSeq: -1,
        batches: 0,
        droppedFrames: 0,
        bytes: 0,
        lastSeenAt: nowIso(),
        subscribers: new Set(),
      }
      this.#streams.set(key, stream)
    }
    return stream
  }

  #trim(stream: StreamBuffer): number {
    let dropped = 0
    while (
      stream.frames.length > this.maxFramesPerStream ||
      stream.bytes > this.maxBytesPerStream
    ) {
      const removed = stream.frames.shift()
      if (removed === undefined) break
      stream.bytes -= frameBytes(removed)
      dropped += 1
      stream.droppedFrames += 1
      if (stream.gapFrom === undefined || removed.seq < stream.gapFrom) {
        stream.gapFrom = removed.seq
      }
      stream.gapTo =
        stream.gapTo === undefined ? removed.seq : Math.max(stream.gapTo, removed.seq)
    }
    return dropped
  }

  #enqueue(subscriber: Subscription, frames: readonly TtyFrame[]): void {
    if (subscriber.closed) return
    for (const frame of frames) {
      subscriber.pending.push(frame)
      subscriber.pendingBytes += frameBytes(frame)
    }
    while (
      subscriber.pending.length > this.maxPendingFrames ||
      subscriber.pendingBytes > this.maxPendingBytes
    ) {
      const removed = subscriber.pending.shift()
      if (removed === undefined) break
      subscriber.pendingBytes -= frameBytes(removed)
      if (subscriber.gapFrom === undefined || removed.seq < subscriber.gapFrom) {
        subscriber.gapFrom = removed.seq
      }
      subscriber.gapTo =
        subscriber.gapTo === undefined
          ? removed.seq
          : Math.max(subscriber.gapTo, removed.seq)
    }
    this.#schedule(subscriber)
  }

  #schedule(subscriber: Subscription): void {
    if (subscriber.scheduled || subscriber.flushing || subscriber.closed) return
    subscriber.scheduled = true
    this.#scheduleFlush(() => {
      subscriber.scheduled = false
      void this.#flush(subscriber)
    })
  }

  async #flush(subscriber: Subscription): Promise<void> {
    if (subscriber.flushing || subscriber.closed) return
    subscriber.flushing = true
    try {
      while (!subscriber.closed) {
        const frames = subscriber.pending.splice(0)
        subscriber.pendingBytes = 0
        const gapFrom = subscriber.gapFrom
        const gapTo = subscriber.gapTo
        subscriber.gapFrom = undefined
        subscriber.gapTo = undefined
        if (frames.length === 0 && gapFrom === undefined) break

        let gap: TtyRelayGap | undefined
        let batch = frames
        if (gapFrom !== undefined && gapTo !== undefined) {
          gap = { fromSeq: gapFrom, toSeq: gapTo }
          const template = frames.find((frame) => frame.seq > gapTo) ?? frames.at(-1)
          if (template !== undefined) {
            batch = [makeGapFrame(template, gap), ...frames]
          }
        }
        const last = batch.at(-1)
        try {
          await subscriber.listener({
            frames: batch,
            ...(last === undefined ? {} : { cursor: frameCursor(last) }),
            ...(gap === undefined ? {} : { gap }),
          })
        } catch {
          // A failing observer must not stall other subscribers or the relay.
        }
      }
    } finally {
      subscriber.flushing = false
      if (!subscriber.closed && (subscriber.pending.length > 0 || subscriber.gapFrom !== undefined)) {
        this.#schedule(subscriber)
      }
    }
  }

  #cursorOf(stream: StreamBuffer): TtyStreamCursor | undefined {
    const last = stream.frames.at(-1)
    return last === undefined ? undefined : frameCursor(last)
  }
}
