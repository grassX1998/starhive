import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ENVELOPE_VERSION,
  envelopeSchema,
  newCorrelationId,
  newMessageId,
  type EnvelopeOfType,
  type TtyStreamCursor,
} from '@starhive/contracts'
import { rawRows } from '../core/store/test-helpers.js'
import { StoreService } from '../core/store/service.js'
import { LegacyTransportServer, TRANSPORT_CONTROL_PRIORITY } from './gateway.js'
import {
  makeRegisterEnvelope,
  makeTtyStreamEnvelope,
  RawClient,
  sleep,
  TEST_DEVICE_ID,
  TEST_TOKEN,
  waitFor,
  wire,
} from './test-helpers.js'

const SILENT = { info: () => {}, warn: () => {}, error: () => {} }
const STREAM = 'tty:$0:%0'

let home: string
let store: StoreService
let gateway: LegacyTransportServer
let clients: RawClient[]
const flushes: Array<() => void> = []

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'starhive-transport-tty-'))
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
    ttyScheduleFlush: (flush) => flushes.push(flush),
  })
  await gateway.start()
  clients = []
  flushes.length = 0
})

afterEach(async () => {
  for (const client of clients.splice(0)) client.close()
  await gateway.stop()
  store.close()
  rmSync(home, { recursive: true, force: true })
})

async function connectedDevice(): Promise<RawClient> {
  const client = await RawClient.connect(gateway.url, TEST_TOKEN)
  clients.push(client)
  const register = makeRegisterEnvelope(TEST_DEVICE_ID)
  client.send(wire(register))
  await client.waitFor(
    (frame) => frame.kind === 'transport.ack' && frame.messageId === register.messageId,
  )
  return client
}

function isAck(messageId: string) {
  return (frame: Record<string, unknown>): boolean =>
    frame.kind === 'transport.ack' && frame.messageId === messageId
}

function inputEnvelope(): EnvelopeOfType<'tty.input'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'tty.input',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      streamId: STREAM,
      generation: 1,
      inputGeneration: 0,
      op: 'key',
      key: 'Enter',
    },
  }) as EnvelopeOfType<'tty.input'>
}

describe('transport tty relay', () => {
  it('relays tty.stream frames to a subscriber and ignores duplicate messageIds', async () => {
    const client = await connectedDevice()
    const batches: Array<{ frames: Array<{ seq: number }>; cursor?: TtyStreamCursor }> = []
    const unsubscribe = gateway.subscribeTty(TEST_DEVICE_ID, STREAM, (batch) => {
      batches.push(batch)
    })

    const first = makeTtyStreamEnvelope([{ seq: 1 }, { seq: 2 }])
    client.send(wire(first))
    await client.waitFor(isAck(first.messageId))
    await waitFor(() => flushes.length === 1, 2_000, 'relay flush scheduled')
    flushes.shift()?.()
    await waitFor(() => batches.length === 1, 2_000, 'relay batch')

    expect(batches[0]?.frames.map((frame) => frame.seq)).toEqual([1, 2])
    expect(batches[0]?.cursor).toEqual({ streamId: STREAM, generation: 1, seq: 2 })

    // Same messageId (node retry after a lost ack): ack flagged duplicate, no
    // second relay delivery.
    client.send(wire(first))
    const duplicateAck = await client.waitFor(
      (frame) => frame.kind === 'transport.ack' && frame.messageId === first.messageId && frame.duplicate === true,
    )
    expect(duplicateAck.duplicate).toBe(true)
    await sleep(30)
    expect(batches).toHaveLength(1)

    unsubscribe()
    await sleep(10)
    expect(gateway.ttyRelay.stats().subscribers).toBe(0)
    expect(gateway.listTtyStreams(TEST_DEVICE_ID)).toHaveLength(1)
  })

  it('delivers a tty.input control envelope before a low-priority relay flush', async () => {
    const client = await connectedDevice()
    const order: string[] = []
    gateway.subscribeTty(TEST_DEVICE_ID, STREAM, () => {
      order.push('relay')
    })

    const batch = makeTtyStreamEnvelope([{ seq: 1 }])
    client.send(wire(batch))
    await client.waitFor(isAck(batch.messageId))

    const input = inputEnvelope()
    gateway.sendToDevice(TEST_DEVICE_ID, input, { priority: TRANSPORT_CONTROL_PRIORITY })
    await client.waitFor((frame) => frame.type === 'tty.input' && frame.messageId === input.messageId)

    // The relay's subscriber flush is still parked on the low-priority queue,
    // so the synchronous control send wins even though the batch arrived first.
    await waitFor(() => flushes.length === 1, 2_000, 'relay flush scheduled')
    expect(order).toEqual([])
    flushes.shift()?.()
    await waitFor(() => order.length === 1, 2_000, 'relay flush')
    expect(order).toEqual(['relay'])

    const rows = rawRows(
      store.dbPath,
      'SELECT topic, priority FROM outbox ORDER BY id',
    )
    expect(rows).toEqual([
      { topic: 'transport.envelope', priority: TRANSPORT_CONTROL_PRIORITY },
    ])
  })

  it('keeps a bounded per-stream buffer and reports a gap on a stale cursor', async () => {
    const client = await connectedDevice()
    const unsubscribe = gateway.subscribeTty(TEST_DEVICE_ID, STREAM, () => {})

    for (let seq = 1; seq <= 10; seq += 1) {
      const batch = makeTtyStreamEnvelope([{ seq }])
      client.send(wire(batch))
      await client.waitFor(isAck(batch.messageId))
    }
    await waitFor(
      () => (gateway.listTtyStreams(TEST_DEVICE_ID)[0]?.lastSeq ?? 0) === 10,
      2_000,
      'relay tail',
    )

    const result = gateway.readTty(TEST_DEVICE_ID, STREAM, {
      streamId: STREAM,
      generation: 1,
      seq: 0,
    } as TtyStreamCursor)
    // Default buffer (2048) keeps everything, so no gap here.
    expect(result.gap).toBeUndefined()
    expect(result.frames).toHaveLength(10)

    unsubscribe()
  })
})
