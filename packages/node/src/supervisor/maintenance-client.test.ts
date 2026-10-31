import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  maintenanceAdmissionPayloadSchema,
  maintenanceCommandPayloadSchema,
  maintenanceRegisterPayloadSchema,
  newCorrelationId,
  newMessageId,
  type MaintenanceCommandPayload,
} from '@starhive/contracts'
import { LoopbackServer, type LoopbackFrame } from '../core/test-helpers/loopback-server.js'
import { NodeStore } from '../core/store.js'
import { MaintenanceClient } from './maintenance-client.js'

const DEVICE_ID = 'dev_testnode'
const ENROLLMENT_ID = 'enr_test'
const RELEASE_DIGEST = 'a'.repeat(64)
const EPOCH = '00000000-0000-4000-8000-000000000001'

let server: LoopbackServer
let stores: NodeStore[]
let clients: MaintenanceClient[]
let directories: string[]

beforeEach(async () => {
  server = await LoopbackServer.start()
  stores = []
  clients = []
  directories = []
})

afterEach(async () => {
  for (const client of clients.splice(0)) client.stop()
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  await server.close()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeStore(): NodeStore {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-maintenance-client-'))
  directories.push(dir)
  const store = new NodeStore({ path: join(dir, 'supervisor.db') })
  stores.push(store)
  return store
}

function startClient(
  store: NodeStore,
  overrides: Partial<ConstructorParameters<typeof MaintenanceClient>[0]> = {},
): MaintenanceClient {
  const client = new MaintenanceClient({
    serverUrl: server.url,
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    bootId: randomUUID(),
    releaseDigest: RELEASE_DIGEST,
    supervisorVersion: '0.0.0-test',
    maintenanceEpoch: EPOCH,
    store,
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 20,
    reconnectMaxDelayMs: 40,
    reconnectJitterMs: 0,
    ...overrides,
  })
  clients.push(client)
  client.start()
  return client
}

function frame(type: string, payload: unknown): Record<string, unknown> {
  return {
    v: 2,
    type,
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload,
  }
}

function admission(phase: 'pending' | 'approved' | 'active' = 'approved'): Record<string, unknown> {
  return frame(
    'maintenance.admission',
    maintenanceAdmissionPayloadSchema.parse({
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      approvalRevision: 2,
      phase,
      maintenanceEpoch: EPOCH,
      heartbeatIntervalMs: 30_000,
    }),
  )
}

function command(overrides: Partial<MaintenanceCommandPayload> = {}): MaintenanceCommandPayload {
  return maintenanceCommandPayloadSchema.parse({
    operationId: 'op-one',
    requestKey: 'req-one',
    requestHash: 'b'.repeat(64),
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    approvalRevision: 2,
    identityGeneration: 1,
    maintenanceEpoch: EPOCH,
    kind: 'rotate-identity',
    expectedCurrentDigest: null,
    targetDigest: null,
    manifestDigest: null,
    expectedStateVersion: 0,
    deadline: new Date(Date.now() + 60_000).toISOString(),
    purge: false,
    force: false,
    ...overrides,
  })
}

function codeOf(entry: LoopbackFrame): string | undefined {
  const error = entry.frame.error
  if (typeof error !== 'object' || error === null) return undefined
  return (error as { code?: string }).code
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('MaintenanceClient handshake', () => {
  it('registers, accepts admission, sends ready and heartbeats', async () => {
    const store = makeStore()
    const client = startClient(store, { heartbeatIntervalMs: 20 })
    await server.waitForConnection()
    const register = await server.waitForFrame(
      (entry) => entry.frame.type === 'maintenance.register',
    )
    expect(
      maintenanceRegisterPayloadSchema.safeParse(register.frame.payload).success,
    ).toBe(true)
    expect(client.phase).toBe('quarantined')

    server.send(admission('approved'))
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.ready')
    expect(client.isReady).toBe(true)
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.heartbeat')
  })

  it('refuses commands before admission and only then opens the durable inbox', async () => {
    const store = makeStore()
    const handled: MaintenanceCommandPayload[] = []
    const client = startClient(store)
    client.onDurable('maintenance.command', (context) => {
      handled.push((context.row.envelope as unknown as { payload: MaintenanceCommandPayload }).payload)
      context.markProcessed()
    })
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')

    const early = frame('maintenance.command', command())
    server.send(early)
    await server.waitForFrame(
      (entry) =>
        entry.frame.kind === 'transport.reject' &&
        entry.frame.messageId === early.messageId &&
        codeOf(entry) === 'MAINTENANCE_NOT_READY',
    )
    expect(store.countDurableInbox()).toBe(0)
    expect(handled).toHaveLength(0)

    server.send(admission('approved'))
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.ready')

    const accepted = frame('maintenance.command', command())
    server.send(accepted)
    await server.waitForFrame(
      (entry) =>
        entry.frame.kind === 'transport.ack' && entry.frame.messageId === accepted.messageId,
    )
    await waitFor(() => handled.length === 1)
    expect(handled[0]?.operationId).toBe('op-one')
    await waitFor(() => store.countDurableInbox('processed') === 1)
  })

  it('acks a duplicate command once and dispatches it once', async () => {
    const store = makeStore()
    const handled: string[] = []
    const client = startClient(store)
    client.onDurable('maintenance.command', (context) => {
      handled.push(context.row.messageId)
      context.markProcessed()
    })
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    server.send(admission('approved'))
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.ready')

    const duplicate = frame('maintenance.command', command())
    server.send(duplicate)
    await server.waitForFrame(
      (entry) =>
        entry.frame.kind === 'transport.ack' &&
        entry.frame.messageId === duplicate.messageId &&
        entry.frame.duplicate === false,
    )
    server.send(duplicate)
    await server.waitForFrame(
      (entry) =>
        entry.frame.kind === 'transport.ack' &&
        entry.frame.messageId === duplicate.messageId &&
        entry.frame.duplicate === true,
    )
    await waitFor(() => handled.length === 1)
    expect(store.countDurableInbox()).toBe(1)
  })

  it('rejects a wrong-direction maintenance frame', async () => {
    const store = makeStore()
    startClient(store)
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')

    // maintenance.ready is n2c; control sending it must not be accepted.
    server.send(
      frame('maintenance.ready', {
        deviceId: DEVICE_ID,
        maintenanceEpoch: EPOCH,
        approvalRevision: 2,
        releaseDigest: RELEASE_DIGEST,
        checksPassed: true,
      }),
    )
    await server.waitForFrame(
      (entry) => entry.frame.kind === 'transport.reject' && codeOf(entry) === 'WRONG_DIRECTION',
    )
  })

  it('refuses durable sends before ready', () => {
    const store = makeStore()
    const client = startClient(store)
    expect(() =>
      client.sendDurable('maintenance.event', {
        operationId: 'op-one',
        requestHash: 'b'.repeat(64),
        kind: 'rotate-identity',
        phase: 'probing',
        phaseSeq: 1,
        currentDigest: null,
        stateVersion: 0,
        identityGeneration: 1,
      }),
    ).toThrow(/maintenance.ready/)
  })
})

describe('MaintenanceClient reconnect', () => {
  it('reconnects after a disconnect and re-registers', async () => {
    const store = makeStore()
    startClient(store, { reconnectDelayMs: 10, reconnectMaxDelayMs: 30 })
    await server.waitForConnection()
    server.disconnect()
    const second = await server.waitForConnection(2, 3_000)
    await server.waitForFrame(
      (entry) =>
        entry.connectionId === second.id && entry.frame.type === 'maintenance.register',
    )
  })

  it('keeps a leftover register failure non-fatal (control WP02 reject)', async () => {
    const store = makeStore()
    const client = startClient(store)
    await server.waitForConnection()
    const register = await server.waitForFrame(
      (entry) => entry.frame.type === 'maintenance.register',
    )
    server.send({
      kind: 'transport.reject',
      at: new Date().toISOString(),
      messageId: register.frame.messageId,
      error: { ok: false, code: 'MAINTENANCE_NOT_READY' },
    })
    await waitFor(() => client.lastRejectCode === 'MAINTENANCE_NOT_READY')
    expect(client.phase).not.toBe('closed')
  })
})
