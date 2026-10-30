import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type {
  AdmissionProvider,
  DeviceEvent,
} from '../transport/index.js'
import { LocalLoopbackSshBootstrap } from '../transport/index.js'
import { rawRows, useTempStores } from '../core/store/test-helpers.js'
import { DeviceError } from './errors.js'
import {
  DeviceService,
  type DeviceAdmissionSink,
  type DeviceLiveConnection,
  type DeviceTransport,
  type EnrollResult,
} from './service.js'

const { tempHome, openStore } = useTempStores()

const SSH_TARGETS = [{ ref: 'local', name: 'Local fixture', host: '127.0.0.1', user: 'me', port: 22 }]

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

class FakeTransport implements DeviceTransport {
  readonly connections = new Map<string, DeviceLiveConnection>()

  onDeviceSeen(_listener: (event: DeviceEvent) => void): () => void {
    return () => {}
  }

  getDevice(deviceId: string): DeviceLiveConnection | undefined {
    return this.connections.get(deviceId)
  }

  connect(deviceId: string, lastSeenAt: string): void {
    this.connections.set(deviceId, { lastSeenAt })
  }
}

class FakeAdmission implements DeviceAdmissionSink {
  provider: AdmissionProvider | undefined
  readonly approved: string[] = []
  readonly revoked: { deviceId: string; reason?: string }[] = []
  readonly phases = new Map<string, string>()

  setAdmissionProvider(provider: AdmissionProvider | undefined): void {
    this.provider = provider
  }

  notifyApproved(deviceId: string): boolean {
    this.approved.push(deviceId)
    return true
  }

  notifyRevoked(deviceId: string, reasonCode?: string): boolean {
    this.revoked.push({ deviceId, ...(reasonCode === undefined ? {} : { reason: reasonCode }) })
    return true
  }

  getConnectionPhase(deviceId: string): string {
    return this.phases.get(deviceId) ?? 'disconnected'
  }
}

function makeHarness(options: { ssh?: boolean } = {}): {
  service: DeviceService
  store: ReturnType<typeof openStore>
  transport: FakeTransport
  admission: FakeAdmission
  home: string
} {
  const home = tempHome()
  const store = openStore({ home })
  const transport = new FakeTransport()
  const admission = new FakeAdmission()
  const service = new DeviceService({
    store,
    transport,
    admission,
    sshTargets: SSH_TARGETS,
    ...(options.ssh === false
      ? {}
      : { sshBootstrap: new LocalLoopbackSshBootstrap({ root: join(home, 'bootstrap') }) }),
  })
  service.start()
  return { service, store, transport, admission, home }
}

async function enroll(
  service: DeviceService,
  suffix: string,
): Promise<EnrollResult & { operationId: string }> {
  const result = service.enroll({
    requestKey: `enroll-${suffix}`,
    requestHash: sha256(`enroll-${suffix}`),
    sshTargetRef: 'local',
    name: `node-${suffix}`,
    toolchainManifestId: 'manifest-1',
  })
  return result
}

