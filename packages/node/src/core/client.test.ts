import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ENVELOPE_VERSION,
  newCorrelationId,
  newMessageId,
} from '@starhive/contracts'
import { NodeCore } from './client.js'
import type { NodeCoreConfigOptions } from './config.js'
import { NodeCoreError } from './errors.js'
import type { EnvelopeDraft } from './protocol.js'
import { LoopbackServer, type LoopbackFrame } from './test-helpers/loopback-server.js'
import {
  makeCancelEnvelope,
  makeDispatchEnvelope,
  makeReceiptEnvelope,
  wire,
} from './test-helpers/envelopes.js'

const DEVICE_ID = 'dev_testnode'

let server: LoopbackServer
let cores: NodeCore[]
let homes: string[]

beforeEach(async () => {
  server = await LoopbackServer.start()
  cores = []
  homes = []
})

afterEach(async () => {
  for (const core of cores.splice(0)) core.close()
  await server.close()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

async function startCore(overrides: Partial<NodeCoreConfigOptions> = {}): Promise<NodeCore> {
  const home = mkdtempSync(join(tmpdir(), 'starhive-node-core-'))
  homes.push(home)
  const core = new NodeCore({
    serverUrl: server.url,
    deviceId: DEVICE_ID,
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 20,
    reconnectJitterMs: 0,
    home,
    ...overrides,
  })
  cores.push(core)
  core.start()
  await server.waitForConnection()
  await server.waitForFrame((entry) => entry.frame.type === 'device.register')
  return core
}

function rejectionCode(entry: LoopbackFrame): string | undefined {
  const error = entry.frame.error
  if (typeof error !== 'object' || error === null) return undefined
  return (error as { code?: string }).code
}

function ackFor(messageId: string, duplicate?: boolean) {
  return (entry: LoopbackFrame) =>
    entry.frame.kind === 'transport.ack' &&
    entry.frame.messageId === messageId &&
    (duplicate === undefined || entry.frame.duplicate === duplicate)
}

function rejectWithCode(code: string) {
  return (entry: LoopbackFrame) =>
    entry.frame.kind === 'transport.reject' && rejectionCode(entry) === code
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await sleep(10)
  }
}

describe('node-core protocol contract', () => {
  it('connects, registers, heartbeats, and carries the token in the WS handshake', async () => {
    await startCore({ token: 'test-provisioning-token', heartbeatIntervalMs: 40 })

    const connection = await server.waitForConnection()
    expect(connection.headers.authorization).toBe('Bearer test-provisioning-token')

    const register = await server.waitForFrame((entry) => entry.frame.type === 'device.register')
    expect(register.frame.v).toBe(ENVELOPE_VERSION)
    expect(typeof register.frame.messageId).toBe('string')
    expect(String(register.frame.messageId).length).toBeGreaterThan(0)
    const registerPayload = register.frame.payload as Record<string, unknown>
    expect(registerPayload.deviceId).toBe(DEVICE_ID)
    expect(typeof registerPayload.publicKey).toBe('string')
    expect(registerPayload.capabilities).toEqual({})

    const heartbeat = await server.waitForFrame((entry) => entry.frame.type === 'device.heartbeat')
    expect(heartbeat.frame.v).toBe(ENVELOPE_VERSION)
    expect(typeof heartbeat.frame.messageId).toBe('string')
    expect((heartbeat.frame.payload as Record<string, unknown>).deviceId).toBe(DEVICE_ID)
    expect((heartbeat.frame.payload as Record<string, unknown>).status).toBe('online')
  })

  it('persists the inbox row before acking, then dispatches to the handler', async () => {
    const core = await startCore()
    let handled = 0
    core.on('task.dispatch', () => {
      handled += 1
    })

    const envelope = makeDispatchEnvelope()
    server.send(wire(envelope))

    await server.waitForFrame(ackFor(envelope.messageId))
    // The ack is on the wire, so the durability gate must already have completed.
    expect(core.store.hasInbox(envelope.messageId)).toBe(true)

    await waitFor(() => handled === 1)
    await waitFor(() => core.store.getInbox(envelope.messageId)?.status === 'processed')
  })

  it('dedupes a repeated messageId: one inbox row, one dispatch, two acks', async () => {
    const core = await startCore()
    const seen: string[] = []
    core.on('task.dispatch', (envelope) => {
      seen.push(envelope.messageId)
    })

    const envelope = makeDispatchEnvelope()
    server.send(wire(envelope))
    server.send(wire(envelope))

    const firstAck = await server.waitForFrame(ackFor(envelope.messageId, false))
    const duplicateAck = await server.waitForFrame(ackFor(envelope.messageId, true))
    expect(firstAck.connectionId).toBe(duplicateAck.connectionId)
    expect(core.store.inboxCount()).toBe(1)

    await waitFor(() => seen.length === 1)
    await sleep(50)
    expect(seen).toEqual([envelope.messageId])
  })

  it('answers invalid envelopes with structured rejections and keeps the connection', async () => {
    const core = await startCore()
    core.on('task.dispatch', () => {})
    const good = wire(makeDispatchEnvelope())

    const versionId = newMessageId()
    server.send({ ...good, v: 2, messageId: versionId })
    const versionReject = await server.waitForFrame(rejectWithCode('unsupported_version'))
    expect(versionReject.frame.messageId).toBe(versionId)

    server.send({ ...good, type: 'mystery.message', messageId: newMessageId() })
    const unknownReject = await server.waitForFrame(rejectWithCode('unknown_type'))
    expect(rejectionCode(unknownReject)).toBe('unknown_type')

    server.send({
      v: ENVELOPE_VERSION,
      type: 'task.dispatch',
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      payload: {},
    })
    const missingReject = await server.waitForFrame(rejectWithCode('invalid_envelope'))
    expect(missingReject.frame.messageId).toBeUndefined()

    server.send({ ...good, messageId: newMessageId(), payload: { taskId: 'nope' } })
    await server.waitForFrame(rejectWithCode('invalid_payload'))

    expect(core.state).toBe('open')

    const valid = makeDispatchEnvelope()
    server.send(wire(valid))
    await server.waitForFrame(ackFor(valid.messageId))
    expect(core.store.hasInbox(valid.messageId)).toBe(true)
  })

  it('treats inbound control frames as observations, not invalid envelopes', async () => {
    const core = await startCore()
    const register = await server.waitForFrame(
      (entry) => entry.frame.type === 'device.register',
    )

    // control acknowledging node's register — previously misread as a bad
    // envelope and answered with a spurious transport.reject
    server.send({
      kind: 'transport.ack',
      messageId: String(register.frame.messageId),
      at: new Date().toISOString(),
      duplicate: false,
    })
    server.send({
      kind: 'transport.reject',
      at: new Date().toISOString(),
      messageId: newMessageId(),
      error: { ok: false, code: 'invalid_payload' },
    })

    await sleep(100)
    const rejects = server.frames.filter(
      (entry) => entry.frame.kind === 'transport.reject',
    )
    expect(rejects).toHaveLength(0)
    expect(core.state).toBe('open')

    // normal traffic still flows after both control frames
    core.on('task.dispatch', () => {})
    const envelope = makeDispatchEnvelope()
    server.send(wire(envelope))
    await server.waitForFrame(ackFor(envelope.messageId))
    expect(core.store.hasInbox(envelope.messageId)).toBe(true)
  })

  it('rejects a valid envelope with no registered handler but stays connected', async () => {
    const core = await startCore()

    const cancel = makeCancelEnvelope()
    server.send(wire(cancel))

    const reject = await server.waitForFrame(rejectWithCode('unregistered_type'))
    expect(reject.frame.messageId).toBe(cancel.messageId)
    await waitFor(() => core.store.getInbox(cancel.messageId)?.status === 'rejected')
    expect(core.store.hasInbox(cancel.messageId)).toBe(true)
    expect(core.state).toBe('open')

    // A later registration proves the connection was never taken down.
    core.on('task.dispatch', () => {})
    const dispatch = makeDispatchEnvelope()
    server.send(wire(dispatch))
    await server.waitForFrame(ackFor(dispatch.messageId))
  })

  it('reconnects with fixed delay + jitter and resumes registration, heartbeat and traffic', async () => {
    const core = await startCore({ heartbeatIntervalMs: 40 })
    server.disconnect()

    const second = await server.waitForConnection(2)
    await server.waitForFrame(
      (entry) => entry.connectionId === second.id && entry.frame.type === 'device.register',
    )
    await server.waitForFrame(
      (entry) => entry.connectionId === second.id && entry.frame.type === 'device.heartbeat',
    )
    await waitFor(() => core.state === 'open')

    let handled = 0
    core.on('task.dispatch', () => {
      handled += 1
    })
    const dispatch = makeDispatchEnvelope()
    server.send(wire(dispatch), second)
    await server.waitForFrame(ackFor(dispatch.messageId))
    await waitFor(() => handled === 1)

    const receipt = makeReceiptEnvelope()
    const draft: EnvelopeDraft = {
      type: 'task.receipt',
      payload: receipt.payload,
    }
    core.send(draft)
    const sent = await server.waitForFrame(
      (entry) => entry.connectionId === second.id && entry.frame.type === 'task.receipt',
    )
    expect(sent.frame.v).toBe(ENVELOPE_VERSION)
    expect(typeof sent.frame.messageId).toBe('string')
  })

  it('generates messageIds for send() and dedupes repeated messageIds on the send side', async () => {
    const core = await startCore()
    const payload = makeReceiptEnvelope().payload
    const messageId = newMessageId()

    const first = core.send({ type: 'task.receipt', payload, messageId })
    const second = core.send({ type: 'task.receipt', payload, messageId })
    expect(first.messageId).toBe(messageId)
    expect(second.messageId).toBe(messageId)

    await server.waitForFrame(
      (entry) => entry.frame.type === 'task.receipt' && entry.frame.messageId === messageId,
    )
    await sleep(50)
    expect(
      server.frames.filter(
        (entry) => entry.frame.type === 'task.receipt' && entry.frame.messageId === messageId,
      ),
    ).toHaveLength(1)

    let conflict: unknown
    try {
      core.send({
        type: 'task.receipt',
        payload: { ...payload, evidence: { kind: 'started' } },
        messageId,
      })
    } catch (error) {
      conflict = error
    }
    expect(conflict).toBeInstanceOf(NodeCoreError)
    expect((conflict as NodeCoreError).code).toBe('message_id_conflict')

    const generatedA = core.send({ type: 'task.receipt', payload })
    const generatedB = core.send({ type: 'task.receipt', payload })
    expect(generatedA.messageId).not.toBe(generatedB.messageId)
    await waitFor(
      () => server.frames.filter((entry) => entry.frame.type === 'task.receipt').length === 3,
    )
  })

  it('validates outbound envelopes before persisting them', async () => {
    const core = await startCore()
    const receipt = makeReceiptEnvelope()
    const invalid = {
      type: 'task.receipt',
      payload: {
        taskId: receipt.payload.taskId,
        attemptId: receipt.payload.attemptId,
        receipt: 'not-a-receipt',
      },
      messageId: newMessageId(),
    }

    let error: unknown
    try {
      core.send(invalid as EnvelopeDraft)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(NodeCoreError)
    expect((error as NodeCoreError).code).toBe('invalid_envelope')
    expect(core.store.outboxCount()).toBe(0)
  })
})
