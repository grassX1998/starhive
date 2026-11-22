/**
 * 系统级热更新 e2e 的测试辅助：真实 build-release 制品、真实 launcher、真实
 * gateway/broker 子进程，隔离 root/端口/TMUX_TMPDIR。
 *
 * 只通过 HTTP 与 gateway 交互；不 import broker/gateway 源码（gateway e2e 的
 * 包边界例外只用于测试文件本身）。
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, connect, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  extractTarGzStrict,
  fingerprintPublicKey,
  packTarGz,
  sha256Hex,
  signManifest,
} from '@starhive/release'
import type { ArtifactManifest, DeviceSummary, SessionInfo, UpdateRecord } from '@starhive/protocol'

import {
  BUILD_RELEASE_SCRIPT,
  freePort,
  LAUNCHER_BUNDLE,
  loadBuiltArtifact,
  materializeRelease,
  prepareLauncherRoot,
  queryDb,
  readCurrentTarget,
  REPO_ROOT,
  waitHttp,
  writeTrust,
  type SigningMaterial,
  type TestArtifact,
} from './release-test-utils.js'
import { ADMIN_TOKEN, waitFor } from './test-utils.js'

export interface ArtifactPair {
  gateway: TestArtifact
  broker: TestArtifact
}

export interface SystemBundles {
  v1: ArtifactPair
  v2: ArtifactPair
  badGateway: TestArtifact
  badBroker: TestArtifact
  signing: SigningMaterial
  publicKeyPem: string
}

const BAD_GATEWAY_MAIN = `const args = process.argv.slice(2)
if (args.includes('--selfcheck')) process.exit(0)
process.stderr.write('bad gateway release: exiting before ready\\n')
process.exit(1)
`

const BAD_BROKER_MAIN = `process.stderr.write('bad broker release: exiting immediately\\n')
process.exit(1)
`

function ensureLauncherBundle(): void {
  const sourceDir = join(REPO_ROOT, 'packages/launcher/src')
  if (
    !existsSync(LAUNCHER_BUNDLE) ||
    newestMtime(sourceDir) > statSync(LAUNCHER_BUNDLE).mtimeMs
  ) {
    execFileSync('pnpm', ['--filter', '@starhive/launcher', 'build'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    })
  }
}

function newestMtime(dir: string): number {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = join(dir, entry.name)
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(absolute))
    else if (entry.isFile() && entry.name.endsWith('.ts')) {
      newest = Math.max(newest, statSync(absolute).mtimeMs)
    }
  }
  return newest
}

/** 生成 v1、v2 与两个坏版本。签名密钥只放在 baseDir 下，不碰真实 HOME。 */
export async function buildSystemBundles(baseDir: string): Promise<SystemBundles> {
  ensureLauncherBundle()
  const home = join(baseDir, 'home')
  mkdirSync(home, { recursive: true })
  const keyPath = join(baseDir, 'keys', 'release-signing.key')
  const outputs: Record<'v1' | 'v2', string> = {
    v1: join(baseDir, 'dist-v1'),
    v2: join(baseDir, 'dist-v2'),
  }
  for (const suffix of ['v1', 'v2'] as const) {
    const out = outputs[suffix]
    mkdirSync(out, { recursive: true })
    execFileSync(
      process.execPath,
      [BUILD_RELEASE_SCRIPT, '--out', out, '--key', keyPath, '--version-suffix', suffix,
        // 系统 e2e 只需要本机 linux-x64 制品，避免测试触发跨平台下载。
        '--platform', 'linux-x64'],
      { cwd: REPO_ROOT, env: { ...process.env, HOME: home }, stdio: 'pipe' },
    )
  }

  const v1 = {
    gateway: await loadBuiltArtifact(outputs.v1, 'gateway'),
    broker: await loadBuiltArtifact(outputs.v1, 'broker'),
  }
  const v2 = {
    gateway: await loadBuiltArtifact(outputs.v2, 'gateway'),
    broker: await loadBuiltArtifact(outputs.v2, 'broker'),
  }
  const privateKeyPem = await readFile(keyPath, 'utf8')
  const publicKeyPem = await readFile(join(outputs.v1, 'release-signing.pub.pem'), 'utf8')
  const signing: SigningMaterial = {
    keyPath,
    privateKeyPem,
    publicKeyPem,
    fingerprint: fingerprintPublicKey(publicKeyPem),
  }

  return {
    v1,
    v2,
    badGateway: await deriveArtifact(
      v1.gateway,
      signing,
      `${v1.gateway.version}-bad`,
      BAD_GATEWAY_MAIN,
    ),
    badBroker: await deriveArtifact(
      v1.broker,
      signing,
      `${v1.broker.version}-bad`,
      BAD_BROKER_MAIN,
    ),
    signing,
    publicKeyPem,
  }
}

