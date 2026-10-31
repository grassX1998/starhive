/**
 * WP02 negative/acceptance tests for `ControlTransportServer`.
 *
 * Real TLS 1.3 mTLS on an ephemeral loopback port: the PKI fixtures are issued
 * by the same control CA, so path ACL, admission and the channel registry run
 * exactly as in production. Every fake only replaces the devices-domain
 * admission provider and the consumers.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  ttyStreamIdFor,
  type EnvelopeV2,
} from '@starhive/contracts'
import { WebSocket } from 'ws'
import { rawRows } from '../core/store/test-helpers.js'
import { StoreService } from '../core/store/service.js'
import { ControlTransportServer } from './control/server.js'
import type { AuthenticatedMessageContext } from './control/types.js'
import { TransportPathAcl } from './control/path-acl.js'
import { issueDeviceCertificate, ensureControlPki, type PkiPaths } from './pki.js'
import type { AdmissionDecision } from './control/types.js'

const SILENT = { info: () => {}, warn: () => {}, error: () => {} }
const RELEASE = 'a'.repeat(64)
const BOOT = '00000000-0000-4000-8000-0000000000aa'
const ENROLLMENT = 'enr_wp02'
const EPOCH_OTHER = '00000000-0000-4000-8000-0000000000bb'

interface DeviceFixture {
  readonly deviceId: string
  readonly key: string
  readonly cert: string
  readonly serial: string
}

let home: string
let store: StoreService
let pki: PkiPaths
let server: ControlTransportServer
let clients: TestClient[]
let decisions: Map<string, AdmissionDecision>

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'starhive-control-server-'))
  store = new StoreService({ home })
  pki = ensureControlPki({ home, serverHost: '127.0.0.1' })
  decisions = new Map()
  clients = []
  server = new ControlTransportServer({
    store,
    pki,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    bootId: '00000000-0000-4000-8000-0000000000ff',
    drainIntervalMs: 0,
    duplicateProbeTimeoutMs: 60,
    ackTimeoutMs: 500,
    logger: SILENT,
    admission: {
      getAdmission: (deviceId) => decisions.get(deviceId),
    },
  })
  await server.start()
  // These tests exercise post-admission traffic; consumers are always ready.
  server.markConsumersReady()
})

afterEach(async () => {
  for (const client of clients.splice(0)) client.close()
  await server.stop()
  store.close()
  rmSync(home, { recursive: true, force: true })
})

function issue(deviceId: string, options: { serial?: string } = {}): DeviceFixture {
  const issued = issueDeviceCertificate({
    pki,
    deviceId,
    directory: join(home, 'clients', deviceId),
  })
  decisions.set(deviceId, {
    deviceId,
    enrollmentId: ENROLLMENT,
    approvalRevision: 3,
    approvalState: 'approved',
    ...(options.serial === undefined ? {} : { serial: options.serial }),
  })
  return {
    deviceId,
    key: readFileSync(issued.keyPath, 'utf8'),
    cert: readFileSync(issued.certPath, 'utf8'),
    serial: issued.identity.serial,
  }
}

class TestClient {
  readonly frames: Record<string, unknown>[] = []
  readonly socket: WebSocket

  private constructor(socket: WebSocket) {
    this.socket = socket
    socket.on('message', (data) => {
      this.frames.push(JSON.parse(String(data)) as Record<string, unknown>)
    })
  }

  static connect(url: string, device: DeviceFixture): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        key: device.key,
        cert: device.cert,
        ca: readFileSync(pki.caCertPath, 'utf8'),
        rejectUnauthorized: true,
      })
      const client = new TestClient(socket)
      socket.once('open', () => resolve(client))
      socket.once('error', (error) => {
        socket.terminate()
        reject(error)
      })
    })
  }

  /** Expect the TLS upgrade itself to be refused with `status`. */
  static expectRefused(url: string, device: DeviceFixture, status: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        key: device.key,
        cert: device.cert,
        ca: readFileSync(pki.caCertPath, 'utf8'),
        rejectUnauthorized: true,
      })
      socket.once('unexpected-response', (_req, response) => {
        socket.terminate()
        if (response.statusCode !== status) {
          reject(new Error(`expected ${status}, got ${response.statusCode}`))
          return
        }
        response.resume()
        resolve()
      })
      socket.once('open', () => {
        socket.terminate()
        reject(new Error('expected the upgrade to be refused'))
      })
      socket.once('error', () => {
        // Node may surface the refusal as an error instead; the status assertion
        // above is the authoritative path.
      })
    })
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame))
  }

  async waitFor(
    predicate: (frame: Record<string, unknown>) => boolean,
    from = 0,
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = this.frames.slice(from).find(predicate)
      if (found !== undefined) return found
      if (Date.now() > deadline) {
        throw new Error(
          `timed out; frames=${JSON.stringify(this.frames.slice(from))}`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  close(): void {
    this.socket.terminate()
  }
}

function registerEnvelope(
  deviceId: string,
  bootId = BOOT,
  capabilities: Record<string, unknown> = {},
): EnvelopeV2 {
  return envelopeV2Schema.parse({
    v: 2,
    type: 'device.register',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      deviceId,
      enrollmentId: ENROLLMENT,
      bootId,
      protocolVersion: 2,
      releaseDigest: RELEASE,
      hostname: 'fixture',
      platform: 'linux',
      arch: 'x64',
      capabilities,
    },
  })
}

function readyEnvelope(
  deviceId: string,
  bootId: string,
  epoch: string,
  revision: number,
): EnvelopeV2 {
  void bootId
  return envelopeV2Schema.parse({
    v: 2,
    type: 'device.ready',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      deviceId,
      connectionEpoch: epoch,
      approvalRevision: revision,
      releaseDigest: RELEASE,
      plugins: [
        { name: 'node-core', version: '1' },
        { name: 'node-exec', version: '1' },
        { name: 'node-agentd', version: '1' },
        { name: 'node-tty', version: '1' },
        { name: 'node-metrics', version: '1' },
      ],
      checksPassed: true,
    },
  })
}

