import { describe, expect, it } from 'vitest'
import {
  ttyStreamIdSchema,
  type TtyFrame,
  type TtyOutputFrame,
  type TtyStreamPayload,
} from '@starhive/contracts'
import { TtyRelay, type TtyRelayBatch, type TtyRelayGap } from './tty-relay.js'

const STREAM = ttyStreamIdSchema.parse('tty:$0:%0')

function output(seq: number, text = `frame-${seq}`, generation = 1): TtyOutputFrame {
  return {
    streamId: STREAM,
    generation,
    paneId: '%0',
    seq,
    kind: 'output',
    data: Buffer.from(text, 'utf8').toString('base64'),
  }
}

function payload(frames: TtyFrame[]): TtyStreamPayload {
  const last = frames[frames.length - 1] as TtyFrame
  return {
    frames,
    cursor: {
      streamId: last.streamId,
      generation: last.generation,
      seq: last.seq,
    },
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('tty relay push consumers', () => {
  it('forwards every frame to subscribers and stops after unsubscribe', async () => {
    const flushes: Array<() => void> = []
    const relay = new TtyRelay({ scheduleFlush: (flush) => flushes.push(flush) })
    const batches: TtyRelayBatch[] = []
    const unsubscribe = relay.subscribe('dev_a', STREAM, (batch) => {
      batches.push(batch)
    })

    relay.ingest('dev_a', payload([output(1), output(2)]))
    expect(batches).toHaveLength(0)
    expect(flushes).toHaveLength(1)
    flushes.shift()?.()
    await tick()

    expect(batches).toHaveLength(1)
    expect(batches[0]?.frames.map((frame) => frame.seq)).toEqual([1, 2])
    expect(batches[0]?.cursor).toEqual({ streamId: STREAM, generation: 1, seq: 2 })

    unsubscribe()
    relay.ingest('dev_a', payload([output(3)]))
    flushes.shift()?.()
    await tick()
    expect(batches).toHaveLength(1)
    expect(relay.stats().subscribers).toBe(0)
  })

  it('drops a slow consumer backlog and delivers an explicit gap first', async () => {
    const flushes: Array<() => void> = []
    const relay = new TtyRelay({
      maxPendingFrames: 2,
      scheduleFlush: (flush) => flushes.push(flush),
    })
    const gate = deferred()
    const batches: TtyRelayBatch[] = []
    relay.subscribe('dev_a', STREAM, async (batch) => {
      batches.push(batch)
      if (batches.length === 1) await gate.promise
    })

    relay.ingest('dev_a', payload([output(1), output(2)]))
    flushes.shift()?.()
    await tick()
    expect(batches).toHaveLength(1)

    // The listener is still busy: these frames pile up beyond the backlog.
    relay.ingest('dev_a', payload([output(3), output(4)]))
    relay.ingest('dev_a', payload([output(5), output(6)]))
    gate.resolve()
    await tick()
    await tick()

    expect(batches.length).toBeGreaterThanOrEqual(2)
    const second = batches[1] as TtyRelayBatch
    const gap = second.gap as TtyRelayGap
    expect(gap).toEqual({ fromSeq: 3, toSeq: 4 })
    const gapFrame = second.frames[0]
    expect(gapFrame?.kind).toBe('control')
    expect(gapFrame?.kind === 'control' ? gapFrame.event : undefined).toBe('gap')
    expect(second.frames.map((frame) => frame.seq).slice(1)).toEqual([5, 6])
  })
})

describe('tty relay pull consumers', () => {
  it('returns frames after the cursor and reports a buffer overflow as a gap', () => {
    const relay = new TtyRelay({ maxFramesPerStream: 3 })
    relay.ingest('dev_a', payload([output(1), output(2), output(3)]))

    const first = relay.read('dev_a', STREAM)
    expect(first.frames.map((frame) => frame.seq)).toEqual([1, 2, 3])
    expect(first.reset).toBe(false)

    relay.ingest('dev_a', payload([output(4), output(5)]))
    const second = relay.read('dev_a', STREAM, { streamId: STREAM, generation: 1, seq: 0 })
    expect(second.gap).toEqual({ fromSeq: 1, toSeq: 2 })
    const gapFrame = second.frames[0]
    expect(gapFrame?.kind === 'control' ? gapFrame.event : undefined).toBe('gap')
    expect(second.frames.filter((frame) => frame.kind === 'output').map((frame) => frame.seq)).toEqual([
      3, 4, 5,
    ])
  })

  it('rejects a cursor from a previous generation with reset', () => {
    const relay = new TtyRelay()
    relay.ingest('dev_a', payload([output(1, 'one', 1)]))
    relay.ingest('dev_a', payload([output(1, 'new epoch', 2)]))

    const result = relay.read('dev_a', STREAM, { streamId: STREAM, generation: 1, seq: 1 })
    expect(result.reset).toBe(true)
    expect(result.frames).toEqual([])
  })

  it('keeps streams isolated by device', () => {
    const relay = new TtyRelay()
    relay.ingest('dev_a', payload([output(1)]))
    expect(relay.read('dev_b', STREAM).frames).toEqual([])
    expect(relay.listStreams('dev_b')).toEqual([])
    expect(relay.listStreams('dev_a')).toHaveLength(1)
  })
})
