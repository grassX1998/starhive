import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveGatewaysConfig, type ResolvedGatewaysConfig } from './config.js'
import {
  GatewayService,
  GatewayServiceError,
  type GatewayAdminPort,
} from './service.js'
import type {
  GatewayDeploymentTarget,
  GatewayProvisioner,
  ProvisionInput,
  ProvisionResult,
  StatusResult,
} from './provisioning.js'
import type { GatewayTargetEvidence } from './intent.js'
import {
  activateRelease,
  gatewayInstallLayout,
  publishReleaseToHome,
  type GatewayReleaseManifest,
} from './release-installer.js'
import { makeGatewayRelease, tempGatewayStore, type TempGatewayStore } from './test-helpers.js'

const roots: string[] = []
const stores: TempGatewayStore[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-service-'))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

class FakeProvisioner implements GatewayProvisioner {
  readonly calls: Array<{ kind: string; input: ProvisionInput }> = []
  readonly results: ProvisionResult[] = []
  statusResult: StatusResult = {
    state: 'ready',
    rebootPersistent: false,
    checks: [{ name: 'fixture', ok: true, detail: 'ok' }],
  }
  inspectResult: GatewayTargetEvidence | undefined

  deploy(input: ProvisionInput): Promise<ProvisionResult> {
    return this.#run('deploy', input)
  }

  upgrade(input: ProvisionInput): Promise<ProvisionResult> {
    return this.#run('upgrade', input)
  }

  rollback(input: ProvisionInput): Promise<ProvisionResult> {
    return this.#run('rollback', input)
  }

  inspect(): Promise<GatewayTargetEvidence> {
    return Promise.resolve(
      this.inspectResult ?? {
        reachable: false,
        linkValid: false,
        releases: [],
        health: { state: 'unavailable', rebootPersistent: false, checks: [] },
        errorCode: 'SSH_UNAVAILABLE',
        errorMessage: 'inspection is not available',
      },
    )
  }

  restore(input: ProvisionInput, targetDigest: string): Promise<ProvisionResult> {
    this.calls.push({ kind: 'restore', input })
    const next = this.results.shift()
    return Promise.resolve(
      next ?? {
        state: 'ready',
        releaseDigest: targetDigest,
        rebootPersistent: false,
        checks: [{ name: 'fixture', ok: true, detail: 'ok' }],
      },
    )
  }

  applyConfig(input: ProvisionInput): Promise<ProvisionResult> {
    return this.#run('applyConfig', input)
  }

  status(): Promise<StatusResult> {
    return Promise.resolve(this.statusResult)
  }

  #run(kind: string, input: ProvisionInput): Promise<ProvisionResult> {
    this.calls.push({ kind, input })
    const next = this.results.shift()
    return Promise.resolve(
      next ?? {
        state: 'ready',
        releaseDigest: input.target.gatewayId === 'gw_local' ? DIGEST : DIGEST,
        rebootPersistent: false,
        checks: [{ name: 'fixture', ok: true, detail: 'ok' }],
      },
    )
  }
}

const DIGEST = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const GATEWAY = 'gw_local'

function makeService(
  store: TempGatewayStore,
  options: {
    release?: string
    releases?: string[]
    enabled?: boolean
    provisioner?: FakeProvisioner
    mode?: 'local-managed' | 'ssh-managed' | 'attached'
  } = {},
): { service: GatewayAdminPort; provisioner: FakeProvisioner; home: string } {
  const provisioner = options.provisioner ?? new FakeProvisioner()
  const home = join(roots.at(-1) as string, 'target-home')
  const config: ResolvedGatewaysConfig = resolveGatewaysConfig(
    {
      enabled: options.enabled ?? true,
      gatewayHome: home,
      releaseDirectories:
        options.releases ?? (options.release === undefined ? [] : [options.release]),
      bindHost: '127.0.0.1',
      bootstrapPort: 18_843,
      mtlsPort: 18_844,
      controlBootstrapPort: 18_792,
      controlMtlsPort: 18_791,
    },
    { storeHome: store.store.home, envHome: roots.at(-1) },
  )
  const service = new GatewayService({
    store: store.store,
    repo: store.repo,
    config,
    principal: { kind: 'web_user', userId: 'web' },
    ...(options.mode === 'attached'
      ? {}
      : { provisioners: { 'local-managed': provisioner, 'ssh-managed': provisioner } }),
  })
  return { service, provisioner, home }
}

