/**
 * WP02 negative/acceptance tests for `ControlTransportServer`.
 *
 * Real TLS 1.3 mTLS on an ephemeral loopback port: the PKI fixtures are issued
 * by the same control CA, so path ACL, admission and the channel registry run
 * exactly as in production. Every fake only replaces the devices-domain
 * admission provider and the consumers.
 */
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  NODE_PLUGIN_NAMES,
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  ttyStreamIdFor,
  type EnvelopeV2,
} from '@starhive/contracts'
import { NodeSecureClient } from '@starhive/node'
import { WebSocket, WebSocketServer } from 'ws'
import { rawRows } from '../core/store/test-helpers.js'
import { StoreService } from '../core/store/service.js'
import { ControlTransportServer } from './control/server.js'
import type { AuthenticatedMessageContext } from './control/types.js'
import { TransportPathAcl } from './control/path-acl.js'
import {
  issueDeviceCertificate,
  ensureControlPki,
  spkiSha256,
  type PkiPaths,
} from './pki.js'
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
  readonly keyPath: string
  readonly certPath: string
  readonly serial: string
}

let home: string
let store: StoreService
let pki: PkiPaths
let server: ControlTransportServer
let clients: TestClient[]
let nodeClients: NodeSecureClient[]
let decisions: Map<string, AdmissionDecision>

function buildServer(
  options: {
    readonly httpRoutes?: import('./control/types.js').TransportHttpRouteSpec[]
    readonly port?: number
  } = {},
): ControlTransportServer {
  return new ControlTransportServer({
    store,
    pki,
    host: '127.0.0.1',
    port: options.port ?? 0,
    path: '/node',
    bootId: '00000000-0000-4000-8000-0000000000ff',
    drainIntervalMs: 0,
    duplicateProbeTimeoutMs: 60,
    ackTimeoutMs: 500,
    logger: SILENT,
    ...(options.httpRoutes === undefined ? {} : { httpRoutes: options.httpRoutes }),
    admission: {
      getAdmission: (deviceId) => decisions.get(deviceId),
    },
  })
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'starhive-control-server-'))
  store = new StoreService({ home })
  pki = ensureControlPki({ home, serverHost: '127.0.0.1' })
  decisions = new Map()
  clients = []
  nodeClients = []
  server = buildServer()
  await server.start()
  // These tests exercise post-admission traffic; consumers are always ready.
  server.markConsumersReady()
})

afterEach(async () => {
  for (const client of nodeClients.splice(0)) {
    try {
      client.close()
    } catch {
      // already closed
    }
  }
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
    keyPath: issued.keyPath,
    certPath: issued.certPath,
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
  stateVersion?: number,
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
      ...(stateVersion === undefined ? {} : { stateVersion }),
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

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Real broker client against the running control transport. */
function startSecureClient(
  device: DeviceFixture,
  options: {
    readonly onPhase?: (phase: string) => void
    readonly onActive?: () => void
    readonly serverUrl?: string
  } = {},
): NodeSecureClient {
  const client = new NodeSecureClient({
    serverUrl:
      options.serverUrl ?? `wss://127.0.0.1:${String(server.port)}/node`,
    deviceId: device.deviceId,
    enrollmentId: ENROLLMENT,
    releaseDigest: RELEASE,
    hostname: 'passthrough-fixture',
    platform: 'linux',
    arch: 'x64',
    capabilities: {},
    tls: {
      caPath: pki.caCertPath,
      certPath: device.certPath,
      keyPath: device.keyPath,
      controlSpkiSha256: spkiSha256(
        new X509Certificate(readFileSync(pki.serverCertPath)),
      ),
    },
    home: join(home, 'node-home', device.deviceId),
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 20,
    reconnectMaxDelayMs: 40,
    reconnectJitterMs: 0,
    plugins: NODE_PLUGIN_NAMES.map((name) => ({ name, version: '0.1.0' })),
    checksPassed: true,
    ...(options.onPhase === undefined ? {} : { onPhase: options.onPhase }),
    ...(options.onActive === undefined ? {} : { onActive: options.onActive }),
  })
  nodeClients.push(client)
  client.start()
  return client
}

interface FakeControl {
  readonly url: string
  readonly frames: Record<string, unknown>[]
  send(frame: unknown): void
  close(): Promise<void>
}

/**
 * Plain WebSocket control that only speaks the control→node direction. It signs
 * with the control PKI so the real broker's SPKI pin and hostname check pass.
 */
async function startFakeControl(): Promise<FakeControl> {
  const httpsServer = createHttpsServer({
    key: readFileSync(pki.serverKeyPath),
    cert: readFileSync(pki.serverCertPath),
    ca: readFileSync(pki.caCertPath),
  })
  const wss = new WebSocketServer({ server: httpsServer })
  const frames: Record<string, unknown>[] = []
  let socket: WebSocket | undefined
  wss.on('connection', (candidate) => {
    socket = candidate
    candidate.on('message', (data) => {
      frames.push(JSON.parse(String(data)) as Record<string, unknown>)
    })
  })
  await new Promise<void>((resolve) => {
    httpsServer.listen(0, '127.0.0.1', resolve)
  })
  const address = httpsServer.address()
  if (address === null || typeof address === 'string') {
    throw new Error('fake control did not bind a port')
  }
  return {
    url: `wss://127.0.0.1:${String(address.port)}/node`,
    frames,
    send: (frame) => {
      if (socket === undefined) throw new Error('fake control has no connection')
      socket.send(JSON.stringify(frame))
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const candidate of wss.clients) candidate.terminate()
        wss.close(() => {
          httpsServer.close(() => resolve())
        })
      }),
  }
}

