/**
 * WP08 OTA integration tests (gateway-plan §7.3, §7.7, §11.1).
 *
 * The `/maintenance` side is a real WebSocket loopback (the same transport the
 * supervisor client speaks), the artifact side is a synthetic two-release set,
 * and the broker is a real spawned child process with the same ready handshake
 * (including the broker-reported schema version) as production.
 * Fault injection covers: candidate crash, lost acknowledgement + reconcile,
 * supervisor restart mid-activation, busy quiesce + explicit force, and a
 * network-wide outage.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  maintenanceCommandPayloadSchema,
  maintenanceReconcilePayloadSchema,
  newCorrelationId,
  newMessageId,
  type MaintenanceCommandPayload,
  type MaintenanceEnvelopeType,
  type MaintenanceReconcilePayload,
} from '@starhive/contracts'
import { installRelease, readInstalledReleaseManifest } from '../bootstrap/install.js'
import type { LoopbackFrame, LoopbackServer as LoopbackServerType } from '../core/test-helpers/loopback-server.js'
import { LoopbackServer } from '../core/test-helpers/loopback-server.js'
import { BrokerProcess } from './broker-process.js'
import { readLaunchState, readProcessStartTime, writeLaunchState } from './launch-state.js'
import { buildMaintenanceEnvelope } from './maintenance-envelope.js'
import type { OperationResult } from './operations.js'
import {
  createOtaBrokerPort,
  OtaLifecycle,
  type ActivationJournal,
  type OtaBrokerPort,
  type QuiesceResult,
} from './ota.js'
import { SupervisorService } from './service.js'
import { SupervisorStore } from './state-store.js'
import {
  CORE_SCHEMA_VERSION,
  FakeReleaseFetcher,
  ZERO_DIGEST,
  buildReleaseFixture,
  rollbackCommand,
  upgradeCommand,
  type ReleaseFixture,
} from './test-helpers/ota-fixtures.js'

const DEVICE_ID = 'dev_testnode'
const ENROLLMENT_ID = 'enr_test'
const EPOCH = '00000000-0000-4000-8000-000000000001'

let root: string
let dataDir: string
let home: string
let oldRelease: ReleaseFixture
let newRelease: ReleaseFixture
let server: LoopbackServerType
let service: SupervisorService | undefined
let service2: SupervisorService | undefined
let extraBroker: OtaBrokerPort | undefined
const acked = new Set<string>()

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'starhive-ota-e2e-'))
  dataDir = root
  home = join(root, 'supervisor')
  server = await LoopbackServer.start()
  acked.clear()
  oldRelease = buildReleaseFixture({
    rootDir: join(root, 'fixtures', 'old'),
    extraFiles: [{ path: 'fixture/marker.txt', contents: 'old', mode: '0644' }],
  })
  newRelease = buildReleaseFixture({
    rootDir: join(root, 'fixtures', 'new'),
    extraFiles: [{ path: 'fixture/marker.txt', contents: 'new', mode: '0644' }],
  })
  writeFileSync(
    join(dataDir, 'config.json'),
    JSON.stringify({ schemaVersion: 1, releaseDigest: oldRelease.digest }),
    { mode: 0o600 },
  )
})

afterEach(async () => {
  await service2?.stop()
  service2 = undefined
  await service?.stop()
  service = undefined
  await extraBroker
    ?.stop({ force: true, timeoutMs: 500 })
    .catch(() => {})
  extraBroker = undefined
  await server.close()
  rmSync(root, { recursive: true, force: true })
})

function brokerEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    STARHIVE_FAKE_READY_PATH: join(home, 'run', 'broker-ready'),
  }
}

function seedInstalledPair(): void {
  installRelease(dataDir, oldRelease.rootDir, oldRelease.manifest)
  writeLaunchState(join(home, 'launch-state'), {
    schemaVersion: '1',
    candidateDigest: oldRelease.digest,
    lastGoodDigest: ZERO_DIGEST,
    operationId: 'initial-install',
  })
}

function startService(options: {
  fetcher: FakeReleaseFetcher
  broker?: OtaBrokerPort
  brokerEnv?: NodeJS.ProcessEnv
  startBroker?: boolean
  /** Real bootstrap e2e must not pre-seed the compatibility record. */
  seedCompatibility?: boolean
  /** Override the default broker command (e.g. a spawn that never gets ready). */
  brokerProcessCommand?: { readonly command: string; readonly args?: readonly string[] }
  readyTimeoutMs?: number
  framework?: 'first' | 'second'
}): SupervisorService {
  const created = new SupervisorService({
    home,
    serverUrl: server.url,
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    bootId: newMessageId(),
    maintenanceEpoch: EPOCH,
    supervisorVersion: '0.0.0-test',
    releaseDigest: oldRelease.digest,
    broker: {
      command:
        options.brokerProcessCommand?.command ??
        join(dataDir, 'releases', oldRelease.digest, 'runtime', 'launcher', 'run.sh'),
      ...(options.brokerProcessCommand?.args === undefined
        ? {}
        : { args: options.brokerProcessCommand.args }),
      env: options.brokerEnv ?? brokerEnv(),
      stopTimeoutMs: 500,
    },
    startBroker: options.startBroker,
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 10,
    reconnectMaxDelayMs: 30,
    reconnectJitterMs: 0,
    ota: {
      fetcher: options.fetcher.fetch,
      ...(options.broker === undefined ? {} : { broker: options.broker }),
      readyTimeoutMs: options.readyTimeoutMs ?? 3_000,
      quiesceTimeoutMs: 300,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  created.store.setMeta('currentDigest', oldRelease.digest)
  if (options.seedCompatibility !== false) {
    created.store.recordReleaseCompatibility(oldRelease.digest, CORE_SCHEMA_VERSION)
  }
  if (options.framework === 'second') service2 = created
  else service = created
  return created
}

function admissionFrame(): Record<string, unknown> {
  return {
    v: 2,
    type: 'maintenance.admission',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      approvalRevision: 3,
      phase: 'approved',
      maintenanceEpoch: EPOCH,
      heartbeatIntervalMs: 30_000,
    },
  }
}

function frame(type: MaintenanceEnvelopeType, payload: unknown): Record<string, unknown> {
  return {
    v: 2,
    type,
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload,
  }
}

async function admit(connectionId?: number): Promise<void> {
  const where = connectionId === undefined ? undefined : server.connections.find((c) => c.id === connectionId)
  server.send(admissionFrame(), where)
  await server.waitForFrame(
    (entry) =>
      entry.frame.type === 'maintenance.ready' &&
      (connectionId === undefined || entry.connectionId === connectionId),
  )
}

/**
 * Control-side ack, attached per connection. Acking from the same tick keeps the
 * client's ack-driven outbox from resending a durable event thousands of times
 * before the test observes it.
 */
function attachAck(connectionId?: number): void {
  const connection =
    connectionId === undefined ? server.latestConnection : server.connections.find((c) => c.id === connectionId)
  if (connection === undefined) return
  connection.socket.on('message', (data) => {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(String(data)) as Record<string, unknown>
    } catch {
      return
    }
    const messageId = parsed.messageId
    if (typeof messageId !== 'string') return
    if (parsed.type !== 'maintenance.event' && parsed.type !== 'maintenance.result') return
    if (acked.has(messageId)) return
    acked.add(messageId)
    if (connection.socket.readyState !== 1) return
    connection.socket.send(
      JSON.stringify({
        kind: 'transport.ack',
        messageId,
        at: new Date().toISOString(),
        duplicate: false,
      }),
    )
  })
}

function events(phase?: string): LoopbackFrame[] {
  const seen = new Set<string>()
  return server.frames.filter((entry) => {
    if (entry.frame.type !== 'maintenance.event') return false
    const messageId = entry.frame.messageId
    if (typeof messageId === 'string') {
      if (seen.has(messageId)) return false
      seen.add(messageId)
    }
    if (phase === undefined) return true
    return (entry.frame.payload as { phase?: string }).phase === phase
  })
}

async function waitForEvent(phase: string, timeoutMs = 8_000): Promise<LoopbackFrame> {
  return server.waitForFrame(
    (entry) =>
      entry.frame.type === 'maintenance.event' &&
      (entry.frame.payload as { phase?: string }).phase === phase,
    timeoutMs,
  )
}

function eventPhases(): string[] {
  return events().map((entry) => (entry.frame.payload as { phase: string }).phase)
}

async function sendCommand(payload: MaintenanceCommandPayload): Promise<void> {
  server.send(frame('maintenance.command', maintenanceCommandPayloadSchema.parse(payload)))
}

/**
 * Control always echoes the schema version the device last reported through
 * its broker marker. Tests that let the default broker start use the real
 * fixture value; `startBroker: false` scenarios have no report yet and pass 0.
 */
function serviceUpgrade(
  options: Parameters<typeof upgradeCommand>[0],
): MaintenanceCommandPayload {
  return upgradeCommand({ ...options, stateVersion: CORE_SCHEMA_VERSION })
}

function serviceRollback(
  options: Parameters<typeof rollbackCommand>[0],
): MaintenanceCommandPayload {
  return rollbackCommand({ ...options, stateVersion: CORE_SCHEMA_VERSION })
}

function reconcilePayload(
  currentDigest: string,
  settled?: {
    readonly operationId: string
    readonly requestHash: string
    readonly kind: 'upgrade' | 'rollback'
    readonly targetDigest: string
    readonly phaseSeq: number
  },
): MaintenanceReconcilePayload {
  return maintenanceReconcilePayloadSchema.parse({
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    approvalRevision: 3,
    identityGeneration: 1,
    maintenanceEpoch: EPOCH,
    currentDigest,
    stateVersion: CORE_SCHEMA_VERSION,
    // Control pushes the settled row itself; the supervisor finalizes on
    // `state: succeeded` even when currentDigest is still the old release.
    operations:
      settled === undefined
        ? []
        : [
            {
              operationId: settled.operationId,
              requestHash: settled.requestHash,
              kind: settled.kind,
              state: 'succeeded',
              phaseSeq: settled.phaseSeq,
              currentDigest,
              targetDigest: settled.targetDigest,
              stateVersion: CORE_SCHEMA_VERSION,
              identityGeneration: 1,
            },
          ],
    generatedAt: new Date().toISOString(),
  })
}

async function waitForIntent(
  target: SupervisorService,
  operationId: string,
  predicate: (state: string, journal: Record<string, unknown>) => boolean,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const intent = target.store.getIntent(operationId)
    if (intent !== undefined && predicate(intent.state, intent.journal)) return
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for intent; state=${String(intent?.state)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('OTA over the real maintenance channel', () => {
  it('projects every phase and leaves the candidate awaiting control', async () => {
    seedInstalledPair()
    const fetcher = new FakeReleaseFetcher(new Map([[newRelease.digest, newRelease.rootDir]]))
    const created = startService({ fetcher })
    await created.start()
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    await admit()
    attachAck()

    const command = serviceUpgrade({
      operationId: 'op-e2e-upgrade',
      currentDigest: oldRelease.digest,
      targetDigest: newRelease.digest,
    })
    await sendCommand(command)
    await waitForEvent('awaiting_connection')

    expect(eventPhases()).toEqual([
      'probing',
      'staging',
      'verifying',
      'installing',
      'activating',
      'awaiting_connection',
    ])
    const launch = readLaunchState(join(home, 'launch-state'))
    expect(launch.candidateDigest).toBe(newRelease.digest)
    expect(launch.lastGoodDigest).toBe(oldRelease.digest)
    expect(created.store.getMeta('currentDigest')).toBe(newRelease.digest)
    expect(created.store.getIntent('op-e2e-upgrade')?.state).toBe('awaiting_connection')
    expect(created.store.mutationLockHolder()).toBe('op-e2e-upgrade')
    expect(statSync(join(home, 'run', 'broker-ready')).isFile()).toBe(true)
    // The managed tmux server is never started/stopped by OTA.
    expect(created.status().brokerRunning).toBe(true)

    // control projects success; the device only adopts it on reconcile.
    // The frame carries the settled row (control's post-#finishSuccess shape),
    // not a guessed currentDigest.
    const settled = reconcilePayload(oldRelease.digest, {
      operationId: 'op-e2e-upgrade',
      requestHash: command.requestHash,
      kind: 'upgrade',
      targetDigest: newRelease.digest,
      phaseSeq: 7,
    })
    const reconcileFrame = frame('maintenance.reconcile', settled)
    server.send(reconcileFrame)
    await waitForEvent('succeeded')
    expect(created.store.getIntent('op-e2e-upgrade')?.state).toBe('succeeded')
    expect(created.store.mutationLockHolder()).toBeUndefined()
    const inbox = created.store.getDurableInbox('control', String(reconcileFrame.messageId))
    expect(inbox?.status).toBe('processed')

    // A replayed frame is idempotent: the terminal intent is no longer active,
    // so the sequence and durable event stream stay unchanged.
    const phaseSeq = created.store.getIntent('op-e2e-upgrade')?.phaseSeq
    const succeededEvents = events('succeeded').length
    server.send(frame('maintenance.reconcile', settled))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(created.store.getIntent('op-e2e-upgrade')?.phaseSeq).toBe(phaseSeq)
    expect(events('succeeded')).toHaveLength(succeededEvents)
    expect(created.store.mutationLockHolder()).toBeUndefined()
  })

  it('rolls back once when the candidate broker crashes before handshake', async () => {
    const crashing = buildReleaseFixture({
      rootDir: join(root, 'fixtures', 'crashing'),
      crashBroker: true,
      extraFiles: [{ path: 'fixture/marker.txt', contents: 'crashing', mode: '0644' }],
    })
    seedInstalledPair()
    const fetcher = new FakeReleaseFetcher(new Map([[crashing.digest, crashing.rootDir]]))
    const created = startService({ fetcher })
    await created.start()
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    await admit()
    attachAck()

    await sendCommand(
      serviceUpgrade({
        operationId: 'op-e2e-crash',
        currentDigest: oldRelease.digest,
        targetDigest: crashing.digest,
      }),
    )
    await waitForEvent('rolled_back')

    expect(eventPhases()).toContain('rolling_back')
    const launch = readLaunchState(join(home, 'launch-state'))
    expect(launch.candidateDigest).toBe(oldRelease.digest)
    expect(created.store.getMeta('currentDigest')).toBe(oldRelease.digest)
    expect(created.store.getIntent('op-e2e-crash')?.state).toBe('rolled_back')
    expect(created.store.mutationLockHolder()).toBeUndefined()
    expect(created.status().brokerRunning).toBe(true)
    expect(events('rolled_back')).toHaveLength(1)
  })

  it('reconciles a lost acknowledgement after reconnecting', async () => {
    seedInstalledPair()
    const fetcher = new FakeReleaseFetcher(new Map([[newRelease.digest, newRelease.rootDir]]))
    const created = startService({ fetcher })
    await created.start()
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    await admit()
    attachAck()
    await sendCommand(
      serviceUpgrade({
        operationId: 'op-e2e-reconcile',
        currentDigest: oldRelease.digest,
        targetDigest: newRelease.digest,
      }),
    )
    await waitForEvent('awaiting_connection')

    server.disconnect()
    const second = await server.waitForConnection(2)
    await admit(second.id)
    attachAck(second.id)
    server.send(frame('maintenance.reconcile', reconcilePayload(newRelease.digest)))
    await server.waitForFrame(
      (entry) =>
        entry.connectionId === second.id &&
        entry.frame.type === 'maintenance.event' &&
        (entry.frame.payload as { phase?: string }).phase === 'succeeded',
    )
    expect(created.store.getIntent('op-e2e-reconcile')?.state).toBe('succeeded')
    expect(created.store.mutationLockHolder()).toBeUndefined()
  })

  it('resumes an activation after a supervisor crash without re-downloading', async () => {
    seedInstalledPair()
    const fetcher = new FakeReleaseFetcher(new Map([[newRelease.digest, newRelease.rootDir]]))
    // The first supervisor dies while starting the candidate: all earlier phases
    // and the launch-state switch are already durable.
    const realPort = createOtaBrokerPort({
      dataDir,
      supervisorRoot: home,
      broker: new BrokerProcess({
        command: join(dataDir, 'releases', oldRelease.digest, 'runtime', 'launcher', 'run.sh'),
        env: brokerEnv(),
        stopTimeoutMs: 500,
      }),
    })
    extraBroker = realPort
    const blocked: OtaBrokerPort = {
      ...realPort,
      start: (digest, nonce) =>
        digest === newRelease.digest
          ? new Promise(() => {})
          : realPort.start(digest, nonce),
    }
    const first = startService({ fetcher, broker: blocked, startBroker: false })
    await first.start()
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    await admit()
    attachAck()
    await sendCommand(
      upgradeCommand({
        operationId: 'op-e2e-resume',
        currentDigest: oldRelease.digest,
        targetDigest: newRelease.digest,
        stateVersion: 0,
      }),
    )
    await waitForIntent(first, 'op-e2e-resume', (state, journal) => {
      return state === 'activating' && journal.switched === true
    })
    await first.stop()

    const second = startService({ fetcher, framework: 'second' })
    await second.start()
    await server.waitForConnection(2)
    const connection = server.connections[1]
    if (connection === undefined) throw new Error('second connection missing')
    await admit(connection.id)
    attachAck(connection.id)
    await waitForEvent('awaiting_connection', 10_000)

    expect(fetcher.calls).toHaveLength(1)
    const launch = readLaunchState(join(home, 'launch-state'))
    expect(launch.candidateDigest).toBe(newRelease.digest)
    expect(second.store.getIntent('op-e2e-resume')?.state).toBe('awaiting_connection')
  })

  it('stops at OPERATION_BUSY and continues only with an explicit force', async () => {
    seedInstalledPair()
    const fetcher = new FakeReleaseFetcher(new Map([[newRelease.digest, newRelease.rootDir]]))
    const realPort = createOtaBrokerPort({
      dataDir,
      supervisorRoot: home,
      broker: new BrokerProcess({
        command: join(dataDir, 'releases', oldRelease.digest, 'runtime', 'launcher', 'run.sh'),
        env: brokerEnv(),
        stopTimeoutMs: 500,
      }),
    })
    extraBroker = realPort
    const busyPort: OtaBrokerPort = {
      ...realPort,
      quiesce: async (): Promise<QuiesceResult> => ({
        ok: false,
        busy: true,
        reason: 'exec is committing an external side effect',
      }),
    }
    const created = startService({ fetcher, broker: busyPort, startBroker: false })
    await created.start()
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    await admit()
    attachAck()
    await sendCommand(
      upgradeCommand({
        operationId: 'op-e2e-busy',
        currentDigest: oldRelease.digest,
        targetDigest: newRelease.digest,
        stateVersion: 0,
      }),
    )
    await waitForEvent('activating')
    await waitForIntent(created, 'op-e2e-busy', (state) => state === 'activating')
    const busyEvent = events().find(
      (entry) => (entry.frame.payload as { errorCode?: string }).errorCode === 'OPERATION_BUSY',
    )
    expect(busyEvent).toBeDefined()
    expect(created.store.getIntent('op-e2e-busy')?.state).toBe('activating')
    expect(readLaunchState(join(home, 'launch-state')).candidateDigest).toBe(oldRelease.digest)

    expect(await created.forceOperation('op-e2e-busy')).toBe(true)
    await waitForEvent('awaiting_connection')
    expect(created.store.getIntent('op-e2e-busy')?.state).toBe('awaiting_connection')
    const journal = created.store.getIntent('op-e2e-busy')?.journal as Record<string, unknown>
    expect(journal.uncertainTasks).toBe(true)
  })

  it('stays in awaiting_connection during a network-wide outage', async () => {
    seedInstalledPair()
    const fetcher = new FakeReleaseFetcher(new Map([[newRelease.digest, newRelease.rootDir]]))
    const created = startService({ fetcher })
    await created.start()
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    await admit()
    attachAck()
    await sendCommand(
      serviceUpgrade({
        operationId: 'op-e2e-offline',
        currentDigest: oldRelease.digest,
        targetDigest: newRelease.digest,
      }),
    )
    await waitForEvent('awaiting_connection')

    server.disconnect()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(created.store.getIntent('op-e2e-offline')?.state).toBe('awaiting_connection')
    expect(created.store.mutationLockHolder()).toBe('op-e2e-offline')
    expect(readLaunchState(join(home, 'launch-state')).candidateDigest).toBe(newRelease.digest)
    expect(eventPhases()).not.toContain('rolling_back')
    expect(eventPhases()).not.toContain('rolled_back')
    expect(created.status().brokerRunning).toBe(true)
  })

  it('rolls back a compatible retained release through the same path', async () => {
    seedInstalledPair()
    installRelease(dataDir, newRelease.rootDir, newRelease.manifest)
    writeLaunchState(join(home, 'launch-state'), {
      schemaVersion: '1',
      candidateDigest: newRelease.digest,
      lastGoodDigest: oldRelease.digest,
      operationId: 'previous-upgrade',
    })
    const fetcher = new FakeReleaseFetcher(new Map())
    const created = startService({ fetcher })
    created.store.setMeta('currentDigest', newRelease.digest)
    created.store.recordReleaseCompatibility(newRelease.digest, CORE_SCHEMA_VERSION)
    await created.start()
    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    await admit()
    attachAck()

    await sendCommand(
      serviceRollback({
        operationId: 'op-e2e-rollback',
        currentDigest: newRelease.digest,
        targetDigest: oldRelease.digest,
      }),
    )
    await waitForEvent('awaiting_connection')
    expect(eventPhases()).toEqual(['probing', 'verifying', 'activating', 'awaiting_connection'])
    expect(readLaunchState(join(home, 'launch-state')).candidateDigest).toBe(oldRelease.digest)
    expect(created.store.getMeta('currentDigest')).toBe(oldRelease.digest)
    expect(fetcher.calls).toHaveLength(0)
  })

  it('runs bootstrap A → upgrade B → rollback A without hand-written facts', async () => {
    // Real bootstrap install: `installRelease` writes the manifest; no test
    // helper seeds a manifest or a compatibility record.
    installRelease(dataDir, oldRelease.rootDir, oldRelease.manifest)
    writeLaunchState(join(home, 'launch-state'), {
      schemaVersion: '1',
      candidateDigest: oldRelease.digest,
      lastGoodDigest: ZERO_DIGEST,
      operationId: 'initial-install',
    })
    const brokerNonce = 'a'.repeat(32)
    const fetcher = new FakeReleaseFetcher(new Map([[newRelease.digest, newRelease.rootDir]]))
    const created = startService({
      fetcher,
      seedCompatibility: false,
      brokerEnv: { ...brokerEnv(), STARHIVE_BROKER_NONCE: brokerNonce },
    })
    expect(created.store.releaseCompatibility()).toEqual({})
    await created.start()
    // The baseline is durable before the maintenance channel can accept a
    // switch: the verified initial release + healthy broker + the schema
    // version the broker's own store reports on its ready marker.
    expect(created.store.releaseCompatibility()[oldRelease.digest]).toBe(CORE_SCHEMA_VERSION)
    expect(created.store.releaseCompatibility()[newRelease.digest]).toBeUndefined()
    // The device schema version comes from the same ready marker, not a seed.
    expect(created.store.brokerStateVersion()).toBe(CORE_SCHEMA_VERSION)

    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    await admit()
    attachAck()
    await sendCommand(
      serviceUpgrade({
        operationId: 'op-e2e-first-upgrade',
        currentDigest: oldRelease.digest,
        targetDigest: newRelease.digest,
      }),
    )
    await waitForEvent('awaiting_connection')
    expect(readInstalledReleaseManifest(dataDir, newRelease.digest).releaseDigest).toBe(
      newRelease.digest,
    )
    // The upgraded release's own marker becomes the recorded schema baseline.
    expect(created.store.releaseCompatibility()[newRelease.digest]).toBe(CORE_SCHEMA_VERSION)
    expect(created.store.brokerStateVersion()).toBe(CORE_SCHEMA_VERSION)
    server.send(frame('maintenance.reconcile', reconcilePayload(newRelease.digest)))
    await waitForEvent('succeeded')

    await sendCommand(
      serviceRollback({
        operationId: 'op-e2e-first-rollback',
        currentDigest: newRelease.digest,
        targetDigest: oldRelease.digest,
      }),
    )
    await waitForIntent(created, 'op-e2e-first-rollback', (state) => state === 'awaiting_connection')
    expect(readLaunchState(join(home, 'launch-state')).candidateDigest).toBe(oldRelease.digest)
    expect(created.store.getMeta('currentDigest')).toBe(oldRelease.digest)
    expect(created.store.releaseCompatibility()[oldRelease.digest]).toBe(CORE_SCHEMA_VERSION)
    // Control declared B→A compatible; the device gate passed from the local
    // record and no artifact was fetched again.
    expect(fetcher.calls).toEqual([newRelease.digest])
  })

  it('does not record a baseline when the initial release manifest is missing', async () => {
    seedInstalledPair()
    rmSync(join(dataDir, 'releases', oldRelease.digest, 'manifest.json'))
    const fetcher = new FakeReleaseFetcher(new Map())
    const created = startService({
      fetcher,
      seedCompatibility: false,
      brokerEnv: { ...brokerEnv(), STARHIVE_BROKER_NONCE: 'b'.repeat(32) },
    })
    await created.start()
    expect(created.store.releaseCompatibility()).toEqual({})
  })

  it('does not record a baseline when the broker never becomes ready', async () => {
    seedInstalledPair()
    const fetcher = new FakeReleaseFetcher(new Map())
    const created = startService({
      fetcher,
      seedCompatibility: false,
      // A real child that spawns but never writes the ready handshake.
      brokerProcessCommand: { command: '/bin/sleep', args: ['30'] },
      readyTimeoutMs: 100,
      brokerEnv: { ...brokerEnv(), STARHIVE_BROKER_NONCE: 'c'.repeat(32) },
    })
    await created.start()
    expect(created.status().brokerRunning).toBe(true)
    expect(existsSync(join(home, 'run', 'broker-ready'))).toBe(false)
    expect(created.store.releaseCompatibility()).toEqual({})
  })

  it('does not record a baseline without a broker-reported schema version', async () => {
    // A legacy/older broker writes only pid/starttime/nonce. The supervisor
    // must not guess a schema from its own store.
    oldRelease = buildReleaseFixture({
      rootDir: join(root, 'fixtures', 'old'),
      brokerStateVersion: null,
      extraFiles: [{ path: 'fixture/marker.txt', contents: 'old', mode: '0644' }],
    })
    seedInstalledPair()
    const fetcher = new FakeReleaseFetcher(new Map())
    const created = startService({
      fetcher,
      seedCompatibility: false,
      brokerEnv: { ...brokerEnv(), STARHIVE_BROKER_NONCE: 'd'.repeat(32) },
    })
    await created.start()
    // Healthy broker and a verified tree are not enough: a missing schema fact
    // must keep the rollback gate closed rather than record a defaulted 0.
    expect(created.status().brokerRunning).toBe(true)
    expect(statSync(join(home, 'run', 'broker-ready')).isFile()).toBe(true)
    expect(created.store.releaseCompatibility()).toEqual({})
  })

  it('records a baseline after the ready handshake with the broker-reported schema version', async () => {
    seedInstalledPair()
    const fetcher = new FakeReleaseFetcher(new Map())
    const created = startService({
      fetcher,
      seedCompatibility: false,
      brokerEnv: { ...brokerEnv(), STARHIVE_BROKER_NONCE: 'e'.repeat(32) },
    })
    await created.start()
    expect(statSync(join(home, 'run', 'broker-ready')).isFile()).toBe(true)
    expect(created.store.releaseCompatibility()).toEqual({
      [oldRelease.digest]: CORE_SCHEMA_VERSION,
    })
  })

  it('verifies the tree before the broker can rewrite its runtime profile', async () => {
    // The real DSH profile loader rewrites `runtime/launcher/profile/cordis.yml`
    // while the broker boots. The baseline proof must therefore be taken before
    // the spawn, not after the ready handshake (where the tree is already live).
    oldRelease = buildReleaseFixture({
      rootDir: join(root, 'fixtures', 'old'),
      extraFiles: [
        { path: 'fixture/marker.txt', contents: 'old', mode: '0644' },
        {
          path: 'runtime/launcher/profile/cordis.yml',
          contents: '# pristine profile\n',
          mode: '0644',
        },
      ],
    })
    seedInstalledPair()
    const profilePath = join(
      dataDir,
      'releases',
      oldRelease.digest,
      'runtime',
      'launcher',
      'profile',
      'cordis.yml',
    )
    const mutatingBroker = join(root, 'mutating-broker.mjs')
    writeFileSync(
      mutatingBroker,
      `import { writeFileSync } from 'node:fs'
writeFileSync(process.env.STARHIVE_MUTATE_PROFILE, '# rewritten by the running broker\\n')
await import(process.env.STARHIVE_FAKE_BROKER)
`,
    )
    const created = startService({
      fetcher: new FakeReleaseFetcher(new Map()),
      seedCompatibility: false,
      brokerProcessCommand: { command: process.execPath, args: [mutatingBroker] },
      brokerEnv: {
        ...brokerEnv(),
        STARHIVE_BROKER_NONCE: 'f'.repeat(32),
        STARHIVE_MUTATE_PROFILE: profilePath,
        STARHIVE_FAKE_BROKER: join(
          dataDir,
          'releases',
          oldRelease.digest,
          'runtime',
          'launcher',
          'fake-broker.mjs',
        ),
      },
    })
    await created.start()
    expect(created.status().brokerRunning).toBe(true)
    expect(created.store.releaseCompatibility()).toEqual({
      [oldRelease.digest]: CORE_SCHEMA_VERSION,
    })
  })
})

// Real subprocess SIGKILL recovery: the broker is a genuine child process and
// is killed with `process.kill(pid, 'SIGKILL')`, never through `stop()`.
describe('rolling_back with a real SIGKILLed broker', () => {
  function finalizeFor(store: SupervisorStore) {
    return (args: {
      readonly operationId: string
      readonly state: string
      readonly phaseSeq: number
      readonly journal: Readonly<Record<string, unknown>>
      readonly result: OperationResult
    }): boolean => {
      const intent = store.getIntent(args.operationId)
      if (intent === undefined) return false
      const envelope = buildMaintenanceEnvelope('maintenance.result', {
        operationId: args.operationId,
        requestHash: intent.requestHash,
        kind: intent.kind,
        status: args.result.status,
        phase: args.result.phase,
        phaseSeq: args.phaseSeq,
        currentDigest: args.result.currentDigest ?? null,
        stateVersion: intent.expectedStateVersion,
        identityGeneration: intent.identityGeneration,
        cleanupState: 'unverified',
        ...(args.result.errorCode === undefined ? {} : { errorCode: args.result.errorCode }),
        ...(args.result.detail === undefined ? {} : { detail: args.result.detail }),
        completedAt: new Date().toISOString(),
      })
      return store.finalizeIntentWithReceipt({
        operationId: args.operationId,
        state: args.state,
        phaseSeq: args.phaseSeq,
        journal: args.journal,
        envelope: envelope as never,
      })
    }
  }

  function directLifecycle(
    store: SupervisorStore,
    broker: OtaBrokerPort,
    fetcher?: (input: Parameters<NonNullable<ConstructorParameters<typeof OtaLifecycle>[0]['fetcher']>>[0]) => Promise<{ rootDir: string }>,
  ): OtaLifecycle {
    return new OtaLifecycle({
      dataDir,
      supervisorRoot: home,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher:
        fetcher ??
        (async () => {
          throw new Error('rollback recovery must not download')
        }),
      broker,
      emitEvent: () => {},
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      readyTimeoutMs: 3_000,
      finalizeResult: finalizeFor(store),
    })
  }

  async function waitForProcessGone(pid: number, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (readProcessStartTime(pid) !== undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  it('rolls back to a real last-good process when the candidate is SIGKILLed', async () => {
    installRelease(dataDir, oldRelease.rootDir, oldRelease.manifest)
    installRelease(dataDir, newRelease.rootDir, newRelease.manifest)
    writeLaunchState(join(home, 'launch-state'), {
      schemaVersion: '1',
      candidateDigest: oldRelease.digest,
      lastGoodDigest: ZERO_DIGEST,
      operationId: 'initial-install',
    })
    const store = new SupervisorStore({ path: join(home, 'state', 'supervisor.db') })
    store.setMeta('currentDigest', oldRelease.digest)
    store.setMeta('stateVersion', '1')
    store.recordReleaseCompatibility(oldRelease.digest, 1)
    const command = upgradeCommand({
      operationId: 'op-sigkill-candidate',
      currentDigest: oldRelease.digest,
      targetDigest: newRelease.digest,
    })
    store.registerIntent(command)

    const brokerProcess = new BrokerProcess({
      command: join(dataDir, 'releases', oldRelease.digest, 'runtime', 'launcher', 'run.sh'),
      env: brokerEnv(),
      stopTimeoutMs: 500,
    })
    const real = createOtaBrokerPort({
      dataDir,
      supervisorRoot: home,
      broker: brokerProcess,
      extraEnv: brokerEnv(),
    })
    let killedPid: number | undefined
    const killing: OtaBrokerPort = {
      ...real,
      start: async (digest, nonce) => {
        const started = await real.start(digest, nonce)
        if (started.ok && digest === newRelease.digest) killedPid = started.pid
        return started
      },
      awaitReady: async (pid, nonce, timeoutMs) => {
        if (pid === killedPid) {
          const victim = pid
          process.kill(victim, 'SIGKILL')
          await waitForProcessGone(victim)
          return { ok: false, code: 'BROKER_SIGKILLED' }
        }
        return real.awaitReady(pid, nonce, timeoutMs)
      },
    }
    const lifecycle = directLifecycle(store, killing, async () => ({
      rootDir: newRelease.rootDir,
    }))
    const persisted = store.getIntent('op-sigkill-candidate')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)

    expect(store.getIntent('op-sigkill-candidate')?.state).toBe('rolled_back')
    expect(killedPid).toBeTypeOf('number')
    expect(readProcessStartTime(killedPid as number)).toBeUndefined()
    expect(readLaunchState(join(home, 'launch-state')).candidateDigest).toBe(oldRelease.digest)
    expect(store.mutationLockHolder()).toBeUndefined()
    const livePid = brokerProcess.pid
    expect(livePid).toBeTypeOf('number')
    expect(readProcessStartTime(livePid as number)).toBeDefined()
    await brokerProcess.stop({ force: true, timeoutMs: 500 })
    store.close()
  })

  it('restarts once after a real SIGKILL between the last-good PID commit and health', async () => {
    installRelease(dataDir, oldRelease.rootDir, oldRelease.manifest)
    writeLaunchState(join(home, 'launch-state'), {
      schemaVersion: '1',
      candidateDigest: oldRelease.digest,
      lastGoodDigest: oldRelease.digest,
      operationId: 'op-sigkill-lastgood',
    })
    const store = new SupervisorStore({ path: join(home, 'state', 'supervisor.db') })
    store.setMeta('currentDigest', oldRelease.digest)
    store.setMeta('stateVersion', '1')
    store.recordReleaseCompatibility(oldRelease.digest, 1)
    const command = upgradeCommand({
      operationId: 'op-sigkill-lastgood',
      currentDigest: oldRelease.digest,
      targetDigest: newRelease.digest,
    })
    store.registerIntent(command)

    const firstBroker = new BrokerProcess({
      command: join(dataDir, 'releases', oldRelease.digest, 'runtime', 'launcher', 'run.sh'),
      env: brokerEnv(),
      stopTimeoutMs: 500,
    })
    const firstPort = createOtaBrokerPort({
      dataDir,
      supervisorRoot: home,
      broker: firstBroker,
      extraEnv: brokerEnv(),
    })
    const nonce = 'a'.repeat(32)
    const started = await firstPort.start(oldRelease.digest, nonce)
    if (!started.ok) throw new Error('last-good broker did not start')
    const now = new Date().toISOString()
    const journal: ActivationJournal = {
      schemaVersion: 2,
      phase: 'rolling_back',
      operationId: 'op-sigkill-lastgood',
      requestHash: command.requestHash,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      oldDigest: oldRelease.digest,
      newDigest: newRelease.digest,
      stateVersion: 1,
      switched: true,
      quiesced: true,
      candidateActivated: false,
      candidateStarted: false,
      candidateStoppedAt: now,
      checkpointedAt: now,
      rolledBack: true,
      rolledBackAt: now,
      rollbackAttempted: true,
      rollbackTargetDigest: oldRelease.digest,
      rollbackStep: 'confirm_health',
      rollbackNonce: nonce,
      rollbackBootId: started.bootId,
      rollbackPid: started.pid,
      rollbackStartTime: started.startTime,
      rollbackStartedAt: now,
    }
    store.recordIntentPhase('op-sigkill-lastgood', 'rolling_back', 6, journal)

    process.kill(started.pid, 'SIGKILL')
    await waitForProcessGone(started.pid)
    await firstBroker.stop({ force: true, timeoutMs: 500 })

    const secondBroker = new BrokerProcess({
      command: join(dataDir, 'releases', oldRelease.digest, 'runtime', 'launcher', 'run.sh'),
      env: brokerEnv(),
      stopTimeoutMs: 500,
    })
    const secondPort = createOtaBrokerPort({
      dataDir,
      supervisorRoot: home,
      broker: secondBroker,
      extraEnv: brokerEnv(),
    })
    const lifecycle = directLifecycle(store, secondPort)
    const persisted = store.getIntent('op-sigkill-lastgood')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)

    expect(store.getIntent('op-sigkill-lastgood')?.state).toBe('rolled_back')
    expect(readProcessStartTime(started.pid)).toBeUndefined()
    const livePid = secondBroker.pid
    expect(livePid).toBeTypeOf('number')
    expect(livePid).not.toBe(started.pid)
    expect(readProcessStartTime(livePid as number)).toBeDefined()
    expect(store.mutationLockHolder()).toBeUndefined()
    await secondBroker.stop({ force: true, timeoutMs: 500 })
    store.close()
  })
})

// Keep a smoke assertion that the fake broker really runs on this platform.
describe('broker fixture', () => {
  it('can execute the generated launcher', () => {
    const fixture = buildReleaseFixture({
      rootDir: join(tmpdir(), `starhive-ota-launcher-${process.pid}-${Date.now()}`),
      extraFiles: [{ path: 'fixture/marker.txt', contents: 'probe', mode: '0644' }],
    })
    const run = spawnSync(join(fixture.rootDir, 'runtime/launcher/run.sh'), [], {
      timeout: 1_000,
      env: { ...process.env },
      encoding: 'utf8',
    })
    // No handshake env is present, so the fake broker exits with code 8.
    expect(run.status).toBe(8)
    rmSync(fixture.rootDir, { recursive: true, force: true })
  })
})
