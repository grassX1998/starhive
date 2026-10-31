import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Envelope } from '@starhive/contracts'
import { rawRows } from '../core/store/test-helpers.js'
import { StoreService } from '../core/store/service.js'
import { LegacyTransportServer } from './gateway.js'
import {
  makeEventBatchEnvelope,
  makeHeartbeatEnvelope,
  makeReceiptEnvelope,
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
  home = mkdtempSync(join(tmpdir(), 'starhive-transport-inbox-'))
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

function inboxRows(): Array<Record<string, unknown>> {
  return rawRows(
    store.dbPath,
    'SELECT message_id, type, status FROM transport_inbox ORDER BY received_at, message_id',
  )
}

function isAck(messageId: string) {
  return (frame: Record<string, unknown>): boolean =>
    frame.kind === 'transport.ack' && frame.messageId === messageId
}

async function sendAndWaitAck(
  client: RawClient,
  envelope: Envelope,
): Promise<Record<string, unknown>> {
  const from = client.frames.length
  client.send(wire(envelope))
  return client.waitFor(isAck(envelope.messageId), from)
}

describe('transport gateway control inbox', () => {
  it('persists a business envelope before acking, then dispatches it once', async () => {
    const client = await connectClient()
    await sendAndWaitAck(client, makeRegisterEnvelope(TEST_DEVICE_ID, { os: 'linux' }))
    // Register/heartbeat stay ephemeral: liveness, not work.
    await sendAndWaitAck(client, makeHeartbeatEnvelope(TEST_DEVICE_ID))
    expect(inboxRows()).toHaveLength(0)

    const handled: string[] = []
    let statusInsideHandler: unknown
    gateway.onInbound('event.batch', (envelope) => {
      handled.push(envelope.messageId)
      statusInsideHandler = inboxRows()[0]?.status
    })

    const batch = makeEventBatchEnvelope()
    const ack = await sendAndWaitAck(client, batch)
    expect(ack.duplicate).toBe(false)

    // Inbox-first: the row is already durable when the ack reaches the client.
    const afterAck = inboxRows()
    expect(afterAck).toHaveLength(1)
    expect(afterAck[0]).toMatchObject({ message_id: batch.messageId, type: 'event.batch' })

    await waitFor(() => handled.length === 1, 3_000, 'inbound dispatch')
    expect(handled).toEqual([batch.messageId])
    expect(statusInsideHandler).toBe('pending')
    await waitFor(() => inboxRows()[0]?.status === 'processed', 3_000, 'processed status')
  })

  it('acks a duplicate messageId with duplicate=true and never dispatches it twice', async () => {
    const client = await connectClient()
    await sendAndWaitAck(client, makeRegisterEnvelope())

    const handled: string[] = []
    gateway.onInbound('task.receipt', (envelope) => {
      handled.push(envelope.messageId)
    })

    const receipt = makeReceiptEnvelope()
    const firstAck = await sendAndWaitAck(client, receipt)
    expect(firstAck.duplicate).toBe(false)
    await waitFor(() => handled.length === 1, 3_000, 'first dispatch')

    const secondAck = await sendAndWaitAck(client, receipt)
    expect(secondAck.duplicate).toBe(true)
    await sleep(50)

    expect(handled).toEqual([receipt.messageId])
    expect(inboxRows()).toHaveLength(1)
  })

  it('keeps an unhandled business envelope durable and pending', async () => {
    const client = await connectClient()
    await sendAndWaitAck(client, makeRegisterEnvelope())

    const batch = makeEventBatchEnvelope()
    const ack = await sendAndWaitAck(client, batch)
    expect(ack.duplicate).toBe(false)

    await sleep(30)
    expect(inboxRows()).toEqual([
      { message_id: batch.messageId, type: 'event.batch', status: 'pending' },
    ])
  })

  it('marks the inbox row failed when a handler throws', async () => {
    const client = await connectClient()
    await sendAndWaitAck(client, makeRegisterEnvelope())

    gateway.onInbound('event.batch', () => {
      throw new Error('handler exploded')
    })

    const batch = makeEventBatchEnvelope()
    await sendAndWaitAck(client, batch)
    await waitFor(() => inboxRows()[0]?.status === 'failed', 3_000, 'failed status')
  })
})
