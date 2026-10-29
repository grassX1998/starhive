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

export class TtyFrameQueue {
  readonly maxFrames: number

  private readonly frames: TtyFrame[] = []
  private gapFrom: number | undefined
  private gapTo: number | undefined
  private dropped = 0

  constructor(maxFrames: number) {
    if (!Number.isInteger(maxFrames) || maxFrames < 1) {
      throw new Error('maxFrames must be a positive integer')
    }
    this.maxFrames = maxFrames
  }

  get size(): number {
    return this.frames.length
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
    if (frame.kind === 'output' && this.frames.length >= this.maxFrames) {
      const dropped = this.evictOldest()
      if (dropped !== undefined) this.recordGap(dropped.seq)
    }
    this.frames.push(frame)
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
    if (removable > 0) this.frames.splice(0, removable)

    if (this.gapTo !== undefined && this.gapTo <= seq) {
      this.gapFrom = undefined
      this.gapTo = undefined
    } else if (this.gapFrom !== undefined && this.gapFrom <= seq) {
      this.gapFrom = seq + 1
    }
  }

  drain(): FrameQueueDrain {
    const frames = this.frames.splice(0)
    const gap =
      this.gapFrom === undefined || this.gapTo === undefined
        ? undefined
        : { fromSeq: this.gapFrom, toSeq: this.gapTo }
    this.gapFrom = undefined
    this.gapTo = undefined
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
    this.dropped += 1
    return dropped
  }

  private recordGap(seq: number): void {
    if (this.gapFrom === undefined) this.gapFrom = seq
    this.gapTo = this.gapTo === undefined ? seq : Math.max(this.gapTo, seq)
  }
}
