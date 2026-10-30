import { describe, expect, it, vi } from 'vitest'
import {
  ttyStreamIdSchema,
  type Envelope,
  type Principal,
  type TtyFrame,
} from '@starhive/contracts'
import type { TtyRelayBatch, TtyRelayStreamView } from '../transport/tty-relay.js'
import { TtyApiService } from './tty.js'

const PRINCIPAL: Principal = { kind: 'web_user', userId: 'web' }
const DEVICE = 'dev_tty_test'
const STREAM = 'tty:$0:%0'
const streamId = ttyStreamIdSchema.parse(STREAM)

function frame(seq: number, kind: 'output' | 'snapshot' | 'control' = 'output'): TtyFrame {
  if (kind === 'snapshot') {
    return {
      streamId,
      generation: 1,
      paneId: '%0',
      seq,
      kind: 'snapshot',
      seqAtRequest: seq,
      windowFrames: 0,
      lines: ['tty$ '],
    }
  }
  if (kind === 'control') {
    return {
      streamId,
      generation: 1,
      paneId: '%0',
      seq,
      kind: 'control',
      event: 'attached',
      inputGeneration: 3,
    }
  }
  return {
    streamId,
    generation: 1,
    paneId: '%0',
    seq,
    kind: 'output',
    data: Buffer.from(`out-${seq}`).toString('base64'),
  }
}

function batch(frames: TtyFrame[]): TtyRelayBatch {
  const last = frames[frames.length - 1] as TtyFrame
  return { frames, cursor: { streamId: last.streamId, generation: last.generation, seq: last.seq } }
}

function harness(options: { deny?: string; maxAttachmentFrames?: number; failSend?: boolean } = {}) {
  const sent: Array<{ deviceId: string; envelope: Envelope; priority?: number }> = []
  const listeners = new Map<string, (batch: TtyRelayBatch) => void | Promise<void>>()
  const unsubscribed: string[] = []
  let streams: TtyRelayStreamView[] = []
  const audit: Array<{ actor: string; action: string; subject: string; detail: unknown }> = []

  const service = new TtyApiService({
    store: {
      withTx: (fn: () => unknown) => fn(),
      audit: (actor: string, action: string, subject: string, detail?: unknown) => {
        audit.push({ actor, action, subject, detail })
        return audit.length
      },
    } as never,
    policy: {
      authorize: (_principal: Principal, action: string) =>
        action === options.deny
          ? { allowed: false, action, reason: 'denied by test', code: 'POLICY_TTY_DEVICE_NOT_ALLOWED' }
          : { allowed: true, action, reason: 'ok' },
    },
    transport: {
      sendToDevice: (deviceId, envelope, sendOptions) => {
        if (options.failSend === true) throw new Error('outbox unavailable')
        sent.push({
          deviceId,
          envelope,
          ...(sendOptions?.priority === undefined ? {} : { priority: sendOptions.priority }),
        })
        return sent.length
      },
      subscribeTty: (_deviceId, _streamId, listener) => {
        listeners.set(`${_deviceId}|${_streamId}`, listener)
        return () => {
          unsubscribed.push(`${_deviceId}|${_streamId}`)
          listeners.delete(`${_deviceId}|${_streamId}`)
        }
      },
      listTtyStreams: () => streams,
      getDevice: () => ({ lastSeenAt: new Date().toISOString() }),
    },
    devices: {
      list: () => [
        { id: DEVICE, name: 'test node', capabilities: {}, online: true },
      ],
    } as never,
    agents: {
      listDefinitions: () => [
        {
          id: 'agt_tty',
          name: 'tty agent',
          version: 'v1',
          runtime: 'tty',
          deviceId: DEVICE,
        },
      ],
    } as never,
    now: () => Date.parse('2026-05-01T00:00:00.000Z'),
    newAttachId: () => 'att_test',
    ...(options.maxAttachmentFrames === undefined
      ? {}
      : { maxAttachmentFrames: options.maxAttachmentFrames }),
  })

  return {
    service,
    sent,
    audit,
    unsubscribed,
    emit(frames: TtyFrame[]) {
      listeners.get(`${DEVICE}|${STREAM}`)?.(batch(frames))
    },
    setStreams(next: TtyRelayStreamView[]) {
      streams = next
    },
  }
}