async function enrollSettled(service: DeviceService, suffix: string): Promise<EnrollResult> {
  const result = await enroll(service, suffix)
  await service.deployments.waitFor(result.operationId, 2_000)
  return result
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

describe('device enrollment and deployment', () => {
  it('enrolls pending and records an install operation without granting approval', async () => {
    const { service } = makeHarness()
    const result = await enroll(service, 'a')
    expect(result.deviceId).toMatch(/^dev_/)
    expect(result.enrollmentId).toMatch(/^enr_/)
    expect(result.operationId).toMatch(/^op_/)

    const operation = await service.deployments.waitFor(result.operationId, 2_000)
    expect(['awaiting_connection', 'succeeded']).toContain(operation.state)
    expect(operation.kind).toBe('install')

    const pending = service.getV2(result.deviceId)
    expect(pending?.approval).toMatchObject({ state: 'pending', revision: 1 })
    expect(pending?.identity.spkiSha256).toMatch(/^[0-9a-f]{64}$/)
    // Deployment finished but approval and active connection are separate facts.
    expect(pending?.dispatchable).toBe(false)
    expect(service.getAdmission(result.deviceId)).toMatchObject({
      approvalState: 'pending',
      approvalRevision: 1,
    })

    const audits = rawRows(
      service.store.dbPath,
      "SELECT action FROM audit_log WHERE action LIKE 'device.%' OR action LIKE 'deployment.%' ORDER BY id",
    ).map((row) => String(row.action))
    expect(audits).toContain('device.enroll')
    expect(audits).toContain('deployment.accept')
    expect(audits).toContain('deployment.succeeded')
  })

  it('is idempotent per requestKey and conflicts on a different hash', async () => {
    const { service } = makeHarness()
    const first = await enroll(service, 'idem')
    const again = service.enroll({
      requestKey: 'enroll-idem',
      requestHash: sha256('enroll-idem'),
      sshTargetRef: 'local',
      name: 'node-idem',
      toolchainManifestId: 'manifest-1',
    })
    expect(again).toEqual(first)

    expectDeviceError(
      () =>
        service.enroll({
          requestKey: 'enroll-idem',
          requestHash: sha256('different'),
          sshTargetRef: 'local',
          name: 'node-idem',
          toolchainManifestId: 'manifest-1',
        }),
      'OPERATION_CONFLICT',
    )
    await service.deployments.waitFor(first.operationId, 2_000)
  })

  it('rejects an SSH target outside the allowlist', () => {
    const { service } = makeHarness()
    expectDeviceError(
      () =>
        service.enroll({
          requestKey: 'enroll-bad-target',
          requestHash: sha256('enroll-bad-target'),
          sshTargetRef: 'glu',
          name: 'node-bad',
          toolchainManifestId: 'manifest-1',
        }),
      'TOOLCHAIN_UNAVAILABLE',
    )
  })

  it('fails closed when no SSH adapter is configured', async () => {
    const { service, admission } = makeHarness({ ssh: false })
    const result = await enrollSettled(service, 'no-ssh')
    const operation = service.deployments.get(result.operationId)
    expect(operation?.state).toBe('failed')
    expect(operation?.error?.code).toBe('TOOLCHAIN_UNAVAILABLE')

    expectDeviceError(
      () =>
        service.approve({
          requestKey: 'approve-no-ssh',
          deviceId: result.deviceId,
          expectedRevision: 1,
          expectedFingerprint: 'a'.repeat(64),
        }),
      'IDENTITY_MISMATCH',
    )
    expect(admission.approved).toEqual([])
  })
})

describe('approval state machine', () => {
  it('requires the exact revision and fingerprint before approval', async () => {
    const { service, admission } = makeHarness()
    const result = await enrollSettled(service, 'approve')
    const device = service.getV2(result.deviceId)
    const fingerprint = device?.identity.spkiSha256 ?? ''
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/)

    expectDeviceError(
      () =>
        service.approve({
          requestKey: 'approve-wrong-revision',
          deviceId: result.deviceId,
          expectedRevision: 2,
          expectedFingerprint: fingerprint,
        }),
      'REVISION_CONFLICT',
    )
    expectDeviceError(
      () =>
        service.approve({
          requestKey: 'approve-wrong-fingerprint',
          deviceId: result.deviceId,
          expectedRevision: 1,
          expectedFingerprint: 'b'.repeat(64),
        }),
      'IDENTITY_MISMATCH',
    )

    const approved = service.approve({
      requestKey: 'approve-ok',
      deviceId: result.deviceId,
      expectedRevision: 1,
      expectedFingerprint: fingerprint,
    })
    expect(approved.approval).toMatchObject({ state: 'approved', revision: 2 })
    expect(admission.approved).toEqual([result.deviceId])
    expect(service.getAdmission(result.deviceId)).toMatchObject({
      approvalState: 'approved',
      approvalRevision: 2,
    })

    expectDeviceError(
      () =>
        service.approve({
          requestKey: 'approve-again',
          deviceId: result.deviceId,
          expectedRevision: 2,
          expectedFingerprint: fingerprint,
        }),
      'INVALID_APPROVAL_TRANSITION',
    )
  })

  it('rejects pending enrollment and never revives it', async () => {
    const { service, admission } = makeHarness()
    const result = await enrollSettled(service, 'reject')
    const fingerprint = service.getV2(result.deviceId)?.identity.spkiSha256 ?? ''

    const rejected = service.reject({
      requestKey: 'reject-ok',
      deviceId: result.deviceId,
      expectedRevision: 1,
      reason: 'not my machine',
    })
    expect(rejected.approval).toMatchObject({ state: 'rejected', revision: 2 })
    expect(admission.revoked).toEqual([{ deviceId: result.deviceId, reason: 'rejected' }])

    expectDeviceError(
      () =>
        service.approve({
          requestKey: 'approve-after-reject',
          deviceId: result.deviceId,
          expectedRevision: 2,
          expectedFingerprint: fingerprint,
        }),
      'INVALID_APPROVAL_TRANSITION',
    )

    // Re-registration is a new device/enrollment, never a revival of this one.
    const replacement = await enrollSettled(service, 'reject-again')
    expect(replacement.deviceId).not.toBe(result.deviceId)
    expect(service.getV2(replacement.deviceId)?.approval).toMatchObject({
      state: 'pending',
      revision: 1,
    })
  })

  it('revokes approved devices and clears volatile metrics', async () => {
    const { service, admission } = makeHarness()
    const result = await enrollSettled(service, 'revoke')
    const fingerprint = service.getV2(result.deviceId)?.identity.spkiSha256 ?? ''
    service.ingestMetrics(
      {
        deviceId: result.deviceId,
        bootId: '00000000-0000-4000-8000-000000000001',
        seq: 1,
        sampledAt: new Date().toISOString(),
        intervalMs: 5_000,
        cpu: { status: 'warming', logicalCpus: 2, usedPercent: null },
        memory: {
          status: 'ok',
          totalBytes: '1',
          usedBytes: '1',
          usedPercent: 100,
          semantics: 'total-minus-free-including-cache',
        },
        disk: {
          status: 'ok',
          path: '/home/tester',
          totalBytes: '1',
          usedBytes: '1',
          availableBytes: '0',
          usedPercent: 100,
        },
      },
      Date.now(),
    )
    expect(service.metrics.stats().samples).toBe(1)

    service.approve({
      requestKey: 'approve-for-revoke',
      deviceId: result.deviceId,
      expectedRevision: 1,
      expectedFingerprint: fingerprint,
    })
    const revoked = service.revoke({
      requestKey: 'revoke-ok',
      deviceId: result.deviceId,
      expectedRevision: 2,
      reason: 'lost hardware',
    })
    expect(revoked.approval).toMatchObject({ state: 'revoked', revision: 3 })
    expect(admission.revoked).toEqual([{ deviceId: result.deviceId, reason: 'revoked' }])
    expect(service.metrics.stats().samples).toBe(0)

    expectDeviceError(
      () =>
        service.revoke({
          requestKey: 'revoke-again',
          deviceId: result.deviceId,
          expectedRevision: 3,
          reason: 'twice',
        }),
      'INVALID_APPROVAL_TRANSITION',
    )
  })

  it('cannot revoke a pending enrollment', async () => {
    const { service } = makeHarness()
    const result = await enrollSettled(service, 'revoke-pending')
    expectDeviceError(
      () =>
        service.revoke({
          requestKey: 'revoke-pending',
          deviceId: result.deviceId,
          expectedRevision: 1,
          reason: 'nope',
        }),
      'INVALID_APPROVAL_TRANSITION',
    )
  })

  it('keeps dispatchable false until approved AND active AND fresh', async () => {
    const { service, transport, admission } = makeHarness()
    const result = await enrollSettled(service, 'dispatch')
    const fingerprint = service.getV2(result.deviceId)?.identity.spkiSha256 ?? ''

    admission.phases.set(result.deviceId, 'active')
    transport.connect(result.deviceId, new Date().toISOString())
    expect(service.getV2(result.deviceId)?.dispatchable).toBe(false)

    service.approve({
      requestKey: 'approve-dispatch',
      deviceId: result.deviceId,
      expectedRevision: 1,
      expectedFingerprint: fingerprint,
    })
    const active = service.getV2(result.deviceId)
    expect(active?.approval.state).toBe('approved')
    expect(active?.connection.phase).toBe('active')
    expect(active?.online).toBe(true)
    expect(active?.dispatchable).toBe(true)

    /// Approved but only admitted/ready is not dispatchable (approval ≠ ready).
    admission.phases.set(result.deviceId, 'admitted')
    const ready = service.getV2(result.deviceId)
    expect(ready?.connection.phase).toBe('ready')
    expect(ready?.dispatchable).toBe(false)
  })

  it('fails closed when the admission provider is revoked on stop', async () => {
    const harness = makeHarness()
    const { service, admission } = harness
    await enrollSettled(service, 'stop')
    expect(admission.provider).toBeDefined()
    service.stop()
    expect(admission.provider).toBeUndefined()
  })

  it('rejects a stale approve after revocation and fails the provider closed', async () => {
    const { service, admission, store } = makeHarness()
    const result = await enrollSettled(service, 'race')
    const fingerprint = service.getV2(result.deviceId)?.identity.spkiSha256 ?? ''
    service.approve({
      requestKey: 'race-approve',
      deviceId: result.deviceId,
      expectedRevision: 1,
      expectedFingerprint: fingerprint,
    })
    service.revoke({
      requestKey: 'race-revoke',
      deviceId: result.deviceId,
      expectedRevision: 2,
      reason: 'race',
    })
    expect(admission.approved).toEqual([result.deviceId])
    expect(admission.revoked).toEqual([{ deviceId: result.deviceId, reason: 'revoked' }])

    // A decision prepared against the old revision cannot resurrect the device.
    expectDeviceError(
      () =>
        service.approve({
          requestKey: 'race-stale-approve',
          deviceId: result.deviceId,
          expectedRevision: 2,
          expectedFingerprint: fingerprint,
        }),
      'REVISION_CONFLICT',
    )
    expect(admission.approved).toEqual([result.deviceId])

    // A broken store makes the admission provider fail closed (undefined).
    store.close()
    expect(service.getAdmission(result.deviceId)).toBeUndefined()
  })
})

