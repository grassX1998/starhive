import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type {
  MaintenanceCommandPayload,
  MaintenanceEventPayload,
  MaintenanceReconcilePayload,
  MaintenanceResultPayload,
} from '@starhive/contracts'
import type { RepositoryHandle } from '../core/store/index.js'
import { useTempStores } from '../core/store/test-helpers.js'
import type { AdmissionProvider, DeviceEvent } from '../transport/index.js'
import { DeviceError } from './errors.js'
import type { OtaLifecycleMessage, OtaLifecyclePort, OtaReleaseCatalogPort } from './deployment.js'
import { DEVICES_REPOSITORY, DEVICES_STATEMENTS } from './repository.js'
import {
  DeviceService,
  type DeviceAdmissionSink,
  type DeviceLiveConnection,
  type DeviceTransport,
} from './service.js'

const { tempHome, openStore } = useTempStores()
const EPOCH = '00000000-0000-4000-8000-000000000002'
const BASE = '1'.repeat(64)
const NEXT = '2'.repeat(64)

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

class FakeTransport implements DeviceTransport {
  onDeviceSeen(_listener: (event: DeviceEvent) => void): () => void {
    return () => {}
  }
  getDevice(_deviceId: string): DeviceLiveConnection | undefined {
    return undefined
  }
}

class NoopAdmission implements DeviceAdmissionSink {
  setAdmissionProvider(_provider: AdmissionProvider | undefined): void {}
  notifyApproved(): boolean {
    return true
  }
  notifyRevoked(): boolean {
    return true
  }
}

class FakeOtaPort implements OtaLifecyclePort {
  readonly commands: MaintenanceCommandPayload[] = []
  readonly reconciles: MaintenanceReconcilePayload[] = []
  readonly #listeners = new Set<(message: OtaLifecycleMessage) => void>()
  epoch: string | undefined = EPOCH

