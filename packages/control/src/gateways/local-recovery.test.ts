/**
 * Real local-HOME recovery: a real gateway process and real release symlinks,
 * with the database seeded exactly as a crash between target mutation and the
 * terminal row would leave it.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '@starhive/contracts'
import { readReleaseLink } from '@starhive/gateway'
import { resolveGatewaysConfig } from './config.js'
import { gatewayConfigHash, serializeIntent } from './intent.js'
import { LocalGatewayProvisioner } from './provisioning.js'
import { gatewayInstallLayout, packGatewayRelease, readGatewayReleaseManifest } from './release-installer.js'
import { GatewayService } from './service.js'
import { tempGatewayStore, type TempGatewayStore } from './test-helpers.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '../../../..')
const GATEWAY_DIR = join(REPO, 'packages', 'gateway')
const OWNER = `ci_${'a'.repeat(32)}`
const GATEWAY = 'gw_local'
const ROUTE = 'route_main'

const roots: string[] = []
const servers: Server[] = []
const provisioners: LocalGatewayProvisioner[] = []
const stores: TempGatewayStore[] = []

afterEach(async () => {
  for (const provisioner of provisioners.splice(0)) {
    await provisioner.stop().catch(() => undefined)
  }
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-local-recovery-'))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('no port'))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

async function backend(): Promise<number> {
  const server = createServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no backend port')
  return address.port
}

function pack(root: string, id: string, compatibleUpTo: readonly string[] = []): string {
  packGatewayRelease({
    directory: join(root, id),
    gatewayDir: GATEWAY_DIR,
    nodePath: process.execPath,
    id,
    compatibleUpTo,
  })
  return join(root, id)
}

function configFor(backends: { bootstrap: number; mtls: number }, bootstrapPort: number, mtlsPort: number): GatewayConfig {
  return {
    schemaVersion: 1,
    gatewayId: GATEWAY,
    listeners: [
      {
        bind: '127.0.0.1',
        port: bootstrapPort,
        routeId: ROUTE,
        service: 'bootstrap',
        target: { host: '127.0.0.1', port: backends.bootstrap },
      },
      {
        bind: '127.0.0.1',
        port: mtlsPort,
        routeId: ROUTE,
        service: 'mtls',
        target: { host: '127.0.0.1', port: backends.mtls },
      },
    ],
    limits: { maxConnections: 32, perConnectionBufferBytes: 8_192, totalBufferBytes: 262_144 },
  }
}

function seedCrash(
  store: TempGatewayStore,
  config: GatewayConfig,
  options: {
    operationId: string
    from: string
    to: string
    current?: string
    previous?: string | null
  },
): void {
  const now = new Date(0).toISOString()
  const intent = {
    schemaVersion: 1 as const,
    operationId: options.operationId,
    gatewayId: GATEWAY,
    kind: 'upgrade' as const,
    ownerControlInstanceId: OWNER,
    fromReleaseDigest: options.from,
    toReleaseDigest: options.to,
    rollbackTargetDigest: options.from,
    configSha256: gatewayConfigHash(config),
    stage: 'intent' as const,
    createdAt: now,
  }
  store.store.withTx(() => {
    store.repo.run(
      'insert_gateway',
      GATEWAY,
      'local-managed',
      'upgrading',
      OWNER,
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
      options.current ?? options.from,
      options.previous ?? null,
      0,
      '[]',
      now,
      GATEWAY,
    )
    store.repo.run('insert_gateway_operation', options.operationId, GATEWAY, 'upgrade', 'web_user:web', `request-${options.operationId}`, 'c'.repeat(64), options.from, null, now, now)
    store.repo.run(
      'set_gateway_operation_intent',
      options.to,
      OWNER,
      'intent',
      intent.configSha256,
      options.from,
      JSON.stringify(intent),
      now,
      options.operationId,
    )
  })
}

function makeService(store: TempGatewayStore, home: string, config: GatewayConfig): GatewayService {
  const root = roots.at(-1) as string
  const resolved = resolveGatewaysConfig(
    {
      enabled: true,
      gatewayHome: home,
      releaseDirectories: [],
      bindHost: '127.0.0.1',
      bootstrapPort: config.listeners[0]?.port ?? 18_843,
      mtlsPort: config.listeners[1]?.port ?? 18_844,
      controlBootstrapPort: config.listeners[0]?.target.port ?? 18_792,
      controlMtlsPort: config.listeners[1]?.target.port ?? 18_791,
      serviceManager: 'nohup',
      healthTimeoutMs: 10_000,
    },
    { storeHome: store.store.home, envHome: root },
  )
  return new GatewayService({
    store: store.store,
    repo: store.repo,
    config: resolved,
    principal: { kind: 'web_user', userId: 'web' },
  })
}

async function deployTwo(
  root: string,
  home: string,
  config: GatewayConfig,
  options: { upgrade?: boolean } = {},
): Promise<{
  provisioner: LocalGatewayProvisioner
  digest1: string
  digest2: string
}> {
  const v1Dir = pack(root, 'fixture-v1')
  const manifest1 = readGatewayReleaseManifest(v1Dir)
  const provisioner = new LocalGatewayProvisioner({
    home,
    serviceManager: 'nohup',
    healthTimeoutMs: 10_000,
  })
  provisioners.push(provisioner)
  const target = {
    gatewayId: GATEWAY as never,
    deploymentMode: 'local-managed' as const,
    routeId: ROUTE as never,
    listeners: config.listeners,
    limits: config.limits,
  }
  const input = (releaseDirectory: string, operationId: string) => ({
    target,
    config,
    releaseDirectory,
    operationId,
    ownerControlInstanceId: OWNER,
  })
  const first = await provisioner.deploy(input(v1Dir, 'op-v1'))
  expect(first.state).toBe('ready')
  if (options.upgrade === false) {
    return { provisioner, digest1: manifest1.releaseDigest, digest2: '' }
  }
  const v2Dir = pack(root, 'fixture-v2', [manifest1.releaseDigest])
  const manifest2 = readGatewayReleaseManifest(v2Dir)
  const second = await provisioner.upgrade(input(v2Dir, 'op-v2'))
  expect(second.state).toBe('ready')
  return {
    provisioner,
    digest1: manifest1.releaseDigest,
    digest2: manifest2.releaseDigest,
  }
}

describe('real local gateway recovery', () => {
  it('completes an already-switched healthy release without reinstalling it', async () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const backends = { bootstrap: await backend(), mtls: await backend() }
    const config = configFor(backends, await freePort(), await freePort())
    const { digest1, digest2 } = await deployTwo(root, home, config)
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const service = makeService(store, home, config)
    seedCrash(store, config, {
      operationId: 'gop_local_switched',
      from: digest1,
      to: digest2,
      // The database still records the pre-switch release: the crash happened
      // after the real target switched and became healthy.
      current: digest1,
    })

    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('switched-succeeded')
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(digest2)
    expect(row?.previous_release_digest).toBe(digest1)
    const layout = gatewayInstallLayout(home)
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${digest2}`)
  }, 120_000)

  it('directed-restores the frozen from release when the switched candidate process is down', async () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const backends = { bootstrap: await backend(), mtls: await backend() }
    const config = configFor(backends, await freePort(), await freePort())
    const { provisioner, digest1, digest2 } = await deployTwo(root, home, config)
    // Candidate is in place but not running: the failure is the candidate's,
    // not a backend outage.
    await provisioner.stop()
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const service = makeService(store, home, config)
    seedCrash(store, config, {
      operationId: 'gop_local_restore',
      from: digest1,
      to: digest2,
      current: digest1,
    })

    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('restored-frozen')
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(digest1)
    expect(row?.previous_release_digest).toBe(digest2)
    const layout = gatewayInstallLayout(home)
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${digest1}`)
    expect(store.repo.get('get_gateway_operation', 'gop_local_restore')?.state).toBe('failed')

    // The restored process must answer health: a second scan has nothing to do.
    const status = await service.status({ gatewayId: GATEWAY })
    expect(status.state).toBe('ready')
    const second = await service.recoverInterrupted()
    expect(second.entries).toEqual([])
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${digest1}`)
  }, 180_000)

  it('keeps a healthy pre-switch release ready after a crash before the switch', async () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const backends = { bootstrap: await backend(), mtls: await backend() }
    const config = configFor(backends, await freePort(), await freePort())
    const { digest1 } = await deployTwo(root, home, config, { upgrade: false })
    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    const service = makeService(store, home, config)
    seedCrash(store, config, {
      operationId: 'gop_local_before',
      from: digest1,
      to: 'f'.repeat(64),
      current: digest1,
    })
    const report = await service.recoverInterrupted()
    expect(report.entries[0]?.outcome).toBe('not-switched-ready')
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(digest1)
    expect(store.repo.get('get_gateway_operation', 'gop_local_before')?.state).toBe('failed')
  }, 120_000)
})
