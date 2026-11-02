import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  MAINTENANCE_COMMAND_FORBIDDEN_FIELDS,
  type MaintenanceCommandPayload,
  type MaintenanceEventPayload,
  type MaintenanceReconcilePayload,
  type MaintenanceResultPayload,
} from '@starhive/contracts'
import type { RepositoryHandle } from '../core/store/index.js'
import { rawRows, useTempStores } from '../core/store/test-helpers.js'
import type {
  AdmissionProvider,
  DeviceEvent,
} from '../transport/index.js'
import { DeviceError } from './errors.js'
import { DeviceEnrollmentSlots } from './enrollment.js'
import type {
  OtaLifecycleMessage,
  OtaLifecyclePort,
  OtaReleaseCatalogPort,
  PurgeReferenceFacts,
} from './deployment.js'
import { DEVICES_REPOSITORY, DEVICES_STATEMENTS } from './repository.js'
import {
  DeviceService,
  type DeviceAdmissionSink,
  type DeviceLiveConnection,
  type DeviceTransport,
} from './service.js'

const { tempHome, openStore } = useTempStores()

const EPOCH = '00000000-0000-4000-8000-000000000001'
const BASE = 'a'.repeat(64)
const NEXT = 'b'.repeat(64)
const OLD = 'c'.repeat(64)

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

class FakeTransport implements DeviceTransport {
  readonly connections = new Map<string, DeviceLiveConnection>()
  readonly #seenListeners = new Set<(event: DeviceEvent) => void>()

  constructor(private readonly activeReleaseDigest?: string) {}

  onDeviceSeen(listener: (event: DeviceEvent) => void): () => void {
    this.#seenListeners.add(listener)
    return () => {
      this.#seenListeners.delete(listener)
    }
  }

  emitSeen(deviceId: string, stateVersion?: number): void {
    for (const listener of this.#seenListeners) {
      listener({
        type: 'device.seen',
        deviceId: deviceId as never,
        capabilities: {},
        lastSeenAt: new Date().toISOString(),
        connectionId: 1,
        ...(stateVersion === undefined ? {} : { stateVersion }),
      })
    }
  }

  getDevice(deviceId: string): DeviceLiveConnection | undefined {
    return this.connections.get(deviceId)
  }

  getDeviceReleaseDigest(_deviceId: string): string | undefined {
    return this.activeReleaseDigest
  }
}

class NoopAdmission implements DeviceAdmissionSink {
  readonly restricted: string[] = []
  setAdmissionProvider(_provider: AdmissionProvider | undefined): void {}
  notifyApproved(_deviceId: string): boolean {
    return true
  }
  notifyRevoked(_deviceId: string, _reasonCode?: string): boolean {
    return true
  }
  notifyRestricted(deviceId: string): boolean {
    this.restricted.push(deviceId)
    return true
  }
}

class FakeOtaPort implements OtaLifecyclePort {
  readonly commands: MaintenanceCommandPayload[] = []
  readonly reconciles: MaintenanceReconcilePayload[] = []
  readonly #listeners = new Set<(message: OtaLifecycleMessage) => void>()
  epoch: string | undefined = EPOCH
  acceptCommands = true

  maintenanceEpoch(_deviceId: string, _enrollmentId: string): string | undefined {
    return this.epoch
  }

  sendMaintenanceCommand(command: MaintenanceCommandPayload): boolean {
    if (!this.acceptCommands) return false
    this.commands.push(command)
    return true
  }

  reconcile(payload: MaintenanceReconcilePayload): boolean {
    this.reconciles.push(payload)
    return true
  }