function metricsEnvelope(
  claimedDeviceId: string,
  bootId: string,
  seq = 1,
): EnvelopeV2 {
  return envelopeV2Schema.parse({
    v: 2,
    type: 'device.metrics',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    admissionRevision: 3,
    payload: {
      deviceId: claimedDeviceId,
      bootId,
      seq,
      sampledAt: new Date().toISOString(),
      intervalMs: 15_000,
      cpu: { status: 'ok', logicalCpus: 4, usedPercent: 10 },
      memory: {
        status: 'ok',
        totalBytes: '1000',
        usedBytes: '500',
        usedPercent: 50,
        semantics: 'total-minus-free-including-cache',
      },
      disk: {
        status: 'ok',
        path: '/',
        totalBytes: '1000',
        usedBytes: '500',
        availableBytes: '500',
        usedPercent: 50,
      },
    },
  })
}

function ttyEnvelope(): EnvelopeV2 {
  const streamId = ttyStreamIdFor({ socketId: 'starhive', sessionId: 'main', paneId: '%0' })
  return envelopeV2Schema.parse({
    v: 2,
    type: 'tty.stream',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    admissionRevision: 3,
    payload: {
      frames: [
        {
          streamId,
          generation: 1,
          paneId: '%0',
          seq: 1,
          kind: 'output',
          data: Buffer.from('hello', 'utf8').toString('base64'),
        },
      ],
      cursor: { streamId, generation: 1, seq: 1 },
    },
  })
}

async function activate(
  device: DeviceFixture,
  options: { capabilities?: Record<string, unknown>; path?: string } = {},
): Promise<{ client: TestClient; epoch: string; bootId: string }> {
  const url = `wss://127.0.0.1:${String(server.port)}${options.path ?? '/node'}`
  const client = await TestClient.connect(url, device)
  clients.push(client)
  const bootId = BOOT
  client.send(registerEnvelope(device.deviceId, bootId, options.capabilities ?? {}))
  const approved = await client.waitFor(
    (frame) =>
      frame.type === 'device.admission' &&
      (frame.payload as { deviceId?: string }).deviceId === device.deviceId &&
      (frame.payload as { phase?: string }).phase === 'approved',
  )
  const epoch = (approved.payload as { connectionEpoch: string }).connectionEpoch
  client.send(readyEnvelope(device.deviceId, bootId, epoch, 3))
  await client.waitFor(
    (frame) =>
      frame.type === 'device.admission' &&
      (frame.payload as { phase?: string }).phase === 'active',
  )
  return { client, epoch, bootId }
}