function createLocal(service: GatewayAdminPort, requestKey = 'create-1') {
  return service.create({
    requestKey,
    gatewayId: GATEWAY,
    deploymentMode: 'local-managed',
    routeId: 'route_main',
  })
}

/** Publish/activate releases in order; the last one becomes `current`. */
async function seedTargetHome(
  home: string,
  ...releases: Array<{ manifest: GatewayReleaseManifest; directory: string }>
): Promise<void> {
  for (const release of releases) {
    const published = await publishReleaseToHome({
      home,
      releaseDirectory: release.directory,
    })
    await activateRelease(published.layout, release.manifest.releaseDigest)
  }
}

describe('gateway service state machine', () => {
  it('creates pending, deploys to ready, and replays idempotently', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const release = makeGatewayRelease(root, { id: 'fixture-v1' })
    const { service, provisioner } = makeService(store, { release: join(root, 'release') })

    const created = createLocal(service)
    expect(created.state).toBe('pending')
    expect(created.ownerControlInstanceId).toBe(`ci_${'a'.repeat(32)}`)
    expect(created.listeners.map((listener) => listener.service)).toEqual(['bootstrap', 'mtls'])

    provisioner.results.push({
      state: 'ready',
      releaseDigest: release.releaseDigest,
      rebootPersistent: false,
      checks: [{ name: 'status-schema', ok: true, detail: 'ok' }],
    })
    const deployed = await service.deploy({ requestKey: 'deploy-1', gatewayId: GATEWAY })
    expect(deployed.gateway.state).toBe('ready')
    expect(deployed.gateway.currentReleaseDigest).toBe(release.releaseDigest)
    expect(deployed.operation.state).toBe('succeeded')
    expect(provisioner.calls).toHaveLength(1)

    const replay = await service.deploy({ requestKey: 'deploy-1', gatewayId: GATEWAY })
    expect(replay.operation.operationId).toBe(deployed.operation.operationId)
    expect(provisioner.calls).toHaveLength(1)

    await expect(
      service.deploy({ requestKey: 'deploy-1', gatewayId: GATEWAY, releaseDigest: OTHER }),
    ).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
    await expect(
      service.deploy({ requestKey: 'deploy-2', gatewayId: GATEWAY }),
    ).rejects.toMatchObject({ code: 'OPERATION_BUSY' })
  })

  it('upgrades, tracks previous, rolls back and reports busy on a second slot', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const release = makeGatewayRelease(root, { id: 'fixture-v1' })
    const next = makeGatewayRelease(join(root, 'v2'), {
      id: 'fixture-v2',
      compatibleUpTo: [release.releaseDigest],
    })
    const { service, provisioner, home } = makeService(store, { release: join(root, 'release') })
    createLocal(service)

    provisioner.results.push({
      state: 'ready',
      releaseDigest: release.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })
    await service.deploy({ requestKey: 'deploy-1', gatewayId: GATEWAY })

    let releaseGate: (() => void) | undefined
    const gated = new FakeProvisioner()
    gated.upgrade = () =>
      new Promise((resolve) => {
        releaseGate = () =>
          resolve({
            state: 'ready',
            releaseDigest: next.releaseDigest,
            previousReleaseDigest: release.releaseDigest,
            rebootPersistent: false,
            checks: [],
          })
      })
    // A fresh service shares the same repository but uses the gated provisioner.
    const second = makeService(store, {
      releases: [join(root, 'release'), join(root, 'v2', 'release')],
      provisioner: gated,
    }).service
    const pending = second.upgrade({
      requestKey: 'upgrade-1',
      gatewayId: GATEWAY,
      releaseDigest: next.releaseDigest,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await expect(
      second.rollback({ requestKey: 'rollback-busy', gatewayId: GATEWAY }),
    ).rejects.toMatchObject({ code: 'OPERATION_BUSY' })
    releaseGate?.()
    const upgraded = await pending
    expect(upgraded.gateway.state).toBe('ready')
    expect(upgraded.gateway.currentReleaseDigest).toBe(next.releaseDigest)
    expect(upgraded.gateway.previousReleaseDigest).toBe(release.releaseDigest)

    // The rollback gate reads the actually deployed releases; mirror the
    // upgrade the fake provisioner "performed".
    await seedTargetHome(
      home,
      { manifest: release, directory: join(root, 'release') },
      { manifest: next, directory: join(root, 'v2', 'release') },
    )

    gated.rollback = () =>
      Promise.resolve({
        state: 'ready',
        releaseDigest: release.releaseDigest,
        previousReleaseDigest: next.releaseDigest,
        rebootPersistent: false,
        checks: [],
      })
    const rolled = await second.rollback({ requestKey: 'rollback-1', gatewayId: GATEWAY })
    expect(rolled.gateway.currentReleaseDigest).toBe(release.releaseDigest)
    expect(rolled.operation.state).toBe('succeeded')
  })

  it('rejects rollback without a recorded previous release', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const release = makeGatewayRelease(root, { id: 'fixture-v1' })
    const { service, provisioner } = makeService(store, { release: join(root, 'release') })
    createLocal(service)
    provisioner.results.push({ state: 'ready', releaseDigest: release.releaseDigest, rebootPersistent: false, checks: [] })
    await service.deploy({ requestKey: 'deploy-1', gatewayId: GATEWAY })
    await expect(
      service.rollback({ requestKey: 'rollback-1', gatewayId: GATEWAY }),
    ).rejects.toMatchObject({ code: 'ROLLBACK_INCOMPATIBLE' })
  })

  it('keeps set-config on a pending gateway pending and validates the injected schema', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const { service } = makeService(store)
    createLocal(service)
    const updated = await service.setConfig({
      requestKey: 'config-1',
      gatewayId: GATEWAY,
      listeners: [
        {
          bind: '127.0.0.1',
          port: 19_843,
          routeId: 'route_main',
          service: 'bootstrap',
          target: { host: '127.0.0.1', port: 19_792 },
        },
      ],
    })
    expect(updated.gateway.listeners[0]?.port).toBe(19_843)
    expect(updated.gateway.state).toBe('pending')
    expect(updated.operation.state).toBe('succeeded')

    await expect(
      service.setConfig({
        requestKey: 'config-2',
        gatewayId: GATEWAY,
        listeners: [
          {
            bind: '127.0.0.1',
            port: 19_844,
            routeId: 'route_main',
            service: 'bootstrap',
            target: { host: '127.0.0.1', port: 19_791 },
            socks: true,
          } as never,
        ],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect((await service.get({ gatewayId: GATEWAY })).gateway.listeners[0]?.port).toBe(19_843)
  })

  it('registers attached gateways as unavailable and never deploys stage-2 routing', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const { service } = makeService(store)
    const created = service.create({
      requestKey: 'create-attached',
      gatewayId: 'gw_remote',
      deploymentMode: 'attached',
      routeId: 'route_remote',
    })
    expect(created.state).toBe('unavailable')
    const deployed = await service.deploy({ requestKey: 'deploy-attached', gatewayId: 'gw_remote' })
    expect(deployed.gateway.state).toBe('unavailable')
    expect(deployed.operation.state).toBe('failed')
    expect(deployed.operation.errorCode).toBe('ENROLLMENT_UNAVAILABLE')
    await expect(
      service.upgrade({ requestKey: 'upgrade-attached', gatewayId: 'gw_remote' }),
    ).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
  })

  it('requires host/user for ssh-managed and reports disabled provisioning', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const { service } = makeService(store)
    expect(() =>
      service.create({
        requestKey: 'create-ssh',
        gatewayId: 'gw_ssh',
        deploymentMode: 'ssh-managed',
      }),
    ).toThrow(GatewayServiceError)

    const disabled = makeService(store, { enabled: false }).service
    createLocal(disabled, 'create-disabled')
    await expect(
      disabled.deploy({ requestKey: 'deploy-disabled', gatewayId: GATEWAY }),
    ).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
  })

  it('persists an SSH host-key pin and passes it to the provisioner (path only)', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const release = makeGatewayRelease(root, { id: 'fixture-v1' })
    const { service, provisioner } = makeService(store, { release: join(root, 'release') })
    const fingerprint = 'SHA256:' + 'A'.repeat(43)
    service.create({
      requestKey: 'create-ssh',
      gatewayId: 'gw_ssh',
      deploymentMode: 'ssh-managed',
      routeId: 'route_main',
      host: '203.0.113.9',
      sshUser: 'deploy',
      sshPort: 2222,
      hostKeyFingerprint: fingerprint,
      identityFile: '/srv/keys/gateway',
    })
    provisioner.results.push({
      state: 'ready',
      releaseDigest: release.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })
    await service.deploy({ requestKey: 'deploy-ssh', gatewayId: 'gw_ssh' })
    expect(provisioner.calls[0]?.input.target).toMatchObject({
      host: '203.0.113.9',
      sshUser: 'deploy',
      sshPort: 2222,
      hostKeyFingerprint: fingerprint,
      identityFile: '/srv/keys/gateway',
    })
    const view = (await service.get({ gatewayId: 'gw_ssh' })).gateway
    expect(view.identityFile).toBe('/srv/keys/gateway')
    expect(JSON.stringify(view)).not.toContain('PRIVATE KEY')
  })

  it('returns deployment status without secret material', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const release = makeGatewayRelease(root, { id: 'fixture-v1' })
    const { service, provisioner } = makeService(store, { release: join(root, 'release') })
    createLocal(service)
    provisioner.results.push({ state: 'ready', releaseDigest: release.releaseDigest, rebootPersistent: false, checks: [] })
    await service.deploy({ requestKey: 'deploy-1', gatewayId: GATEWAY })
    const status = await service.status({ gatewayId: GATEWAY })
    expect(status.state).toBe('ready')
    expect(JSON.stringify(status)).not.toMatch(/PRIVATE KEY|BEGIN/)
    expect(JSON.stringify(status)).not.toContain('sshpass')
  })
})