  observeEvents(listener: (message: OtaLifecycleMessage) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  emit(message: OtaLifecycleMessage): void {
    for (const listener of [...this.#listeners]) listener(message)
  }

  emitEvent(deviceId: string, enrollmentId: string, payload: MaintenanceEventPayload): void {
    this.emit({ type: 'event', deviceId, enrollmentId, payload })
  }

  emitResult(deviceId: string, enrollmentId: string, payload: MaintenanceResultPayload): void {
    this.emit({ type: 'result', deviceId, enrollmentId, payload })
  }

  ready(deviceId: string, enrollmentId: string): void {
    this.emit({ type: 'ready', deviceId, enrollmentId, maintenanceEpoch: EPOCH, approvalRevision: 2 })
  }
}

function catalog(entries: readonly { id: string; digest: string; compatibleUpTo?: readonly string[] }[]): OtaReleaseCatalogPort {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const byDigest = new Map(entries.map((entry) => [entry.digest, entry]))
  const view = (entry: { digest: string; compatibleUpTo?: readonly string[] }) => ({
    releaseDigest: entry.digest,
    compatibleUpTo: entry.compatibleUpTo ?? [],
  })
  return {
    byManifestId: (id) => {
      const entry = byId.get(id)
      return entry === undefined ? undefined : view(entry)
    },
    byReleaseDigest: (digest) => {
      const entry = byDigest.get(digest)
      return entry === undefined ? undefined : view(entry)
    },
  }
}

interface Harness {
  service: DeviceService
  ota: FakeOtaPort
  repo: RepositoryHandle<typeof DEVICES_STATEMENTS>
  transport: FakeTransport
  admission: NoopAdmission
  brokerActive: { value: (deviceId: string, targetDigest: string) => boolean }
}

function harness(options: {
  releases?: OtaReleaseCatalogPort
  autoExecute?: boolean
  managedSessions?: (deviceId: string) => number
  managedReferences?: (deviceId: string) => PurgeReferenceFacts | undefined
  certificateNotAfter?: (deviceId: string) => string | undefined
  activeReleaseDigest?: string
} = {}): Harness {
  const home = tempHome()
  const store = openStore({ home })
  const ota = new FakeOtaPort()
  const brokerActive = { value: (_deviceId: string, _digest: string) => false }
  const transport = new FakeTransport(options.activeReleaseDigest)
  const admission = new NoopAdmission()
  const service = new DeviceService({
    store,
    transport,
    admission,
    ota,
    ...(options.releases === undefined ? {} : { releaseCatalog: options.releases }),
    brokerActive: (deviceId, digest) => brokerActive.value(deviceId, digest),
    autoExecuteDeployments: options.autoExecute ?? false,
    ...(options.managedSessions === undefined
      ? {}
      : { managedSessionCount: options.managedSessions }),
    ...(options.managedReferences === undefined
      ? {}
      : { managedReferences: options.managedReferences }),
    ...(options.certificateNotAfter === undefined
      ? {}
      : { certificateNotAfter: options.certificateNotAfter }),
  })
  service.start()
  const repo = store.repo(DEVICES_REPOSITORY) as RepositoryHandle<typeof DEVICES_STATEMENTS>
  return { service, ota, repo, transport, admission, brokerActive }
}

function seedApprovedDevice(
  harness: Harness,
  suffix: string,
  baseDigest = BASE,
  withInstallOperation = true,
  stateVersion: number | null = 3,
): { deviceId: string; enrollmentId: string } {
  const deviceId = `dev_${suffix}`
  const enrollmentId = `enr_${suffix}`
  const at = new Date().toISOString()
  const spki = sha256(`spki:${suffix}`)
  harness.repo.run('insert_device', deviceId, deviceId, '{}', at, at)
  if (stateVersion !== null) {
    harness.repo.run('set_device_state_version', stateVersion, at, deviceId)
  }
  harness.repo.run(
    'insert_enrollment',
    enrollmentId,
    deviceId,
    2,
    'approved',
    'bootstrap',
    null,
    null,
    spki,
    '01ab',
    new Date(Date.now() + 86_400_000).toISOString(),
    null,
    '[]',
    at,
    at,
    at,
  )
  if (!withInstallOperation) return { deviceId, enrollmentId }
  const operationId = `op_base_${suffix}`
  harness.repo.run(
    'insert_operation',
    operationId,
    deviceId,
    enrollmentId,
    'install',
    `key-base-${suffix}`,
    sha256(`key-base-${suffix}`),
    'succeeded',
    'succeeded',
    baseDigest,
    null,
    null,
    null,
    0,
    '[]',
    at,
    at,
  )
  harness.repo.run(
    'update_operation_ota',
    1,
    2,
    null,
    baseDigest,
    baseDigest,
    baseDigest,
    0,
    0,
    'unverified',
    new Date(Date.now() + 86_400_000).toISOString(),
    0,
    at,
    operationId,
  )
  return { deviceId, enrollmentId }
}

function expectDeviceError(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(DeviceError)
    expect((error as DeviceError).code).toBe(code)
    return
  }
  throw new Error(`expected DeviceError ${code}`)
}

const RELEASES = catalog([
  { id: 'manifest-base', digest: BASE, compatibleUpTo: [OLD] },
  { id: 'manifest-next', digest: NEXT, compatibleUpTo: [BASE, OLD] },
  { id: 'manifest-old', digest: OLD, compatibleUpTo: [BASE] },
])


describe('bootstrap upgrade origin', () => {
  it('accepts an upgrade from the active broker digest when install wrote no operation', () => {
    const h = harness({ releases: RELEASES, activeReleaseDigest: BASE })
    const seeded = seedApprovedDevice(h, 'bootstrap', BASE, false)
    const accepted = h.service.deployments.upgrade(
      seeded.deviceId,
      'manifest-next',
      'bootstrap-upgrade',
      sha256('bootstrap-upgrade'),
    )
    expect(accepted.operation.expectedCurrentDigest).toBe(BASE)
    expect(accepted.operation.targetDigest).toBe(NEXT)
  })


  it('settles a queued bootstrap install once the approved broker is active', () => {
    const h = harness({ releases: RELEASES, activeReleaseDigest: BASE })
    const seeded = seedApprovedDevice(h, 'bootstrap-seen', BASE, false)
    const at = new Date().toISOString()
    h.repo.run(
      'insert_operation',
      'op_bootstrap_seen',
      seeded.deviceId,
      seeded.enrollmentId,
      'install',
      'key-bootstrap-seen',
      sha256('key-bootstrap-seen'),
      'queued',
      'queued',
      BASE,
      null,
      null,
      null,
      0,
      '[]',
      at,
      at,
    )
    h.transport.emitSeen(seeded.deviceId)
    expect(h.repo.get('get_operation', 'op_bootstrap_seen')?.state).toBe('succeeded')
    h.transport.emitSeen(seeded.deviceId)
    expect(h.repo.get('get_operation', 'op_bootstrap_seen')?.state).toBe('succeeded')
  })
  it('refuses an upgrade when neither recorded nor live release is verified', () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'bootstrap-offline', BASE, false)
    expectDeviceError(
      () =>
        h.service.deployments.upgrade(
          seeded.deviceId,
          'manifest-next',
          'bootstrap-offline',
          sha256('bootstrap-offline'),
        ),
      'TOOLCHAIN_UNAVAILABLE',
    )
  })
})

