import { describe, expect, it } from 'vitest'
import {
  TTY_INPUT_KEYS,
  ttyAttachRequestSchema,
  ttyControlRequestSchema,
  ttyFrameSchema,
  ttyInputRequestSchema,
  ttyStreamIdSchema,
  ttyStreamPayloadSchema,
} from './tty.js'

const STREAM = 'tty:$0:%0'
const base = { streamId: STREAM, generation: 1, paneId: '%0', seq: 1 }

function outputFrame(seq = 1): Record<string, unknown> {
  return { ...base, seq, kind: 'output', data: Buffer.from('hi').toString('base64') }
}

describe('tty identifiers', () => {
  it('accepts tty:<sessionId>:<paneId>', () => {
    expect(ttyStreamIdSchema.safeParse(STREAM).success).toBe(true)
    expect(ttyStreamIdSchema.safeParse('tty:$0:%12').success).toBe(true)
  })

  it('rejects malformed stream ids', () => {
    for (const value of ['$0:%0', 'tty:$0', 'tty:$0:%0:extra', 'tty::%0']) {
      expect(ttyStreamIdSchema.safeParse(value).success).toBe(false)
    }
  })
})

describe('tty.attach request', () => {
  const valid = {
    streamId: STREAM,
    sessionGeneration: 1,
    paneId: '%0',
    mode: 'agent',
  }

  it('accepts agent and ops_shell modes', () => {
    expect(ttyAttachRequestSchema.safeParse(valid).success).toBe(true)
    expect(
      ttyAttachRequestSchema.safeParse({ ...valid, mode: 'ops_shell' }).success,
    ).toBe(true)
  })

  it('rejects unknown modes', () => {
    expect(
      ttyAttachRequestSchema.safeParse({ ...valid, mode: 'root_shell' }).success,
    ).toBe(false)
  })

  it('is strict about unknown keys', () => {
    expect(
      ttyAttachRequestSchema.safeParse({ ...valid, command: 'send-keys x' }).success,
    ).toBe(false)
  })
})

describe('tty.frame', () => {
  it('accepts output frames with base64 data', () => {
    expect(ttyFrameSchema.safeParse(outputFrame()).success).toBe(true)
  })

  it('rejects non-base64 output data', () => {
    expect(
      ttyFrameSchema.safeParse({ ...outputFrame(), data: 'not base64!!' }).success,
    ).toBe(false)
  })

  it('accepts snapshot frames with seq watermark and bounded window', () => {
    const snapshot = {
      ...base,
      seq: 4,
      kind: 'snapshot',
      seqAtRequest: 4,
      windowFrames: 2,
      lines: ['$ echo hi', 'hi'],
      truncated: true,
      cursor: { x: 2, y: 1, alternateOn: false },
    }
    expect(ttyFrameSchema.safeParse(snapshot).success).toBe(true)
  })

  it('requires seqAtRequest/windowFrames/lines on snapshots', () => {
    const snapshot = {
      ...base,
      kind: 'snapshot',
      windowFrames: 0,
      lines: [],
    }
    expect(ttyFrameSchema.safeParse(snapshot).success).toBe(false)
  })

  it('accepts control and exit frames', () => {
    expect(
      ttyFrameSchema.safeParse({
        ...base,
        kind: 'control',
        event: 'gap',
        fromSeq: 4,
        toSeq: 7,
      }).success,
    ).toBe(true)
    expect(
      ttyFrameSchema.safeParse({ ...base, kind: 'exit', reason: 'tmux %exit' }).success,
    ).toBe(true)
  })

  it('rejects unknown frame kinds', () => {
    expect(ttyFrameSchema.safeParse({ ...base, kind: 'raw', data: '' }).success).toBe(false)
  })
})

