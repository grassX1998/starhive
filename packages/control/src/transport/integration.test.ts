import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NodeCore, type NodeCoreConfigOptions } from '@starhive/node'
import { rawRows } from '../core/store/test-helpers.js'
import { StoreService } from '../core/store/service.js'
import { LegacyTransportServer } from './gateway.js'
import {
  makeDispatchEnvelope,
  sleep,
  TEST_DEVICE_ID,
  TEST_TOKEN,
  waitFor,
} from './test-helpers.js'

const SILENT = { info: () => {}, warn: () => {}, error: () => {} }

let home: string
let store: StoreService
let gateway: LegacyTransportServer
let cores: NodeCore[]
let nodeHomes: string[]

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'starhive-transport-e2e-'))
  store = new StoreService({ home })
  gateway = new LegacyTransportServer({
    store,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    tokens: [TEST_TOKEN],
    ackTimeoutMs: 500,
    drainIntervalMs: 20,
    logger: SILENT,
  })
  await gateway.start()
  cores = []
  nodeHomes = []
})

afterEach(async () => {
  for (const core of cores.splice(0)) core.close()
  await gateway.stop()
  store.close()
  rmSync(home, { recursive: true, force: true })
  for (const nodeHome of nodeHomes.splice(0)) rmSync(nodeHome, { recursive: true, force: true })
})

function outboxRows(): Array<Record<string, unknown>> {
  return rawRows(
    store.dbPath,
    'SELECT id, status, attempts, last_error FROM outbox ORDER BY id',
  )
}

async function connectNode(
  options: Partial<NodeCoreConfigOptions> & { beforeStart?: (core: NodeCore) => void } = {},
): Promise<NodeCore> {
  const { beforeStart, ...overrides } = options
  const nodeHome = mkdtempSync(join(tmpdir(), 'starhive-node-transport-'))
  nodeHomes.push(nodeHome)
  const core = new NodeCore({
    serverUrl: gateway.url,
    deviceId: TEST_DEVICE_ID,
    home: nodeHome,
    token: TEST_TOKEN,
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 20,
    reconnectJitterMs: 0,
    ...overrides,
  })
  cores.push(core)
  beforeStart?.(core)
  core.start()
  await waitFor(
    () => gateway.getDevice(TEST_DEVICE_ID) !== undefined,
    3_000,
    'device registration',
  )
  return core
}

describe('transport gateway ↔ node-core', () => {
  it('registers a real node-core client and refreshes lastSeenAt on heartbeats', async () => {
    const core = await connectNode({ heartbeatIntervalMs: 25 })
    expect(core.state).toBe('open')

    const device = gateway.getDevice(TEST_DEVICE_ID)
    expect(device?.deviceId).toBe(TEST_DEVICE_ID)
    expect(device?.capabilities).toEqual({})
    const firstSeen = device?.lastSeenAt

    await waitFor(
      () => gateway.getDevice(TEST_DEVICE_ID)?.lastSeenAt !== firstSeen,
      2_000,
      'heartbeat refreshing lastSeenAt',
    )
    expect(core.state).toBe('open')
  })

  it('marks the outbox row done on the transport ack, not on business completion (P3)', async () => {
    let releaseHandler: () => void = () => {}
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve
    })
    const handled: string[] = []

    const core = await connectNode({
      beforeStart: (client) => {
        client.on('task.dispatch', (envelope) => {
          handled.push(envelope.messageId)
          return handlerGate
        })
      },
    })

    const envelope = makeDispatchEnvelope()
    const rowId = gateway.sendToDevice(TEST_DEVICE_ID, envelope)

    // The node acks right after committing its inbox row, before handlers run.
    await waitFor(() => core.store.hasInbox(envelope.messageId), 3_000, 'node inbox commit')
    await waitFor(
      () => outboxRows()[0]?.status === 'done',
      3_000,
      'outbox done while the handler is still blocked',
    )

    expect(Number(outboxRows()[0]?.id)).toBe(rowId)
    expect(handled).toEqual([envelope.messageId])
    // Business completion has not happened yet: ack ≠ done.
    expect(core.store.getInbox(envelope.messageId)?.status).toBe('pending')

    releaseHandler()
    await waitFor(
      () => core.store.getInbox(envelope.messageId)?.status === 'processed',
      3_000,
      'handler completion',
    )
    expect(core.store.inboxCount()).toBe(1)
  })

  it('keeps a message pending while the device is offline and delivers it after reconnect', async () => {
    const handled: string[] = []
    const core = await connectNode({
      beforeStart: (client) => {
        client.on('task.dispatch', (envelope) => {
          handled.push(envelope.messageId)
        })
      },
    })
    const firstConnectionId = gateway.getDevice(TEST_DEVICE_ID)?.connectionId

    core.stop()
    await waitFor(
      () => gateway.getDevice(TEST_DEVICE_ID) === undefined,
      2_000,
      'registry cleanup on disconnect',
    )

    const envelope = makeDispatchEnvelope()
    gateway.sendToDevice(TEST_DEVICE_ID, envelope)
    await waitFor(
      () => Number(outboxRows()[0]?.attempts ?? 0) >= 1,
      3_000,
      'offline delivery attempt',
    )
    expect(outboxRows()[0]?.status).toBe('pending')

    core.start()
    await waitFor(
      () => {
        const device = gateway.getDevice(TEST_DEVICE_ID)
        return device !== undefined && device.connectionId !== firstConnectionId
      },
      3_000,
      'reregistration on a new connection',
    )
    await waitFor(() => outboxRows()[0]?.status === 'done', 3_000, 'delivery after reconnect')

    expect(handled).toEqual([envelope.messageId])
    expect(core.store.getInbox(envelope.messageId)?.status).toBe('processed')
  })

  it('sends the same messageId twice without producing two inbox deliveries', async () => {
    let handled = 0
    const core = await connectNode({
      beforeStart: (client) => {
        client.on('task.dispatch', () => {
          handled += 1
        })
      },
    })

    const envelope = makeDispatchEnvelope()
    gateway.sendToDevice(TEST_DEVICE_ID, envelope)
    gateway.sendToDevice(TEST_DEVICE_ID, envelope)

    await waitFor(
      () => {
        const rows = outboxRows()
        return rows.length === 2 && rows.every((row) => row.status === 'done')
      },
      3_000,
      'both outbox rows acknowledged',
    )
    await waitFor(() => handled === 1, 3_000, 'exactly one dispatch')
    await sleep(50)

    expect(core.store.inboxCount()).toBe(1)
    expect(handled).toBe(1)
  })
})