  maintenanceEpoch(): string | undefined {
    return this.epoch
  }
  sendMaintenanceCommand(command: MaintenanceCommandPayload): boolean {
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
  ready(deviceId: string, enrollmentId: string): void {
    this.emit({ type: 'ready', deviceId, enrollmentId, maintenanceEpoch: EPOCH, approvalRevision: 2 })
  }
  event(deviceId: string, enrollmentId: string, payload: MaintenanceEventPayload): void {
    this.emit({ type: 'event', deviceId, enrollmentId, payload })
  }
  result(deviceId: string, enrollmentId: string, payload: MaintenanceResultPayload): void {
    this.emit({ type: 'result', deviceId, enrollmentId, payload })
  }
}

interface Harness {
  service: DeviceService
  ota: FakeOtaPort
  repo: RepositoryHandle<typeof DEVICES_STATEMENTS>
  broker: { active: boolean; digest: string }
}

function harness(): Harness {
  const store = openStore({ home: tempHome() })
  const ota = new FakeOtaPort()
  const broker = { active: false, digest: NEXT }
  const catalog: OtaReleaseCatalogPort = {
    byManifestId: (id) =>
      id === 'manifest-next'
        ? { releaseDigest: NEXT, compatibleUpTo: [BASE] }
        : undefined,
    byReleaseDigest: (digest) => ({ releaseDigest: digest, compatibleUpTo: [BASE] }),
  }
  const service = new DeviceService({
    store,
    transport: new FakeTransport(),
    admission: new NoopAdmission(),
    ota,
    releaseCatalog: catalog,
    brokerActive: (_deviceId, targetDigest) => broker.active && broker.digest === targetDigest,
    autoExecuteDeployments: false,
  })
  service.start()
  const repo = store.repo(DEVICES_REPOSITORY) as RepositoryHandle<typeof DEVICES_STATEMENTS>
  return { service, ota, repo, broker }
}

function seed(h: Harness): { deviceId: string; enrollmentId: string } {
  const deviceId = 'dev_recover'
  const enrollmentId = 'enr_recover'
  const at = new Date().toISOString()
  h.repo.run('insert_device', deviceId, deviceId, '{}', at, at)
  h.repo.run('set_device_state_version', 3, at, deviceId)
  h.repo.run(
    'insert_enrollment',
    enrollmentId,
    deviceId,
    2,
    'approved',
    'bootstrap',
    null,
    null,
    sha256('spki:recover'),
    '01ab',
    new Date(Date.now() + 86_400_000).toISOString(),
    null,
    '[]',
    at,
    at,
    at,
  )
  h.repo.run(
    'insert_operation',
    'op_base_recover',
    deviceId,
    enrollmentId,
    'install',
    'key-base-recover',
    sha256('key-base-recover'),
    'succeeded',
    'succeeded',
    BASE,
    null,
    null,
    null,
    0,
    '[]',
    at,
    at,
  )
  h.repo.run(
    'update_operation_ota',
    1,
    2,
    null,
    BASE,
    BASE,
    BASE,
    0,
    0,
    'unverified',
    new Date(Date.now() + 86_400_000).toISOString(),
    0,
    at,
    'op_base_recover',
  )
  return { deviceId, enrollmentId }
}

function acceptUpgrade(h: Harness): { operationId: string; deviceId: string; enrollmentId: string } {
  const seeded = seed(h)
  const accepted = h.service.deployments.upgrade(
    seeded.deviceId,
    'manifest-next',
    'upgrade-recover',
    sha256('upgrade-recover'),
  )
  return { operationId: accepted.operation.id, ...seeded }
}

const eventBase = {
  requestHash: sha256('upgrade-recover'),
  kind: 'upgrade' as const,
  currentDigest: BASE,
  stateVersion: 0,
  identityGeneration: 1,
}

describe('maintenance event projection', () => {
  it('projects phases monotonically, dedupes the same phase and rejects regressions', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    await h.service.deployments.execute(operation.operationId)
    expect(h.ota.commands).toHaveLength(1)

    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'probing',
      phaseSeq: 1,
    })
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('probing')
    expect(h.service.deployments.get(operation.operationId)?.phaseSeq).toBe(1)

    // Same behavior/sequence is a duplicate and must not advance anything.
    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'probing',
      phaseSeq: 1,
    })
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('probing')

    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'staging',
      phaseSeq: 2,
    })
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('staging')

    // A lower sequence is stale and ignored (never regresses).
    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'probing',
      phaseSeq: 1,
    })
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('staging')

    // Same sequence with a different phase is contradictory. The production
    // port's listener logs and drops it; call the projector directly to prove
    // the refusal is not silently accepted.
    expect(() =>
      h.service.deployments.handleOtaMessage({
        type: 'event',
        deviceId: operation.deviceId,
        enrollmentId: operation.enrollmentId,
        payload: {
          ...eventBase,
          operationId: operation.operationId,
          phase: 'verifying',
          phaseSeq: 2,
        },
      }),
    ).toThrow(DeviceError)
  })

  it('never derives succeeded from a supervisor event or result', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    await h.service.deployments.execute(operation.operationId)

    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'succeeded',
      phaseSeq: 1,
    })
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('awaiting_connection')

    h.ota.result(operation.deviceId, operation.enrollmentId, {
      operationId: operation.operationId,
      requestHash: sha256('upgrade-recover'),
      kind: 'upgrade',
      status: 'succeeded',
      phase: 'succeeded',
      phaseSeq: 2,
      currentDigest: NEXT,
      stateVersion: 1,
      identityGeneration: 1,
      cleanupState: 'unverified',
      completedAt: new Date().toISOString(),
    })
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('awaiting_connection')

    // Wrong digest active does not count.
    h.broker.active = true
    h.broker.digest = BASE
    expect(await h.service.deployments.settleAwaitingConnections()).toBe(0)
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('awaiting_connection')

    h.broker.digest = NEXT
    expect(await h.service.deployments.settleAwaitingConnections()).toBe(1)
    const completed = h.service.deployments.get(operation.operationId)
    expect(completed?.state).toBe('succeeded')
    expect(completed?.releaseDigest).toBe(NEXT)
    expect(completed?.previousReleaseDigest).toBe(BASE)

    // Success is pushed to the supervisor (not only projected locally): the
    // metadata-only reconcile carries the settled row and its target digest.
    const settledFrame = h.ota.reconciles.at(-1)
    expect(settledFrame?.operations).toEqual([
      expect.objectContaining({
        operationId: operation.operationId,
        requestHash: sha256('upgrade-recover'),
        kind: 'upgrade',
        state: 'succeeded',
        targetDigest: NEXT,
      }),
    ])
    expect(h.repo.get('get_operation', operation.operationId)?.device_finalized_at).toBeNull()

    // The supervisor finalizes locally and reports the terminal event; that is
    // the acknowledgement which removes the row from the resend set.
    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'succeeded',
      phaseSeq: 3,
    })
    expect(h.repo.get('get_operation', operation.operationId)?.device_finalized_at).not.toBeNull()
    const reconcilesBeforeReady = h.ota.reconciles.length
    h.ota.ready(operation.deviceId, operation.enrollmentId)
    expect(h.ota.reconciles).toHaveLength(reconcilesBeforeReady)
  })

  it('resends the settled row after a reconnect when the live frame could not be sent', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    await h.service.deployments.execute(operation.operationId)
    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'awaiting_connection',
      phaseSeq: 1,
    })

    // The supervisor drops off before control settles: no live frame exists.
    h.ota.epoch = undefined
    h.broker.active = true
    h.broker.digest = NEXT
    expect(await h.service.deployments.settleAwaitingConnections()).toBe(1)
    expect(h.ota.reconciles).toHaveLength(0)
    expect(h.repo.get('get_operation', operation.operationId)?.device_finalized_at).toBeNull()

    // Reconnect (ready carries the epoch): the startup/ready scan includes the
    // settled, unacknowledged row so the device can release its mutation lock.
    h.ota.epoch = EPOCH
    h.ota.ready(operation.deviceId, operation.enrollmentId)
    expect(h.ota.reconciles).toHaveLength(1)
    expect(h.ota.reconciles[0]?.operations).toEqual([
      expect.objectContaining({
        operationId: operation.operationId,
        kind: 'upgrade',
        state: 'succeeded',
        targetDigest: NEXT,
      }),
    ])

    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'succeeded',
      phaseSeq: 3,
    })
    expect(h.repo.get('get_operation', operation.operationId)?.device_finalized_at).not.toBeNull()
  })

  it('maps uncertain/failed/rollback outcomes and keeps recovery_required in the slot', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    await h.service.deployments.execute(operation.operationId)
    h.ota.result(operation.deviceId, operation.enrollmentId, {
      operationId: operation.operationId,
      requestHash: sha256('upgrade-recover'),
      kind: 'upgrade',
      status: 'uncertain',
      phase: 'installing',
      phaseSeq: 2,
      currentDigest: BASE,
      stateVersion: 0,
      identityGeneration: 1,
      cleanupState: 'unverified',
      completedAt: new Date().toISOString(),
    })
    const operationView = h.service.deployments.get(operation.operationId)
    expect(operationView?.state).toBe('recovery_required')
    expect(operationView?.error?.code).toBe('RECOVERY_REQUIRED')

    expect(() =>
      h.service.deployments.upgrade(
        operation.deviceId,
        'manifest-next',
        'upgrade-while-recovery',
        sha256('upgrade-while-recovery'),
      ),
    ).toThrow(DeviceError)
  })
})

