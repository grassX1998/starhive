import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ENVELOPE_VERSION,
  newCorrelationId,
  newMessageId,
} from '@starhive/contracts'
import { WebSocket } from 'ws'
import { rawRows } from '../core/store/test-helpers.js'
import { StoreService } from '../core/store/service.js'
import { TransportGateway } from './gateway.js'
import {
  makeDispatchEnvelope,
  makeHeartbeatEnvelope,
  makeRegisterEnvelope,
  RawClient,
  sleep,
  TEST_DEVICE_ID,
  TEST_TOKEN,
  waitFor,
  wire,
} from './test-helpers.js'

const SILENT = { info: () => {}, warn: () => {}, error: () => {} }

let home: string
let store: StoreService
let gateway: TransportGateway
let clients: RawClient[]

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'starhive-transport-'))
  store = new StoreService({ home })
  gateway = new TransportGateway({
    store,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    tokens: [TEST_TOKEN],
    ackTimeoutMs: 200,
    drainIntervalMs: 0,
    logger: SILENT,
  })
  await gateway.start()
  clients = []
})

afterEach(async () => {
  for (const client of clients.splice(0)) client.close()
  await gateway.stop()
  store.close()
  rmSync(home, { recursive: true, force: true })
})

async function connectClient(): Promise<RawClient> {
  const client = await RawClient.connect(gateway.url, TEST_TOKEN)
  clients.push(client)
  return client
}

function outboxRows(): Array<Record<string, unknown>> {
  return rawRows(store.dbPath, 'SELECT id, status, attempts, last_error FROM outbox ORDER BY id')
}

function rejectionCode(frame: Record<string, unknown>): string | undefined {
  const error = frame.error
  if (typeof error !== 'object' || error === null) return undefined
  return (error as { code?: string }).code
}

function isReject(code: string) {
  return (frame: Record<string, unknown>): boolean =>
    frame.kind === 'transport.reject' && rejectionCode(frame) === code
}

function isAck(messageId: string) {
  return (frame: Record<string, unknown>): boolean =>
    frame.kind === 'transport.ack' && frame.messageId === messageId
}

function handshakeStatus(token?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket =
      token === undefined
        ? new WebSocket(gateway.url)
        : new WebSocket(gateway.url, { headers: { Authorization: `Bearer ${token}` } })
    socket.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0)
      socket.terminate()
    })
    socket.once('error', (error) => {
      socket.terminate()
      reject(error)
    })
  })
}

describe('transport gateway: handshake and envelope protocol', () => {
  it('rejects a handshake without a valid static Bearer token', async () => {
    expect(await handshakeStatus()).toBe(401)
    expect(await handshakeStatus('not-the-token')).toBe(401)
    expect(gateway.listDevices()).toEqual([])
  })

  it('acks register/heartbeat and maintains the in-memory registry', async () => {
    const client = await connectClient()

    const register = makeRegisterEnvelope(TEST_DEVICE_ID, { os: 'linux' })
    client.send(wire(register))
    const registerAck = await client.waitFor(isAck(register.messageId))
    expect(registerAck.duplicate).toBe(false)

    const device = gateway.getDevice(TEST_DEVICE_ID)
    expect(device).toBeDefined()
    expect(device?.deviceId).toBe(TEST_DEVICE_ID)
    expect(device?.capabilities).toEqual({ os: 'linux' })
    const firstSeen = device?.lastSeenAt

    await sleep(5)
    const heartbeat = makeHeartbeatEnvelope(TEST_DEVICE_ID, 'online')
    client.send(wire(heartbeat))
    await client.waitFor(isAck(heartbeat.messageId))
    expect(gateway.getDevice(TEST_DEVICE_ID)?.lastSeenAt).not.toBe(firstSeen)
    expect(gateway.getDevice(TEST_DEVICE_ID)?.deviceId).toBe(TEST_DEVICE_ID)
  })

  it('rejects invalid envelopes with structured frames and keeps the connection', async () => {
    const client = await connectClient()
    const good = wire(makeDispatchEnvelope())

    const versionId = newMessageId()
    client.send({ ...good, v: 2, messageId: versionId })
    const versionReject = await client.waitFor(isReject('unsupported_version'))
    expect(versionReject.messageId).toBe(versionId)
    expect((versionReject.error as { expected?: number }).expected).toBe(ENVELOPE_VERSION)

    let from = client.frames.length
    client.send({ ...good, type: 'mystery.message', messageId: newMessageId() })
    const unknownReject = await client.waitFor(isReject('unknown_type'), from)
    expect(rejectionCode(unknownReject)).toBe('unknown_type')

    from = client.frames.length
    client.send({ ...good, messageId: newMessageId(), payload: { taskId: 'nope' } })
    await client.waitFor(isReject('invalid_payload'), from)

    from = client.frames.length
    client.send({
      v: ENVELOPE_VERSION,
      type: 'task.dispatch',
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      payload: {},
    })
    const incompleteReject = await client.waitFor(isReject('invalid_envelope'), from)
    expect(incompleteReject.messageId).toBeUndefined()

    from = client.frames.length
    client.sendRaw('{not json')
    await client.waitFor(isReject('invalid_envelope'), from)

    // Four rejections did not take the connection down.
    expect(client.socket.readyState).toBe(WebSocket.OPEN)
    const register = makeRegisterEnvelope()
    from = client.frames.length
    client.send(wire(register))
    await client.waitFor(isAck(register.messageId), from)
    expect(gateway.getDevice(TEST_DEVICE_ID)).toBeDefined()
  })

  it('leaves a delivery pending when the device does not ack within the timeout', async () => {
    const client = await connectClient()
    const register = makeRegisterEnvelope()
    client.send(wire(register))
    await client.waitFor(isAck(register.messageId))

    const envelope = makeDispatchEnvelope()
    const rowId = gateway.sendToDevice(TEST_DEVICE_ID, envelope)

    await client.waitFor(
      (frame) => frame.type === 'task.dispatch' && frame.messageId === envelope.messageId,
    )
    await waitFor(
      () => Number(outboxRows()[0]?.attempts ?? 0) >= 1,
      3_000,
      'the first delivery attempt to fail',
    )

    const row = outboxRows().find((entry) => entry.id === rowId)
    expect(row?.status).toBe('pending')
    expect(String(row?.last_error)).toContain('did not acknowledge')
  })
})
