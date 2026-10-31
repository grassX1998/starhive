import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NodeCore } from '@starhive/node'
import { StoreService } from '../core/store/service.js'
import { LegacyTransportServer } from './gateway.js'
import { encodeStreamCursor } from './reconcile.js'
import { sleep, TEST_DEVICE_ID, TEST_TOKEN, waitFor } from './test-helpers.js'

const SILENT = { info: () => {}, warn: () => {}, error: () => {} }
const STREAM_ID = 'ses_reconcile'

let home: string
let store: StoreService
let gateway: LegacyTransportServer
let core: NodeCore
let nodeHome: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'starhive-transport-reconcile-'))
  nodeHome = mkdtempSync(join(tmpdir(), 'starhive-node-reconcile-'))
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
  core = new NodeCore({
    serverUrl: gateway.url,
    deviceId: TEST_DEVICE_ID,
    home: nodeHome,
    token: TEST_TOKEN,
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 20,
    reconnectJitterMs: 0,
  })
})

afterEach(async () => {
  core.close()
  await gateway.stop()
  store.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(nodeHome, { recursive: true, force: true })
})

function event(seq: number) {
  return {
    streamId: STREAM_ID,
    epoch: 0,
    seq,
    type: 'turn/event',
    occurredAt: new Date().toISOString(),
    data: { seq },
  }
}

async function connect(): Promise<void> {
  core.start()
  await waitFor(
    () => gateway.getDevice(TEST_DEVICE_ID) !== undefined,
    3_000,
    'device registration',
  )
}

async function reconnect(): Promise<void> {
  core.stop()
  await waitFor(
    () => gateway.getDevice(TEST_DEVICE_ID) === undefined,
    3_000,
    'device disconnect',
  )
  await connect()
}

describe('transport reconcile on reconnect', () => {
  it('requests the missing range and feeds it into the event.batch chain', async () => {
    const received: number[] = []
    gateway.onInbound('event.batch', (envelope) => {
      for (const item of envelope.payload.events) received.push(item.seq)
    })
    core.setReconcileSource(() => ({
      events: [event(1), event(2)],
      nextCursors: [{ streamId: STREAM_ID, cursor: encodeStreamCursor(STREAM_ID, 2) }],
    }))

    await connect()
    core.send({
      type: 'event.batch',
      payload: { events: [event(0)], nextCursor: encodeStreamCursor(STREAM_ID, 0) },
    })
    await waitFor(() => received.includes(0), 3_000, 'live event')
    expect(gateway.getReconcileCursors(TEST_DEVICE_ID)).toEqual([
      { streamId: STREAM_ID, seq: 0, epoch: 0 },
    ])

    await reconnect()
    await waitFor(() => received.includes(2), 3_000, 'reconciled events')
    expect(received).toEqual([0, 1, 2])
    expect(gateway.getReconcileCursors(TEST_DEVICE_ID)).toEqual([
      { streamId: STREAM_ID, seq: 2, epoch: 0 },
    ])
    expect(gateway.getReconcileGaps(TEST_DEVICE_ID)).toEqual([])
  })

  it('records an explicit gap instead of advancing silently', async () => {
    gateway.onInbound('event.batch', () => {})
    core.setReconcileSource(() => ({
      events: [],
      nextCursors: [{ streamId: STREAM_ID, cursor: encodeStreamCursor(STREAM_ID, 0) }],
      gaps: [
        { streamId: STREAM_ID, fromSeq: 1, toSeq: 1, reason: 'source_unavailable' },
      ],
    }))

    await connect()
    core.send({
      type: 'event.batch',
      payload: { events: [event(0)], nextCursor: encodeStreamCursor(STREAM_ID, 0) },
    })
    await waitFor(
      () => gateway.getReconcileCursors(TEST_DEVICE_ID).length === 1,
      3_000,
      'live cursor',
    )

    await reconnect()
    await waitFor(
      () => gateway.getReconcileGaps(TEST_DEVICE_ID).length > 0,
      3_000,
      'reconcile gap',
    )
    await sleep(20)
    expect(gateway.getReconcileGaps(TEST_DEVICE_ID)).toEqual([
      { streamId: STREAM_ID, fromSeq: 1, toSeq: 1, reason: 'source_unavailable' },
    ])
  })
})
