import { describe, expect, it } from 'vitest'
import { ttyStreamIdSchema, type TtyFrame } from '@starhive/contracts'
import { TtyFrameQueue } from './frame-queue.js'

const streamId = ttyStreamIdSchema.parse('tty:$0:%0')

function output(seq: number): TtyFrame {
  return {
    streamId,
    generation: 1,
    paneId: '%0',
    seq,
    kind: 'output',
    data: Buffer.from(String(seq)).toString('base64'),
  }
}

function control(seq: number): TtyFrame {
  return {
    streamId,
    generation: 1,
    paneId: '%0',
    seq,
    kind: 'control',
    event: 'detached',
  }
}

describe('TtyFrameQueue backpressure', () => {
  it('drops the oldest output frame when full and reports a gap', () => {
    const queue = new TtyFrameQueue(2)
    queue.push(output(1))
    queue.push(output(2))
    queue.push(output(3))

    const drained = queue.drain()
    expect(drained.frames.map((frame) => frame.seq)).toEqual([2, 3])
    expect(drained.gap).toEqual({ fromSeq: 1, toSeq: 1 })
    expect(drained.droppedFrames).toBe(1)
  })

  it('extends one gap range across repeated drops', () => {
    const queue = new TtyFrameQueue(2)
    for (let seq = 1; seq <= 5; seq += 1) queue.push(output(seq))
    const drained = queue.drain()
    expect(drained.frames.map((frame) => frame.seq)).toEqual([4, 5])
    expect(drained.gap).toEqual({ fromSeq: 1, toSeq: 3 })
    expect(drained.droppedFrames).toBe(3)
  })

  it('never drops control frames', () => {
    const queue = new TtyFrameQueue(2)
    queue.push(output(1))
    queue.push(output(2))
    queue.push(control(3))
    queue.push(output(4))

    const drained = queue.drain()
    expect(drained.frames.map((frame) => frame.kind)).toEqual(['output', 'control', 'output'])
    expect(drained.frames.map((frame) => frame.seq)).toEqual([2, 3, 4])
    expect(drained.gap).toEqual({ fromSeq: 1, toSeq: 1 })
  })

  it('drops frames covered by a snapshot watermark without adding a gap', () => {
    const queue = new TtyFrameQueue(10)
    for (let seq = 1; seq <= 5; seq += 1) queue.push(output(seq))
    queue.dropThrough(3)
    const drained = queue.drain()
    expect(drained.frames.map((frame) => frame.seq)).toEqual([4, 5])
    expect(drained.gap).toBeUndefined()
  })

  it('clears a gap already folded into the snapshot', () => {
    const queue = new TtyFrameQueue(1)
    queue.push(output(1))
    queue.push(output(2))
    queue.push(output(3))
    queue.dropThrough(2)
    const drained = queue.drain()
    expect(drained.frames.map((frame) => frame.seq)).toEqual([3])
    expect(drained.gap).toBeUndefined()
  })

  it('trims a gap that straddles the snapshot watermark', () => {
    const queue = new TtyFrameQueue(1)
    queue.push(output(1))
    queue.push(output(2))
    queue.push(output(3))
    queue.dropThrough(1)
    const drained = queue.drain()
    expect(drained.frames.map((frame) => frame.seq)).toEqual([3])
    expect(drained.gap).toEqual({ fromSeq: 2, toSeq: 2 })
  })
})
