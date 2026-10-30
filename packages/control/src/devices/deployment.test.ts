import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DeploymentState, DeploymentStep } from '@starhive/contracts'
import type {
  AdmissionProvider,
  DeviceEvent,
  SshBootstrapHooks,
  SshBootstrapPort,
  SshBootstrapRequest,
  SshBootstrapResult,
} from '../transport/index.js'
import { LocalLoopbackSshBootstrap } from '../transport/index.js'
import { useTempStores } from '../core/store/test-helpers.js'
import { DeviceError } from './errors.js'
import {
  DeviceService,
  type DeviceAdmissionSink,
  type DeviceLiveConnection,
  type DeviceTransport,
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
}

class NoopAdmission implements DeviceAdmissionSink {
  setAdmissionProvider(_provider: AdmissionProvider | undefined): void {}
  notifyApproved(_deviceId: string): boolean {
    return true
  }
  notifyRevoked(_deviceId: string, _reasonCode?: string): boolean {
    return true
  }
}

function stepsFor(phases: readonly DeploymentState[]): DeploymentStep[] {
  const now = new Date().toISOString()
  return phases.map((phase) => ({ name: phase, state: 'succeeded', startedAt: now, finishedAt: now }))
}

/** Programmable adapter: tests swap `result` between attempts. */
class ScriptedBootstrap implements SshBootstrapPort {
  calls = 0
  result: (request: SshBootstrapRequest, hooks: SshBootstrapHooks) => Promise<SshBootstrapResult>

  constructor(
    result: (request: SshBootstrapRequest, hooks: SshBootstrapHooks) => Promise<SshBootstrapResult>,
  ) {
    this.result = result
  }

  async run(request: SshBootstrapRequest, hooks: SshBootstrapHooks): Promise<SshBootstrapResult> {
    this.calls += 1
    return this.result(request, hooks)
  }
}

function successfulBootstrap(): ScriptedBootstrap {
  const phases: DeploymentState[] = ['probing', 'staging', 'verifying', 'installing', 'activating']
  return new ScriptedBootstrap(async (request, hooks) => {
    for (const phase of phases) hooks.phase(phase)
    const digest = sha256(`release:${request.requestKey}`)
    return {
      state: 'awaiting_connection',
      releaseDigest: digest,
      rebootPersistent: true,
      spkiSha256: sha256(`spki:${request.requestKey}`),
      serial: '01ab',
      notAfter: new Date(Date.now() + 86_400_000).toISOString(),
      remoteHome: '/tmp/remote-home',
      allowedRoots: ['/tmp/remote-home'],
      steps: stepsFor(phases),
    }
  })
}

function failingBootstrap(): ScriptedBootstrap {
  return new ScriptedBootstrap(async (_request, hooks) => {
    hooks.phase('probing')
    return {
      state: 'failed',
      steps: [{ name: 'probing', state: 'failed', code: 'SSH_UNREACHABLE' }],
      error: { code: 'SSH_UNREACHABLE', message: 'host did not answer', retryable: true },
    }
  })
}

function makeHarness(options: {
  ssh?: SshBootstrapPort
  autoExecute?: boolean
  managedSessions?: (deviceId: string) => number
  connectionAppears?: boolean
}): DeviceService {
  const home = tempHome()
  const store = openStore({ home })
  const service = new DeviceService({
    store,
    transport: new FakeTransport(),
    admission: new NoopAdmission(),
    sshTargets: SSH_TARGETS,
    sshBootstrap:
      options.ssh ??
      new LocalLoopbackSshBootstrap({
        root: join(home, 'bootstrap'),
        connectionAppears: options.connectionAppears === true,
      }),
    autoExecuteDeployments: options.autoExecute ?? false,
    ...(options.managedSessions === undefined
      ? {}
      : { managedSessionCount: options.managedSessions }),
  })
  service.start()
  return service
}