/** 解包已有制品、替换 main.mjs、重新打包并用同一私钥签名。 */
export async function deriveArtifact(
  seed: TestArtifact,
  signing: SigningMaterial,
  version: string,
  mainSource: string,
): Promise<TestArtifact> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-system-bad-'))
  try {
    await extractTarGzStrict({ archive: seed.tgz, destDir: join(dir, 'release') })
    await writeFile(join(dir, 'release', 'main.mjs'), mainSource)
    const tgz = await packTarGz({ srcDir: join(dir, 'release') })
    const sha256 = sha256Hex(tgz)
    const manifest: ArtifactManifest = { ...seed.manifest, version, sha256 }
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2))
    return {
      name: manifest.name,
      kind: seed.kind,
      version,
      manifest,
      manifestBytes,
      signature: signManifest(manifestBytes, signing.privateKeyPem),
      tgz,
      sha256,
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export interface LauncherHandle {
  proc: ChildProcess
  output(): string
}

export interface BrokerProxy {
  url: string
  dropAll(): void
  close(): Promise<void>
}

export function startBrokerProxy(targetPort: number): Promise<BrokerProxy> {
  return new Promise((resolveProxy, rejectProxy) => {
    const sockets = new Set<Socket>()
    const server: Server = createServer(client => {
      const upstream = connect({ host: '127.0.0.1', port: targetPort })
      sockets.add(client)
      sockets.add(upstream)
      client.on('error', () => undefined)
      upstream.on('error', () => undefined)
      client.pipe(upstream)
      upstream.pipe(client)
      client.on('close', () => {
        sockets.delete(client)
        upstream.destroy()
      })
      upstream.on('close', () => {
        sockets.delete(upstream)
        client.destroy()
      })
    })
    server.once('error', rejectProxy)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        rejectProxy(new Error('broker proxy did not bind a TCP port'))
        return
      }
      resolveProxy({
        url: `http://127.0.0.1:${address.port}`,
        dropAll(): void {
          for (const socket of [...sockets]) socket.destroy()
          sockets.clear()
        },
        close(): Promise<void> {
          for (const socket of [...sockets]) socket.destroy()
          sockets.clear()
          return new Promise<void>(resolveClose => server.close(() => resolveClose()))
        },
      })
    })
  })
}

export interface StartStackOptions {
  bundles: SystemBundles
  /** 默认 200ms（缩短心跳，便于观察 config.applied 与间隔变化）。 */
  heartbeatIntervalMs?: number
  onlineTimeoutMs?: number
  /** broker 经本机 TCP 代理连接 gateway（用于用例 18 主动断线）。 */
  useBrokerProxy?: boolean
  /** launcher 待确认期，默认 2000ms。 */
  confirmMs?: number
  /** broker drain 等待进行中 exec 的上限，默认 2000ms。 */
  drainMs?: number
}