describe('gateway compatibility gate', () => {
  it('rejects an upgrade whose candidate does not declare the running release, then allows a repacked candidate', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const v1 = makeGatewayRelease(root, { id: 'fixture-v1' })
    const plain = makeGatewayRelease(join(root, 'v2'), { id: 'fixture-v2' })
    // The only correct fix is repacking with --compatible: a new manifest body
    // makes a new release digest; the packed directory is never edited.
    const compatible = makeGatewayRelease(join(root, 'v2c'), {
      id: 'fixture-v2',
      compatibleUpTo: [v1.releaseDigest],
    })
    expect(compatible.releaseDigest).not.toBe(plain.releaseDigest)
    const { service, provisioner } = makeService(store, {
      releases: [
        join(root, 'release'),
        join(root, 'v2', 'release'),
        join(root, 'v2c', 'release'),
      ],
    })
    createLocal(service)
    provisioner.results.push({
      state: 'ready',
      releaseDigest: v1.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })
    await service.deploy({
      requestKey: 'deploy-1',
      gatewayId: GATEWAY,
      releaseDigest: v1.releaseDigest,
    })
    const before = (await service.get({ gatewayId: GATEWAY })).gateway
    expect(provisioner.calls).toHaveLength(1)

    await expect(
      service.upgrade({
        requestKey: 'upgrade-plain',
        gatewayId: GATEWAY,
        releaseDigest: plain.releaseDigest,
      }),
    ).rejects.toMatchObject({ code: 'ROLLBACK_INCOMPATIBLE' })

    const rejected = (await service.get({ gatewayId: GATEWAY })).gateway
    expect(rejected.state).toBe('ready')
    expect(rejected.currentReleaseDigest).toBe(before.currentReleaseDigest)
    expect(rejected.previousReleaseDigest).toBe(before.previousReleaseDigest)
    // No backend call and no persistent running operation: the slot was never
    // occupied, so the same requestKey is not replayable as a failure.
    expect(provisioner.calls).toHaveLength(1)
    expect(
      (await service.get({ gatewayId: GATEWAY })).operations.some(
        (operation) => operation.requestKey === 'upgrade-plain',
      ),
    ).toBe(false)

    provisioner.results.push({
      state: 'ready',
      releaseDigest: compatible.releaseDigest,
      previousReleaseDigest: v1.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })
    const upgraded = await service.upgrade({
      requestKey: 'upgrade-compatible',
      gatewayId: GATEWAY,
      releaseDigest: compatible.releaseDigest,
    })
    expect(upgraded.gateway.state).toBe('ready')
    expect(upgraded.gateway.currentReleaseDigest).toBe(compatible.releaseDigest)
    expect(upgraded.gateway.previousReleaseDigest).toBe(v1.releaseDigest)
  })

  it('rejects a rollback the current release does not declare compatible and leaves state/pointers untouched', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const v1 = makeGatewayRelease(root, { id: 'fixture-v1' })
    // Same tree, but the current release never declared v1 compatible.
    const v2 = makeGatewayRelease(join(root, 'v2'), { id: 'fixture-v2' })
    const { service, provisioner, home } = makeService(store, {
      releases: [join(root, 'release'), join(root, 'v2', 'release')],
    })
    createLocal(service)
    await seedTargetHome(
      home,
      { manifest: v1, directory: join(root, 'release') },
      { manifest: v2, directory: join(root, 'v2', 'release') },
    )
    provisioner.results.push({
      state: 'ready',
      releaseDigest: v2.releaseDigest,
      previousReleaseDigest: v1.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })
    await service.deploy({
      requestKey: 'deploy-v2',
      gatewayId: GATEWAY,
      releaseDigest: v2.releaseDigest,
    })
    const before = (await service.get({ gatewayId: GATEWAY })).gateway
    expect(before.currentReleaseDigest).toBe(v2.releaseDigest)
    expect(before.previousReleaseDigest).toBe(v1.releaseDigest)

    for (const requestKey of ['rollback-1', 'rollback-2']) {
      await expect(
        service.rollback({ requestKey, gatewayId: GATEWAY }),
      ).rejects.toMatchObject({ code: 'ROLLBACK_INCOMPATIBLE' })
      const after = (await service.get({ gatewayId: GATEWAY })).gateway
      expect(after.state).toBe('ready')
      expect(after.currentReleaseDigest).toBe(v2.releaseDigest)
      expect(after.previousReleaseDigest).toBe(v1.releaseDigest)
      expect(
        (await service.get({ gatewayId: GATEWAY })).operations.some(
          (operation) => operation.requestKey === requestKey,
        ),
      ).toBe(false)
    }
    // A second rejection still reaches the gate (not a stale busy slot).
    expect(provisioner.calls).toHaveLength(1)
  })

  it('rejects rollback when the deployed evidence is missing, tampered or no longer matches the frozen digest', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const v1 = makeGatewayRelease(root, { id: 'fixture-v1' })
    const v2 = makeGatewayRelease(join(root, 'v2'), {
      id: 'fixture-v2',
      compatibleUpTo: [v1.releaseDigest],
    })
    const { service, provisioner, home } = makeService(store, {
      releases: [join(root, 'release'), join(root, 'v2', 'release')],
    })
    createLocal(service)
    await seedTargetHome(
      home,
      { manifest: v1, directory: join(root, 'release') },
      { manifest: v2, directory: join(root, 'v2', 'release') },
    )
    provisioner.results.push({
      state: 'ready',
      releaseDigest: v2.releaseDigest,
      previousReleaseDigest: v1.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })
    await service.deploy({
      requestKey: 'deploy-v2',
      gatewayId: GATEWAY,
      releaseDigest: v2.releaseDigest,
    })
    const layout = gatewayInstallLayout(home)
    const expectRejected = async (requestKey: string): Promise<void> => {
      await expect(
        service.rollback({ requestKey, gatewayId: GATEWAY }),
      ).rejects.toMatchObject({ code: 'ROLLBACK_INCOMPATIBLE' })
      const view = (await service.get({ gatewayId: GATEWAY })).gateway
      expect(view.state).toBe('ready')
      expect(view.currentReleaseDigest).toBe(v2.releaseDigest)
      expect(view.previousReleaseDigest).toBe(v1.releaseDigest)
    }

    // Missing previous manifest.
    rmSync(join(layout.releasesDir, v1.releaseDigest, 'manifest.json'))
    await expectRejected('rollback-missing')

    // Tampered current tree (manifest still present, file no longer matches).
    writeFileSync(join(layout.releasesDir, v2.releaseDigest, 'lib', 'index.js'), 'tampered\n')
    await expectRejected('rollback-tampered')

    // Actual `current` no longer matches the frozen row digest.
    await activateRelease(layout, v1.releaseDigest)
    await expectRejected('rollback-stale-current')
    expect(provisioner.calls).toHaveLength(1)
  })

  it('applies the same gate to ssh-managed evidence and fails closed without both manifests', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const v1 = makeGatewayRelease(root, { id: 'fixture-v1' })
    const v2 = makeGatewayRelease(join(root, 'v2'), {
      id: 'fixture-v2',
      compatibleUpTo: [v1.releaseDigest],
    })
    const limited = makeService(store, { releases: [join(root, 'v2', 'release')] })
    limited.service.create({
      requestKey: 'create-ssh',
      gatewayId: 'gw_ssh',
      deploymentMode: 'ssh-managed',
      routeId: 'route_main',
      host: '203.0.113.9',
      sshUser: 'deploy',
    })
    limited.provisioner.results.push({
      state: 'ready',
      releaseDigest: v2.releaseDigest,
      previousReleaseDigest: v1.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })
    await limited.service.deploy({
      requestKey: 'deploy-ssh',
      gatewayId: 'gw_ssh',
      releaseDigest: v2.releaseDigest,
    })
    // The target manifest is not available for verification on this control.
    await expect(
      limited.service.rollback({ requestKey: 'rollback-limited', gatewayId: 'gw_ssh' }),
    ).rejects.toMatchObject({ code: 'ROLLBACK_INCOMPATIBLE' })
    expect((await limited.service.get({ gatewayId: 'gw_ssh' })).gateway.state).toBe('ready')

    const provisioner = new FakeProvisioner()
    provisioner.inspectResult = {
      reachable: true,
      currentDigest: v2.releaseDigest,
      previousDigest: v1.releaseDigest,
      linkValid: true,
      identity: { gatewayId: 'gw_ssh', deploymentMode: 'ssh-managed' },
      releases: [
        { digest: v2.releaseDigest, verified: true, compatibleUpTo: [v1.releaseDigest] },
        { digest: v1.releaseDigest, verified: true, compatibleUpTo: [] },
      ],
      health: { state: 'ready', rebootPersistent: false, checks: [] },
    }
    provisioner.rollback = () =>
      Promise.resolve({
        state: 'ready',
        releaseDigest: v1.releaseDigest,
        previousReleaseDigest: v2.releaseDigest,
        rebootPersistent: false,
        checks: [],
      })
    // Rebuild with the rollback-only fixture while sharing the repository.
    const fullWithFixture = makeService(store, {
      releases: [join(root, 'release'), join(root, 'v2', 'release')],
      provisioner,
    }).service
    const rolled = await fullWithFixture.rollback({
      requestKey: 'rollback-full',
      gatewayId: 'gw_ssh',
    })
    expect(rolled.gateway.currentReleaseDigest).toBe(v1.releaseDigest)
    expect(rolled.operation.state).toBe('succeeded')
  })

  it('occupies the gateway slot atomically when two operations are prepared concurrently', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const v1 = makeGatewayRelease(root, { id: 'fixture-v1' })
    const v2 = makeGatewayRelease(join(root, 'v2'), {
      id: 'fixture-v2',
      compatibleUpTo: [v1.releaseDigest],
    })
    const { service, provisioner } = makeService(store, {
      releases: [join(root, 'release'), join(root, 'v2', 'release')],
    })
    createLocal(service)
    provisioner.results.push({
      state: 'ready',
      releaseDigest: v1.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })
    await service.deploy({
      requestKey: 'deploy-1',
      gatewayId: GATEWAY,
      releaseDigest: v1.releaseDigest,
    })
    provisioner.results.push({
      state: 'ready',
      releaseDigest: v2.releaseDigest,
      previousReleaseDigest: v1.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })

    const outcomes = await Promise.allSettled([
      service.upgrade({
        requestKey: 'upgrade-a',
        gatewayId: GATEWAY,
        releaseDigest: v2.releaseDigest,
      }),
      service.upgrade({
        requestKey: 'upgrade-b',
        gatewayId: GATEWAY,
        releaseDigest: v2.releaseDigest,
      }),
    ])
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    const rejected = outcomes.filter(
      (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
    )
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toMatchObject({ code: 'OPERATION_BUSY' })
    expect(provisioner.calls).toHaveLength(2)
    const view = (await service.get({ gatewayId: GATEWAY })).gateway
    expect(view.state).toBe('ready')
    expect(view.currentReleaseDigest).toBe(v2.releaseDigest)
  })

  it('never leaves a permanent upgrading state when a preflight check rejects', async () => {
    const root = tempRoot()
    roots.push(root)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const release = makeGatewayRelease(root, { id: 'fixture-v1' })
    const { service, provisioner } = makeService(store, { release: join(root, 'release') })
    createLocal(service)

    await expect(
      service.upgrade({ requestKey: 'upgrade-pending', gatewayId: GATEWAY }),
    ).rejects.toMatchObject({ code: 'OPERATION_BUSY' })
    const rejected = (await service.get({ gatewayId: GATEWAY })).gateway
    expect(rejected.state).toBe('pending')
    expect(
      (await service.get({ gatewayId: GATEWAY })).operations.some(
        (operation) => operation.requestKey === 'upgrade-pending',
      ),
    ).toBe(false)

    // The slot is still free: a valid deploy starts immediately.
    provisioner.results.push({
      state: 'ready',
      releaseDigest: release.releaseDigest,
      rebootPersistent: false,
      checks: [],
    })
    const deployed = await service.deploy({ requestKey: 'deploy-after', gatewayId: GATEWAY })
    expect(deployed.gateway.state).toBe('ready')
  })
})