describe('registered workspaces', () => {
  it('upserts one row per canonical path and lists newest first', async () => {
    const { service } = makeHarness()
    const result = await enrollSettled(service, 'workspace')
    const first = service.recordWorkspace({
      deviceId: result.deviceId,
      canonicalPath: '/srv/repo/a',
      displayPath: '~/repo/a',
      rootId: 'root-0',
      fsIdentity: { dev: '1', ino: '2' },
    })
    expect(first).toMatchObject({
      canonicalPath: '/srv/repo/a',
      displayPath: '~/repo/a',
      rootId: 'root-0',
      fsIdentity: { dev: '1', ino: '2' },
    })

    const updated = service.recordWorkspace({
      deviceId: result.deviceId,
      canonicalPath: '/srv/repo/a',
      displayPath: '~/repo/a-renamed',
      rootId: 'root-0',
      fsIdentity: { dev: '1', ino: '2' },
    })
    expect(updated.id).toBe(first.id)
    expect(service.listWorkspaces(result.deviceId)).toHaveLength(1)
    expect(service.listWorkspaces(result.deviceId)[0]?.displayPath).toBe('~/repo/a-renamed')

    const roots = service.getWorkspaceRoots(result.deviceId)
    expect(roots.roots).toHaveLength(1)
    expect(roots.home).toMatch(/home$/)
  })
})