function inboxCount(table: 'transport_inbox' | 'transport_durable_inbox'): number {
  return rawRows(store.dbPath, `SELECT message_id FROM ${table}`).length
}

function outboxCount(): number {
  return rawRows(store.dbPath, 'SELECT id FROM outbox').length
}

describe('ControlTransportServer path ACL', () => {
  it('accepts the configured path and rejects trailing/encoded/query variants', async () => {
    const device = issue('dev_wp02_paths')
    await activate(device)

    await TestClient.expectRefused(
      `wss://127.0.0.1:${String(server.port)}/node/`,
      device,
      403,
    )
    await TestClient.expectRefused(
      `wss://127.0.0.1:${String(server.port)}/n%6fde`,
      device,
      403,
    )
    await TestClient.expectRefused(
      `wss://127.0.0.1:${String(server.port)}/node?x=1`,
      device,
      403,
    )
    await TestClient.expectRefused(
      `wss://127.0.0.1:${String(server.port)}/other`,
      device,
      403,
    )
  })

  it('rejects an empty configured path at construction', () => {
    expect(
      () =>
        new TransportPathAcl({
          path: '',
        }),
    ).toThrow(/absolute non-root path/)
  })

  it('does not expose WebSocket routes over plain HTTP', async () => {
    const device = issue('dev_wp02_http')
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpsRequest(
        {
          host: '127.0.0.1',
          port: server.port,
          path: '/node',
          method: 'GET',
          key: device.key,
          cert: device.cert,
          ca: readFileSync(pki.caCertPath, 'utf8'),
          rejectUnauthorized: true,
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(404)
  })
})

describe('ControlTransportServer admission', () => {
  it('rejects an upgrade when the certificate serial does not match the pin', async () => {
    const device = issue('dev_wp02_serial', { serial: '00' })
    await TestClient.expectRefused(
      `wss://127.0.0.1:${String(server.port)}/node`,
      device,
      403,
    )
  })

  it('keeps a pending device at zero business traffic', async () => {
    const device = issue('dev_wp02_pending')
    decisions.set(device.deviceId, {
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 0,
      approvalState: 'pending',
    })
    const client = await TestClient.connect(
      `wss://127.0.0.1:${String(server.port)}/node`,
      device,
    )
    clients.push(client)
    client.send(registerEnvelope(device.deviceId))
    await client.waitFor(
      (frame) =>
        frame.type === 'device.admission' &&
        (frame.payload as { phase?: string }).phase === 'pending',
    )

    const batch = envelopeV2Schema.parse({
      v: 2,
      type: 'event.batch',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      admissionRevision: 0,
      payload: {
        events: [
          {
            streamId: 'ses_wp02',
            epoch: 0,
            seq: 0,
            type: 'turn.end',
            occurredAt: new Date().toISOString(),
            data: { reason: 'completed' },
          },
        ],
      },
    })
    const from = client.frames.length
    client.send(batch)
    const reject = await client.waitFor(
      (frame) => frame.kind === 'transport.reject',
      from,
    )
    expect((reject.error as { code: string }).code).toBe('DEVICE_PENDING')
    expect(inboxCount('transport_inbox')).toBe(0)
    expect(inboxCount('transport_durable_inbox')).toBe(0)
    expect(outboxCount()).toBe(0)
  })
})

describe('ControlTransportServer authenticated context', () => {
  it('rejects metrics that claim another device and passes the frozen peer context', async () => {
    await activate(issue('dev_wp02_metrics_a'))
    const deviceB = issue('dev_wp02_metrics_b')
    const { client: clientB } = await activate(deviceB)
    server.markConsumersReady()

    const handler = vi.fn()
    server.onVolatile('device.metrics', handler)

    const from = clientB.frames.length
    clientB.send(metricsEnvelope('dev_wp02_metrics_a', BOOT))
    const reject = await clientB.waitFor(
      (frame) => frame.kind === 'transport.reject',
      from,
    )
    expect((reject.error as { code: string }).code).toBe('IDENTITY_MISMATCH')
    expect(handler).not.toHaveBeenCalled()

    clientB.send(metricsEnvelope(deviceB.deviceId, BOOT, 2))
    await clientB.waitFor(
      (frame) => frame.kind === 'transport.ack' && frame.duplicate === false,
      from,
    )
    expect(handler).toHaveBeenCalledTimes(1)
    const context = handler.mock.calls[0]?.[1] as AuthenticatedMessageContext
    expect(context.peerDeviceId).toBe(deviceB.deviceId)
    expect(context.channel).toBe('node')
    expect(context.bootId).toBe(BOOT)
  })

  it('persists the authenticated peer with durable work and dispatches it', async () => {
    const device = issue('dev_wp02_durable')
    const { client, epoch } = await activate(device)
    server.markConsumersReady()

    const contexts: AuthenticatedMessageContext[] = []
    server.registerDurableConsumer('task.receipt', (context) => {
      contexts.push(context.peer)
      context.markProcessed()
    })
    const receipt = envelopeV2Schema.parse({
      v: 2,
      type: 'task.receipt',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      admissionRevision: 3,
      payload: {
        taskId: 'tsk_wp02',
        attemptId: 'att_wp02',
        evidence: { kind: 'started' },
      },
    })
    const from = client.frames.length
    client.send(receipt)
    await client.waitFor(
      (frame) => frame.kind === 'transport.ack' && frame.messageId === receipt.messageId,
      from,
    )
    const deadline = Date.now() + 2_000
    while (contexts.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(contexts[0]).toMatchObject({
      peerDeviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 3,
      connectionEpoch: epoch,
      channel: 'node',
      bootId: BOOT,
    })
  })

  it('never persists tty.stream frames', async () => {
    const device = issue('dev_wp02_tty')
    const { client } = await activate(device)
    const stream = ttyEnvelope()
    const from = client.frames.length
    client.send(stream)
    await client.waitFor(
      (frame) => frame.kind === 'transport.ack' && frame.messageId === stream.messageId,
      from,
    )
    expect(inboxCount('transport_inbox')).toBe(0)
    expect(inboxCount('transport_durable_inbox')).toBe(0)
    expect(outboxCount()).toBe(0)
    expect(server.listTtyStreams(device.deviceId)).toHaveLength(1)
  })
})

describe('ControlTransportServer channels', () => {
  it('keeps /node and /maintenance registrations independent', async () => {
    const device = issue('dev_wp02_channels')
    const { client: nodeClient } = await activate(device, {
      capabilities: { maintenance: true },
    })

    const maintenance = await TestClient.connect(
      `wss://127.0.0.1:${String(server.port)}/maintenance`,
      device,
    )
    clients.push(maintenance)

    // A second /node connection must not evict the healthy first one, and the
    // maintenance socket must stay open (different registry key).
    const duplicate = await TestClient.connect(
      `wss://127.0.0.1:${String(server.port)}/node`,
      device,
    )
    clients.push(duplicate)
    duplicate.send(registerEnvelope(device.deviceId))
    const reject = await duplicate.waitFor(
      (frame) => frame.kind === 'transport.reject',
      0,
      2_000,
    )
    expect((reject.error as { code: string }).code).toBe('DEVICE_ALREADY_CONNECTED')
    expect(nodeClient.socket.readyState).toBe(WebSocket.OPEN)
    expect(maintenance.socket.readyState).toBe(WebSocket.OPEN)
  })

  it('refuses /maintenance when the device never declared the capability', async () => {
    const device = issue('dev_wp02_no_maintenance')
    await TestClient.expectRefused(
      `wss://127.0.0.1:${String(server.port)}/maintenance`,
      device,
      403,
    )
  })

  it('pushes approval onto an existing /maintenance connection without a reconnect', async () => {
    const device = issue('dev_wp02_maint_push')
    await activate(device, { capabilities: { maintenance: true } })
    decisions.set(device.deviceId, {
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 4,
      approvalState: 'pending',
    })
    const maintenance = await TestClient.connect(
      `wss://127.0.0.1:${String(server.port)}/maintenance`,
      device,
    )
    clients.push(maintenance)
    maintenance.send({
      v: 2,
      type: 'maintenance.register',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      payload: {
        deviceId: device.deviceId,
        enrollmentId: ENROLLMENT,
        bootId: BOOT,
        protocolVersion: 2,
        maintenanceEpoch: EPOCH_OTHER,
        releaseDigest: RELEASE,
        supervisorVersion: '0.0.0',
      },
    })
    await maintenance.waitFor(
      (value) =>
        value.type === 'maintenance.admission' &&
        (value.payload as { phase: string }).phase === 'pending',
    )

    decisions.set(device.deviceId, {
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 5,
      approvalState: 'approved',
    })
    const from = maintenance.frames.length
    expect(server.notifyApproved(device.deviceId)).toBe(true)
    const approved = await maintenance.waitFor(
      (value) =>
        value.type === 'maintenance.admission' &&
        (value.payload as { phase: string }).phase === 'approved',
      from,
    )
    const approvedPayload = approved.payload as {
      approvalRevision: number
      maintenanceEpoch: string
    }
    expect(approvedPayload.approvalRevision).toBe(5)
    // A fresh epoch keeps the supervisor's ready echo bound to this revision.
    expect(approvedPayload.maintenanceEpoch).not.toBe(EPOCH_OTHER)
    expect(maintenance.socket.readyState).toBe(WebSocket.OPEN)

    decisions.set(device.deviceId, {
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 6,
      approvalState: 'revoked',
    })
    server.notifyRevoked(device.deviceId)
    const revoked = await maintenance.waitFor(
      (value) =>
        value.type === 'maintenance.admission' &&
        (value.payload as { phase: string }).phase === 'revoked',
      from,
    )
    expect((revoked.payload as { approvalRevision: number }).approvalRevision).toBe(6)
  })

  it('runs the maintenance handshake instead of treating it as a node message', async () => {
    const device = issue('dev_wp02_maintenance_frame')
    await activate(device, { capabilities: { maintenance: true } })
    const maintenance = await TestClient.connect(
      `wss://127.0.0.1:${String(server.port)}/maintenance`,
      device,
    )
    clients.push(maintenance)
    maintenance.send({
      v: 2,
      type: 'maintenance.register',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      payload: {
        deviceId: device.deviceId,
        enrollmentId: ENROLLMENT,
        bootId: BOOT,
        protocolVersion: 2,
        maintenanceEpoch: EPOCH_OTHER,
        releaseDigest: RELEASE,
        supervisorVersion: '0.0.0',
      },
    })
    const frame = await maintenance.waitFor(
      (value) => value.type === 'maintenance.admission',
    )
    expect((frame.payload as { phase: string }).phase).toBe('approved')
    expect((frame.payload as { maintenanceEpoch: string }).maintenanceEpoch).toBe(
      EPOCH_OTHER,
    )
  })
})

describe('WP10 uninstall result-only scope', () => {
  const OPERATION = 'op_wp10_result'
  const HASH = 'd'.repeat(64)

  function maintenanceFrame(
    type: string,
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      v: 2,
      type,
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      payload,
    }
  }

  async function openMaintenance(device: DeviceFixture): Promise<TestClient> {
    const client = await TestClient.connect(
      `wss://127.0.0.1:${String(server.port)}/maintenance`,
      device,
    )
    clients.push(client)
    client.send(
      maintenanceFrame('maintenance.register', {
        deviceId: device.deviceId,
        enrollmentId: ENROLLMENT,
        bootId: BOOT,
        protocolVersion: 2,
        maintenanceEpoch: EPOCH_OTHER,
        releaseDigest: RELEASE,
        supervisorVersion: '0.0.0',
      }),
    )
    await client.waitFor(
      (frame) =>
        frame.type === 'maintenance.admission' &&
        (frame.payload as { phase?: string }).phase === 'approved',
    )
    client.send(
      maintenanceFrame('maintenance.ready', {
        deviceId: device.deviceId,
        maintenanceEpoch: EPOCH_OTHER,
        approvalRevision: 3,
        releaseDigest: RELEASE,
        checksPassed: true,
      }),
    )
    await client.waitFor(
      (frame) =>
        frame.type === 'maintenance.admission' &&
        (frame.payload as { phase?: string }).phase === 'active',
    )
    return client
  }

  function resultFrame(operationId = OPERATION): Record<string, unknown> {
    return maintenanceFrame('maintenance.result', {
      operationId,
      requestHash: HASH,
      kind: 'uninstall',
      status: 'succeeded',
      phase: 'awaiting_final_receipt',
      phaseSeq: 1,
      currentDigest: RELEASE,
      stateVersion: 0,
      identityGeneration: 1,
      cleanupState: 'pending',
      completedAt: new Date().toISOString(),
    })
  }

  it('permits only the scoped result and rejects events/other operations', async () => {
    server.registerMaintenanceConsumer('maintenance.result', () => Promise.resolve())
    server.registerMaintenanceConsumer('maintenance.event', () => Promise.resolve())
    const device = issue('dev_wp10_scope')
    await activate(device, { capabilities: { maintenance: true } })
    decisions.set(device.deviceId, {
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 3,
      approvalState: 'approved',
      resultOnly: {
        operationId: OPERATION,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    })
    const client = await openMaintenance(device)

    // The minimal heartbeat is always allowed inside the result-only scope.
    const heartbeat = maintenanceFrame('maintenance.heartbeat', {
      deviceId: device.deviceId,
      bootId: BOOT,
      phase: 'quarantined',
    })
    client.send(heartbeat)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      client.frames.some(
        (frame) => frame.kind === 'transport.reject' && frame.messageId === heartbeat.messageId,
      ),
    ).toBe(false)

    const event = maintenanceFrame('maintenance.event', {
      operationId: OPERATION,
      requestHash: HASH,
      kind: 'uninstall',
      phase: 'awaiting_final_receipt',
      phaseSeq: 1,
      currentDigest: RELEASE,
      stateVersion: 0,
      identityGeneration: 1,
    })
    let from = client.frames.length
    client.send(event)
    const eventReject = await client.waitFor(
      (frame) => frame.kind === 'transport.reject' && frame.messageId === event.messageId,
      from,
    )
    expect((eventReject.error as { code: string }).code).toBe('RESULT_ONLY_SCOPE')

    const other = resultFrame('op_other')
    from = client.frames.length
    client.send(other)
    const otherReject = await client.waitFor(
      (frame) => frame.kind === 'transport.reject' && frame.messageId === other.messageId,
      from,
    )
    expect((otherReject.error as { code: string }).code).toBe('RESULT_ONLY_SCOPE')

    const allowed = resultFrame()
    from = client.frames.length
    client.send(allowed)
    const ack = await client.waitFor(
      (frame) => frame.kind === 'transport.ack' && frame.messageId === allowed.messageId,
      from,
    )
    expect(ack.kind).toBe('transport.ack')
  })

  it('refuses /node and an expired result-only scope', async () => {
    const device = issue('dev_wp10_closed')
    const { client } = await activate(device, { capabilities: { maintenance: true } })
    client.close()
    decisions.set(device.deviceId, {
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 3,
      approvalState: 'approved',
      businessClosedAt: new Date().toISOString(),
      resultOnly: {
        operationId: OPERATION,
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      },
    })

    await TestClient.expectRefused(
      `wss://127.0.0.1:${String(server.port)}/node`,
      device,
      403,
    )

    const maintenance = await TestClient.connect(
      `wss://127.0.0.1:${String(server.port)}/maintenance`,
      device,
    )
    clients.push(maintenance)
    maintenance.send(
      maintenanceFrame('maintenance.register', {
        deviceId: device.deviceId,
        enrollmentId: ENROLLMENT,
        bootId: BOOT,
        protocolVersion: 2,
        maintenanceEpoch: EPOCH_OTHER,
        releaseDigest: RELEASE,
        supervisorVersion: '0.0.0',
      }),
    )
    const reject = await maintenance.waitFor(
      (frame) => frame.kind === 'transport.reject',
    )
    expect((reject.error as { code: string }).code).toBe('RESULT_ONLY_EXPIRED')
  })
})