describe('OTA operation acceptance', () => {
  it('is idempotent, conflicts on hash mismatch and holds one mutation slot', async () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'accept')

    const accepted = h.service.deployments.upgrade(
      seeded.deviceId,
      'manifest-next',
      'upgrade-1',
      sha256('upgrade-1'),
    )
    expect(accepted.created).toBe(true)
    expect(accepted.operation.kind).toBe('upgrade')
    expect(accepted.operation.state).toBe('queued')
    expect(accepted.operation.targetDigest).toBe(NEXT)
    expect(accepted.operation.expectedCurrentDigest).toBe(BASE)

    const replay = h.service.deployments.upgrade(
      seeded.deviceId,
      'manifest-next',
      'upgrade-1',
      sha256('upgrade-1'),
    )
    expect(replay.created).toBe(false)
    expect(replay.operation.id).toBe(accepted.operation.id)

    expectDeviceError(
      () =>
        h.service.deployments.upgrade(
          seeded.deviceId,
          'manifest-next',
          'upgrade-1',
          sha256('different'),
        ),
      'OPERATION_CONFLICT',
    )
    expectDeviceError(
      () =>
        h.service.deployments.upgrade(
          seeded.deviceId,
          'manifest-next',
          'upgrade-2',
          sha256('upgrade-2'),
        ),
      'OPERATION_BUSY',
    )
  })

  it('only approves an approved device and publishes full public command fields', async () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'command')
    const accepted = h.service.deployments.upgrade(
      seeded.deviceId,
      'manifest-next',
      'upgrade-command',
      sha256('upgrade-command'),
    )
    await h.service.deployments.execute(accepted.operation.id)

    expect(h.ota.commands).toHaveLength(1)
    const command = h.ota.commands[0]!
    expect(command).toMatchObject({
      operationId: accepted.operation.id,
      requestKey: 'upgrade-command',
      requestHash: sha256('upgrade-command'),
      deviceId: seeded.deviceId,
      enrollmentId: seeded.enrollmentId,
      approvalRevision: 2,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH,
      kind: 'upgrade',
      expectedCurrentDigest: BASE,
      targetDigest: NEXT,
      manifestDigest: NEXT,
      expectedStateVersion: 3,
      purge: false,
      force: false,
    })
    // requestHash is derived from public fields only; no secret-bearing key
    // appears on the maintenance command.
    for (const forbidden of MAINTENANCE_COMMAND_FORBIDDEN_FIELDS) {
      expect(Object.keys(command)).not.toContain(forbidden)
    }
    expect(JSON.stringify(command)).not.toMatch(/password|credential|private|token|sshTargetRef/i)
    expect(h.service.deployments.get(accepted.operation.id)?.maintenanceEpoch).toBe(EPOCH)
  })

  it('uses the broker-reported schema version and refreshes it only on register', async () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'schema', BASE, true, null)

    // An older broker never reported its schema: a forward upgrade must not
    // start with a fabricated expectation.
    expectDeviceError(
      () =>
        h.service.deployments.upgrade(
          seeded.deviceId,
          'manifest-next',
          'upgrade-schema-unknown',
          sha256('upgrade-schema-unknown'),
        ),
      'STATE_VERSION_UNKNOWN',
    )

    // `device.register` carries the broker's own marker value (3).
    h.transport.emitSeen(seeded.deviceId, 3)
    expect(h.repo.get('get_device', seeded.deviceId)?.state_version).toBe(3)
    const accepted = h.service.deployments.upgrade(
      seeded.deviceId,
      'manifest-next',
      'upgrade-schema',
      sha256('upgrade-schema'),
    )
    expect(accepted.operation.expectedStateVersion).toBe(3)
    await h.service.deployments.execute(accepted.operation.id)
    expect(h.ota.commands[0]?.expectedStateVersion).toBe(3)

    // Event/result carry the operation's intake context, not the current
    // device fact: they must never overwrite the canonical register value.
    h.ota.emitEvent(seeded.deviceId, seeded.enrollmentId, {
      operationId: accepted.operation.id,
      requestHash: sha256('upgrade-schema'),
      kind: 'upgrade',
      phase: 'probing',
      phaseSeq: 1,
      currentDigest: BASE,
      stateVersion: 4,
      identityGeneration: 1,
    })
    h.ota.emitResult(seeded.deviceId, seeded.enrollmentId, {
      operationId: accepted.operation.id,
      requestHash: sha256('upgrade-schema'),
      kind: 'upgrade',
      status: 'failed',
      phase: 'failed',
      phaseSeq: 2,
      currentDigest: BASE,
      stateVersion: 3,
      identityGeneration: 1,
      cleanupState: 'unverified',
      completedAt: new Date().toISOString(),
    })
    expect(h.repo.get('get_device', seeded.deviceId)?.state_version).toBe(3)

    // A real reconnect reports the current runtime fact; a downgrade after a
    // rollback therefore becomes canonical on the next register.
    h.transport.emitSeen(seeded.deviceId, 4)
    expect(h.repo.get('get_device', seeded.deviceId)?.state_version).toBe(4)
    h.transport.emitSeen(seeded.deviceId, 3)
    expect(h.repo.get('get_device', seeded.deviceId)?.state_version).toBe(3)
  })

  it('stays queued/waiting_device while the supervisor is offline', async () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'offline')
    h.ota.epoch = undefined
    const accepted = h.service.deployments.upgrade(
      seeded.deviceId,
      'manifest-next',
      'upgrade-offline',
      sha256('upgrade-offline'),
    )
    await h.service.deployments.execute(accepted.operation.id)
    expect(h.ota.commands).toHaveLength(0)
    const operation = h.service.deployments.get(accepted.operation.id)
    expect(operation?.state).toBe('queued')
    expect(operation?.phase).toBe('queued')
    expect(operation?.maintenanceEpoch).toBeUndefined()
  })

  it('rejects a non-approved device before any command is queued', () => {
    const h = harness({ releases: RELEASES })
    const at = new Date().toISOString()
    h.repo.run('insert_device', 'dev_pending', 'dev_pending', '{}', at, at)
    h.repo.run(
      'insert_enrollment',
      'enr_pending',
      'dev_pending',
      1,
      'pending',
      'bootstrap',
      null,
      null,
      sha256('spki:pending'),
      null,
      null,
      null,
      '[]',
      at,
      at,
      at,
    )
    expectDeviceError(
      () =>
        h.service.deployments.upgrade(
          'dev_pending',
          'manifest-next',
          'upgrade-pending',
          sha256('upgrade-pending'),
        ),
      'DEVICE_PENDING',
    )
    expect(h.ota.commands).toHaveLength(0)
  })

  it('scopes an approved artifact grant to the active OTA target and deadline', () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'artifact')
    const accepted = h.service.deployments.upgrade(
      seeded.deviceId,
      'manifest-next',
      'upgrade-artifact',
      sha256('upgrade-artifact'),
    )
    const slots = new DeviceEnrollmentSlots(h.repo)
    const view = slots.readArtifactAuthorization(seeded.deviceId)
    expect(view?.approvalState).toBe('approved')
    expect(view?.releases).toEqual([
      { releaseDigest: NEXT, expiresAt: accepted.operation.deadline },
    ])

    // A settled operation no longer extends blob scope; only manifest reads
    // remain authorized for an approved device.
    h.ota.emitResult(seeded.deviceId, seeded.enrollmentId, {
      operationId: accepted.operation.id,
      requestHash: sha256('upgrade-artifact'),
      kind: 'upgrade',
      status: 'failed',
      phase: 'failed',
      phaseSeq: 1,
      currentDigest: BASE,
      stateVersion: 0,
      identityGeneration: 1,
      cleanupState: 'unverified',
      completedAt: new Date().toISOString(),
    })
    expect(slots.readArtifactAuthorization(seeded.deviceId)?.releases).toEqual([])
  })
})

