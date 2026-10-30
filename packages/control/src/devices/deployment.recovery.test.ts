import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DeploymentState } from '@starhive/contracts'
import type {
  SshBootstrapHooks,
  SshBootstrapPort,
  SshBootstrapRecovery,
  SshBootstrapRequest,
  SshBootstrapResult,
} from '../transport/index.js'
import { LocalLoopbackSshBootstrap } from '../transport/index.js'
import { useTempStores } from '../core/store/test-helpers.js'
import { DeviceService, type DeviceTransport } from './service.js'

const { tempHome, openStore } = useTempStores()

const SSH_TARGETS = [{ ref: 'local', name: 'Local', host: '127.0.0.1', user: 'me', port: 22 }]

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

class FakeTransport implements DeviceTransport {
  onDeviceSeen(): () => void {
    return () => {}
  }
  getDevice(): undefined {
    return undefined
  }
}

const PHASES: DeploymentState[] = ['probing', 'staging', 'verifying', 'installing', 'activating']

function steps(): SshBootstrapResult['steps'] {
  const now = new Date().toISOString()
  return PHASES.map((phase) => ({
    name: phase,
    state: 'succeeded' as const,
    startedAt: now,
    finishedAt: now,
  }))
}

/** Adapter whose remote verdict is configurable between recovery passes. */
class RecoverableBootstrap implements SshBootstrapPort {
  recovery: SshBootstrapRecovery = {
    status: 'unverified',
    message: 'not configured',
  }
  resumeFrom: DeploymentState | undefined

  constructor(private readonly resultState: 'succeeded' | 'awaiting_connection') {}

  async run(
    request: SshBootstrapRequest,
    hooks: SshBootstrapHooks,
  ): Promise<SshBootstrapResult> {
    this.resumeFrom = request.resumeFrom
    const start = request.resumeFrom === undefined ? 0 : PHASES.indexOf(request.resumeFrom)
    for (const phase of PHASES.slice(Math.max(start, 0))) hooks.phase(phase)
    return {
      state: this.resultState,
      releaseDigest: 'a'.repeat(64),
      steps: steps(),
    }
  }

  async recover(): Promise<SshBootstrapRecovery> {
    return this.recovery
  }
}

function harness(options: {
  ssh: SshBootstrapPort
  brokerConnected?: boolean
}): DeviceService {
  const store = openStore({ home: tempHome() })
  return new DeviceService({
    store,
    transport: new FakeTransport(),
    sshTargets: SSH_TARGETS,
    sshBootstrap: options.ssh,
    autoExecuteDeployments: false,
    brokerConnected: () => options.brokerConnected === true,
  })
}

function enroll(service: DeviceService, suffix: string): { operationId: string } {
  return service.enroll({
    requestKey: `recover-${suffix}`,
    requestHash: sha256(`recover-${suffix}`),
    sshTargetRef: 'local',
    name: `node-${suffix}`,
    toolchainManifestId: 'manifest-1',
  })
}

describe('startup deployment recovery', () => {
  it('persists a verified completed operation from its remote facts', async () => {
    const port = new RecoverableBootstrap('awaiting_connection')
    const service = harness({ ssh: port })
    const operation = enroll(service, 'completed')
    await service.deployments.execute(operation.operationId)
    expect(service.deployments.get(operation.operationId)?.state).toBe('awaiting_connection')

    port.recovery = {
      status: 'completed',
      releaseDigest: 'a'.repeat(64),
      spkiSha256: 'b'.repeat(64),
      serial: '01',
      notAfter: new Date(Date.now() + 86_400_000).toISOString(),
      message: 'verified',
    }
    const report = await service.deployments.recoverPending()
    expect(report.completed).toBe(1)
    const completed = service.deployments.get(operation.operationId)
    expect(completed?.state).toBe('awaiting_connection')
    expect(completed?.releaseDigest).toBe('a'.repeat(64))
  })

  it('resumes from the adapter-verified phase after a restart', async () => {
    const port = new RecoverableBootstrap('awaiting_connection')
    const service = harness({ ssh: port })
    const operation = enroll(service, 'resume')
    await service.deployments.execute(operation.operationId)
    port.resumeFrom = undefined
    port.recovery = {
      status: 'resumable',
      phase: 'activating',
      releaseDigest: 'a'.repeat(64),
      message: 'current switched but process missing',
    }
    const report = await service.deployments.recoverPending()
    expect(report.recovered).toBe(1)
    expect(port.resumeFrom).toBe('activating')
    expect(service.deployments.get(operation.operationId)?.state).toBe('awaiting_connection')
  })

  it('fails closed on a contradictory remote state', async () => {
    const port = new RecoverableBootstrap('awaiting_connection')
    const service = harness({ ssh: port })
    const operation = enroll(service, 'inconsistent')
    await service.deployments.execute(operation.operationId)
    port.recovery = {
      status: 'inconsistent',
      code: 'INCONSISTENT_REMOTE_STATE',
      message: 'marker names a different digest',
    }
    const report = await service.deployments.recoverPending()
    expect(report.failed).toBe(1)
    const failed = service.deployments.get(operation.operationId)
    expect(failed?.state).toBe('failed')
    expect(failed?.error?.code).toBe('INCONSISTENT_REMOTE_STATE')
    expect(failed?.error?.retryable).toBe(false)
  })

  it('leaves the record active when SSH cannot verify it', async () => {
    const port = new RecoverableBootstrap('awaiting_connection')
    const service = harness({ ssh: port })
    const operation = enroll(service, 'unverified')
    await service.deployments.execute(operation.operationId)
    port.recovery = { status: 'unverified', message: 'ssh unreachable' }
    const report = await service.deployments.recoverPending()
    expect(report.deferred).toBe(1)
    expect(service.deployments.get(operation.operationId)?.state).toBe('awaiting_connection')
  })

  it('fails the operation when the adapter cannot prove remote state', async () => {
    const service = harness({
      ssh: new LocalLoopbackSshBootstrap({ root: join(tempHome(), 'loopback') }),
    })
    const operation = enroll(service, 'no-verifier')
    await service.deployments.execute(operation.operationId)
    const report = await service.deployments.recoverPending()
    expect(report.failed).toBe(1)
    const failed = service.deployments.get(operation.operationId)
    expect(failed?.state).toBe('failed')
    expect(failed?.error?.code).toBe('BOOTSTRAP_RECOVERY_UNAVAILABLE')
  })
})
