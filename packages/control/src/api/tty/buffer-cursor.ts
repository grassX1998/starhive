/**
 * Per-attachment frame buffer and opaque polling cursor.
 *
 * Both are pure data structures: the façade owns attachment lifetime and
 * passes the queue in, so no state lives here.
 */
import {
  ttyStreamIdSchema,
  ttyStreamIdV2Schema,
  type TtyFrame,
  type TtyStreamCursor,
} from '@starhive/contracts'
import type { TtyRelayGap } from '../../transport/index.js'
import { TtyApiError } from './types.js'

export const DEFAULT_ATTACHMENT_FRAMES = 2_048
/** Per-attachment memory bound (oracle-plan §2.5); overflow becomes a gap. */
export const DEFAULT_ATTACHMENT_BYTES = 1024 * 1024

export interface AttachmentRead {
  readonly frames: TtyFrame[]
  readonly cursor?: TtyStreamCursor
  readonly gap?: TtyRelayGap
  readonly reset: boolean
}

/**
 * Per-attachment bounded queue. The transport subscription pushes into it; the
 * polling endpoint drains it by cursor. Overflow drops the oldest frames and
 * records a gap, so a slow browser sees an explicit hole rather than a splice.
 */
export class TtyAttachmentBuffer {
  readonly maxFrames: number
  readonly maxBytes: number
  readonly #frames: TtyFrame[] = []
  #bytes = 0
  generation: number | undefined
  #gapFrom: number | undefined
  #gapTo: number | undefined
  #dropped = 0

  constructor(maxFrames: number, maxBytes = DEFAULT_ATTACHMENT_BYTES) {
    if (!Number.isInteger(maxFrames) || maxFrames < 1) {
      throw new Error('attachment maxFrames must be a positive integer')
    }
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new Error('attachment maxBytes must be a positive number')
    }
    this.maxFrames = maxFrames
    this.maxBytes = maxBytes
  }

  get size(): number {
    return this.#frames.length
  }

  get droppedFrames(): number {
    return this.#dropped
  }

  push(frames: readonly TtyFrame[]): void {
    for (const frame of frames) {
      this.#frames.push(frame)
      this.#bytes += Buffer.byteLength(JSON.stringify(frame), 'utf8')
      this.generation = frame.generation
    }
    while (this.#frames.length > this.maxFrames || this.#bytes > this.maxBytes) {
      const removed = this.#frames.shift()
      if (removed === undefined) break
      this.#bytes = Math.max(0, this.#bytes - Buffer.byteLength(JSON.stringify(removed), 'utf8'))
      this.#dropped += 1
      if (this.#gapFrom === undefined || removed.seq < this.#gapFrom) {
        this.#gapFrom = removed.seq
      }
      this.#gapTo =
        this.#gapTo === undefined ? removed.seq : Math.max(this.#gapTo, removed.seq)
    }
  }

  read(cursor?: TtyStreamCursor): AttachmentRead {
    if (
      cursor !== undefined &&
      this.generation !== undefined &&
      cursor.generation !== this.generation
    ) {
      return { frames: [], reset: true }
    }

    const fromSeq = cursor === undefined ? -1 : cursor.seq
    const frames: TtyFrame[] = []
    for (const frame of this.#frames) {
      if (frame.seq > fromSeq) frames.push(frame)
    }

    let gap: TtyRelayGap | undefined
    const gapFrom = this.#gapFrom
    const gapTo = this.#gapTo
    if (gapFrom !== undefined && gapTo !== undefined && gapTo > fromSeq) {
      const effectiveFrom = Math.max(gapFrom, fromSeq + 1)
      if (effectiveFrom <= gapTo) gap = { fromSeq: effectiveFrom, toSeq: gapTo }
    }

    const last = frames.at(-1)
    if (gap !== undefined) {
      const template = frames.find((frame) => frame.seq > gap.toSeq) ?? this.#frames.at(-1)
      if (template !== undefined && last !== undefined) {
        frames.unshift({
          streamId: template.streamId,
          generation: template.generation,
          paneId: template.paneId,
          seq: gap.toSeq,
          kind: 'control',
          event: 'gap',
          fromSeq: gap.fromSeq,
          toSeq: gap.toSeq,
        } as TtyFrame)
      }
    }
    const cursorOut = frames.at(-1) ?? last
    return {
      frames,
      reset: false,
      ...(cursorOut === undefined
        ? {}
        : {
            cursor: {
              streamId: cursorOut.streamId,
              generation: cursorOut.generation,
              seq: cursorOut.seq,
            },
          }),
      ...(gap === undefined ? {} : { gap }),
    }
  }
}

export function encodeCursor(cursor: TtyStreamCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, ...cursor }), 'utf8').toString('base64url')
}

export function decodeCursor(raw: string): TtyStreamCursor {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new TtyApiError('invalid_cursor', 'tty cursor is not decodable')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new TtyApiError('invalid_cursor', 'tty cursor is malformed')
  }
  const record = parsed as Record<string, unknown>
  const v2 = ttyStreamIdV2Schema.safeParse(record.streamId)
  const v1 = v2.success ? undefined : ttyStreamIdSchema.safeParse(record.streamId)
  if (
    record.v !== 1 ||
    (!v2.success && v1?.success !== true) ||
    typeof record.generation !== 'number' ||
    !Number.isInteger(record.generation) ||
    record.generation < 0 ||
    typeof record.seq !== 'number' ||
    !Number.isInteger(record.seq) ||
    record.seq < 0
  ) {
    throw new TtyApiError('invalid_cursor', 'tty cursor has an unsupported shape')
  }
  return {
    // v2 ids share the runtime string shape; the relay treats them opaquely.
    streamId: (v2.success ? v2.data : v1?.data) as TtyStreamCursor['streamId'],
    generation: record.generation,
    seq: record.seq,
  }
}

export function nowIso(now: () => number): string {
  return new Date(now()).toISOString()
}
