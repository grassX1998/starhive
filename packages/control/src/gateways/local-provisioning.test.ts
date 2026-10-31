import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '@starhive/contracts'
import { LocalGatewayProvisioner } from './provisioning.js'
import { packGatewayRelease } from './release-installer.js'
import { writeMode } from './test-helpers.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '../../../..')
const GATEWAY_DIR = join(REPO, 'packages', 'gateway')

const roots: string[] = []
const servers: Server[] = []
const provisioners: LocalGatewayProvisioner[] = []

afterEach(async () => {
  for (const provisioner of provisioners.splice(0)) {
    await provisioner.stop().catch(() => undefined)
  }
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-local-'))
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

function configFor(gatewayId: string, bootstrapPort: number, mtlsPort: number, backends: { bootstrap: number; mtls: number }): GatewayConfig {
  return {
    schemaVersion: 1,
    gatewayId,
    listeners: [
      {
        bind: '127.0.0.1',
        port: bootstrapPort,
        routeId: 'route_main',
        service: 'bootstrap',
        target: { host: '127.0.0.1', port: backends.bootstrap },
      },
      {
        bind: '127.0.0.1',
        port: mtlsPort,
        routeId: 'route_main',
        service: 'mtls',
        target: { host: '127.0.0.1', port: backends.mtls },
      },
    ],
    limits: { maxConnections: 64, perConnectionBufferBytes: 16_384, totalBufferBytes: 1_048_576 },
  }
}

function release(root: string, id: string): string {
  packGatewayRelease({
    directory: join(root, id),
    gatewayDir: GATEWAY_DIR,
    nodePath: process.execPath,
    id,
  })
  return join(root, id)
}

describe('local-managed provisioning with a real gateway process', () => {
  it('publishes, activates, health-checks, upgrades and rolls back', async () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const backends = { bootstrap: await backend(), mtls: await backend() }
    const bootstrapPort = await freePort()
    const mtlsPort = await freePort()
    const config = configFor('gw_local', bootstrapPort, mtlsPort, backends)
    const provisioner = new LocalGatewayProvisioner({
      home,
      serviceManager: 'nohup',
      healthTimeoutMs: 15_000,
    })
    provisioners.push(provisioner)

    const input = (releaseDirectory: string, operationId: string) => ({
      target: {
        gatewayId: 'gw_local' as const,
        deploymentMode: 'local-managed' as const,
        routeId: 'route_main' as const,
        listeners: config.listeners,
        limits: config.limits,
      },
      config,
      releaseDirectory,
      operationId,
      ownerControlInstanceId: `ci_${'a'.repeat(32)}`,
    })

    const v1 = release(root, 'fixture-v1')
    const first = await provisioner.deploy(input(v1, 'deploy-1'))
    expect(first.state, JSON.stringify(first.checks)).toBe('ready')
    expect(first.rebootPersistent).toBe(false)
    expect(first.checks.filter((check) => check.name !== 'reboot-persistent').every((check) => check.ok)).toBe(true)
    expect(first.checks.find((check) => check.name === 'reboot-persistent')?.ok).toBe(false)
    expect(first.checks.map((check) => check.name)).toContain('listener:bootstrap')
    expect(first.checks.map((check) => check.name)).toContain('backend:mtls')

    const layout = join(home, '.local', 'share', 'starhive-gateway')
    expect(statSync(join(layout, 'config.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(layout, 'identity')).mode & 0o777).toBe(0o600)
    expect(statSync(join(layout, 'state', 'gateway.sock')).mode & 0o777).toBe(0o600)
    expect(existsSync(join(layout, 'releases', first.releaseDigest as string, 'app', 'gateway.mjs'))).toBe(true)
    expect(
      existsSync(join(home, '.config', 'systemd', 'user', 'starhive-gateway.service')),
    ).toBe(true)
    const identity = JSON.parse(readFileSync(join(layout, 'identity'), 'utf8')) as {
      gatewayId: string
      deploymentMode: string
    }
    expect(identity).toMatchObject({ gatewayId: 'gw_local', deploymentMode: 'local-managed' })

    const status = await provisioner.status(input(v1, 'status').target)
    expect(status.state).toBe('ready')
    expect(status.releaseDigest).toBe(first.releaseDigest)

    const v2 = release(root, 'fixture-v2')
    const upgraded = await provisioner.upgrade(input(v2, 'upgrade-1'))
    expect(upgraded.state, JSON.stringify(upgraded.checks)).toBe('ready')
    expect(upgraded.releaseDigest).not.toBe(first.releaseDigest)
    expect(upgraded.previousReleaseDigest).toBe(first.releaseDigest)

    const rolled = await provisioner.rollback(input(v1, 'rollback-1'))
    expect(rolled.state, JSON.stringify(rolled.checks)).toBe('ready')
    expect(rolled.releaseDigest).toBe(first.releaseDigest)

    const reconfigured = await provisioner.applyConfig(input(v1, 'config-1'))
    expect(reconfigured.state, JSON.stringify(reconfigured.checks)).toBe('ready')
    expect(reconfigured.releaseDigest).toBe(first.releaseDigest)

    await provisioner.stop()
    const stopped = await provisioner.status(input(v1, 'status-2').target)
    expect(stopped.state).toBe('unavailable')
  }, 60_000)

  it('restores the previous release when an upgrade process fails health', async () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const backends = { bootstrap: await backend(), mtls: await backend() }
    const bootstrapPort = await freePort()
    const mtlsPort = await freePort()
    const config = configFor('gw_local', bootstrapPort, mtlsPort, backends)
    const provisioner = new LocalGatewayProvisioner({ home, serviceManager: 'nohup', healthTimeoutMs: 8_000 })
    provisioners.push(provisioner)
    const target = {
      gatewayId: 'gw_local' as const,
      deploymentMode: 'local-managed' as const,
      routeId: 'route_main' as const,
      listeners: config.listeners,
      limits: config.limits,
    }
    const good = release(root, 'good-v1')
    const deployed = await provisioner.deploy({
      target,
      config,
      releaseDirectory: good,
      operationId: 'deploy-good',
      ownerControlInstanceId: `ci_${'a'.repeat(32)}`,
    })
    expect(deployed.state, JSON.stringify(deployed.checks)).toBe('ready')

    // A release that starts and exits immediately: the unit/process is valid,
    // but the health check can never pass.
    const badDir = join(root, 'bad-package')
    writeMode(join(badDir, 'lib', 'index.js'), 'export {}\n', 0o644)
    writeMode(join(badDir, 'app', 'gateway.mjs'), 'process.exit(1)\n', 0o755)
    writeMode(join(badDir, 'assets', 'starhive-gateway.service'), '[Unit]\n', 0o644)
    const bad = join(root, 'bad-release')
    packGatewayRelease({
      directory: bad,
      gatewayDir: badDir,
      nodePath: process.execPath,
      id: 'bad-v2',
    })
    const upgraded = await provisioner.upgrade({
      target,
      config,
      releaseDirectory: bad,
      operationId: 'upgrade-bad',
      ownerControlInstanceId: `ci_${'a'.repeat(32)}`,
    })
    expect(upgraded.errorCode).toBe('UPGRADE_ROLLED_BACK')
    expect(upgraded.state).toBe('ready')
    expect(upgraded.releaseDigest).toBe(deployed.releaseDigest)
    const status = await provisioner.status(target)
    expect(status.state).toBe('ready')
    expect(status.releaseDigest).toBe(deployed.releaseDigest)
  }, 60_000)

  it('fails health when the control backends are not listening' , async () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const bootstrapPort = await freePort()
    const mtlsPort = await freePort()
    const config = configFor('gw_local', bootstrapPort, mtlsPort, {
      bootstrap: 1,
      mtls: 1,
    })
    const provisioner = new LocalGatewayProvisioner({ home, serviceManager: 'nohup', healthTimeoutMs: 2_000 })
    provisioners.push(provisioner)
    const result = await provisioner.deploy({
      target: {
        gatewayId: 'gw_local',
        deploymentMode: 'local-managed',
        routeId: 'route_main',
        listeners: config.listeners,
        limits: config.limits,
      },
      config,
      releaseDirectory: release(root, 'fixture-down'),
      operationId: 'deploy-down',
      ownerControlInstanceId: `ci_${'a'.repeat(32)}`,
    })
    expect(result.state).toBe('failed')
    expect(result.checks.some((check) => !check.ok)).toBe(true)
    expect(result.errorCode).toBeDefined()
  }, 60_000)
})