function admissionEnvelope(
  deviceId: string,
  phase: 'approved' | 'active',
  epoch: string,
  revision = 3,
): EnvelopeV2 {
  return envelopeV2Schema.parse({
    v: 2,
    type: 'device.admission',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: revision,
      phase,
      connectionEpoch: epoch,
      heartbeatIntervalMs: 30_000,
    },
  })
}

function inboxCount(table: 'transport_inbox' | 'transport_durable_inbox'): number {
  return rawRows(store.dbPath, `SELECT message_id FROM ${table}`).length
}

function outboxCount(): number {
  return rawRows(store.dbPath, 'SELECT id FROM outbox').length
}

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

async function openActiveMaintenance(
  device: DeviceFixture,
  approvalRevision = 3,
): Promise<TestClient> {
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
      approvalRevision,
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

function waitClosed(client: TestClient, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      if (client.socket.readyState === WebSocket.CLOSED) {
        resolve()
        return
      }
      if (Date.now() > deadline) {
        reject(new Error('timed out waiting for the connection to close'))
        return
      }
      setTimeout(poll, 10)
    }
    poll()
  })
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
  it('publishes the broker-reported schema version on device.seen', async () => {
    const device = issue('dev_wp02_schema')
    const seen: { stateVersion?: number }[] = []
    const off = server.onDeviceSeen((event) => {
      if (event.type === 'device.seen') seen.push(event)
    })
    try {
      const client = await TestClient.connect(
        `wss://127.0.0.1:${String(server.port)}/node`,
        device,
      )
      clients.push(client)
      client.send(registerEnvelope(device.deviceId, BOOT, {}, 3))
      await client.waitFor(
        (frame) =>
          frame.type === 'device.admission' &&
          (frame.payload as { phase?: string }).phase === 'approved',
      )
      await waitForCondition(() => seen.some((event) => event.stateVersion === 3))
      expect(seen.find((event) => event.stateVersion !== undefined)?.stateVersion).toBe(3)
    } finally {
      off()
    }
  })

  it('a real broker client reports its own applied-migration schema at register', async () => {
    const device = issue('dev_wp02_broker_schema')
    const seen: { stateVersion?: number }[] = []
    const off = server.onDeviceSeen((event) => {
      if (event.type === 'device.seen') seen.push(event)
    })
    try {
      startSecureClient(device)
      await waitForCondition(() => seen.some((event) => event.stateVersion !== undefined))
      // The broker store applied core migrations 1..3 in this fixture.
      expect(seen.find((event) => event.stateVersion !== undefined)?.stateVersion).toBe(3)
    } finally {
      off()
    }
  })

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

  it('refuses /maintenance for a pending device that never declared the capability', async () => {
    const device = issue('dev_wp02_no_maintenance')
    decisions.set(device.deviceId, {
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 3,
      approvalState: 'pending',
    })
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

describe('consumer readiness recovery', () => {
  it('resumes a broker that sent ready before consumers loaded, without a reconnect', async () => {
    await server.stop()
    server = buildServer()
    await server.start()

    const device = issue('dev_ready_before_consumers')
    const phases: string[] = []
    const readyEpochs: string[] = []
    let client: NodeSecureClient
    client = startSecureClient(device, {
      onPhase: (phase) => {
        phases.push(phase)
        if (phase === 'ready') readyEpochs.push(client.connectionEpoch ?? '')
      },
    })

    // The broker registered and echoed ready while consumers were still loading.
    await waitForCondition(() => readyEpochs.length === 1)
    expect(server.getConnectionPhase(device.deviceId)).toBe('admitted')
    expect(server.consumersReady).toBe(false)

    server.markConsumersReady()
    await waitForCondition(
      () => server.getConnectionPhase(device.deviceId) === 'active',
    )

    // The re-sent approval minted a new epoch, so the broker echoed ready again
    // on the same socket; it never had to reconnect.
    expect(readyEpochs).toHaveLength(2)
    expect(readyEpochs[1]).not.toBe(readyEpochs[0])
    expect(client.connectionEpoch).toBe(readyEpochs[1])
    expect(phases.filter((phase) => phase === 'connecting')).toHaveLength(1)
    expect(
      server.listConnections().filter((entry) => entry.channel === 'node'),
    ).toHaveLength(1)
  })

  it('resumes /node and /maintenance with their own admission protocols', async () => {
    await server.stop()
    server = buildServer()
    await server.start()

    const device = issue('dev_ready_both_channels')
    const node = await TestClient.connect(
      `wss://127.0.0.1:${String(server.port)}/node`,
      device,
    )
    clients.push(node)
    node.send(registerEnvelope(device.deviceId, BOOT, { maintenance: true }))
    const nodeApproved = await node.waitFor(
      (frame) =>
        frame.type === 'device.admission' &&
        (frame.payload as { phase?: string }).phase === 'approved',
    )
    const nodeEpoch = (nodeApproved.payload as { connectionEpoch: string })
      .connectionEpoch
    node.send(readyEnvelope(device.deviceId, BOOT, nodeEpoch, 3))
    await node.waitFor(
      (frame) =>
        frame.kind === 'transport.reject' &&
        (frame.error as { code?: string }).code === 'CONSUMERS_NOT_READY',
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
    await maintenance.waitFor(
      (frame) =>
        frame.type === 'maintenance.admission' &&
        (frame.payload as { phase?: string }).phase === 'approved',
    )
    maintenance.send(
      maintenanceFrame('maintenance.ready', {
        deviceId: device.deviceId,
        maintenanceEpoch: EPOCH_OTHER,
        approvalRevision: 3,
        releaseDigest: RELEASE,
        checksPassed: true,
      }),
    )
    await maintenance.waitFor(
      (frame) =>
        frame.kind === 'transport.reject' &&
        (frame.error as { code?: string }).code === 'CONSUMERS_NOT_READY',
    )

    const nodeFrom = node.frames.length
    const maintenanceFrom = maintenance.frames.length
    server.markConsumersReady()

    const reApproved = await node.waitFor(
      (frame) =>
        frame.type === 'device.admission' &&
        (frame.payload as { phase?: string }).phase === 'approved' &&
        (frame.payload as { connectionEpoch?: string }).connectionEpoch !==
          nodeEpoch,
      nodeFrom,
    )
    const nextNodeEpoch = (reApproved.payload as { connectionEpoch: string })
      .connectionEpoch
    const maintenanceApproved = await maintenance.waitFor(
      (frame) =>
        frame.type === 'maintenance.admission' &&
        (frame.payload as { phase?: string }).phase === 'approved',
      maintenanceFrom,
    )
    const nextMaintenanceEpoch = (
      maintenanceApproved.payload as { maintenanceEpoch: string }
    ).maintenanceEpoch
    expect(nextMaintenanceEpoch).not.toBe(EPOCH_OTHER)

    // No cross-channel protocol leak in either direction.
    expect(
      maintenance.frames
        .slice(maintenanceFrom)
        .some((frame) => frame.type === 'device.admission'),
    ).toBe(false)
    expect(
      node.frames
        .slice(nodeFrom)
        .some((frame) => frame.type === 'maintenance.admission'),
    ).toBe(false)

    node.send(readyEnvelope(device.deviceId, BOOT, nextNodeEpoch, 3))
    await node.waitFor(
      (frame) =>
        frame.type === 'device.admission' &&
        (frame.payload as { phase?: string }).phase === 'active',
      nodeFrom,
    )
    maintenance.send(
      maintenanceFrame('maintenance.ready', {
        deviceId: device.deviceId,
        maintenanceEpoch: nextMaintenanceEpoch,
        approvalRevision: 3,
        releaseDigest: RELEASE,
        checksPassed: true,
      }),
    )
    await maintenance.waitFor(
      (frame) =>
        frame.type === 'maintenance.admission' &&
        (frame.payload as { phase?: string }).phase === 'active',
      maintenanceFrom,
    )
    expect(server.getConnectionPhase(device.deviceId)).toBe('active')
    expect(
      server.getMaintenanceEpoch(device.deviceId, ENROLLMENT),
    ).toBe(nextMaintenanceEpoch)
  })

  it('treats a replayed ready for an already active connection as idempotent', async () => {
    const device = issue('dev_ready_replay')
    const { client, epoch } = await activate(device)

    const from = client.frames.length
    client.send(readyEnvelope(device.deviceId, BOOT, epoch, 3))
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(
      client.frames
        .slice(from)
        .some((frame) => frame.kind === 'transport.reject'),
    ).toBe(false)
    expect(server.getConnectionPhase(device.deviceId)).toBe('active')
  })

  it('recovers an active device after a control restart and consumer race', async () => {
    const device = issue('dev_ready_restart')
    const port = server.port
    if (port === undefined) throw new Error('server is not listening')
    const readyEpochs: string[] = []
    let client: NodeSecureClient
    client = startSecureClient(device, {
      onPhase: (phase) => {
        if (phase === 'ready') readyEpochs.push(client.connectionEpoch ?? '')
      },
    })
    await waitForCondition(
      () => server.getConnectionPhase(device.deviceId) === 'active',
    )
    expect(readyEpochs).toHaveLength(1)

    // Rebuild the server on the same port with consumers not yet ready, exactly
    // like a control process restart: the broker reconnects by itself.
    await server.stop()
    server = buildServer({ port })
    await server.start()
    await waitForCondition(() => readyEpochs.length === 2)
    expect(server.getConnectionPhase(device.deviceId)).toBe('admitted')
    expect(server.consumersReady).toBe(false)

    server.markConsumersReady()
    await waitForCondition(
      () => server.getConnectionPhase(device.deviceId) === 'active',
    )
    expect(readyEpochs).toHaveLength(3)
    expect(readyEpochs[2]).not.toBe(readyEpochs[1])
    expect(client.isActive).toBe(true)
  })

  it('re-echoes ready for a same-epoch approval resend and ignores it once active', async () => {
    const device = issue('dev_broker_replay')
    const epoch = '00000000-0000-4000-8000-000000000011'
    const fake = await startFakeControl()
    try {
      let activations = 0
      const phases: string[] = []
      const client = startSecureClient(device, {
        serverUrl: fake.url,
        onActive: () => {
          activations += 1
        },
        onPhase: (phase) => {
          phases.push(phase)
        },
      })
      const readyCount = (): number =>
        fake.frames.filter((frame) => frame.type === 'device.ready').length

      await waitForCondition(() => fake.frames.some((frame) => frame.type === 'device.register'))
      fake.send(admissionEnvelope(device.deviceId, 'approved', epoch))
      await waitForCondition(() => readyCount() === 1)

      // Old control re-sends the same epoch while consumers load; the broker
      // must not suppress ready by `epoch:revision`.
      fake.send(admissionEnvelope(device.deviceId, 'approved', epoch))
      await waitForCondition(() => readyCount() === 2)

      fake.send(admissionEnvelope(device.deviceId, 'active', epoch))
      await waitForCondition(() => client.isActive)
      expect(activations).toBe(1)

      // Same-epoch replay for an active connection stays a no-op (anti-replay).
      const afterActive = readyCount()
      fake.send(admissionEnvelope(device.deviceId, 'approved', epoch))
      fake.send(admissionEnvelope(device.deviceId, 'active', epoch))
      await new Promise((resolve) => setTimeout(resolve, 150))

      expect(client.isActive).toBe(true)
      expect(client.connectionEpoch).toBe(epoch)
      expect(readyCount()).toBe(afterActive)
      expect(activations).toBe(1)
      expect(phases.filter((phase) => phase === 'active')).toHaveLength(1)
    } finally {
      await fake.close()
    }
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

describe('WP16 result-only tightens established connections', () => {
  const OPERATION = 'op_wp16_existing'
  const HASH = 'e'.repeat(64)

  function decision(
    deviceId: string,
    extra: Partial<AdmissionDecision> = {},
  ): AdmissionDecision {
    return {
      deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 3,
      approvalState: 'approved',
      ...extra,
    }
  }

  function resultFrame(operationId = OPERATION, messageId?: string): Record<string, unknown> {
    const frame = maintenanceFrame('maintenance.result', {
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
    return messageId === undefined ? frame : { ...frame, messageId }
  }

  it('closes /node and narrows an established /maintenance connection', async () => {
    server.registerMaintenanceConsumer('maintenance.result', () => Promise.resolve())
    server.registerMaintenanceConsumer('maintenance.event', () => Promise.resolve())
    const device = issue('dev_wp16_established')
    const { client: node } = await activate(device, { capabilities: { maintenance: true } })
    const maintenance = await openActiveMaintenance(device)

    decisions.set(
      device.deviceId,
      decision(device.deviceId, {
        resultOnly: {
          operationId: OPERATION,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      }),
    )
    expect(server.notifyRestricted(device.deviceId)).toBe(true)
    await waitClosed(node)

    // Minimal heartbeat stays allowed inside the scope.
    const heartbeat = maintenanceFrame('maintenance.heartbeat', {
      deviceId: device.deviceId,
      bootId: BOOT,
      phase: 'quarantined',
    })
    maintenance.send(heartbeat)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      maintenance.frames.some(
        (frame) => frame.kind === 'transport.reject' && frame.messageId === heartbeat.messageId,
      ),
    ).toBe(false)

    // Ordinary maintenance events and other operations are closed immediately.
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
    let from = maintenance.frames.length
    maintenance.send(event)
    const eventReject = await maintenance.waitFor(
      (frame) => frame.kind === 'transport.reject' && frame.messageId === event.messageId,
      from,
    )
    expect((eventReject.error as { code: string }).code).toBe('RESULT_ONLY_SCOPE')

    const other = resultFrame('op_wp16_other')
    from = maintenance.frames.length
    maintenance.send(other)
    const otherReject = await maintenance.waitFor(
      (frame) => frame.kind === 'transport.reject' && frame.messageId === other.messageId,
      from,
    )
    expect((otherReject.error as { code: string }).code).toBe('RESULT_ONLY_SCOPE')

    // Ordinary downlink maintenance commands are not queued either.
    const command = maintenanceFrame('maintenance.command', {
      operationId: OPERATION,
      requestKey: 'wp16-command',
      requestHash: HASH,
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 3,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH_OTHER,
      kind: 'uninstall',
      expectedCurrentDigest: null,
      targetDigest: null,
      manifestDigest: null,
      expectedStateVersion: 0,
      deadline: new Date(Date.now() + 60_000).toISOString(),
      purge: false,
      force: false,
    })
    expect(
      server.sendMaintenanceDurable(device.deviceId, ENROLLMENT, command),
    ).toBeUndefined()
    expect(
      maintenance.frames.some((frame) => frame.messageId === command.messageId),
    ).toBe(false)

    // The scoped result remains reachable on the same connection.
    const scoped = resultFrame()
    from = maintenance.frames.length
    maintenance.send(scoped)
    const ack = await maintenance.waitFor(
      (frame) => frame.kind === 'transport.ack' && frame.messageId === scoped.messageId,
      from,
    )
    expect(ack.kind).toBe('transport.ack')
  })

  it('rejects the scoped result once the result-only window expires', async () => {
    server.registerMaintenanceConsumer('maintenance.result', () => Promise.resolve())
    const device = issue('dev_wp16_expired')
    await activate(device, { capabilities: { maintenance: true } })
    const maintenance = await openActiveMaintenance(device)

    decisions.set(
      device.deviceId,
      decision(device.deviceId, {
        resultOnly: {
          operationId: OPERATION,
          expiresAt: new Date(Date.now() - 1_000).toISOString(),
        },
      }),
    )
    server.notifyRestricted(device.deviceId)

    const scoped = resultFrame()
    const from = maintenance.frames.length
    maintenance.send(scoped)
    const reject = await maintenance.waitFor(
      (frame) => frame.kind === 'transport.reject' && frame.messageId === scoped.messageId,
      from,
    )
    expect((reject.error as { code: string }).code).toBe('RESULT_ONLY_SCOPE')
  })

  it('re-acks the scoped result after business_closed (lost ack re-delivery)', async () => {
    server.registerMaintenanceConsumer('maintenance.result', () => Promise.resolve())
    const device = issue('dev_wp16_reack')
    await activate(device, { capabilities: { maintenance: true } })
    const maintenance = await openActiveMaintenance(device)
    const scope = {
      operationId: OPERATION,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    decisions.set(device.deviceId, decision(device.deviceId, { resultOnly: scope }))
    server.notifyRestricted(device.deviceId)

    const first = resultFrame()
    let from = maintenance.frames.length
    maintenance.send(first)
    await maintenance.waitFor(
      (frame) => frame.kind === 'transport.ack' && frame.messageId === first.messageId,
      from,
    )

    decisions.set(
      device.deviceId,
      decision(device.deviceId, {
        resultOnly: scope,
        businessClosedAt: new Date().toISOString(),
      }),
    )
    server.notifyRestricted(device.deviceId)
    expect(maintenance.socket.readyState).toBe(WebSocket.OPEN)

    // Same messageId: idempotent duplicate ack, not a rejection.
    from = maintenance.frames.length
    maintenance.send(first)
    const ack = await maintenance.waitFor(
      (frame) => frame.kind === 'transport.ack' && frame.messageId === first.messageId,
      from,
    )
    expect(ack.duplicate).toBe(true)
  })

  it('rechecks admission before draining durable work', async () => {
    const device = issue('dev_wp16_drain')
    const { client } = await activate(device)
    const envelope = envelopeV2Schema.parse({
      v: 2,
      type: 'task.cancel',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      admissionRevision: 3,
      payload: { taskId: 'tsk_wp16_drain', attemptId: 'att_wp16_drain' },
    })
    store.withTx(() => {
      store.outbox.append({
        topic: 'transport.envelope.v2',
        payload: { deviceId: device.deviceId, channel: 'node', envelope },
      })
    })

    // Revoke without a proactive notification: the drain must re-read the fact.
    decisions.set(device.deviceId, {
      ...decision(device.deviceId),
      approvalState: 'revoked',
    })
    await server.drainOutbox()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      client.frames.some((frame) => frame.messageId === envelope.messageId),
    ).toBe(false)
    const rows = rawRows(store.dbPath, 'SELECT status FROM outbox ORDER BY id')
    expect(rows[0]?.status).toBe('pending')
  })
})

describe('WP16 v1 outbox isolation', () => {
  it('never promotes a pre-existing v1 row and keeps it readable', async () => {
    const device = issue('dev_wp16_legacy')
    const record = {
      v: 1,
      type: 'task.cancel',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      payload: { taskId: 'tsk_wp16_legacy', attemptId: 'att_wp16_legacy' },
    }
    store.withTx(() => {
      store.outbox.append({
        topic: 'transport.envelope',
        payload: { deviceId: device.deviceId, envelope: record },
      })
    })

    // Restart the gateway in-process and re-approve the device: the old row
    // must still be isolated rather than promoted under revision 3.
    await server.stop()
    server = buildServer()
    await server.start()
    server.markConsumersReady()
    const { client } = await activate(device)

    await server.drain()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(client.frames.some((frame) => frame.messageId === record.messageId)).toBe(false)

    const rows = rawRows(store.dbPath, 'SELECT status FROM outbox ORDER BY id')
    expect(rows[0]?.status).toBe('legacy_unverified')
    const blocked = server.listBlockedOutbox()
    expect(blocked).toHaveLength(1)
    expect(blocked[0]?.topic).toBe('transport.envelope')
    expect(blocked[0]?.lastError).toBe('LEGACY_OUTBOX_UNVERIFIED')
  })
})

describe('WP16 maintenance channel after a cold restart', () => {
  const ARTIFACT_ROUTE = {
    pathPrefix: '/artifacts/v1/blob/',
    segmentPattern: /^[a-f0-9]{64}$/,
    httpMethods: ['GET'] as const,
    handler: (
      _request: import('node:http').IncomingMessage,
      response: import('node:http').ServerResponse,
    ): void => {
      response.writeHead(200)
      response.end('ok')
    },
  }

  it('admits /maintenance from persistent approval without any /node registration', async () => {
    const device = issue('dev_wp16_coldstart')
    await server.stop()
    server = buildServer({ httpRoutes: [ARTIFACT_ROUTE] })
    await server.start()
    server.markConsumersReady()
    server.registerMaintenanceConsumer('maintenance.result', (context) => {
      context.markProcessed()
    })

    // No /node registration ever reached the new registry (broker is gone).
    const maintenance = await openActiveMaintenance(device)

    // A repair command is deliverable downlink.
    const command = maintenanceFrame('maintenance.command', {
      operationId: 'op_wp16_repair',
      requestKey: 'repair-wp16',
      requestHash: 'f'.repeat(64),
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 3,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH_OTHER,
      kind: 'uninstall',
      expectedCurrentDigest: null,
      targetDigest: null,
      manifestDigest: null,
      expectedStateVersion: 0,
      deadline: new Date(Date.now() + 60_000).toISOString(),
      purge: false,
      force: false,
    })
    expect(
      server.sendMaintenanceDurable(device.deviceId, ENROLLMENT, command),
    ).toBeTypeOf('number')
    await maintenance.waitFor(
      (frame) => frame.type === 'maintenance.command' && frame.messageId === command.messageId,
    )

    // The capsule can re-deliver its scoped result over the same channel.
    const result = maintenanceFrame('maintenance.result', {
      operationId: 'op_wp16_repair',
      requestHash: 'f'.repeat(64),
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
    const from = maintenance.frames.length
    maintenance.send(result)
    await maintenance.waitFor(
      (frame) => frame.kind === 'transport.ack' && frame.messageId === result.messageId,
      from,
    )

    // Business and artifact routes keep their original refusal for result-only.
    decisions.set(device.deviceId, {
      deviceId: device.deviceId,
      enrollmentId: ENROLLMENT,
      approvalRevision: 3,
      approvalState: 'approved',
      resultOnly: {
        operationId: 'op_wp16_repair',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    })
    await TestClient.expectRefused(
      `wss://127.0.0.1:${String(server.port)}/node`,
      device,
      403,
    )
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpsRequest(
        {
          host: '127.0.0.1',
          port: server.port,
          path: `/artifacts/v1/blob/${'a'.repeat(64)}`,
          method: 'GET',
          key: device.key,
          cert: device.cert,
          ca: readFileSync(pki.caCertPath, 'utf8'),
          rejectUnauthorized: true,
        },
        (response) => {
          response.resume()
          resolve(response.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(403)
  })
})
