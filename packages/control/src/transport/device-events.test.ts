import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Envelope } from '@starhive/contracts'
import { StoreService } from '../core/store/service.js'
import { LegacyTransportServer, type DeviceEvent } from './gateway.js'
import {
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
let gateway: LegacyTransportServer
let clients: RawClient[]

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'starhive-transport-events-'))
  store = new StoreService({ home })
  gateway = new LegacyTransportServer({
    store,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    tokens: [TEST_TOKEN],
    ackTimeoutMs: 500,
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

function isAck(messageId: string) {
  return (frame: Record<string, unknown>): boolean =>
    frame.kind === 'transport.ack' && frame.messageId === messageId
}

async function sendAndAck(
  client: RawClient,
  envelope: Envelope,
): Promise<Record<string, unknown>> {
  const from = client.frames.length
  client.send(wire(envelope))
  return client.waitFor(isAck(envelope.messageId), from)
}

describe('transport gateway device events', () => {
  it('emits seen on register/heartbeat and superseded before the takeover sighting', async () => {
    const events: DeviceEvent[] = []
    const unsubscribe = gateway.onDeviceSeen((event) => events.push(event))

    const first = await connectClient()
    const register = makeRegisterEnvelope(TEST_DEVICE_ID, { os: 'linux', arch: 'x64' })
    await sendAndAck(first, register)

    await waitFor(() => events.length === 1, 3_000, 'register sighting')
    const firstConnectionId = gateway.getDevice(TEST_DEVICE_ID)?.connectionId
    expect(firstConnectionId).toBeDefined()
    expect(events[0]).toMatchObject({
      type: 'device.seen',
      deviceId: TEST_DEVICE_ID,
      capabilities: { os: 'linux', arch: 'x64' },
      connectionId: firstConnectionId,
    })
    const firstSeen = events[0]?.lastSeenAt
    expect(firstSeen).toBe(gateway.getDevice(TEST_DEVICE_ID)?.lastSeenAt)

    await sleep(5)
    await sendAndAck(first, makeHeartbeatEnvelope(TEST_DEVICE_ID))
    await waitFor(() => events.length === 2, 3_000, 'heartbeat sighting')
    expect(events[1]).toMatchObject({
      type: 'device.seen',
      deviceId: TEST_DEVICE_ID,
      connectionId: firstConnectionId,
    })
    expect(events[1]?.lastSeenAt).not.toBe(firstSeen)

    // A new connection for the same deviceId takes over: superseded then seen.
    const second = await connectClient()
    await sendAndAck(second, makeRegisterEnvelope(TEST_DEVICE_ID, { os: 'darwin' }))
    await waitFor(() => events.length === 4, 3_000, 'supersede sequence')

    const secondConnectionId = gateway.getDevice(TEST_DEVICE_ID)?.connectionId
    expect(secondConnectionId).not.toBe(firstConnectionId)
    expect(events[2]).toMatchObject({
      type: 'device.superseded',
      deviceId: TEST_DEVICE_ID,
      connectionId: secondConnectionId,
      previousConnectionId: firstConnectionId,
    })
    expect(events[3]).toMatchObject({
      type: 'device.seen',
      deviceId: TEST_DEVICE_ID,
      capabilities: { os: 'darwin' },
      connectionId: secondConnectionId,
    })
    // Latest register stays authoritative.
    expect(gateway.getDevice(TEST_DEVICE_ID)?.capabilities).toEqual({ os: 'darwin' })

    unsubscribe()
  })

  it('stops delivering after unsubscribe', async () => {
    const events: DeviceEvent[] = []
    const unsubscribe = gateway.onDeviceSeen((event) => events.push(event))

    const client = await connectClient()
    await sendAndAck(client, makeRegisterEnvelope())
    await waitFor(() => events.length === 1, 3_000, 'register sighting')

    unsubscribe()
    await sendAndAck(client, makeHeartbeatEnvelope(TEST_DEVICE_ID))
    await sleep(30)
    expect(events).toHaveLength(1)
  })

  it('ignores heartbeats from a superseded connection', async () => {
    const first = await connectClient()
    await sendAndAck(first, makeRegisterEnvelope())
    const second = await connectClient()
    await sendAndAck(second, makeRegisterEnvelope())

    const events: DeviceEvent[] = []
    gateway.onDeviceSeen((event) => events.push(event))

    await sendAndAck(first, makeHeartbeatEnvelope(TEST_DEVICE_ID))
    await sleep(30)
    expect(events).toHaveLength(0)

    await sendAndAck(second, makeHeartbeatEnvelope(TEST_DEVICE_ID))
    await waitFor(() => events.length === 1, 3_000, 'authoritative heartbeat sighting')
    expect(events[0]).toMatchObject({
      type: 'device.seen',
      connectionId: gateway.getDevice(TEST_DEVICE_ID)?.connectionId,
    })
  })
})