export interface SystemStack {
  baseDir: string
  hubRoot: string
  brokerRoot: string
  url: string
  port: number
  cookie: string
  deviceId: string
  bundles: SystemBundles
  tmuxSocket: string
  api(path: string, options?: ApiOptions): Promise<Response>
  devices(): Promise<DeviceSummary[]>
  device(): Promise<DeviceSummary | undefined>
  sessions(): Promise<SessionInfo[]>
  createSession(body: { kind: SessionInfo['kind']; cwd: string; name?: string }): Promise<SessionInfo>
  triggerUpdate(target: string, version: string): Promise<UpdateRecord>
  waitUpdate(updateId: string, statuses: readonly string[], timeoutMs?: number): Promise<UpdateRecord>
  uploadArtifact(kind: 'gateway' | 'broker', artifact: TestArtifact): Promise<void>
  readLauncherOutput(kind: 'gateway' | 'broker'): string
  readUpdateLog(kind: 'gateway' | 'broker'): string
  currentTarget(kind?: 'gateway' | 'broker'): string
  query<T>(sql: string): T[]
  dropBrokerConnections(): void
  stop(): Promise<void>
}

export interface ApiOptions {
  method?: string
  body?: unknown
  cookie?: string
  origin?: string
  timeoutMs?: number
}

function launcherArgs(root: string, confirmMs: number, childArgs: string[]): string[] {
  return [
    join(root, 'launcher.mjs'),
    '--root',
    root,
    '--confirm-ms',
    String(confirmMs),
    '--term-grace-ms',
    '300',
    '--backoff-ms',
    '50',
    '--backoff-max-ms',
    '500',
    '--hook-timeout-ms',
    '5000',
    ...(childArgs.length > 0 ? ['--', ...childArgs] : []),
  ]
}

function spawnLauncher(
  root: string,
  env: Record<string, string>,
  confirmMs: number,
  childArgs: string[],
): LauncherHandle {
  const proc = spawn(process.execPath, launcherArgs(root, confirmMs, childArgs), {
    cwd: root,
    env: { ...process.env, STARHIVE_ROOT: root, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  proc.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  proc.stderr?.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  return { proc, output: () => output }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitPidGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    await new Promise(resolveWait => setTimeout(resolveWait, 30))
  }
  return !pidAlive(pid)
}

function childPid(root: string): number | undefined {
  try {
    const parsed = JSON.parse(
      readFileSync(join(root, 'state', 'launcher-child.json'), 'utf8'),
    ) as { pid?: unknown }
    return typeof parsed.pid === 'number' ? parsed.pid : undefined
  } catch {
    return undefined
  }
}

function cmdlineBelongsTo(pid: number, root: string, entry: string): boolean {
  try {
    const parts = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
    return parts.some(part => {
      const absolute = part.startsWith('/') ? part : join(root, part)
      return absolute === join(root, entry)
    })
  } catch {
    return false
  }
}

async function stopLauncher(handle: LauncherHandle, root: string): Promise<void> {
  const pid = handle.proc.pid
  const child = childPid(root)
  if (pid !== undefined && handle.proc.exitCode === null && handle.proc.signalCode === null) {
    handle.proc.kill('SIGTERM')
    await waitPidGone(pid, 5000)
    if (pidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // gone
      }
      await waitPidGone(pid, 2000)
    }
  }
  if (child !== undefined && pidAlive(child) && cmdlineBelongsTo(child, root, 'main.mjs')) {
    try {
      process.kill(-child, 'SIGTERM')
    } catch {
      try {
        process.kill(child, 'SIGTERM')
      } catch {
        // gone
      }
    }
    if (await waitPidGone(child, 4000)) return
    try {
      process.kill(-child, 'SIGKILL')
    } catch {
      try {
        process.kill(child, 'SIGKILL')
      } catch {
        // gone
      }
    }
    await waitPidGone(child, 2000)
  }
}

function readTail(path: string, lines = 40): string {
  try {
    return readFileSync(path, 'utf8').split('\n').slice(-lines).join('\n').trim()
  } catch {
    return ''
  }
}

function tmuxSocketPath(socket: string): string {
  const base = process.env.TMUX_TMPDIR ?? '/tmp'
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return join(base, `tmux-${uid}`, socket)
}

function disposeTmux(socket: string): Promise<void> {
  return new Promise(resolveDispose => {
    execFile('tmux', ['-L', socket, '-f', '/dev/null', 'kill-server'], () => {
      // tmux 退出后可能留下 socket 文件；确认 server 已消失再删。
      try {
        rmSync(tmuxSocketPath(socket), { force: true })
      } catch {
        // best effort
      }
      resolveDispose()
    })
  })
}

async function login(baseUrl: string, token: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ token }),
  })
  if (response.status !== 200) throw new Error(`admin login failed: HTTP ${response.status}`)
  const cookies = response.headers.getSetCookie()
  const session = cookies.find(value => value.startsWith('starhive_session='))
  if (session === undefined) throw new Error('login did not set starhive_session')
  return session.split(';')[0] as string
}