describe('reconnect reconciliation', () => {
  it('sends metadata-only reconcile and never replays an operation already dispatched', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    await h.service.deployments.execute(operation.operationId)
    const commandsBefore = h.ota.commands.length

    h.ota.ready(operation.deviceId, operation.enrollmentId)
    expect(h.ota.reconciles).toHaveLength(1)
    const reconcile = h.ota.reconciles[0]
    expect(reconcile?.maintenanceEpoch).toBe(EPOCH)
    expect(reconcile?.operations).toHaveLength(1)
    expect(reconcile?.operations[0]).toMatchObject({
      operationId: operation.operationId,
      requestHash: sha256('upgrade-recover'),
      kind: 'upgrade',
      state: 'queued',
      phaseSeq: 0,
      currentDigest: BASE,
      targetDigest: NEXT,
      stateVersion: 3,
      identityGeneration: 1,
    })
    // Metadata only: no command fields and no secret-bearing keys.
    expect(JSON.stringify(reconcile)).not.toMatch(/password|credential|private|token|url/i)
    expect(h.ota.commands).toHaveLength(commandsBefore)
  })

  it('dispatches a never-sent queued operation after ready', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    h.ota.epoch = undefined
    await h.service.deployments.execute(operation.operationId)
    expect(h.ota.commands).toHaveLength(0)

    // The ready handshake carries the epoch; reconciliation precedes the command.
    h.ota.epoch = EPOCH
    h.ota.ready(operation.deviceId, operation.enrollmentId)
    expect(h.ota.commands).toHaveLength(1)
    expect(h.ota.commands[0]?.operationId).toBe(operation.operationId)
    expect(h.service.deployments.get(operation.operationId)?.maintenanceEpoch).toBe(EPOCH)
  })

  it('defers startup recovery without an admitted epoch', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    h.ota.epoch = undefined
    const report = await h.service.deployments.recoverPending()
    expect(report.examined).toBeGreaterThanOrEqual(1)
    expect(report.deferred).toBe(1)
    expect(report.reconciled).toBe(0)
    expect(h.ota.commands).toHaveLength(0)
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('queued')
  })

  it('startup recovery resends a settled row the device never acknowledged', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    await h.service.deployments.execute(operation.operationId)
    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'awaiting_connection',
      phaseSeq: 1,
    })
    h.ota.epoch = undefined
    h.broker.active = true
    h.broker.digest = NEXT
    expect(await h.service.deployments.settleAwaitingConnections()).toBe(1)
    expect(h.ota.reconciles).toHaveLength(0)

    // Control restart: the epoch is not admitted yet, then the ready handshake
    // makes the settled-but-unacknowledged row part of the reconcile scan.
    expect((await h.service.deployments.recoverPending()).deferred).toBe(1)
    h.ota.epoch = EPOCH
    const report = await h.service.deployments.recoverPending()
    expect(report.reconciled).toBe(1)
    expect(h.ota.reconciles.at(-1)?.operations).toEqual([
      expect.objectContaining({
        operationId: operation.operationId,
        kind: 'upgrade',
        state: 'succeeded',
        targetDigest: NEXT,
      }),
    ])
  })
})

describe('cancel semantics', () => {
  it('ends a not-yet-activated operation without deleting the record', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    const cancelled = h.service.deployments.cancel(
      operation.operationId,
      'cancel-1',
      sha256('cancel-1'),
    )
    expect(cancelled.state).toBe('failed')
    expect(cancelled.error?.code).toBe('OPERATION_CANCELLED')
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('failed')
  })

  it('refuses cancellation after activation/install has begun', async () => {
    const h = harness()
    const operation = acceptUpgrade(h)
    await h.service.deployments.execute(operation.operationId)
    h.ota.event(operation.deviceId, operation.enrollmentId, {
      ...eventBase,
      operationId: operation.operationId,
      phase: 'activating',
      phaseSeq: 1,
    })
    expect(() =>
      h.service.deployments.cancel(operation.operationId, 'cancel-2', sha256('cancel-2')),
    ).toThrow(DeviceError)
    expect(h.service.deployments.get(operation.operationId)?.state).toBe('activating')
  })
})