describe('TtyApiService attach / stream / input', () => {
  it('subscribes, sends a high-priority tty.attach and polls by cursor', () => {
    const h = harness()
    const attached = h.service.attach(
      { deviceId: DEVICE, streamId: STREAM, mode: 'agent' },
      PRINCIPAL,
    )
    expect(attached.attachId).toBe('att_test')
    const attachEnvelope = h.sent[0]?.envelope
    expect(attachEnvelope?.type).toBe('tty.attach')
    expect(h.sent[0]?.priority).toBe(10)
    expect(h.sent[0]?.deviceId).toBe(DEVICE)
    expect(h.audit.map((row) => row.action)).toContain('tty.attach')

    h.emit([frame(1, 'snapshot'), frame(2), frame(3, 'control')])
    const first = h.service.stream({ attachId: 'att_test' }, PRINCIPAL)
    expect(first.frames.map((item) => item.seq)).toEqual([1, 2, 3])
    expect(first.cursor).toBeDefined()
    expect(first.generation).toBe(1)
    expect(first.inputGeneration).toBe(3)

    h.emit([frame(4)])
    const second = h.service.stream(
      { attachId: 'att_test', cursor: first.cursor },
      PRINCIPAL,
    )
    expect(second.frames.map((item) => item.seq)).toEqual([4])

    const input = h.service.input(
      {
        attachId: 'att_test',
        op: 'input',
        data: Buffer.from('echo hello').toString('base64'),
      },
      PRINCIPAL,
    )
    expect(input.accepted).toBe(true)
    expect(input.generation).toBe(1)
    expect(input.inputGeneration).toBe(3)
    const inputEnvelope = h.sent.at(-1)?.envelope
    expect(inputEnvelope?.type).toBe('tty.input')
    expect(h.sent.at(-1)?.priority).toBe(10)
    // Typed text never reaches the audit stream.
    expect(JSON.stringify(h.audit)).not.toContain('echo hello')
  })

  it('turns a slow-poll overflow into an explicit gap frame', () => {
    const h = harness({ maxAttachmentFrames: 2 })
    h.service.attach({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL)
    h.emit([frame(1), frame(2)])
    h.emit([frame(3), frame(4)])
    h.emit([frame(5)])

    const result = h.service.stream({ attachId: 'att_test' }, PRINCIPAL)
    expect(result.gap).toEqual({ fromSeq: 1, toSeq: 3 })
    const gapFrame = result.frames[0]
    expect(gapFrame?.kind === 'control' ? gapFrame.event : undefined).toBe('gap')
    expect(result.frames.filter((item) => item.kind === 'output').map((item) => item.seq)).toEqual([
      4, 5,
    ])
  })

  it('audits a control-transfer frame exactly once and releases the subscription on send failure', () => {
    const h = harness()
    h.service.attach({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL)
    h.emit([
      {
        streamId,
        generation: 1,
        paneId: '%0',
        seq: 1,
        kind: 'control',
        event: 'control_transferred',
        inputGeneration: 5,
      },
    ])
    const first = h.service.stream({ attachId: 'att_test' }, PRINCIPAL)
    expect(first.inputGeneration).toBe(5)
    expect(h.audit.filter((row) => row.action === 'tty.control_transfer')).toHaveLength(1)
    h.service.stream({ attachId: 'att_test', cursor: first.cursor }, PRINCIPAL)
    expect(h.audit.filter((row) => row.action === 'tty.control_transfer')).toHaveLength(1)

    const failing = harness({ failSend: true })
    expect(() =>
      failing.service.attach({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL),
    ).toThrowError(/outbox unavailable/)
    expect(failing.unsubscribed).toEqual([`${DEVICE}|${STREAM}`])
  })

  it('rejects a cursor from another stream or a removed attachment', () => {
    const h = harness()
    h.service.attach({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL)
    expect(() =>
      h.service.stream({ attachId: 'att_missing' }, PRINCIPAL),
    ).toThrowError(/attachment does not exist/)
    h.emit([frame(1)])
    const other = Buffer.from(
      JSON.stringify({ v: 1, streamId: 'tty:$1:%1', generation: 1, seq: 1 }),
    ).toString('base64url')
    expect(() =>
      h.service.stream({ attachId: 'att_test', cursor: other }, PRINCIPAL),
    ).toThrowError(/another tty stream/)
  })
})

describe('TtyApiService detach / terminate / policy', () => {
  it('detaches: unsubscribes, sends a control request and audits', () => {
    const h = harness()
    h.service.attach({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL)
    h.emit([frame(1)])
    const result = h.service.detach({ attachId: 'att_test' }, PRINCIPAL)
    expect(result.detached).toBe(true)
    expect(h.unsubscribed).toEqual([`${DEVICE}|${STREAM}`])
    const control = h.sent.at(-1)?.envelope
    expect(control?.type).toBe('tty.control')
    expect(control?.payload).toMatchObject({ action: 'detach', streamId: STREAM, generation: 1 })
    expect(h.audit.map((row) => row.action)).toContain('tty.detach')
    expect(() => h.service.stream({ attachId: 'att_test' }, PRINCIPAL)).toThrowError(
      /attachment does not exist/,
    )
  })

  it('refuses to terminate an unclaimed stream (first gate)', () => {
    const h = harness()
    expect(() =>
      h.service.terminate({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL),
    ).toThrowError(/no claim/)
    const denied = h.audit.find((row) => row.action === 'tty.terminate.deny')
    expect(denied?.detail).toMatchObject({ code: 'stream_not_claimed' })
  })

  it('terminates an attached stream and releases the attachment', () => {
    const h = harness()
    h.service.attach({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL)
    h.emit([frame(1)])
    h.setStreams([
      {
        deviceId: DEVICE,
        streamId: STREAM,
        paneId: '%0',
        generation: 1,
        firstSeq: 1,
        lastSeq: 1,
        frames: 1,
        bytes: 0,
        batches: 1,
        droppedFrames: 0,
        subscribers: 1,
        lastSeenAt: new Date().toISOString(),
      },
    ])
    const result = h.service.terminate(
      { deviceId: DEVICE, streamId: STREAM, reason: 'm3 test' },
      PRINCIPAL,
    )
    expect(result.terminated).toBe(true)
    const control = h.sent.at(-1)?.envelope
    expect(control?.type).toBe('tty.control')
    expect(control?.payload).toMatchObject({
      action: 'terminate',
      streamId: STREAM,
      generation: 1,
      reason: 'm3 test',
    })
    expect(h.audit.map((row) => row.action)).toContain('tty.terminate')
  })

  it('denies attach and input through policy with an audited reason', () => {
    const denied = harness({ deny: 'tty.view' })
    expect(() =>
      denied.service.attach({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL),
    ).toThrowError(/denied by test/)
    expect(denied.audit[0]?.action).toBe('tty.attach.deny')
    expect(denied.sent).toHaveLength(0)

    const allowed = harness({ deny: 'tty.input' })
    allowed.service.attach({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL)
    expect(() =>
      allowed.service.input(
        { attachId: 'att_test', op: 'key', key: 'Enter' },
        PRINCIPAL,
      ),
    ).toThrowError(/denied by test/)
    expect(allowed.audit.map((row) => row.action)).toContain('tty.input.deny')
  })
})

describe('TtyApiService sessions', () => {
  it('projects devices, tty agents, observed streams and attachments', () => {
    const h = harness()
    h.service.attach({ deviceId: DEVICE, streamId: STREAM }, PRINCIPAL)
    h.setStreams([])
    const result = h.service.sessions({ deviceId: DEVICE }, PRINCIPAL)
    expect(result.devices).toEqual([
      {
        id: DEVICE,
        name: 'test node',
        online: true,
        ttyAgents: [{ agentDefId: 'agt_tty', name: 'tty agent', version: 'v1' }],
      },
    ])
    expect(result.sessions).toHaveLength(1)
    expect(result.sessions[0]).toMatchObject({
      deviceId: DEVICE,
      streamId: STREAM,
      attached: true,
      claimed: true,
      mode: 'agent',
    })
  })
})
