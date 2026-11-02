/**
 * GW-P2 §1 integration: the clock guard closes the authorization scope
 * (approve, maintenance accept, undelivered dispatch) while leaving queries,
 * reject/revoke and already-started work reachable.
 *
 * @module @starhive/control/devices/clock-guard-integration.test
 */
import { describe, expect, it } from 'vitest'
import type { MaintenanceCommandPayload } from '@starhive/contracts'
import {
  ClockUnsafeError,
  type ClockGuardPort,
} from '../core/store/index.js'
import { rawRows, useTempStores } from '../core/store/test-helpers.js'
import type { DeviceEvent } from '../transport/index.js'
import { DeviceError } from './errors.js'
import type { OtaLifecyclePort } from './deployment.js'
import { seedEnrollment, settleProvisioning } from './test-provisioning.js'
import {
  DeviceService,
  type DeviceLiveConnection,
  type DeviceTransport,
} from './service.js'

const { tempHome, openStore } = useTempStores()
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z')

class FakeTransport implements DeviceTransport {
  onDeviceSeen(_listener: (event: DeviceEvent) => void): () => void {
    return () => {}
  }

  getDevice(_deviceId: string): DeviceLiveConnection | undefined {
    return undefined
  }
}

function passGuard(now = BASE_MS): ClockGuardPort {
  return {
    assertSafe: () => now,
    assertStillSafe: () => now,
    settle: () => {},
    now: () => now,
    monotonicMs: () => 0,
  }
}

