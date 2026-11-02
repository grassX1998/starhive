import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '@starhive/contracts'
import { gatewayConfigHash, serializeTargetOperationLock } from './intent.js'
import { processStartTime, SshGatewayProvisioner } from './provisioning.js'
import { packGatewayRelease } from './release-installer.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '../../../..')
const GATEWAY_DIR = join(REPO, 'packages', 'gateway')
const USER = userInfo().username
const HOST = '127.0.0.1'
const PORT = 22

const localSsh = spawnSync(
  'ssh',
  [
    '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=5',
    '-p', String(PORT), `${USER}@${HOST}`, 'true',
  ],
  { encoding: 'utf8', timeout: 15_000 },
)
const available = localSsh.status === 0

const roots: string[] = []
const servers: Server[] = []
const targets: Array<{ provisioner: SshGatewayProvisioner; target: Parameters<SshGatewayProvisioner['stop']>[0] }> = []

afterEach(async () => {
  for (const { provisioner, target } of targets.splice(0)) {
    await provisioner.stop(target).catch(() => undefined)
  }
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  delete process.env.STARHIVE_GATEWAY_SSH_HOME
  delete process.env.STARHIVE_GATEWAY_SSH_PATH
  delete process.env.STARHIVE_GATEWAY_REAL_SSH
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-ssh-live-'))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o755 })
  chmodSync(path, 0o755)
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

function remoteToolPath(root: string): string {
  const dir = join(root, 'remote-tools')
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  for (const tool of [
    'sh', 'mkdir', 'chmod', 'rm', 'mv', 'ln', 'readlink', 'sha256sum', 'stat',
    'sed', 'awk', 'base64', 'cp', 'nohup', 'kill', 'cat', 'true',
  ]) {
    for (const base of ['/usr/bin', '/bin']) {
      const source = join(base, tool)
      if (!existsSync(source)) continue
      try {
        symlinkSync(source, join(dir, tool))
      } catch {
        // already linked
      }
      break
    }
  }
  return dir
}

function sshWrapper(root: string): string {
  const wrapper = join(root, 'ssh-wrapper.cjs')
  writeExecutable(
    wrapper,
    `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const takesValue = new Set(['-o','-p','-l','-i','-F','-P','-S','-J','-c','-m','-O','-Q','-E','-I','-L','-R','-D','-W','-b','-e'])
let i = 0
while (i < args.length) {
  const a = args[i]
  if (a === '--') { i += 1; break }
  if (!a.startsWith('-')) break
  i += takesValue.has(a) ? 2 : 1
}
const remoteHome = process.env.STARHIVE_GATEWAY_SSH_HOME
const remotePath = process.env.STARHIVE_GATEWAY_SSH_PATH
const command = args.slice(i + 1)
const finalArgs = remoteHome && remotePath && command.length > 0
  ? [...args.slice(0, i + 1), 'env', 'HOME=' + remoteHome, 'PATH=' + remotePath, ...command]
  : args
const result = spawnSync(process.env.STARHIVE_GATEWAY_REAL_SSH || 'ssh', finalArgs, { stdio: 'inherit' })
process.exit(result.status === null ? 1 : result.status)
`,
  )
  return wrapper
}

function configFor(backends: { bootstrap: number; mtls: number }, bootstrapPort: number, mtlsPort: number): GatewayConfig {
  return {
    schemaVersion: 1,
    gatewayId: 'gw_remote',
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
    limits: { maxConnections: 32, perConnectionBufferBytes: 8_192, totalBufferBytes: 262_144 },
  }
}

function pack(root: string, id: string): string {
  packGatewayRelease({
    directory: join(root, id),
    gatewayDir: GATEWAY_DIR,
    nodePath: process.execPath,
    id,
  })
  return join(root, id)
}

describe.skipIf(!available)('ssh-managed gateway provisioning over the real local sshd', () => {
  it('deploys, upgrades, rolls back, rejects a changed host key and recovers', async () => {
    const root = tempRoot()
    const remoteHome = join(root, 'remote-home')
    mkdirSync(remoteHome, { recursive: true, mode: 0o700 })
    process.env.STARHIVE_GATEWAY_SSH_HOME = remoteHome
    process.env.STARHIVE_GATEWAY_SSH_PATH = remoteToolPath(root)
    process.env.STARHIVE_GATEWAY_REAL_SSH = 'ssh'
    const knownHosts = join(root, 'gateways', 'known_hosts')
    const backends = { bootstrap: await backend(), mtls: await backend() }
    const bootstrapPort = await freePort()
    const mtlsPort = await freePort()
    const config = configFor(backends, bootstrapPort, mtlsPort)
    const target = {
      gatewayId: 'gw_remote' as const,
      deploymentMode: 'ssh-managed' as const,
      routeId: 'route_main' as const,
      listeners: config.listeners,
      limits: config.limits,
      host: HOST,
      sshUser: USER,
      sshPort: PORT,
    }
    const provisioner = new SshGatewayProvisioner({
      knownHostsPath: knownHosts,
      sshBinary: sshWrapper(root),
      scpBinary: 'scp',
      sshKeyscanBinary: 'ssh-keyscan',
      sshTimeoutMs: 30_000,
      transferTimeoutMs: 120_000,
      healthTimeoutMs: 20_000,
    })
    targets.push({ provisioner, target })
    const input = (releaseDirectory: string, operationId: string) => ({
      target,
      config,
      releaseDirectory,
      operationId,
      ownerControlInstanceId: `ci_${'a'.repeat(32)}`,
    })
    const layout = join(remoteHome, '.local/share/starhive-gateway')
    const lockPath = join(layout, 'state', 'operation.lock')
    const intentFor = (operationId: string) => ({
      schemaVersion: 1 as const,
      operationId,
      gatewayId: target.gatewayId,
      kind: 'upgrade' as const,
      ownerControlInstanceId: input('', operationId).ownerControlInstanceId,
      fromReleaseDigest: null,
      toReleaseDigest: null,
      rollbackTargetDigest: null,
      configSha256: gatewayConfigHash(config),
      stage: 'intent' as const,
      createdAt: new Date().toISOString(),
    })
    // Every mutating provisioner call runs under the target lock, exactly as
    // the service does: beginIntent, mutate, unlock.
    const withLock = async <T>(
      releaseDirectory: string,
      operationId: string,
      run: () => Promise<T>,
    ): Promise<T> => {
      await provisioner.beginIntent(input(releaseDirectory, operationId), intentFor(operationId))
      try {
        return await run()
      } finally {
        await provisioner.endIntent(input(releaseDirectory, operationId)).catch(() => undefined)
      }
    }

    const v1 = pack(root, 'fixture-v1')
    const first = await withLock(v1, 'deploy-1', () =>
      provisioner.deploy(input(v1, 'deploy-1')),
    )
    expect(first.state, JSON.stringify({ checks: first.checks, code: first.errorCode, message: first.errorMessage })).toBe('ready')
    expect(first.rebootPersistent).toBe(false)
    expect(existsSync(knownHosts)).toBe(true)
    expect(readFileSync(knownHosts, 'utf8')).toContain(HOST)
    expect(readFileSync(join(layout, 'config.json'), 'utf8')).toContain('gw_remote')
    expect(
      existsSync(join(remoteHome, '.config/systemd/user/starhive-gateway.service')),
    ).toBe(true)

    const v2 = pack(root, 'fixture-v2')
    const upgraded = await withLock(v2, 'upgrade-1', () =>
      provisioner.upgrade(input(v2, 'upgrade-1')),
    )
    expect(upgraded.state, JSON.stringify({ checks: upgraded.checks, code: upgraded.errorCode, message: upgraded.errorMessage })).toBe('ready')
    expect(upgraded.releaseDigest).not.toBe(first.releaseDigest)

    const rolled = await withLock(v2, 'rollback-1', () =>
      provisioner.restore(input(v2, 'rollback-1'), first.releaseDigest as string),
    )
    expect(
      rolled.state,
      JSON.stringify({ checks: rolled.checks, code: rolled.errorCode, message: rolled.errorMessage }),
    ).toBe('ready')
    expect(rolled.releaseDigest).toBe(first.releaseDigest)

    // B4: only provable death replaces a lock. A dead owner (pid absent from
    // /proc) carries comparable evidence and may be replaced.
    const dead = spawnSync('true')
    const deadPid = dead.pid as number
    expect(deadPid).toBeGreaterThan(0)
    const lock = (operationId: string, pid: number, startTime: string, deadline: number) =>
      serializeTargetOperationLock({
        schemaVersion: 1,
        operationId,
        gatewayId: target.gatewayId,
        ownerControlInstanceId: input('', operationId).ownerControlInstanceId,
        kind: 'upgrade',
        fromReleaseDigest: null,
        toReleaseDigest: null,
        configSha256: gatewayConfigHash(config),
        stage: 'intent',
        controlPid: pid,
        controlStartTime: startTime,
        createdAt: new Date().toISOString(),
        deadline,
      })
    writeFileSync(
      lockPath,
      lock('op_other_dead', deadPid, processStartTime(deadPid) || '1', Date.now() - 1_000),
      { mode: 0o600 },
    )
    await provisioner.beginIntent(input(v2, 'op_dead_lock'), intentFor('op_dead_lock'))
    expect(readFileSync(lockPath, 'utf8')).toContain('"operationId":"op_dead_lock"')
    await provisioner.endIntent(input(v2, 'op_dead_lock'))

    // An unreadable lock is unknown: it is never overwritten, and the
    // operation fails closed.
    writeFileSync(lockPath, '{not-json', { mode: 0o600 })
    await expect(
      provisioner.beginIntent(input(v2, 'op_unreadable'), intentFor('op_unreadable')),
    ).rejects.toThrow(/exit 63/)
    expect(readFileSync(lockPath, 'utf8')).toBe('{not-json')
    rmSync(lockPath, { force: true })

    // A stamp mismatch is a barrier: the mutation aborts before touching
    // config/current, and the foreign lock is left intact.
    writeFileSync(
      lockPath,
      lock('op_other_live', process.pid, processStartTime(process.pid), Date.now() + 60_000),
      { mode: 0o600 },
    )
    const currentBefore = readlinkSync(join(layout, 'current'))
    const stampFailed = await provisioner.deploy(input(v2, 'stamp-fail'))
    expect(stampFailed.state).toBe('failed')
    expect(stampFailed.errorCode).toBe('SSH_UNAVAILABLE')
    expect(readlinkSync(join(layout, 'current'))).toBe(currentBefore)
    expect(readFileSync(lockPath, 'utf8')).toContain('"operationId":"op_other_live"')
    rmSync(lockPath, { force: true })

    // Host key change: never rewrite the file, fail before SSH starts.
    const original = readFileSync(knownHosts, 'utf8')
    const tampered = `${HOST} ssh-ed25519 ${Buffer.from('not-the-real-key').toString('base64')}\n`
    writeFileSync(knownHosts, tampered, { mode: 0o600 })
    const refused = await provisioner.deploy(input(pack(root, 'fixture-v1'), 'deploy-hostkey'))
    expect(refused.state).toBe('failed')
    expect(refused.errorCode).toBe('HOST_KEY_CHANGED')
    // TOFU never rewrites a conflicting entry.
    expect(readFileSync(knownHosts, 'utf8')).toBe(tampered)

    // Restore trust; the API/provisioner path is still alive and can report.
    writeFileSync(knownHosts, original, { mode: 0o600 })
    const restored = await provisioner.status(target)
    expect(restored.state).toBe('ready')

    // Timeout recovery: a hung ssh is killed and mapped to SSH_TIMEOUT.
    const slow = join(root, 'ssh-slow')
    writeExecutable(slow, '#!/bin/sh\nsleep 10\n')
    const timeoutProvisioner = new SshGatewayProvisioner({
      knownHostsPath: join(root, 'slow', 'known_hosts'),
      sshBinary: slow,
      scpBinary: 'scp',
      sshKeyscanBinary: 'ssh-keyscan',
      sshTimeoutMs: 150,
      healthTimeoutMs: 500,
    })
    const timedOut = await timeoutProvisioner.deploy(input(pack(root, 'fixture-v1'), 'deploy-timeout'))
    expect(timedOut.state).toBe('failed')
    expect(timedOut.errorCode).toBe('SSH_TIMEOUT')
  }, 180_000)
})
