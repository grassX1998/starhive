import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ENVELOPE_VERSION,
  newCorrelationId,
  newMessageId,
  streamCursorSchema,
  type EnvelopeOfType,
  type ReconcileResponsePayload,
} from '@starhive/contracts'
import { NodeCore } from './client.js'
import { LoopbackServer } from './test-helpers/loopback-server.js'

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

async function startCore(): Promise<NodeCore> {
  const home = mkdtempSync(join(tmpdir(), 'starhive-node-reconcile-'))
  homes.push(home)
  const core = new NodeCore({
    serverUrl: server.url,
    deviceId: DEVICE_ID,
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 20,
    reconnectJitterMs: 0,
    home,
  })
  cores.push(core)
  core.start()
  await server.waitForConnection()
  await server.waitForFrame((entry) => entry.frame.type === 'device.register')
  return core
}

function requestEnvelope(
  messageId = newMessageId(),
  streamId = 'ses_teststream',
): EnvelopeOfType<'sync.reconcile'> {
  return {
    v: ENVELOPE_VERSION,
    type: 'sync.reconcile',
    messageId,
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: { streams: [{ streamId, fromSeq: 0 }], maxEvents: 10 },
  } as EnvelopeOfType<'sync.reconcile'>
}

function responsePayload(entry: { frame: Record<string, unknown> }): ReconcileResponsePayload {
  return entry.frame.payload as ReconcileResponsePayload
}

describe('node-core sync.reconcile handler', () => {
  it('answers a request through the registered durable source', async () => {
    const core = await startCore()
    const streamId = 'ses_source'
    core.setReconcileSource((request) => ({
      events: Array.from({ length: request.maxEvents }, (_, seq) => ({
        streamId,
        epoch: 0,
        seq,
        type: 'turn/start',
        occurredAt: new Date().toISOString(),
        data: { seq },
      })),
      nextCursors: [
        { streamId, cursor: streamCursorSchema.parse(JSON.stringify({ streamId, seq: 9 })) },
      ],
    }))

    const request = requestEnvelope(newMessageId(), streamId)
    server.send(request)

    const response = await server.waitForFrame(
      (entry) =>
        entry.frame.type === 'sync.reconcile' && entry.frame.correlationId === request.messageId,
    )
    expect(response.frame.messageId).toBe(`reconcile:${request.messageId}`)
    const payload = responsePayload(response)
    expect(payload.events).toHaveLength(10)
    expect(payload.events.map((event) => event.seq)).toEqual(
      Array.from({ length: 10 }, (_, index) => index),
    )
    expect(payload.gaps).toBeUndefined()
  })

  it('reports explicit gaps when no source is registered', async () => {
    await startCore()
    const request = requestEnvelope(newMessageId(), 'ses_unknown')
    server.send(request)

    const response = await server.waitForFrame(
      (entry) =>
        entry.frame.type === 'sync.reconcile' && entry.frame.correlationId === request.messageId,
    )
    const payload = responsePayload(response)
    expect(payload.events).toEqual([])
    expect(payload.gaps).toEqual([
      {
        streamId: 'ses_unknown',
        fromSeq: 0,
        toSeq: 0,
        reason: 'reconcile_source_unavailable',
      },
    ])
  })
})