interface EnrolledDevice {
  deviceId: string
  deviceSecret: string
}

async function enrollThroughApi(
  baseUrl: string,
  cookie: string,
  version: string,
): Promise<EnrolledDevice> {
  const tokenResponse = await fetch(`${baseUrl}/api/join-tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
    body: JSON.stringify({}),
  })
  if (tokenResponse.status !== 200) {
    throw new Error(`join token failed: HTTP ${tokenResponse.status}`)
  }
  const { token } = (await tokenResponse.json()) as { token: string }
  const response = await fetch(`${baseUrl}/api/enroll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token,
      hostname: 'system-e2e',
      os: 'linux',
      arch: 'x64',
      version,
      protocol: 1,
    }),
  })
  if (response.status !== 200) {
    throw new Error(`enroll failed: HTTP ${response.status} ${await response.text()}`)
  }
  return (await response.json()) as EnrolledDevice
}

function writeBrokerCredentials(
  root: string,
  gatewayUrl: string,
  device: EnrolledDevice,
): void {
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
  writeFileSync(
    join(root, 'state', 'credentials.json'),
    `${JSON.stringify(
      { gatewayUrl, deviceId: device.deviceId, deviceSecret: device.deviceSecret },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
}

function writeBrokerTrust(root: string, publicKeyPem: string): void {
  // broker 的 trust.json 是 PEM 字符串数组（gateway 侧是 {keys:[...]}）。
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
  writeFileSync(
    join(root, 'state', 'trust.json'),
    `${JSON.stringify([publicKeyPem.trim().endsWith('\n') ? publicKeyPem.trim() : `${publicKeyPem.trim()}\n`], null, 2)}\n`,
    { mode: 0o600 },
  )
}

function writeConfig(root: string, heartbeatIntervalMs: number, onlineTimeoutMs: number): void {
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
  writeFileSync(
    join(root, 'state', 'config.json'),
    `${JSON.stringify(
      {
        rev: 1,
        params: {
          heartbeatIntervalMs,
          onlineTimeoutMs,
          maxWsBufferedBytes: 4 * 1024 * 1024,
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
}

/**
 * 起一套完整环境：gateway v1 → 登录/enroll → broker v1 → 等 online。
 * 任何一步失败都会清理已启动的进程，并把 launcher 输出与 update-log 附在错误里。
 */
export async function startSystemStack(options: StartStackOptions): Promise<SystemStack> {
  const baseDir = mkdtempSync(join(tmpdir(), 'starhive-system-e2e-'))
  const hubRoot = join(baseDir, 'hub')
  const brokerRoot = join(baseDir, 'broker')
  mkdirSync(hubRoot, { recursive: true })
  mkdirSync(brokerRoot, { recursive: true })

  const confirmMs = options.confirmMs ?? 2000
  const drainMs = options.drainMs ?? 2000
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 200
  const onlineTimeoutMs = options.onlineTimeoutMs ?? 1500
  const bundles = options.bundles
  const tmuxSocket = `sh2sys-${process.pid}-${randomBytes(4).toString('hex')}`

  await materializeRelease(hubRoot, bundles.v1.gateway)
  prepareLauncherRoot(hubRoot, bundles.v1.gateway.version)
  writeTrust(hubRoot, bundles.signing.publicKeyPem, bundles.signing.fingerprint)
  writeConfig(hubRoot, heartbeatIntervalMs, onlineTimeoutMs)

  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  let gateway: LauncherHandle | undefined
  let broker: LauncherHandle | undefined
  let proxy: BrokerProxy | undefined
  let cookie = ''
  let deviceId = ''

  const api = async (path: string, apiOptions: ApiOptions = {}): Promise<Response> => {
    const headers: Record<string, string> = { origin: apiOptions.origin ?? url }
    const effectiveCookie = apiOptions.cookie ?? cookie
    if (effectiveCookie !== '') headers.cookie = effectiveCookie
    if (apiOptions.body !== undefined) headers['content-type'] = 'application/json'
    return fetch(`${url}${path}`, {
      method: apiOptions.method ?? 'GET',
      headers,
      body: apiOptions.body === undefined ? undefined : JSON.stringify(apiOptions.body),
      signal: AbortSignal.timeout(apiOptions.timeoutMs ?? 8000),
    })
  }

  const devices = async (): Promise<DeviceSummary[]> => {
    const response = await api('/api/devices')
    if (response.status !== 200) throw new Error(`devices failed: HTTP ${response.status}`)
    return ((await response.json()) as { devices: DeviceSummary[] }).devices
  }

  const stack: SystemStack = {
    baseDir,
    hubRoot,
    brokerRoot,
    url,
    port,
    cookie: '',
    deviceId: '',
    bundles,
    tmuxSocket,
    api,
    devices,
    async device() {
      return (await devices()).find(device => device.deviceId === deviceId)
    },
    async sessions() {
      const response = await api(`/api/devices/${encodeURIComponent(deviceId)}/sessions`)
      if (response.status !== 200) throw new Error(`sessions failed: HTTP ${response.status}`)
      return ((await response.json()) as { sessions: SessionInfo[] }).sessions
    },
    async createSession(body) {
      const response = await api(`/api/devices/${encodeURIComponent(deviceId)}/sessions`, {
        method: 'POST',
        body,
      })
      if (response.status !== 200) {
        throw new Error(`session.create failed: HTTP ${response.status} ${await response.text()}`)
      }
      return ((await response.json()) as { session: SessionInfo }).session
    },
    async triggerUpdate(target, version) {
      const response = await api('/api/updates', { method: 'POST', body: { target, version } })
      if (response.status !== 200) {
        throw new Error(`update request failed: HTTP ${response.status} ${await response.text()}`)
      }
      return ((await response.json()) as { update: UpdateRecord }).update
    },
    async waitUpdate(updateId, statuses, timeoutMs = 30000) {
      return waitFor(
        async () => {
          try {
            const response = await api(`/api/updates/${encodeURIComponent(updateId)}`)
            if (response.status !== 200) return undefined
            const update = ((await response.json()) as { update: UpdateRecord }).update
            return statuses.includes(update.status) ? update : undefined
          } catch {
            // gateway 自升级/回滚期间端口会短暂不可达。
            return undefined
          }
        },
        { timeoutMs, intervalMs: 100, label: `update ${updateId} in ${statuses.join('|')}` },
      )
    },
    async uploadArtifact(kind, artifact) {
      const response = await api('/api/artifacts', {
        method: 'POST',
        timeoutMs: 60000,
        body: {
          tgzBase64: Buffer.from(artifact.tgz).toString('base64'),
          manifestBase64: Buffer.from(artifact.manifestBytes).toString('base64'),
          signature: artifact.signature,
        },
      })
      if (response.status !== 200) {
        throw new Error(`artifact upload failed: HTTP ${response.status} ${await response.text()}`)
      }
    },
    readLauncherOutput(kind) {
      if (kind === 'gateway') return gateway?.output() ?? ''
      return broker?.output() ?? ''
    },
    readUpdateLog(kind) {
      const root = kind === 'gateway' ? hubRoot : brokerRoot
      return readTail(join(root, 'state', 'update-log.jsonl'), 60)
    },
    currentTarget(kind: 'gateway' | 'broker' = 'gateway') {
      return readCurrentTarget(kind === 'gateway' ? hubRoot : brokerRoot)
    },
    query<T>(sql: string): T[] {
      return queryDb<T>(join(hubRoot, 'state', 'gateway.db'), sql)
    },
    dropBrokerConnections() {
      proxy?.dropAll()
    },
    async stop() {
      await proxy?.close().catch(() => undefined)
      if (broker !== undefined) await stopLauncher(broker, brokerRoot)
      if (gateway !== undefined) await stopLauncher(gateway, hubRoot)
      if (tmuxSocket !== '') await disposeTmux(tmuxSocket)
      if (process.env.STARHIVE_E2E_KEEP !== '1') rmSync(baseDir, { recursive: true, force: true })
    },
  }

  try {
    gateway = spawnLauncher(
      hubRoot,
      { STARHIVE_ADMIN_TOKEN: ADMIN_TOKEN },
      confirmMs,
      ['--host', '127.0.0.1', '--port', String(port)],
    )
    await waitHttp(url)
    cookie = await login(url, ADMIN_TOKEN)
    stack.cookie = cookie

    const enrolled = await enrollThroughApi(url, cookie, bundles.v1.broker.version)
    deviceId = enrolled.deviceId
    stack.deviceId = deviceId

    if (options.useBrokerProxy === true) {
      proxy = await startBrokerProxy(port)
    }
    await materializeRelease(brokerRoot, bundles.v1.broker)
    prepareLauncherRoot(brokerRoot, bundles.v1.broker.version)
    writeBrokerTrust(brokerRoot, bundles.signing.publicKeyPem)
    writeBrokerCredentials(brokerRoot, proxy?.url ?? url, enrolled)

    // 热更新 e2e 不应向公网 registry 下载引擎包；关闭自动安装避免干扰升级时序。
    await api(`/api/devices/${encodeURIComponent(deviceId)}/engines/policy`, {
      method: 'PUT',
      body: { policy: 'off' },
    })

    broker = spawnLauncher(brokerRoot, {}, confirmMs, [
      'run',
      '--tmux-socket',
      tmuxSocket,
      '--drain-ms',
      String(drainMs),
    ])

    try {
      await waitFor(
        async () => {
          const device = (await devices()).find(item => item.deviceId === deviceId)
          return device?.status === 'online' ? device : undefined
        },
        { timeoutMs: 10000, intervalMs: 100, label: `device ${deviceId} online` },
      )
    } catch (error) {
      throw new Error(
        `${(error as Error).message}\n` +
          '--- broker launcher output ---\n' +
          `${broker.output().trim() === '' ? '(empty)' : broker.output().trim()}\n` +
          '--- broker state/update-log.jsonl ---\n' +
          `${readTail(join(brokerRoot, 'state', 'update-log.jsonl'), 30) || '(empty)'}\n` +
          'Known product defect: packages/broker/src/main.ts isMainModule compares import.meta.url ' +
          'with process.argv[1] without realpath, so launcher spawning <root>/current/main.mjs does ' +
          'not execute main(); even when it runs it requires the `run` subcommand, which the ' +
          'launcher does not pass.',
      )
    }
    return stack
  } catch (error) {
    await stack.stop().catch(() => undefined)
    throw error
  }
}
