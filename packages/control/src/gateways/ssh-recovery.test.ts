/**
 * Real loopback-SSH recovery matrix (gateway-plan §5 step 2): the control runs
 * the same startup scan against a real local sshd and a real remote HOME. The
 * remote inspect helper verifies identity/owner/links/manifests/config and the
 * actual process, replacing the local `releaseDirectories` fallback.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '@starhive/contracts'
import { readReleaseLink } from '@starhive/gateway'
import { resolveGatewaysConfig } from './config.js'
import { gatewayConfigHash, serializeIntent, serializeTargetOperationLock } from './intent.js'
import {
  processStartTime,
  SshGatewayProvisioner,
  type GatewayDeploymentTarget,
} from './provisioning.js'
import {
  activateRelease,
  gatewayInstallLayout,
  packGatewayRelease,
  readGatewayReleaseManifest,
} from './release-installer.js'
import { GatewayService } from './service.js'
import { tempGatewayStore, type TempGatewayStore } from './test-helpers.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '../../../..')
const GATEWAY_DIR = join(REPO, 'packages', 'gateway')
const USER = userInfo().username
const HOST = '127.0.0.1'
const PORT = 22
const OWNER = `ci_${'a'.repeat(32)}`
const GATEWAY = 'gw_remote'
const ROUTE = 'route_main'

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
const stops: Array<() => Promise<void>> = []
const stores: TempGatewayStore[] = []

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  delete process.env.STARHIVE_GATEWAY_SSH_HOME
  delete process.env.STARHIVE_GATEWAY_SSH_PATH
  delete process.env.STARHIVE_GATEWAY_REAL_SSH
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-ssh-recovery-'))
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
    'sed', 'awk', 'base64', 'cp', 'nohup', 'kill', 'cat', 'true', 'date', 'head',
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

function createGatewayRow(store: TempGatewayStore, config: GatewayConfig): void {
  const now = new Date(0).toISOString()
  store.store.withTx(() => {
    store.repo.run(
      'insert_gateway',
      GATEWAY,
      'ssh-managed',
      'pending',
      OWNER,
      ROUTE,
      JSON.stringify(config.listeners),
      JSON.stringify(config.limits),
      HOST,
      USER,
      PORT,
      null,
      now,
      now,
    )
    store.repo.run('update_gateway_state', 'ready', now, null, now, GATEWAY)
  })
}

function seedCrash(
  store: TempGatewayStore,
  config: GatewayConfig,
  options: {
    operationId: string
    from: string
    to: string
    current: string
    previous: string | null
  },
): void {
  const now = new Date().toISOString()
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
      'update_gateway_deployment',
      options.current,
      options.previous,
      0,
      '[]',
      now,
      GATEWAY,
    )
    store.repo.run('update_gateway_state', 'upgrading', now, null, now, GATEWAY)
    store.repo.run(
      'insert_gateway_operation',
      options.operationId,
      GATEWAY,
      'upgrade',
      'web_user:web',
      `request-${options.operationId}`,
      'c'.repeat(64),
      options.from,
      null,
      now,
      now,
    )
    store.repo.run(
      'set_gateway_operation_intent',
      options.to,
      OWNER,
      'intent',
      intent.configSha256,
      options.from,
      serializeIntent(intent),
      now,
      options.operationId,
    )
  })
}

function makeService(
  store: TempGatewayStore,
  root: string,
  knownHostsPath: string,
  sshBinary: string,
): GatewayService {
  const resolved = resolveGatewaysConfig(
    {
      enabled: true,
      knownHostsPath,
      sshBinary,
      scpBinary: 'scp',
      sshKeyscanBinary: 'ssh-keyscan',
      sshTimeoutMs: 30_000,
      transferTimeoutMs: 120_000,
      healthTimeoutMs: 20_000,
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

describe.skipIf(!available)('real loopback SSH recovery matrix', () => {
  it('inspects remote evidence, converges healthy switches, restores a frozen release, and refuses live/conflicting targets', async () => {
    const root = tempRoot()
    const remoteHome = join(root, 'remote-home')
    mkdirSync(remoteHome, { recursive: true, mode: 0o700 })
    process.env.STARHIVE_GATEWAY_SSH_HOME = remoteHome
    process.env.STARHIVE_GATEWAY_SSH_PATH = remoteToolPath(root)
    process.env.STARHIVE_GATEWAY_REAL_SSH = 'ssh'
    const knownHosts = join(root, 'gateways', 'known_hosts')
    const backends = { bootstrap: await backend(), mtls: await backend() }
    const config = configFor(backends, await freePort(), await freePort())
    const target: GatewayDeploymentTarget = {
      gatewayId: GATEWAY as never,
      deploymentMode: 'ssh-managed',
      routeId: ROUTE as never,
      listeners: config.listeners,
      limits: config.limits,
      host: HOST,
      sshUser: USER,
      sshPort: PORT,
    }
    const options = {
      knownHostsPath: knownHosts,
      sshBinary: sshWrapper(root),
      scpBinary: 'scp',
      sshKeyscanBinary: 'ssh-keyscan',
      sshTimeoutMs: 30_000,
      transferTimeoutMs: 120_000,
      healthTimeoutMs: 20_000,
    }
    const provisioner = new SshGatewayProvisioner(options)
    stops.push(() => provisioner.stop(target))

    const v1Dir = pack(root, 'fixture-v1')
    const v1 = readGatewayReleaseManifest(v1Dir)
    const v2Dir = pack(root, 'fixture-v2', [v1.releaseDigest])
    const v2 = readGatewayReleaseManifest(v2Dir)
    const input = (releaseDirectory: string, operationId: string) => ({
      target,
      config,
      releaseDirectory,
      operationId,
      ownerControlInstanceId: OWNER,
    })
    const intentFor = (operationId: string) => ({
      schemaVersion: 1 as const,
      operationId,
      gatewayId: GATEWAY,
      kind: 'upgrade' as const,
      ownerControlInstanceId: OWNER,
      fromReleaseDigest: null,
      toReleaseDigest: null,
      rollbackTargetDigest: null,
      configSha256: gatewayConfigHash(config),
      stage: 'intent' as const,
      createdAt: new Date().toISOString(),
    })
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
    const first = await withLock(v1Dir, 'op-v1', () => provisioner.deploy(input(v1Dir, 'op-v1')))
    expect(first.state, JSON.stringify(first.checks)).toBe('ready')
    const second = await withLock(v2Dir, 'op-v2', () =>
      provisioner.upgrade(input(v2Dir, 'op-v2')),
    )
    expect(second.state, JSON.stringify(second.checks)).toBe('ready')
    const layout = gatewayInstallLayout(remoteHome)
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v2.releaseDigest}`)

    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    createGatewayRow(store, config)
    const service = makeService(store, root, knownHosts, options.sshBinary)

    // 1) Crash after the switch and health, before the terminal row.
    seedCrash(store, config, {
      operationId: 'gop_ssh_switched',
      from: v1.releaseDigest,
      to: v2.releaseDigest,
      current: v1.releaseDigest,
      previous: null,
    })
    const switched = await service.recoverInterrupted()
    expect(switched.entries[0]?.outcome).toBe('switched-succeeded')
    let row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(v2.releaseDigest)
    expect(row?.previous_release_digest).toBe(v1.releaseDigest)

    // 2) Crash after the switch but the candidate process is down: directed
    // restore of the frozen `from` over the same SSH transport.
    await provisioner.stop(target)
    seedCrash(store, config, {
      operationId: 'gop_ssh_restore',
      from: v1.releaseDigest,
      to: v2.releaseDigest,
      current: v1.releaseDigest,
      previous: v2.releaseDigest,
    })
    const restored = await service.recoverInterrupted()
    expect(restored.entries[0]?.outcome).toBe('restored-frozen')
    row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(v1.releaseDigest)
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v1.releaseDigest}`)
    const healthy = await service.status({ gatewayId: GATEWAY })
    expect(healthy.state).toBe('ready')

    // 3) A live target lock from another operation blocks all mutation.
    writeFileSync(
      join(layout.stateDir, 'operation.lock'),
      serializeTargetOperationLock({
        schemaVersion: 1,
        operationId: 'gop_other_worker',
        gatewayId: GATEWAY,
        ownerControlInstanceId: OWNER,
        kind: 'upgrade',
        fromReleaseDigest: v1.releaseDigest,
        toReleaseDigest: v2.releaseDigest,
        configSha256: gatewayConfigHash(config),
        stage: 'switching',
        controlPid: process.pid,
        controlStartTime: processStartTime(process.pid),
        createdAt: new Date().toISOString(),
        deadline: Date.now() + 120_000,
      }),
      { mode: 0o600 },
    )
    seedCrash(store, config, {
      operationId: 'gop_ssh_worker_alive',
      from: v1.releaseDigest,
      to: v2.releaseDigest,
      current: v1.releaseDigest,
      previous: v2.releaseDigest,
    })
    const alive = await service.recoverInterrupted()
    expect(alive.entries[0]?.outcome).toBe('worker-alive')
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v1.releaseDigest}`)
    expect(store.repo.get('get_gateway_operation', 'gop_ssh_worker_alive')?.state).toBe('running')
    rmSync(join(layout.stateDir, 'operation.lock'), { force: true })
    store.store.withTx(() =>
      store.repo.run(
        'finish_gateway_operation',
        'failed',
        'RECOVERY_REQUIRED',
        new Date().toISOString(),
        'gop_ssh_worker_alive',
      ),
    )

    // 4) Host-key conflict fails closed without touching the remote target.
    const originalKnownHosts = readFileSync(knownHosts, 'utf8')
    writeFileSync(
      knownHosts,
      `${HOST} ssh-ed25519 ${Buffer.from('conflicting-key').toString('base64')}\n`,
      { mode: 0o600 },
    )
    seedCrash(store, config, {
      operationId: 'gop_ssh_hostkey',
      from: v1.releaseDigest,
      to: v2.releaseDigest,
      current: v1.releaseDigest,
      previous: v2.releaseDigest,
    })
    const conflict = await service.recoverInterrupted()
    expect(conflict.entries[0]?.outcome).toBe('recovery-required')
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v1.releaseDigest}`)
    expect(store.repo.get('get_gateway_operation', 'gop_ssh_hostkey')?.state).toBe('failed')
    writeFileSync(knownHosts, originalKnownHosts, { mode: 0o600 })
  }, 300_000)

  it('uses target-side lock/process evidence for SSH recovery and a directed rollback', async () => {
    const root = tempRoot()
    const remoteHome = join(root, 'remote-home')
    mkdirSync(remoteHome, { recursive: true, mode: 0o700 })
    process.env.STARHIVE_GATEWAY_SSH_HOME = remoteHome
    process.env.STARHIVE_GATEWAY_SSH_PATH = remoteToolPath(root)
    process.env.STARHIVE_GATEWAY_REAL_SSH = 'ssh'
    const knownHosts = join(root, 'gateways', 'known_hosts')
    const backends = { bootstrap: await backend(), mtls: await backend() }
    const config = configFor(backends, await freePort(), await freePort())
    const target: GatewayDeploymentTarget = {
      gatewayId: GATEWAY as never,
      deploymentMode: 'ssh-managed',
      routeId: ROUTE as never,
      listeners: config.listeners,
      limits: config.limits,
      host: HOST,
      sshUser: USER,
      sshPort: PORT,
    }
    const options = {
      knownHostsPath: knownHosts,
      sshBinary: sshWrapper(root),
      scpBinary: 'scp',
      sshKeyscanBinary: 'ssh-keyscan',
      sshTimeoutMs: 30_000,
      transferTimeoutMs: 120_000,
      healthTimeoutMs: 20_000,
    }
    const provisioner = new SshGatewayProvisioner(options)
    stops.push(() => provisioner.stop(target))
    const input = (releaseDirectory: string, operationId: string) => ({
      target,
      config,
      releaseDirectory,
      operationId,
      ownerControlInstanceId: OWNER,
    })
    const intentFor = (operationId: string) => ({
      schemaVersion: 1 as const,
      operationId,
      gatewayId: GATEWAY,
      kind: 'upgrade' as const,
      ownerControlInstanceId: OWNER,
      fromReleaseDigest: null,
      toReleaseDigest: null,
      rollbackTargetDigest: null,
      configSha256: gatewayConfigHash(config),
      stage: 'intent' as const,
      createdAt: new Date().toISOString(),
    })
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

    const v1 = readGatewayReleaseManifest(pack(root, 'fix-v1'))
    const v2 = readGatewayReleaseManifest(pack(root, 'fix-v2', [v1.releaseDigest]))
    const v3 = readGatewayReleaseManifest(pack(root, 'fix-v3', [v2.releaseDigest]))
    expect(
      (
        await withLock(join(root, 'fix-v1'), 'op-1', () =>
          provisioner.deploy(input(join(root, 'fix-v1'), 'op-1')),
        )
      ).state,
    ).toBe('ready')
    expect(
      (
        await withLock(join(root, 'fix-v2'), 'op-2', () =>
          provisioner.upgrade(input(join(root, 'fix-v2'), 'op-2')),
        )
      ).state,
    ).toBe('ready')
    expect(
      (
        await withLock(join(root, 'fix-v3'), 'op-3', () =>
          provisioner.upgrade(input(join(root, 'fix-v3'), 'op-3')),
        )
      ).state,
    ).toBe('ready')
    // Current v2 / previous v3, process running v2.
    expect(
      (
        await withLock(join(root, 'fix-v3'), 'op-4', () =>
          provisioner.restore(input(join(root, 'fix-v3'), 'op-4'), v2.releaseDigest),
        )
      ).state,
    ).toBe('ready')
    const layout = gatewayInstallLayout(remoteHome)
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v2.releaseDigest}`)
    expect(await readReleaseLink(layout.previousLink)).toBe(`releases/${v3.releaseDigest}`)

    const store = tempGatewayStore(join(root, 'store'))
    stores.push(store)
    createGatewayRow(store, config)
    store.store.withTx(() =>
      store.repo.run(
        'update_gateway_deployment',
        v2.releaseDigest,
        v1.releaseDigest,
        0,
        '[]',
        new Date().toISOString(),
        GATEWAY,
      ),
    )
    const service = makeService(store, root, knownHosts, options.sshBinary)
    const writeLock = (lock: {
      operationId: string
      pid: number
      startTime: string
      deadline: number
    }): void => {
      writeFileSync(
        join(layout.stateDir, 'operation.lock'),
        serializeTargetOperationLock({
          schemaVersion: 1,
          operationId: lock.operationId,
          gatewayId: GATEWAY,
          ownerControlInstanceId: OWNER,
          kind: 'upgrade',
          fromReleaseDigest: v1.releaseDigest,
          toReleaseDigest: v2.releaseDigest,
          configSha256: gatewayConfigHash(config),
          stage: 'switching',
          controlPid: lock.pid,
          controlStartTime: lock.startTime,
          createdAt: new Date().toISOString(),
          deadline: lock.deadline,
        }),
        { mode: 0o600 },
      )
    }
    const finish = (operationId: string): void => {
      store.store.withTx(() =>
        store.repo.run(
          'finish_gateway_operation',
          'failed',
          'RECOVERY_REQUIRED',
          new Date().toISOString(),
          operationId,
        ),
      )
    }

    // B4a: a live target-side worker blocks recovery even with an expired
    // lease, because liveness is read from the target, not the control.
    const worker = spawn('sleep', ['300'], { stdio: 'ignore' })
    stops.push(async () => {
      worker.kill('SIGKILL')
    })
    await once(worker, 'spawn')
    const workerPid = worker.pid as number
    const workerStart = processStartTime(workerPid)
    expect(workerStart.length).toBeGreaterThan(0)
    writeLock({
      operationId: 'gop_remote_worker',
      pid: workerPid,
      startTime: workerStart,
      deadline: Date.now() - 1_000,
    })
    seedCrash(store, config, {
      operationId: 'gop_ssh_live_lock',
      from: v1.releaseDigest,
      to: v2.releaseDigest,
      current: v2.releaseDigest,
      previous: v3.releaseDigest,
    })
    const live = await service.recoverInterrupted()
    expect(live.entries[0]?.outcome).toBe('worker-alive')
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v2.releaseDigest}`)
    expect(store.repo.get('get_gateway_operation', 'gop_ssh_live_lock')?.state).toBe('running')
    rmSync(join(layout.stateDir, 'operation.lock'), { force: true })
    finish('gop_ssh_live_lock')

    // B4b: an unreadable lock is never overwritten; recovery fails closed.
    writeFileSync(join(layout.stateDir, 'operation.lock'), '{not-json', { mode: 0o600 })
    seedCrash(store, config, {
      operationId: 'gop_ssh_unreadable_lock',
      from: v1.releaseDigest,
      to: v2.releaseDigest,
      current: v2.releaseDigest,
      previous: v3.releaseDigest,
    })
    const unreadable = await service.recoverInterrupted()
    expect(unreadable.entries[0]?.outcome).toBe('recovery-required')
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v2.releaseDigest}`)
    expect(store.repo.get('get_gateway_operation', 'gop_ssh_unreadable_lock')?.state).toBe('failed')
    rmSync(join(layout.stateDir, 'operation.lock'), { force: true })

    // B4c: a provably dead worker no longer blocks convergence.
    const dead = spawn('true', [], { stdio: 'ignore' })
    await once(dead, 'spawn')
    const deadPid = dead.pid as number
    const deadStart = processStartTime(deadPid)
    await once(dead, 'exit')
    writeLock({
      operationId: 'gop_dead_worker',
      pid: deadPid,
      startTime: deadStart.length > 0 ? deadStart : '1',
      deadline: Date.now() - 1_000,
    })
    seedCrash(store, config, {
      operationId: 'gop_ssh_dead_lock',
      from: v1.releaseDigest,
      to: v2.releaseDigest,
      current: v2.releaseDigest,
      previous: v3.releaseDigest,
    })
    const deadLock = await service.recoverInterrupted()
    expect(deadLock.entries[0]?.outcome).toBe('switched-succeeded')
    expect(store.repo.get('get_gateway', GATEWAY)?.state).toBe('ready')
    rmSync(join(layout.stateDir, 'operation.lock'), { force: true })

    // B5: the remote previous pointer was moved to another verified release.
    // The frozen rollback target is v1, so the gate refuses and nothing moves.
    store.store.withTx(() =>
      store.repo.run(
        'update_gateway_deployment',
        v2.releaseDigest,
        v1.releaseDigest,
        0,
        '[]',
        new Date().toISOString(),
        GATEWAY,
      ),
    )
    await activateRelease(layout, v1.releaseDigest)
    await activateRelease(layout, v3.releaseDigest)
    await activateRelease(layout, v2.releaseDigest)
    expect(await readReleaseLink(layout.previousLink)).toBe(`releases/${v3.releaseDigest}`)
    await expect(
      service.rollback({ requestKey: 'rollback-tampered', gatewayId: GATEWAY }),
    ).rejects.toMatchObject({ code: 'ROLLBACK_INCOMPATIBLE' })
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v2.releaseDigest}`)
    const row = store.repo.get('get_gateway', GATEWAY)
    expect(row?.state).toBe('ready')
    expect(row?.current_release_digest).toBe(v2.releaseDigest)
    expect(row?.previous_release_digest).toBe(v1.releaseDigest)

    // With the remote evidence matching the frozen intent, rollback activates
    // the frozen digest directly (never the remote previous pointer).
    await activateRelease(layout, v1.releaseDigest)
    await activateRelease(layout, v2.releaseDigest)
    expect(await readReleaseLink(layout.previousLink)).toBe(`releases/${v1.releaseDigest}`)
    const rolled = await service.rollback({ requestKey: 'rollback-directed', gatewayId: GATEWAY })
    expect(rolled.operation.state).toBe('succeeded')
    expect(rolled.gateway.currentReleaseDigest).toBe(v1.releaseDigest)
    expect(rolled.gateway.previousReleaseDigest).toBe(v2.releaseDigest)
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v1.releaseDigest}`)

    // M1: the `current` link is switched to v2 but the v1 process still serves
    // the healthy socket. That is not a successful upgrade.
    await activateRelease(layout, v2.releaseDigest)
    seedCrash(store, config, {
      operationId: 'gop_ssh_stale_process',
      from: v1.releaseDigest,
      to: v2.releaseDigest,
      current: v1.releaseDigest,
      previous: v2.releaseDigest,
    })
    const stale = await service.recoverInterrupted()
    expect(stale.entries[0]?.outcome).toBe('recovery-required')
    expect(store.repo.get('get_gateway_operation', 'gop_ssh_stale_process')?.state).toBe('failed')
    const staleRow = store.repo.get('get_gateway', GATEWAY)
    expect(staleRow?.state).toBe('failed')
    expect(staleRow?.error_code).toBe('RECOVERY_REQUIRED')
    expect(await readReleaseLink(layout.currentLink)).toBe(`releases/${v2.releaseDigest}`)
  }, 300_000)
})
