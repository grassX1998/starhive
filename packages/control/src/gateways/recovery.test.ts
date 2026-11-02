/**
 * Step-2 recovery matrix (gateway-plan §5). Each case seeds the durable state a
 * crashed operation would leave behind and drives the same startup scan the
 * control runs after the backend is ready.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '@starhive/contracts'
import { DEFAULT_GATEWAY_LIMITS, resolveGatewaysConfig } from './config.js'
import {
  gatewayConfigHash,
  serializeIntent,
  type GatewayOperationIntent,
  type GatewayTargetEvidence,
  type GatewayTargetOperationLock,
} from './intent.js'
import {
  GatewayService,
  type GatewayRecoveryReport,
} from './service.js'
import type {
  GatewayDeploymentTarget,
  GatewayProvisioner,
  ProvisionInput,
  ProvisionResult,
  StatusResult,
} from './provisioning.js'
import { processStartTime } from './provisioning.js'
import { tempGatewayStore, type TempGatewayStore } from './test-helpers.js'

const roots: string[] = []
const stores: TempGatewayStore[] = []

const V1 = '1'.repeat(64)
const V2 = '2'.repeat(64)
const OWNER = `ci_${'a'.repeat(32)}`
const ROUTE = 'route_main'
const GATEWAY = 'gw_local'

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-recovery-'))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

function configFor(gatewayId = GATEWAY): GatewayConfig {
  return {
    schemaVersion: 1,
    gatewayId,
    listeners: [
      {
        bind: '127.0.0.1',
        port: 18_843,
        routeId: ROUTE,
        service: 'bootstrap',
        target: { host: '127.0.0.1', port: 18_792 },
      },
    ],
    limits: DEFAULT_GATEWAY_LIMITS,
  }
}

function intentFor(options: {
  operationId: string
  from?: string | null
  to?: string | null
  kind?: GatewayOperationIntent['kind']
  stage?: GatewayOperationIntent['stage']
  config?: GatewayConfig
  recoveryTargetDigest?: string
  recoveryErrorCode?: string
  gatewayId?: string
}): GatewayOperationIntent {
  const from = options.from === undefined ? null : options.from
  const to = options.to === undefined ? null : options.to
  return {
    schemaVersion: 1,
    operationId: options.operationId,
    gatewayId: options.gatewayId ?? GATEWAY,
    kind: options.kind ?? 'upgrade',
    ownerControlInstanceId: OWNER,
    fromReleaseDigest: from,
    toReleaseDigest: to,
    rollbackTargetDigest: from,
    configSha256: gatewayConfigHash(options.config ?? configFor(options.gatewayId ?? GATEWAY)),
    stage: options.stage ?? 'intent',
    createdAt: new Date(0).toISOString(),
    ...(options.recoveryTargetDigest === undefined
      ? {}
      : { recoveryTargetDigest: options.recoveryTargetDigest }),
    ...(options.recoveryErrorCode === undefined
      ? {}
      : { recoveryErrorCode: options.recoveryErrorCode }),
  }
}

function seedGateway(
  store: TempGatewayStore,
  options: {
    state?: string
    current?: string | null
    previous?: string | null
    owner?: string
    gatewayId?: string
    mode?: string
  } = {},
): GatewayConfig {
  const gatewayId = options.gatewayId ?? GATEWAY
  const config = configFor(gatewayId)
  const now = new Date(0).toISOString()
  store.store.withTx(() => {
    store.repo.run(
      'insert_gateway',
      gatewayId,
      options.mode ?? 'local-managed',
      options.state ?? 'upgrading',
      options.owner ?? OWNER,
      ROUTE,
      JSON.stringify(config.listeners),
      JSON.stringify(config.limits),
      null,
      null,
      null,
      null,
      now,
      now,
    )
    store.repo.run(
      'update_gateway_deployment',
      options.current === undefined ? V1 : options.current,
      options.previous === undefined ? null : options.previous,
      0,
      '[]',
      now,
      gatewayId,
    )
    store.repo.run('update_gateway_state', options.state ?? 'upgrading', now, null, now, gatewayId)
  })
  return config
}

function seedOperation(
  store: TempGatewayStore,
  intent: GatewayOperationIntent,
  options: { withIntent?: boolean; requestKey?: string } = {},
): void {
  const now = new Date(0).toISOString()
  store.store.withTx(() => {
    store.repo.run(
      'insert_gateway_operation',
      intent.operationId,
      intent.gatewayId,
      intent.kind,
      'web_user:web',
      options.requestKey ?? `request-${intent.operationId}`,
      'c'.repeat(64),
      intent.fromReleaseDigest,
      null,
      now,
      now,
    )
    if (options.withIntent ?? true) {
      store.repo.run(
        'set_gateway_operation_intent',
        intent.toReleaseDigest,
        intent.ownerControlInstanceId,
        intent.stage,
        intent.configSha256,
        intent.rollbackTargetDigest,
        serializeIntent(intent),
        now,
        intent.operationId,
      )
    }
  })
}

function healthyEvidence(options: {
  current?: string
  previous?: string
  config: GatewayConfig
  releases?: GatewayTargetEvidence['releases']
  lock?: GatewayTargetOperationLock
  identityOwner?: string
  health?: GatewayTargetEvidence['health']
  processAlive?: boolean
  processReleaseDigest?: string
  systemdActive?: boolean
}): GatewayTargetEvidence {
  const current = options.current ?? V1
  const releases =
    options.releases ??
    [
      { digest: V1, verified: true, compatibleUpTo: [] },
      { digest: V2, verified: true, compatibleUpTo: [V1] },
    ]
  return {
    reachable: true,
    currentDigest: current,
    ...(options.previous === undefined ? {} : { previousDigest: options.previous }),
    linkValid: true,
    identity: {
      gatewayId: GATEWAY,
      deploymentMode: 'local-managed',
      ownerControlInstanceId: options.identityOwner ?? OWNER,
    },
    configSha256: gatewayConfigHash(options.config),
    ...(options.lock === undefined ? {} : { lock: options.lock }),
    process: {
      pid: 100,
      startTime: '1',
      alive: options.processAlive ?? true,
      releaseDigest: options.processReleaseDigest ?? current,
    },
    ...(options.systemdActive === undefined ? {} : { systemdActive: options.systemdActive }),
    releases,
    health: options.health ?? {
      state: 'ready',
      rebootPersistent: false,
      checks: [{ name: 'listener:bootstrap', ok: true, detail: 'ok' }],
    },
  }
}

class RecoveryProvisioner implements GatewayProvisioner {
  inspectResult: GatewayTargetEvidence = healthyEvidence({ config: configFor() })
  restoreResult: ProvisionResult = {
    state: 'ready',
    releaseDigest: V1,
    previousReleaseDigest: V2,
    rebootPersistent: false,
    checks: [],
  }
  readonly restores: string[] = []
  begins = 0
  ends = 0
  inspectGate: Promise<void> | undefined

  deploy(): Promise<ProvisionResult> {
    return Promise.reject(new Error('not used'))
  }
  upgrade(): Promise<ProvisionResult> {
    return Promise.reject(new Error('not used'))
  }
  rollback(): Promise<ProvisionResult> {
    return Promise.reject(new Error('not used'))
  }
  applyConfig(): Promise<ProvisionResult> {
    return Promise.reject(new Error('not used'))
  }
  status(): Promise<StatusResult> {
    return Promise.reject(new Error('not used'))
  }
  async inspect(): Promise<GatewayTargetEvidence> {
    if (this.inspectGate !== undefined) await this.inspectGate
    return this.inspectResult
  }
  beginIntent(): Promise<void> {
    this.begins += 1
    return Promise.resolve()
  }
  endIntent(): Promise<void> {
    this.ends += 1
    return Promise.resolve()
  }
  restore(_input: ProvisionInput, targetDigest: string): Promise<ProvisionResult> {
    this.restores.push(targetDigest)
    return Promise.resolve({ ...this.restoreResult, releaseDigest: targetDigest })
  }
}

function makeService(store: TempGatewayStore, provisioner: RecoveryProvisioner): GatewayService {
  const config = resolveGatewaysConfig(
    {
      enabled: true,
      gatewayHome: join(roots.at(-1) as string, 'home'),
      releaseDirectories: [],
      bindHost: '127.0.0.1',
      bootstrapPort: 18_843,
      mtlsPort: 18_844,
      controlBootstrapPort: 18_792,
      controlMtlsPort: 18_791,
    },
    { storeHome: store.store.home, envHome: roots.at(-1) },
  )
  return new GatewayService({
    store: store.store,
    repo: store.repo,
    config,
    principal: { kind: 'web_user', userId: 'web' },
    provisioners: { 'local-managed': provisioner, 'ssh-managed': provisioner },
  })
}

function setup(options: {
  state?: string
  current?: string | null
  previous?: string | null
  owner?: string
  mode?: string
} = {}): {
  store: TempGatewayStore
  provisioner: RecoveryProvisioner
  service: GatewayService
  config: GatewayConfig
} {
  const root = tempRoot()
  const store = tempGatewayStore(join(root, 'store'))
  stores.push(store)
  const config = seedGateway(store, options)
  const provisioner = new RecoveryProvisioner()
  provisioner.inspectResult = healthyEvidence({ config })
  return { store, provisioner, service: makeService(store, provisioner), config }
}

describe('gateway startup recovery', () => {
  it('fails the original operation without mutation when it stopped before switching, and keeps a healthy release ready', async () => {
    const { store, provisioner, service, config } = setup()
    const intent = intentFor({ operationId: 'gop_not_switched', from: V1, to: V2 })
    seedOperation(store, intent)
    provisioner.inspectResult = healthyEvidence({ current: V1, previous: V2, config })

    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('not-switched-ready')
    expect(provisioner.restores).toEqual([])
    const operation = store.repo.get('get_gateway_operation', intent.operationId)
    expect(operation?.state).toBe('failed')
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(V1)
    expect(row?.error_code).toBeNull()
  })

  it('fails closed when the operation stopped before switching and no release is healthy', async () => {
    const { store, provisioner, service, config } = setup()
    const intent = intentFor({ operationId: 'gop_first_deploy', from: null, to: V2, kind: 'deploy' })
    seedOperation(store, intent)
    provisioner.inspectResult = {
      ...healthyEvidence({ config }),
      currentDigest: undefined,
      linkValid: false,
      health: {
        state: 'unavailable',
        rebootPersistent: false,
        checks: [{ name: 'status', ok: false, detail: 'no gateway' }],
      },
      configSha256: undefined,
    }

    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('not-switched-failed')
    expect(provisioner.restores).toEqual([])
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('failed')
    expect(row?.error_code).toBe('RECOVERY_REQUIRED')
    expect(store.repo.get('get_gateway_operation', intent.operationId)?.state).toBe('failed')
  })

  it('completes an already-switched healthy candidate without reinstalling it', async () => {
    const { store, provisioner, service, config } = setup()
    const intent = intentFor({ operationId: 'gop_switched', from: V1, to: V2 })
    seedOperation(store, intent)
    provisioner.inspectResult = healthyEvidence({ current: V2, previous: V1, config })

    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('switched-succeeded')
    expect(provisioner.restores).toEqual([])
    expect(store.repo.get('get_gateway_operation', intent.operationId)?.state).toBe('succeeded')
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(V2)
    expect(row?.previous_release_digest).toBe(V1)
  })

  it('does not promote a switched link while the old release is still running', async () => {
    const { store, provisioner, service, config } = setup()
    const intent = intentFor({ operationId: 'gop_stale_process', from: V1, to: V2 })
    seedOperation(store, intent)
    // `current` already moved to the candidate but the process still executes
    // the previous release; a healthy socket must not be read as success.
    provisioner.inspectResult = healthyEvidence({
      current: V2,
      previous: V1,
      config,
      processReleaseDigest: V1,
    })

    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('recovery-required')
    expect(provisioner.restores).toEqual([])
    expect(store.repo.get('get_gateway_operation', intent.operationId)?.state).toBe('failed')
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('failed')
    expect(row?.error_code).toBe('RECOVERY_REQUIRED')
  })

  it('directs a single frozen restore when the switched candidate itself is unhealthy and the from release is compatible', async () => {
    const { store, provisioner, service, config } = setup({ previous: V2 })
    const intent = intentFor({ operationId: 'gop_candidate_failed', from: V1, to: V2 })
    seedOperation(store, intent)
    provisioner.inspectResult = healthyEvidence({
      current: V2,
      previous: V1,
      config,
      health: {
        state: 'failed',
        rebootPersistent: false,
        checks: [{ name: 'status', ok: false, detail: 'candidate did not start' }],
        errorCode: 'STATUS_UNAVAILABLE',
      },
      processAlive: false,
    })

    const first = await service.recoverInterrupted()
    expect(first.entries[0]?.outcome).toBe('restored-frozen')
    expect(provisioner.restores).toEqual([V1])
    expect(provisioner.begins).toBe(1)
    expect(provisioner.ends).toBe(1)
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(V1)
    expect(row?.previous_release_digest).toBe(V2)
    expect(store.repo.get('get_gateway_operation', intent.operationId)?.state).toBe('failed')

    // A repeated startup must not swing the pointer back to the failed
    // candidate: the operation is terminal and no restore runs again.
    const second = await service.recoverInterrupted()
    expect(second.entries).toEqual([])
    expect(provisioner.restores).toEqual([V1])
  })

  it('does not blame the release when only the control backends are not ready', async () => {
    const { store, provisioner, service, config } = setup()
    const intent = intentFor({ operationId: 'gop_backend_down', from: V1, to: V2 })
    seedOperation(store, intent)
    provisioner.inspectResult = healthyEvidence({
      current: V2,
      previous: V1,
      config,
      health: {
        state: 'failed',
        rebootPersistent: false,
        checks: [
          { name: 'listener:bootstrap', ok: true, detail: 'ok' },
          { name: 'backend:bootstrap', ok: false, detail: 'backend refused' },
        ],
        errorCode: 'HEALTH_CHECK_FAILED',
      },
    })

    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('recovery-required')
    expect(provisioner.restores).toEqual([])
    expect(store.repo.get('get_gateway', GATEWAY)?.error_code).toBe('RECOVERY_REQUIRED')
    expect(store.repo.get('get_gateway_operation', intent.operationId)?.state).toBe('failed')
  })

  it('fails closed without mutation for missing intent, owner/config conflicts and unreachable targets', async () => {
    const cases: Array<{
      name: string
      mutate: (context: ReturnType<typeof setup>, intent: GatewayOperationIntent) => void
      withIntent?: boolean
    }> = [
      {
        name: 'missing intent',
        withIntent: false,
        mutate: () => undefined,
      },
      {
        name: 'owner conflict',
        mutate: (context) => {
          context.provisioner.inspectResult = healthyEvidence({
            current: V2,
            config: context.config,
            identityOwner: `ci_${'f'.repeat(32)}`,
          })
        },
      },
      {
        name: 'config pointer conflict',
        mutate: (context) => {
          const other = configFor()
          context.provisioner.inspectResult = healthyEvidence({
            current: V2,
            config: { ...other, limits: { ...other.limits, maxConnections: 7 } },
          })
        },
      },
      {
        name: 'unreachable target',
        mutate: (context) => {
          context.provisioner.inspectResult = {
            ...healthyEvidence({ config: context.config }),
            reachable: false,
            errorCode: 'HOST_KEY_CHANGED',
          }
        },
      },
    ]
    for (const testCase of cases) {
      const context = setup()
      const intent = intentFor({ operationId: `gop_${testCase.name.replace(/ /g, '_')}`, from: V1, to: V2 })
      seedOperation(context.store, intent, { withIntent: testCase.withIntent })
      testCase.mutate(context, intent)
      const report = await context.service.recoverInterrupted()
      expect(report.entries[0]?.outcome, testCase.name).toBe('recovery-required')
      expect(context.provisioner.restores, testCase.name).toEqual([])
      const row = context.store.repo.get('get_gateway', GATEWAY)
      expect(row?.state, testCase.name).toBe('failed')
      expect(row?.error_code, testCase.name).toBe('RECOVERY_REQUIRED')
      expect(context.store.repo.get('get_gateway_operation', intent.operationId)?.state).toBe(
        'failed',
      )
    }
  })

  it('never mutates while the target lock still proves a live worker', async () => {
    const { store, provisioner, service, config } = setup()
    const intent = intentFor({ operationId: 'gop_worker_alive', from: V1, to: V2 })
    seedOperation(store, intent)
    const startTime = processStartTime(process.pid)
    if (startTime.length === 0) return
    provisioner.inspectResult = healthyEvidence({
      current: V2,
      config,
      lock: {
        schemaVersion: 1,
        operationId: 'gop_other_control',
        gatewayId: GATEWAY,
        ownerControlInstanceId: OWNER,
        kind: 'upgrade',
        fromReleaseDigest: V1,
        toReleaseDigest: V2,
        configSha256: gatewayConfigHash(config),
        stage: 'switching',
        controlPid: process.pid,
        controlStartTime: startTime,
        createdAt: new Date(0).toISOString(),
        deadline: Date.now() + 60_000,
      },
    })

    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('worker-alive')
    expect(provisioner.restores).toEqual([])
    expect(store.repo.get('get_gateway_operation', intent.operationId)?.state).toBe('running')
    expect(store.repo.get('get_gateway', GATEWAY)?.state).toBe('upgrading')
  })

  it('resumes an interrupted directed restore without swapping back to the candidate', async () => {
    const { store, provisioner, service, config } = setup({ previous: V2 })
    const intent = intentFor({
      operationId: 'gop_recovering',
      from: V1,
      to: V2,
      stage: 'recovering',
      recoveryTargetDigest: V1,
      recoveryErrorCode: 'STATUS_UNAVAILABLE',
    })
    seedOperation(store, intent)

    // Crash happened after the pointer was already restored but before the
    // final state was committed.
    provisioner.inspectResult = healthyEvidence({ current: V1, previous: V2, config })
    const first = await service.recoverInterrupted()
    expect(first.entries[0]?.outcome).toBe('restored-frozen')
    expect(provisioner.restores).toEqual([])
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(V1)
    expect(store.repo.get('get_gateway_operation', intent.operationId)?.state).toBe('failed')
  })

  it('retries the same frozen restore only, never a raw pointer swap, after a mid-restore crash', async () => {
    const { store, provisioner, service, config } = setup({ previous: V2 })
    const intent = intentFor({
      operationId: 'gop_recovering_mid',
      from: V1,
      to: V2,
      stage: 'recovering',
      recoveryTargetDigest: V1,
      recoveryErrorCode: 'STATUS_UNAVAILABLE',
    })
    seedOperation(store, intent)
    provisioner.inspectResult = healthyEvidence({
      current: V2,
      previous: V1,
      config,
      health: {
        state: 'failed',
        rebootPersistent: false,
        checks: [{ name: 'status', ok: false, detail: 'down' }],
      },
      processAlive: false,
    })

    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('restored-frozen')
    expect(provisioner.restores).toEqual([V1])
    expect(store.repo.get('get_gateway', GATEWAY)?.current_release_digest).toBe(V1)
  })

  it('clears an orphaned busy slot from healthy target evidence but refuses to guess when evidence is missing', async () => {
    const context = setup()
    const report = await context.service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('not-switched-ready')
    expect(context.store.repo.get('get_gateway', GATEWAY)?.state).toBe('ready')
    expect(context.provisioner.restores).toEqual([])

    const broken = setup()
    broken.provisioner.inspectResult = {
      ...healthyEvidence({ config: broken.config, current: V1 }),
      health: {
        state: 'unavailable',
        rebootPersistent: false,
        checks: [{ name: 'status', ok: false, detail: 'down' }],
      },
    }
    const failed = await broken.service.recoverInterrupted()
    expect(failed.entries[0]?.outcome).toBe('recovery-required')
    expect(broken.store.repo.get('get_gateway', GATEWAY)?.state).toBe('failed')
    expect(broken.provisioner.restores).toEqual([])
  })

  it('refuses a directed restore when the frozen release is missing/tampered or compatibility is not declared', async () => {
    const cases: Array<{
      name: string
      releases: GatewayTargetEvidence['releases']
    }> = [
      {
        name: 'candidate does not declare the frozen from release',
        releases: [
          { digest: V1, verified: true, compatibleUpTo: [] },
          { digest: V2, verified: true, compatibleUpTo: [] },
        ],
      },
      {
        name: 'frozen from manifest is missing or tampered',
        releases: [
          { digest: V1, verified: false, compatibleUpTo: [] },
          { digest: V2, verified: true, compatibleUpTo: [V1] },
        ],
      },
      {
        name: 'candidate manifest is missing or tampered',
        releases: [
          { digest: V1, verified: true, compatibleUpTo: [] },
          { digest: V2, verified: false, compatibleUpTo: [V1] },
        ],
      },
    ]
    for (const testCase of cases) {
      const { store, provisioner, service, config } = setup()
      const intent = intentFor({
        operationId: `gop_compat_${testCase.name.replace(/[^a-z]/g, '_')}`,
        from: V1,
        to: V2,
      })
      seedOperation(store, intent)
      provisioner.inspectResult = healthyEvidence({
        current: V2,
        previous: V1,
        config,
        releases: testCase.releases,
        health: {
          state: 'failed',
          rebootPersistent: false,
          checks: [{ name: 'status', ok: false, detail: 'candidate down' }],
          errorCode: 'STATUS_UNAVAILABLE',
        },
        processAlive: false,
      })
      const report = await service.recoverInterrupted()
      expect(report.entries[0]?.outcome, testCase.name).toBe('recovery-required')
      expect(provisioner.restores, testCase.name).toEqual([])
      expect(store.repo.get('get_gateway', GATEWAY)?.error_code, testCase.name).toBe(
        'RECOVERY_REQUIRED',
      )
      expect(store.repo.get('get_gateway_operation', intent.operationId)?.state).toBe('failed')
    }
  })

  it('refuses new mutations while the startup scan is running', async () => {
    const { store, provisioner, service, config } = setup()
    let releaseInspect: (() => void) | undefined
    provisioner.inspectGate = new Promise<void>((resolve) => {
      releaseInspect = resolve
    })
    provisioner.inspectResult = healthyEvidence({ current: V1, config })

    const recovery = service.recoverInterrupted()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await expect(
      service.deploy({ requestKey: 'deploy-during-recovery', gatewayId: GATEWAY }),
    ).rejects.toMatchObject({ code: 'OPERATION_BUSY' })
    releaseInspect?.()
    const report = await recovery
    expect(report.entries[0]?.outcome).toBe('not-switched-ready')
    void store
  })

  it('never takes over an attached gateway', async () => {
    const { store, provisioner, service } = setup({ mode: 'attached', state: 'upgrading' })
    const intent = intentFor({ operationId: 'gop_attached', from: V1, to: V2 })
    seedOperation(store, intent)
    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('attached-skipped')
    expect(provisioner.restores).toEqual([])
    expect(store.repo.get('get_gateway', GATEWAY)?.state).toBe('unavailable')
  })

  it('serialises recovery per gateway and reports the scanned count', async () => {
    const { store, provisioner, service, config } = setup()
    seedOperation(store, intentFor({ operationId: 'gop_a', from: V1, to: V2 }))
    seedOperation(store, intentFor({ operationId: 'gop_b', from: V1, to: V2 }), {
      requestKey: 'request-b',
    })
    provisioner.inspectResult = healthyEvidence({ current: V1, config })
    const report: GatewayRecoveryReport = await service.recoverInterrupted()
    expect(report.scanned).toBe(2)
    expect(report.entries).toHaveLength(1)
    expect(store.repo.get('get_gateway', GATEWAY)?.state).toBe('ready')
  })
})