describe('rollback capability', () => {
  it('requires a published target and a real compatibleUpTo edge', () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'rollback')
    expectDeviceError(
      () =>
        h.service.deployments.rollback(
          seeded.deviceId,
          sha256('unpublished'),
          'rollback-unpublished',
          sha256('rollback-unpublished'),
        ),
      'TOOLCHAIN_UNAVAILABLE',
    )
    // BASE.compatibleUpTo is [OLD], so OLD is allowed but NEXT is not.
    expectDeviceError(
      () =>
        h.service.deployments.rollback(
          seeded.deviceId,
          NEXT,
          'rollback-incompatible',
          sha256('rollback-incompatible'),
        ),
      'ROLLBACK_INCOMPATIBLE',
    )
    const accepted = h.service.deployments.rollback(
      seeded.deviceId,
      OLD,
      'rollback-ok',
      sha256('rollback-ok'),
    )
    expect(accepted.operation.kind).toBe('rollback')
    expect(accepted.operation.targetDigest).toBe(OLD)
    expect(accepted.operation.manifestDigest).toBeUndefined()
    expect(accepted.operation.expectedCurrentDigest).toBe(BASE)
  })
})

describe('retry / purge', () => {
  it('retries only a settled failure as a new operation', async () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'retry')
    const accepted = h.service.deployments.upgrade(
      seeded.deviceId,
      'manifest-next',
      'upgrade-retry',
      sha256('upgrade-retry'),
    )
    await h.service.deployments.execute(accepted.operation.id)
    h.ota.emitResult(seeded.deviceId, seeded.enrollmentId, {
      operationId: accepted.operation.id,
      requestHash: sha256('upgrade-retry'),
      kind: 'upgrade',
      status: 'failed',
      phase: 'failed',
      phaseSeq: 2,
      currentDigest: BASE,
      stateVersion: 0,
      identityGeneration: 1,
      cleanupState: 'unverified',
      errorCode: 'RECOVERY_REQUIRED',
      completedAt: new Date().toISOString(),
    })
    expect(h.service.deployments.get(accepted.operation.id)?.state).toBe('failed')

    const retry = h.service.deployments.retry(
      accepted.operation.id,
      'upgrade-retry-2',
      sha256('upgrade-retry-2'),
    )
    expect(retry.operation.id).not.toBe(accepted.operation.id)
    expect(retry.operation.targetDigest).toBe(NEXT)
    expectDeviceError(
      () => h.service.deployments.retry(retry.operation.id, 'retry-3', sha256('retry-3')),
      'INVALID_DEPLOYMENT_TRANSITION',
    )
  })

  it('blocks purge while managed tmux sessions are running', () => {
    const h = harness({
      releases: RELEASES,
      managedReferences: () => ({
        managedSessions: 2,
        managedSockets: 0,
        managedProcesses: 0,
        unknownProcesses: 0,
      }),
    })
    const seeded = seedApprovedDevice(h, 'purge')
    expectDeviceError(
      () =>
        h.service.deployments.uninstall(
          seeded.deviceId,
          true,
          'uninstall-purge',
          sha256('uninstall-purge'),
        ),
      'OPERATION_BLOCKED',
    )
    const kept = h.service.deployments.uninstall(
      seeded.deviceId,
      false,
      'uninstall-keep',
      sha256('uninstall-keep'),
    )
    expect(kept.operation.kind).toBe('uninstall')
    expect(kept.operation.cleanupState).toBe('pending')
  })
})