describe('tty.input request', () => {
  const inputBase = { streamId: STREAM, generation: 1, inputGeneration: 0 }

  it('accepts the four whitelisted operations', () => {
    const requests = [
      { ...inputBase, op: 'input', data: Buffer.from('echo hi').toString('base64') },
      { ...inputBase, op: 'key', key: 'Enter' },
      { ...inputBase, op: 'resize', cols: 120, rows: 30 },
      { ...inputBase, op: 'snapshot' },
    ]
    for (const request of requests) {
      expect(ttyInputRequestSchema.safeParse(request).success).toBe(true)
    }
  })

  it('exposes exactly the named-key whitelist', () => {
    expect(TTY_INPUT_KEYS).toContain('Enter')
    expect(TTY_INPUT_KEYS).toContain('C-c')
    expect(TTY_INPUT_KEYS).not.toContain('run-shell')
    for (const key of TTY_INPUT_KEYS) {
      expect(ttyInputRequestSchema.safeParse({ ...inputBase, op: 'key', key }).success).toBe(
        true,
      )
    }
  })

  it('rejects non-whitelisted keys', () => {
    expect(
      ttyInputRequestSchema.safeParse({ ...inputBase, op: 'key', key: 'run-shell' })
        .success,
    ).toBe(false)
  })

  it('rejects a raw tmux command field', () => {
    for (const request of [
      { ...inputBase, op: 'input', data: '', command: 'kill-server' },
      { ...inputBase, op: 'key', key: 'Enter', command: 'kill-server' },
      { ...inputBase, op: 'resize', cols: 80, rows: 24, command: 'kill-server' },
      { ...inputBase, op: 'snapshot', command: 'kill-server' },
    ]) {
      expect(ttyInputRequestSchema.safeParse(request).success).toBe(false)
    }
  })

  it('requires inputGeneration (input is bound to the control epoch)', () => {
    const { inputGeneration: _omitted, ...withoutEpoch } = {
      ...inputBase,
      op: 'key',
      key: 'Enter',
    }
    expect(ttyInputRequestSchema.safeParse(withoutEpoch).success).toBe(false)
  })

  it('rejects non-base64 literal data', () => {
    expect(
      ttyInputRequestSchema.safeParse({ ...inputBase, op: 'input', data: '###' }).success,
    ).toBe(false)
  })

  it('rejects unknown operations', () => {
    expect(ttyInputRequestSchema.safeParse({ ...inputBase, op: 'exec' }).success).toBe(false)
  })
})

describe('tty.control request', () => {
  const controlBase = { streamId: STREAM, generation: 1 }

  it('accepts attach/detach/controlTransfer/terminate', () => {
    const requests = [
      { ...controlBase, action: 'attach' },
      { ...controlBase, action: 'detach' },
      { ...controlBase, action: 'controlTransfer', inputGeneration: 2 },
      { ...controlBase, action: 'terminate', reason: 'user requested' },
    ]
    for (const request of requests) {
      expect(ttyControlRequestSchema.safeParse(request).success).toBe(true)
    }
  })

  it('rejects action aliases outside the four shapes', () => {
    for (const action of ['kill', 'createShell', 'exec']) {
      expect(ttyControlRequestSchema.safeParse({ ...controlBase, action }).success).toBe(
        false,
      )
    }
  })

  it('is strict about unknown keys', () => {
    expect(
      ttyControlRequestSchema.safeParse({ ...controlBase, action: 'detach', command: 'x' })
        .success,
    ).toBe(false)
  })
})

describe('tty.stream payload', () => {
  it('accepts a batch whose cursor is the last frame', () => {
    const payload = {
      frames: [outputFrame(1), outputFrame(2)],
      cursor: { streamId: STREAM, generation: 1, seq: 2 },
    }
    expect(ttyStreamPayloadSchema.safeParse(payload).success).toBe(true)
  })

  it('rejects an empty batch', () => {
    expect(
      ttyStreamPayloadSchema.safeParse({
        frames: [],
        cursor: { streamId: STREAM, generation: 1, seq: 0 },
      }).success,
    ).toBe(false)
  })

  it('rejects a cursor that does not match the last frame', () => {
    expect(
      ttyStreamPayloadSchema.safeParse({
        frames: [outputFrame(1)],
        cursor: { streamId: STREAM, generation: 1, seq: 2 },
      }).success,
    ).toBe(false)
  })

  it('rejects mixed stream generations in one batch', () => {
    expect(
      ttyStreamPayloadSchema.safeParse({
        frames: [outputFrame(1), { ...outputFrame(2), generation: 2 }],
        cursor: { streamId: STREAM, generation: 2, seq: 2 },
      }).success,
    ).toBe(false)
  })
})
