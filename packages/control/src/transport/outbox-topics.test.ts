import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Envelope } from '@starhive/contracts'
import { rawRows } from '../core/store/test-helpers.js'
import { StoreService } from '../core/store/service.js'
import { LegacyTransportServer, TRANSPORT_OUTBOX_TOPIC } from './gateway.js'
import {
  makeDispatchEnvelope,
  makeRegisterEnvelope,
  RawClient,
  sleep,
  TEST_DEVICE_ID,
  TEST_TOKEN,
  waitFor,
  wire,
} from './test-helpers.js'

const SILENT = { info: () => {}, warn: () => {}, error: () => {} }
const OTHER_TOPIC = 'tasks.dispatch'

let home: string
let store: StoreService
let gateway: LegacyTransportServer
let clients: RawClient[]

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'starhive-transport-topics-'))
  store = new StoreService({ home })
  gateway = new LegacyTransportServer({
    store,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    tokens: [TEST_TOKEN],
    ackTimeoutMs: 3_000,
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
  return rawRows(
    store.dbPath,
    'SELECT id, topic, status, attempts, last_error FROM outbox ORDER BY id',
  )
}

function rowById(id: number): Record<string, unknown> | undefined {
  return outboxRows().find((row) => Number(row.id) === id)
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

/** RawClient is passive: acknowledge the transport frame ourselves. */
async function acknowledgeDispatch(client: RawClient, envelope: Envelope): Promise<void> {
  await client.waitFor(
    (frame) => frame.type === envelope.type && frame.messageId === envelope.messageId,
  )
  client.send({
    kind: 'transport.ack',
    messageId: envelope.messageId,
    at: new Date().toISOString(),
  })
}

describe('transport outbox topic isolation', () => {
  it('drains only transport.envelope and leaves foreign topics untouched', async () => {
    const client = await connectClient()
    await sendAndWaitAck(client, makeRegisterEnvelope())

    const foreignId = store.withTx(() =>
      store.outbox.append({ topic: OTHER_TOPIC, payload: { taskId: 'task-1' } }),
    )

    const envelope = makeDispatchEnvelope()
    const ownId = gateway.sendToDevice(TEST_DEVICE_ID, envelope)
    await acknowledgeDispatch(client, envelope)
    await waitFor(() => rowById(ownId)?.status === 'done', 3_000, 'own row done')

    // The M0 bug: a shared-table drain failed on the foreign row and grew its
    // attempts. Now the foreign row is neither selected nor failed.
    const foreign = rowById(foreignId)
    expect(foreign).toMatchObject({ topic: OTHER_TOPIC, status: 'pending', attempts: 0 })
    expect(foreign?.last_error).toBeNull()

    await sleep(20)
    expect(await gateway.drain()).toEqual({ sent: 0, failed: 0 })
    expect(rowById(foreignId)).toMatchObject({ status: 'pending', attempts: 0 })

    // The other domain's consumer gets exactly its own row.
    const seenOther: number[] = []
    const result = await store.outbox.drain(
      (event) => {
        seenOther.push(event.id)
      },
      { topic: OTHER_TOPIC },
    )
    expect(result).toEqual({ sent: 1, failed: 0 })
    expect(seenOther).toEqual([foreignId])
    expect(rowById(foreignId)?.status).toBe('done')
  })

  it('lets two topic consumers take their own rows without cross-talk', async () => {
    const ids = store.withTx(() => [
      store.outbox.append({ topic: TRANSPORT_OUTBOX_TOPIC, payload: { n: 1 } }),
      store.outbox.append({ topic: OTHER_TOPIC, payload: { n: 2 } }),
      store.outbox.append({ topic: TRANSPORT_OUTBOX_TOPIC, payload: { n: 3 } }),
    ])

    const transportSeen: unknown[] = []
    const otherSeen: unknown[] = []
    const [transportResult, otherResult] = await Promise.all([
      store.outbox.drain(
        (event) => {
          transportSeen.push(event.payload)
        },
        { topic: TRANSPORT_OUTBOX_TOPIC },
      ),
      store.outbox.drain(
        (event) => {
          otherSeen.push(event.payload)
        },
        { topic: OTHER_TOPIC },
      ),
    ])

    expect(transportResult).toEqual({ sent: 2, failed: 0 })
    expect(otherResult).toEqual({ sent: 1, failed: 0 })
    expect(transportSeen).toEqual([{ n: 1 }, { n: 3 }])
    expect(otherSeen).toEqual([{ n: 2 }])
    expect(outboxRows().map((row) => row.id)).toEqual(ids)
    expect(outboxRows().every((row) => row.status === 'done')).toBe(true)
  })
})