describe('WP10 uninstall result-only and purge references', () => {
  const CLEAN: PurgeReferenceFacts = {
    managedSessions: 0,
    managedSockets: 0,
    managedProcesses: 0,
    unknownProcesses: 0,
  }

  it('refuses purge when references are unknown or active and allows a clean snapshot', () => {
    const unknown = harness({ releases: RELEASES, managedReferences: () => undefined })
    const seededUnknown = seedApprovedDevice(unknown, 'purge-unknown')
    expectDeviceError(
      () =>
        unknown.service.deployments.uninstall(
          seededUnknown.deviceId,
          true,
          'uninstall-unknown',
          sha256('uninstall-unknown'),
        ),
      'OPERATION_BUSY',
    )

    const active = harness({
      releases: RELEASES,
      managedReferences: () => ({ ...CLEAN, managedSessions: 1 }),
    })
    const seededActive = seedApprovedDevice(active, 'purge-active')
    expectDeviceError(
      () =>
        active.service.deployments.uninstall(
          seededActive.deviceId,
          true,
          'uninstall-active',
          sha256('uninstall-active'),
        ),
      'OPERATION_BLOCKED',
    )

    const clean = harness({ releases: RELEASES, managedReferences: () => CLEAN })
    const seededClean = seedApprovedDevice(clean, 'purge-clean')
    const accepted = clean.service.deployments.uninstall(
      seededClean.deviceId,
      true,
      'uninstall-clean',
      sha256('uninstall-clean'),
    )
    expect(accepted.operation.purge).toBe(true)
    expect(accepted.operation.kind).toBe('uninstall')
  })

  it('refuses to start when the certificate cannot cover the wrap-up window', () => {
    const h = harness({
      releases: RELEASES,
      certificateNotAfter: () => new Date(Date.now() + 5 * 60_000).toISOString(),
    })
    const seeded = seedApprovedDevice(h, 'uninstall-cert')
    expectDeviceError(
      () =>
        h.service.deployments.uninstall(
          seeded.deviceId,
          false,
          'uninstall-cert',
          sha256('uninstall-cert'),
        ),
      'OPERATION_BLOCKED',
    )
  })

  it('narrows to result-only at awaiting_final_receipt and confirms the authenticated result', async () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'uninstall-result')
    const accepted = h.service.deployments.uninstall(
      seeded.deviceId,
      false,
      'uninstall-result',
      sha256('uninstall-result'),
    )
    await h.service.deployments.execute(accepted.operation.id)
    expect(h.ota.commands[0]?.kind).toBe('uninstall')

    h.ota.emitEvent(seeded.deviceId, seeded.enrollmentId, {
      operationId: accepted.operation.id,
      requestHash: sha256('uninstall-result'),
      kind: 'uninstall',
      phase: 'awaiting_final_receipt',
      phaseSeq: 1,
      currentDigest: BASE,
      stateVersion: 0,
      identityGeneration: 1,
      detail: 'independent cleanup capsule owns the final receipt',
    })
    expect(h.service.deployments.get(accepted.operation.id)?.state).toBe('awaiting_final_receipt')
    const scoped = h.service.getAdmission(seeded.deviceId)
    expect(scoped?.resultOnly?.operationId).toBe(accepted.operation.id)
    expect(scoped?.businessClosedAt).toBeUndefined()
    expect(h.admission.restricted).toEqual([seeded.deviceId])

    h.ota.emitResult(seeded.deviceId, seeded.enrollmentId, {
      operationId: accepted.operation.id,
      requestHash: sha256('uninstall-result'),
      kind: 'uninstall',
      status: 'succeeded',
      phase: 'awaiting_final_receipt',
      phaseSeq: 2,
      currentDigest: BASE,
      stateVersion: 0,
      identityGeneration: 1,
      cleanupState: 'pending',
      completedAt: new Date().toISOString(),
    })
    const settled = h.service.deployments.get(accepted.operation.id)
    expect(settled?.state).toBe('succeeded')
    expect(settled?.cleanupState).toBe('confirmed')
    const closed = h.service.getAdmission(seeded.deviceId)
    expect(closed?.businessClosedAt).toBeDefined()
    expect(closed?.resultOnly?.operationId).toBe(accepted.operation.id)
    expect(h.admission.restricted).toEqual([seeded.deviceId, seeded.deviceId])

    const audit = rawRows(
      h.service.store.dbPath,
      "SELECT action, detail FROM audit_log WHERE action LIKE 'deployment.%' ORDER BY id",
    )
    expect(audit.map((row) => row.action)).toContain('deployment.result_only')
    const auditText = JSON.stringify(audit)
    expect(auditText).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|device\.key|certificate_pem/i)

    // Business/maintenance stay closed permanently after the receipt.
    expectDeviceError(
      () =>
        h.service.deployments.uninstall(
          seeded.deviceId,
          false,
          'uninstall-after-close',
          sha256('uninstall-after-close'),
        ),
      'OPERATION_BLOCKED',
    )

    // Same durable result is an idempotent confirmation, not a second change.
    h.ota.emitResult(seeded.deviceId, seeded.enrollmentId, {
      operationId: accepted.operation.id,
      requestHash: sha256('uninstall-result'),
      kind: 'uninstall',
      status: 'succeeded',
      phase: 'awaiting_final_receipt',
      phaseSeq: 2,
      currentDigest: BASE,
      stateVersion: 0,
      identityGeneration: 1,
      cleanupState: 'pending',
      completedAt: new Date().toISOString(),
    })
    expect(h.service.deployments.get(accepted.operation.id)?.state).toBe('succeeded')
  })

  it('keeps awaiting_final_receipt when no final receipt arrives', async () => {
    const h = harness({ releases: RELEASES })
    const seeded = seedApprovedDevice(h, 'uninstall-offline')
    const accepted = h.service.deployments.uninstall(
      seeded.deviceId,
      false,
      'uninstall-offline',
      sha256('uninstall-offline'),
    )
    await h.service.deployments.execute(accepted.operation.id)
    h.ota.epoch = undefined
    h.ota.emitEvent(seeded.deviceId, seeded.enrollmentId, {
      operationId: accepted.operation.id,
      requestHash: sha256('uninstall-offline'),
      kind: 'uninstall',
      phase: 'awaiting_final_receipt',
      phaseSeq: 1,
      currentDigest: BASE,
      stateVersion: 0,
      identityGeneration: 1,
    })
    // Offline never becomes success: the mutation slot stays held.
    expect(h.service.deployments.get(accepted.operation.id)?.state).toBe('awaiting_final_receipt')
    expectDeviceError(
      () =>
        h.service.deployments.uninstall(
          seeded.deviceId,
          false,
          'uninstall-second',
          sha256('uninstall-second'),
        ),
      'OPERATION_BUSY',
    )
  })
})
