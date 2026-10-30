/**
 * Bounded per-terminal frame queue (docs/21 §4.4 backpressure rule).
 *
 * node-tty never sends `%pause` to tmux. While frames cannot be flushed (attach
 * snapshot in progress), they accumulate here. When the bound is exceeded the
 * **oldest** frames are discarded and a gap is reported explicitly; control/exit
 * frames are never dropped so stream teardown stays observable.
 *
 * Dropped frame sequences are reported as one contiguous range (repeated drops
 * extend it). The service emits a `control` frame with `event: 'gap'` at
 * `toSeq`, keeping sequence order monotonic.
 *
 * @module @starhive/node/tty/frame-queue
 */
import type { TtyFrame } from '@starhive/contracts'

export interface FrameGap {
  fromSeq: number
  toSeq: number
}

export interface FrameQueueDrain {
  frames: TtyFrame[]
  gap?: FrameGap
  droppedFrames: number
}

function frameBytes(frame: TtyFrame): number {
  return Buffer.byteLength(JSON.stringify(frame), 'utf8')
}

export class TtyFrameQueue {
  readonly maxFrames: number
  readonly maxBytes: number

  private readonly frames: TtyFrame[] = []
  private bytes = 0
  private gapFrom: number | undefined
  private gapTo: number | undefined
  private dropped = 0

  constructor(maxFrames: number, maxBytes = Number.POSITIVE_INFINITY) {
    if (!Number.isInteger(maxFrames) || maxFrames < 1) {
      throw new Error('maxFrames must be a positive integer')
    }
    if (!Number.isFinite(maxBytes) && maxBytes !== Number.POSITIVE_INFINITY) {
      throw new Error('maxBytes must be a positive number')
    }
    if (maxBytes <= 0) throw new Error('maxBytes must be positive')
    this.maxFrames = maxFrames
    this.maxBytes = maxBytes
  }

  get size(): number {
    return this.frames.length
  }

  get queuedBytes(): number {
    return this.bytes
  }

  get droppedFrames(): number {
    return this.dropped
  }

  /**
   * Enqueue a sequence-assigned frame. Output frames may evict the oldest
   * output frame; non-output frames are enqueued even if that temporarily
   * exceeds the bound (they are small and carry teardown/control semantics).
   */
  push(frame: TtyFrame): void {
    const size = frameBytes(frame)
    if (frame.kind === 'output') {
      // Count bound: one eviction per push (control frames are never dropped).
      if (this.frames.length >= this.maxFrames) {
        const dropped = this.evictOldest()
        if (dropped !== undefined) this.recordGap(dropped.seq)
      }
      // Byte bound: evict as many oldest output frames as needed.
      while (this.bytes + size > this.maxBytes) {
        const dropped = this.evictOldest()
        if (dropped === undefined) break
        this.recordGap(dropped.seq)
      }
    }
    this.frames.push(frame)
    this.bytes += size
  }

  /**
   * Discard frames already folded into a snapshot (`seq <= watermark`). This is
   * not a gap: the snapshot covers them. A gap range wholly below the watermark
   * is cleared; a straddling range starts after it.
   */
  dropThrough(seq: number): void {
    let removable = 0
    while (removable < this.frames.length) {
      const frame = this.frames[removable]
      if (frame === undefined || frame.seq > seq) break
      removable += 1
    }
    if (removable > 0) {
      for (const frame of this.frames.slice(0, removable)) this.bytes -= frameBytes(frame)
      this.frames.splice(0, removable)
    }

    if (this.gapTo !== undefined && this.gapTo <= seq) {
      this.gapFrom = undefined
      this.gapTo = undefined
    } else if (this.gapFrom !== undefined && this.gapFrom <= seq) {
      this.gapFrom = seq + 1
    }
  }

  /**
   * Take up to `maxBytes` of queued frames (at least one). Remaining frames
   * stay queued so the caller can yield between batches. A recorded gap stays
   * pending until the batch boundary that drains it.
   */
  drain(maxBytes = Number.POSITIVE_INFINITY): FrameQueueDrain {
    let taken = 0
    let takenBytes = 0
    while (taken < this.frames.length) {
      const frame = this.frames[taken]
      if (frame === undefined) break
      const size = frameBytes(frame)
      if (taken > 0 && takenBytes + size > maxBytes) break
      taken += 1
      takenBytes += size
    }
    const frames = this.frames.splice(0, taken)
    this.bytes = Math.max(0, this.bytes - takenBytes)
    const fullyDrained = this.frames.length === 0
    const gap =
      fullyDrained && this.gapFrom !== undefined && this.gapTo !== undefined
        ? { fromSeq: this.gapFrom, toSeq: this.gapTo }
        : undefined
    if (fullyDrained) {
      this.gapFrom = undefined
      this.gapTo = undefined
    }
    const droppedFrames = this.dropped
    this.dropped = 0
    return {
      frames,
      ...(gap === undefined ? {} : { gap }),
      droppedFrames,
    }
  }

  private evictOldest(): TtyFrame | undefined {
    const index = this.frames.findIndex((frame) => frame.kind === 'output')
    if (index < 0) return undefined
    const [dropped] = this.frames.splice(index, 1)
    if (dropped !== undefined) this.bytes -= frameBytes(dropped)
    this.dropped += 1
    return dropped
  }

  private recordGap(seq: number): void {
    if (this.gapFrom === undefined) this.gapFrom = seq
    this.gapTo = this.gapTo === undefined ? seq : Math.max(this.gapTo, seq)
  }
}