function pausedGuard(reason: 'CLOCK_ROLLBACK' | 'STATE_UNREADABLE' = 'CLOCK_ROLLBACK'): ClockGuardPort {
  const fail = (): never => {
    throw new ClockUnsafeError(
      reason,
      'control clock is unsafe; new authorization is refused',
    )
  }
  return {
    assertSafe: fail,
    assertStillSafe: fail,
    settle: () => {},
    now: () => BASE_MS,
    monotonicMs: () => 0,
  }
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

function approvedDevice(
  store: ReturnType<typeof openStore>,
  guard: ClockGuardPort = passGuard(),
): DeviceService {
  const service = new DeviceService({
    store,
    transport: new FakeTransport(),
    clock: guard,
    autoExecuteDeployments: false,
    now: () => BASE_MS,
  })
  service.start()
  const seeded = seedEnrollment(service, { name: 'clock-node' })
  const settled = settleProvisioning(service, seeded.operationId)
  service.approve({
    requestKey: 'approve-clock',
    deviceId: seeded.deviceId,
    expectedRevision: 1,
    expectedFingerprint: settled.spkiSha256,
  })
  return service
}

describe('clock guard at the authorization boundary', () => {
  it('refuses approve without advancing the revision, but still permits reject', () => {
    const store = openStore({ home: tempHome() })
    const service = new DeviceService({
      store,
      transport: new FakeTransport(),
      clock: pausedGuard(),
      now: () => BASE_MS,
    })
    const seeded = seedEnrollment(service, { name: 'paused-node' })
    const settled = settleProvisioning(service, seeded.operationId)
    const before = service.getV2(seeded.deviceId)

    expectDeviceError(
      () =>
        service.approve({
          requestKey: 'approve-paused',
          deviceId: seeded.deviceId,
          expectedRevision: 1,
          expectedFingerprint: settled.spkiSha256,
        }),
      'CLOCK_UNSAFE',
    )
    const after = service.getV2(seeded.deviceId)
    expect(after?.approval).toEqual(before?.approval)
    expect(after?.approval).toMatchObject({ state: 'pending', revision: 1 })
    expect(
      rawRows(
        store.dbPath,
        "SELECT id FROM audit_log WHERE action = 'device.approve'",
      ),
    ).toHaveLength(0)

    // reject is outside the pause scope.
    const rejected = service.reject({
      requestKey: 'reject-paused',
      deviceId: seeded.deviceId,
      expectedRevision: 1,
      reason: 'operator',
    })
    expect(rejected.approval).toMatchObject({ state: 'rejected', revision: 2 })
  })

  it('refuses new maintenance acceptance with no operation side effects', () => {
    const store = openStore({ home: tempHome() })
    let paused = false
    const guard: ClockGuardPort = {
      assertSafe: () => {
        if (paused) {
          throw new ClockUnsafeError(
            'STATE_UNREADABLE',
            'control clock is unsafe; new authorization is refused',
          )
        }
        return BASE_MS
      },
      assertStillSafe: () => {
        if (paused) {
          throw new ClockUnsafeError(
            'STATE_UNREADABLE',
            'control clock is unsafe; new authorization is refused',
          )
        }
        return BASE_MS
      },
      settle: () => {},
      now: () => BASE_MS,
      monotonicMs: () => 0,
    }
    const service = approvedDevice(store, guard)
    const deviceId = service.listV2()[0]?.id
    if (deviceId === undefined) throw new Error('approved device missing')

    paused = true
    const before = rawRows(store.dbPath, 'SELECT COUNT(*) AS n FROM deployment_operations')[0]?.n
    expectDeviceError(
      () =>
        service.deployments.accept({
          deviceId,
          kind: 'upgrade',
          requestKey: 'paused-upgrade',
          requestHash: 'hash-paused',
          releaseDigest: 'a'.repeat(64),
        }),
      'CLOCK_UNSAFE',
    )
    const after = rawRows(store.dbPath, 'SELECT COUNT(*) AS n FROM deployment_operations')[0]?.n
    expect(after).toBe(before)
    expect(service.deployments.latestForDevice(deviceId)?.state).toBe('succeeded')

    // Queries remain available while paused.
    expect(service.getV2(deviceId)?.approval.state).toBe('approved')
  })

  it('does not rewrite a persisted UTC deadline', () => {
    const store = openStore({ home: tempHome() })
    const service = approvedDevice(store)
    const deviceId = service.listV2()[0]?.id
    if (deviceId === undefined) throw new Error('approved device missing')
    const deadline = '2026-01-02T03:04:05.000Z'
    const accepted = service.deployments.accept({
      deviceId,
      kind: 'upgrade',
      requestKey: 'fixed-deadline',
      requestHash: 'hash-fixed',
      releaseDigest: 'b'.repeat(64),
      deadline,
    })
    expect(accepted.operation.deadline).toBe(deadline)
    expect(service.deployments.get(accepted.operation.id)?.deadline).toBe(deadline)
  })

  it('does not deliver an expired queued command after recovery', async () => {
    const store = openStore({ home: tempHome() })
    const sent: MaintenanceCommandPayload[] = []
    const ota: OtaLifecyclePort = {
      maintenanceEpoch: () => 'epoch-clock',
      sendMaintenanceCommand: (command) => {
        sent.push(command)
        return true
      },
      observeEvents: () => () => {},
      reconcile: () => true,
    }
    const service = new DeviceService({
      store,
      transport: new FakeTransport(),
      clock: passGuard(),
      ota,
      autoExecuteDeployments: false,
      now: () => BASE_MS,
    })
    const seeded = seedEnrollment(service, { name: 'expired-node' })
    const settled = settleProvisioning(service, seeded.operationId)
    service.approve({
      requestKey: 'approve-expired',
      deviceId: seeded.deviceId,
      expectedRevision: 1,
      expectedFingerprint: settled.spkiSha256,
    })
    const accepted = service.deployments.accept({
      deviceId: seeded.deviceId,
      kind: 'upgrade',
      requestKey: 'expired-op',
      requestHash: 'expired-hash',
      releaseDigest: 'd'.repeat(64),
      deadline: new Date(BASE_MS - 1_000).toISOString(),
    })
    await service.deployments.execute(accepted.operation.id)
    expect(sent).toHaveLength(0)
    expect(service.deployments.get(accepted.operation.id)?.state).toBe('queued')
    service.stop()
  })

  it('waits on monotonic elapsed time even when the wall clock jumps forward', async () => {
    const store = openStore({ home: tempHome() })
    let wall = BASE_MS
    const service = new DeviceService({
      store,
      transport: new FakeTransport(),
      clock: passGuard(),
      autoExecuteDeployments: false,
      now: () => wall,
    })
    const seeded = seedEnrollment(service, { name: 'wait-node' })
    const settled = settleProvisioning(service, seeded.operationId)
    service.approve({
      requestKey: 'approve-wait',
      deviceId: seeded.deviceId,
      expectedRevision: 1,
      expectedFingerprint: settled.spkiSha256,
    })
    const operation = service.deployments.accept({
      deviceId: seeded.deviceId,
      kind: 'upgrade',
      requestKey: 'wait-op',
      requestHash: 'wait-hash',
      releaseDigest: 'c'.repeat(64),
    })
    wall = BASE_MS + 86_400_000
    const started = performance.now()
    const view = await service.deployments.waitFor(operation.operation.id, 40)
    const elapsed = performance.now() - started
    expect(view.state).toBe('queued')
    expect(elapsed).toBeGreaterThanOrEqual(25)
    service.stop()
  })
})
