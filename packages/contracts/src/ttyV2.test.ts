import { describe, expect, it } from 'vitest'
import {
  TTY_MAX_BATCH_BYTES,
  TTY_MAX_FRAME_BYTES,
  parseTtyStreamIdV2,
  ttyAttachRequestV2Schema,
  ttyControlRequestV2Schema,
  ttyInputRequestV2Schema,
  ttyStreamIdFor,
  ttyStreamIdV2Schema,
  ttyStreamPayloadV2Schema,
} from './ttyV2.js'

const EPOCH = '22222222-2222-4222-8222-222222222222'
const STREAM = 'tty:managed:$0:%0'
const target = { socketId: 'managed', sessionId: '$0', paneId: '%0' }

describe('v2 stream identity carries the socket', () => {
  it('requires tty:<socketId>:<sessionId>:<paneId>', () => {
    expect(ttyStreamIdV2Schema.safeParse(STREAM).success).toBe(true)
    expect(ttyStreamIdFor(target)).toBe(STREAM)
    expect(parseTtyStreamIdV2(STREAM)).toEqual(target)
  })

  it('rejects v1 and malformed stream ids', () => {
    for (const value of ['tty:$0:%0', 'tty::%0:%0', 'tty:managed:$0', 'not-a-stream']) {
      expect(ttyStreamIdV2Schema.safeParse(value).success).toBe(false)
    }
  })
})

describe('v2 attach binds connection epoch and target identity', () => {
  const valid = {
    streamId: STREAM,
    connectionEpoch: EPOCH,
    target,
    sessionGeneration: 1,
    mode: 'agent',
  }

  it('accepts the target identity and the discovery id placeholder', () => {
    expect(ttyAttachRequestV2Schema.safeParse(valid).success).toBe(true)
    expect(
      ttyAttachRequestV2Schema.safeParse({ ...valid, mode: 'ops_shell' }).success,
    ).toBe(true)
    expect(
      ttyAttachRequestV2Schema.safeParse({
        ...valid,
        target: { ...target, agentSessionId: 'agent_sess_1' },
      }).success,
    ).toBe(true)
  })

  it('rejects a missing epoch and a mismatched stream/target', () => {
    const { connectionEpoch: _epoch, ...withoutEpoch } = valid
    expect(ttyAttachRequestV2Schema.safeParse(withoutEpoch).success).toBe(false)
    expect(
      ttyAttachRequestV2Schema.safeParse({
        ...valid,
        streamId: 'tty:other:$0:%0',
      }).success,
    ).toBe(false)
  })

  it('rejects a non-epoch connectionEpoch and unknown keys', () => {
    expect(
      ttyAttachRequestV2Schema.safeParse({ ...valid, connectionEpoch: 'epoch-1' }).success,
    ).toBe(false)
    expect(
      ttyAttachRequestV2Schema.safeParse({ ...valid, command: 'attach' }).success,
    ).toBe(false)
  })
})

describe('v2 input', () => {
  const base = {
    streamId: STREAM,
    connectionEpoch: EPOCH,
    generation: 1,
    inputGeneration: 0,
  }

  it('accepts whitelisted operations only with a connection epoch', () => {
    expect(
      ttyInputRequestV2Schema.safeParse({ ...base, op: 'key', key: 'Enter' }).success,
    ).toBe(true)
    expect(
      ttyInputRequestV2Schema.safeParse({
        ...base,
        op: 'input',
        data: Buffer.from('hello').toString('base64'),
      }).success,
    ).toBe(true)
    const { connectionEpoch: _epoch, ...withoutEpoch } = base
    expect(
      ttyInputRequestV2Schema.safeParse({ ...withoutEpoch, op: 'key', key: 'Enter' })
        .success,
    ).toBe(false)
  })

  it('rejects raw commands and oversized literals', () => {
    expect(ttyInputRequestV2Schema.safeParse({ ...base, op: 'exec' }).success).toBe(false)
    expect(
      ttyInputRequestV2Schema.safeParse({
        ...base,
        op: 'input',
        data: Buffer.alloc(16 * 1024, 0x61).toString('base64'),
      }).success,
    ).toBe(false)
  })
})

describe('v2 control accepts no terminate action', () => {
  const base = { streamId: STREAM, connectionEpoch: EPOCH, generation: 1 }

  it('accepts attach/detach/controlTransfer', () => {
    for (const action of ['attach', 'detach'] as const) {
      expect(ttyControlRequestV2Schema.safeParse({ ...base, action }).success).toBe(true)
    }
    expect(
      ttyControlRequestV2Schema.safeParse({
        ...base,
        action: 'controlTransfer',
        inputGeneration: 1,
      }).success,
    ).toBe(true)
  })

  it('rejects terminate: lifecycle belongs to the durable agent.command', () => {
    expect(
      ttyControlRequestV2Schema.safeParse({ ...base, action: 'terminate' }).success,
    ).toBe(false)
  })
})

describe('v2 frame and batch bounds', () => {
  const frame = (seq = 1, data = Buffer.from('hi').toString('base64')) => ({
    streamId: STREAM,
    generation: 1,
    paneId: '%0',
    seq,
    kind: 'output',
    data,
  })

  it('accepts a frame within 32 KiB', () => {
    expect(ttyStreamPayloadV2Schema.safeParse({
      frames: [frame()],
      cursor: { streamId: STREAM, generation: 1, seq: 1 },
    }).success).toBe(true)
  })

  it('rejects a frame over 32 KiB', () => {
    const huge = Buffer.alloc(TTY_MAX_FRAME_BYTES, 0x61).toString('base64')
    const payload = {
      frames: [frame(1, huge)],
      cursor: { streamId: STREAM, generation: 1, seq: 1 },
    }
    expect(ttyStreamPayloadV2Schema.safeParse(payload).success).toBe(false)
  })

  it('rejects a batch over 64 KiB even when each frame is legal', () => {
    const chunk = Buffer.alloc(24 * 1024, 0x61).toString('base64')
    const frames = Array.from({ length: 3 }, (_value, index) => frame(index + 1, chunk))
    const payload = {
      frames,
      cursor: { streamId: STREAM, generation: 1, seq: 3 },
    }
    expect(
      new TextEncoder().encode(JSON.stringify(payload)).length,
    ).toBeGreaterThan(TTY_MAX_BATCH_BYTES)
    expect(ttyStreamPayloadV2Schema.safeParse(payload).success).toBe(false)
  })

  it('requires one stream/generation and a cursor at the last frame', () => {
    const other = { ...frame(2), generation: 2 }
    expect(
      ttyStreamPayloadV2Schema.safeParse({
        frames: [frame(1), other],
        cursor: { streamId: STREAM, generation: 2, seq: 2 },
      }).success,
    ).toBe(false)
    expect(
      ttyStreamPayloadV2Schema.safeParse({
        frames: [frame(1)],
        cursor: { streamId: STREAM, generation: 1, seq: 9 },
      }).success,
    ).toBe(false)
  })
})