function enroll(
  service: DeviceService,
  suffix: string,
): { deviceId: string; enrollmentId: string; operationId: string } {
  return service.enroll({
    requestKey: `enroll-${suffix}`,
    requestHash: sha256(`enroll-${suffix}`),
    sshTargetRef: 'local',
    name: `node-${suffix}`,
    toolchainManifestId: 'manifest-1',
  })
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

describe('deployment operation acceptance', () => {
  it('is idempotent per key, conflicts on hash mismatch and rejects concurrency', async () => {
    const service = makeHarness({ connectionAppears: true })
    const enrolled = enroll(service, 'accept')

    const replay = service.deployments.accept({
      deviceId: enrolled.deviceId,
      kind: 'install',
      requestKey: 'enroll-accept',
      requestHash: sha256('enroll-accept'),
      sshTargetRef: 'local',
      toolchainManifestId: 'manifest-1',
    })
    expect(replay.created).toBe(false)
    expect(replay.operation.id).toBe(enrolled.operationId)

    expectDeviceError(
      () =>
        service.deployments.accept({
          deviceId: enrolled.deviceId,
          kind: 'install',
          requestKey: 'enroll-accept',
          requestHash: sha256('other'),
        }),
      'OPERATION_CONFLICT',
    )
    expectDeviceError(
      () =>
        service.deployments.accept({
          deviceId: enrolled.deviceId,
          kind: 'upgrade',
          requestKey: 'upgrade-busy',
          requestHash: sha256('upgrade-busy'),
          toolchainManifestId: 'manifest-2',
        }),
      'OPERATION_BUSY',
    )

    await service.deployments.execute(enrolled.operationId)
    expect(service.deployments.get(enrolled.operationId)?.state).toBe('succeeded')

    const upgrade = service.deployments.accept({
      deviceId: enrolled.deviceId,
      kind: 'upgrade',
      requestKey: 'upgrade-ok',
      requestHash: sha256('upgrade-ok'),
      toolchainManifestId: 'manifest-2',
    })
    expect(upgrade.created).toBe(true)
    await service.deployments.execute(upgrade.operation.id)
    expect(service.deployments.get(upgrade.operation.id)?.state).toBe('succeeded')
  })

  it('records a failed operation and retries it as a new attempt', async () => {
    const port = failingBootstrap()
    const service = makeHarness({ ssh: port })
    const enrolled = enroll(service, 'retry')
    await service.deployments.execute(enrolled.operationId)
    const failed = service.deployments.get(enrolled.operationId)
    expect(failed?.state).toBe('failed')
    expect(failed?.error?.code).toBe('SSH_UNREACHABLE')

    port.result = successfulBootstrap().result
    const retry = service.deployments.retry(
      enrolled.operationId,
      'retry-1',
      sha256('retry-1'),
    )
    expect(retry.operation.id).not.toBe(enrolled.operationId)
    expect(retry.operation.requestKey).toBe('retry-1')
    await service.deployments.execute(retry.operation.id)
    expect(service.deployments.get(retry.operation.id)?.state).toBe('awaiting_connection')
    expect(service.deployments.get(retry.operation.id)?.rebootPersistent).toBe(true)
    expect(service.getV2(enrolled.deviceId)?.deployment.rebootPersistent).toBe(true)

    // Only settled failures are retryable.
    expectDeviceError(
      () => service.deployments.retry(retry.operation.id, 'retry-2', sha256('retry-2')),
      'INVALID_DEPLOYMENT_TRANSITION',
    )
  })

  it('rejects an illegal phase transition without corrupting the record', async () => {
    const illegal = new ScriptedBootstrap(async (_request, hooks) => {
      hooks.phase('installing')
      return { state: 'succeeded', steps: [] }
    })
    const service = makeHarness({ ssh: illegal })
    const enrolled = enroll(service, 'illegal')
    await service.deployments.execute(enrolled.operationId)
    const operation = service.deployments.get(enrolled.operationId)
    expect(operation?.state).toBe('failed')
    expect(operation?.error?.code).toBe('BOOTSTRAP_FAILED')
    expect(operation?.phase).toBe('failed')
  })
})

describe('rollback / uninstall / rotation', () => {
  it('requires a different recorded release for rollback', async () => {
    const service = makeHarness({ connectionAppears: true })
    const enrolled = enroll(service, 'rollback')
    await service.deployments.execute(enrolled.operationId)
    const current = service.deployments.get(enrolled.operationId)?.releaseDigest ?? ''

    expectDeviceError(
      () =>
        service.deployments.rollback(
          enrolled.deviceId,
          current,
          'rollback-same',
          sha256('rollback-same'),
        ),
      'TOOLCHAIN_UNAVAILABLE',
    )

    const target = sha256('previous-release')
    const rollback = service.deployments.rollback(
      enrolled.deviceId,
      target,
      'rollback-ok',
      sha256('rollback-ok'),
    )
    expect(rollback.operation.kind).toBe('rollback')
    expect(rollback.operation.releaseDigest).toBe(target)
    expect(rollback.operation.previousReleaseDigest).toBe(current)
  })

  it('blocks purge while managed sessions are running', async () => {
    const service = makeHarness({ managedSessions: () => 2, connectionAppears: true })
    const enrolled = enroll(service, 'purge')
    await service.deployments.execute(enrolled.operationId)
    expectDeviceError(
      () =>
        service.deployments.uninstall(
          enrolled.deviceId,
          true,
          'uninstall-purge',
          sha256('uninstall-purge'),
        ),
      'OPERATION_BLOCKED',
    )
    const kept = service.deployments.uninstall(
      enrolled.deviceId,
      false,
      'uninstall-keep',
      sha256('uninstall-keep'),
    )
    expect(kept.operation.kind).toBe('uninstall')
  })

  it('rotates identity only with the registered fingerprint and bumps the revision', async () => {
    const service = makeHarness({ connectionAppears: true })
    const enrolled = enroll(service, 'rotate')
    await service.deployments.execute(enrolled.operationId)
    const before = service.getAdmission(enrolled.deviceId)
    const fingerprint = before?.spkiSha256 ?? ''
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/)

    expectDeviceError(
      () =>
        service.deployments.rotateIdentity(
          enrolled.deviceId,
          'c'.repeat(64),
          'rotate-wrong',
          sha256('rotate-wrong'),
        ),
      'IDENTITY_MISMATCH',
    )

    const rotation = service.deployments.rotateIdentity(
      enrolled.deviceId,
      fingerprint,
      'rotate-ok',
      sha256('rotate-ok'),
    )
    await service.deployments.execute(rotation.operation.id)
    const after = service.getAdmission(enrolled.deviceId)
    expect(after?.approvalRevision).toBe((before?.approvalRevision ?? 0) + 1)
    expect(after?.spkiSha256).not.toBe(fingerprint)
  })
})
