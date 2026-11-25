import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createBroker,
  enrollDevice as brokerEnroll,
  silentLogger as brokerLogger,
  type Broker,
  type ClientTimeouts,
  type Credentials,
  type TmuxCommands,
} from '@starhive/broker'
import { afterEach, describe, expect, it } from 'vitest'

import type { CreateGatewayOptions } from './index.js'
import {
  api,
  connectUi,
  createJoinToken,
  loginCookie,
  startGateway,
  waitFor,
  WsClient,
  wsUrl,
  type TerminalBinary,
  type TestGateway,
} from './test-utils.js'

// 真实 gateway + 真实 broker 互通 e2e：随机端口、隔离 root、每个用例独占 tmux socket。
// 只通过 HTTP / WS 与 gateway 交互，product code 不为测试做任何改动。

type GatewayConfig = NonNullable<CreateGatewayOptions['config']>
type GatewayTimeouts = NonNullable<CreateGatewayOptions['timeouts']>

const DEFAULT_CONFIG: GatewayConfig = {
  heartbeatIntervalMs: 200,
  onlineTimeoutMs: 15000,
  maxWsBufferedBytes: 4 * 1024 * 1024,
}

const QUICK_TIMEOUTS: GatewayTimeouts = {
  requestTimeoutMs: 10000,
  heartbeatCheckIntervalMs: 20,
}

const gateways: TestGateway[] = []
const brokers: Broker[] = []
const sockets: string[] = []
const roots: string[] = []
const uiClients: WsClient[] = []

interface Harness {
  test: TestGateway
  cookie: string
  brokerRoot: string
  sessionCwd: string
  tmuxSocket: string
  device: Credentials
  startBroker(overrides?: {
    timeouts?: Partial<ClientTimeouts>
    commands?: TmuxCommands
  }): Broker
}

interface SetupOptions {
  config?: GatewayConfig
  timeouts?: GatewayTimeouts
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function uniqueSocket(): string {
  return `sh2e2e-${process.pid}-${randomBytes(4).toString('hex')}`
}

function tmuxSocketPath(socket: string): string {
  const base = process.env.TMUX_TMPDIR ?? '/tmp'
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return join(base, `tmux-${uid}`, socket)
}

function tmuxServerAlive(socket: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('tmux', ['-L', socket, '-f', '/dev/null', 'list-sessions'], error => {
      resolve(error === null)
    })
  })
}

/** 收尾：kill-server → 等 server 真正退出 → 删除残留 socket 文件。 */
async function disposeTmuxServer(socket: string): Promise<void> {
  await new Promise<void>(resolve => {
    execFile('tmux', ['-L', socket, '-f', '/dev/null', 'kill-server'], () => resolve())
  })
  await waitFor(async () => ((await tmuxServerAlive(socket)) ? undefined : true), {
    timeoutMs: 2000,
    label: `tmux server ${socket} gone`,
  }).catch(() => undefined)
  try {
    await unlink(tmuxSocketPath(socket))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

const ANSI_PATTERNS = [
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, // OSC
  /\x1bP[^\x1b]*\x1b\\/g, // DCS
  /\x1b[()][0-9A-Za-z]/g, // charset
  /\x1b\[[0-?]*[ -/]*[@-~]/g, // CSI
  /\x1b[@-Z\\-_]/g, // 两字节转义
]

function stripAnsi(input: string): string {
  let output = input
  for (const pattern of ANSI_PATTERNS) output = output.replace(pattern, '')
  return output
}

function normalizeTerminal(input: string): string {
  return stripAnsi(input).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function hasExactLine(text: string, value: string): boolean {
  return text.split('\n').some(line => line.trim() === value)
}

async function setup(options: SetupOptions = {}): Promise<Harness> {
  const test = await startGateway({
    config: { ...DEFAULT_CONFIG, ...(options.config ?? {}) },
    timeouts: { ...QUICK_TIMEOUTS, ...(options.timeouts ?? {}) },
  })
  gateways.push(test)

  const cookie = await loginCookie(test.gateway)
  const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-e2e-broker-'))
  roots.push(brokerRoot)
  const sessionCwd = await mkdtemp(join(tmpdir(), 'starhive-e2e-cwd-'))
  roots.push(sessionCwd)

  const tmuxSocket = uniqueSocket()
  sockets.push(tmuxSocket)

  // 走 broker 的真实 enroll 路径：一次性 join token → 凭据落盘到 broker root。
  const { token } = await createJoinToken(test.gateway, cookie)
  const device = await brokerEnroll({
    gatewayUrl: test.gateway.url,
    token,
    root: brokerRoot,
    version: '0.1.0',
    hostname: 'e2e-host',
  })

  return {
    test,
    cookie,
    brokerRoot,
    sessionCwd,
    tmuxSocket,
    device,
    startBroker(overrides = {}) {
      const broker = createBroker({
        root: brokerRoot,
        tmuxSocket,
        // 测试中跳过登录 shell 与 tailnet 子进程探测，避免高并发 CI 争抢 CPU。
        toolsDetector: async () => ({ codex: false, claude: false, opencode: false, agy: false }),
        tailnetDetector: async () => null,
        commands: {
          shell: '/bin/bash --norc --noprofile',
          codex: 'sleep 600',
          claude: 'sleep 600',
          ...(overrides.commands ?? {}),
        },
        timeouts: {
          reconnectMinMs: 50,
          reconnectMaxMs: 200,
          handshakeFatalBackoffMs: 500,
          requestTimeoutMs: 10000,
          heartbeatIntervalMs: 200,
          onlineTimeoutMs: 15000,
          execKillGraceMs: 100,
          ptyBackpressurePollMs: 20,
          ...(overrides.timeouts ?? {}),
        },
        logger: brokerLogger,
      })
      brokers.push(broker)
      return broker
    },
  }
}

async function fetchDevice(harness: Harness): Promise<any | undefined> {
  const response = await api(harness.test.gateway, '/api/devices', { cookie: harness.cookie })
  if (response.status !== 200) return undefined
  const body = (await response.json()) as { devices: any[] }
  return body.devices.find(device => device.deviceId === harness.device.deviceId)
}

async function waitDevice(
  harness: Harness,
  predicate: (device: any) => boolean,
  timeoutMs: number,
  label: string,
): Promise<any> {
  return waitFor(
    async () => {
      const device = await fetchDevice(harness)
      return device !== undefined && predicate(device) ? device : undefined
    },
    { timeoutMs, label },
  )
}

async function bringOnline(harness: Harness, broker: Broker, timeoutMs = 10000): Promise<any> {
  await broker.start()
  return waitDevice(harness, device => device.status === 'online', timeoutMs, 'device online')
}

function devicePath(harness: Harness, suffix: string): string {
  return `/api/devices/${encodeURIComponent(harness.device.deviceId)}${suffix}`
}

let requestSeq = 0

async function uiRequest(
  ui: WsClient,
  op: string,
  body: unknown,
  timeoutMs = 8000,
): Promise<any> {
  const id = `e2e-req-${++requestSeq}`
  ui.sendRequest(id, op, body)
  const response = await ui.nextResponse(id, timeoutMs)
  if (response.ok !== true) {
    throw new Error(`${op} failed: ${String(response.error?.code)}: ${String(response.error?.message)}`)
  }
  return response.body
}

async function openUi(harness: Harness): Promise<WsClient> {
  const ui = await connectUi(harness.test.gateway, harness.cookie)
  uiClients.push(ui)
  return ui
}

async function createSession(
  harness: Harness,
  body: { kind: 'shell' | 'codex' | 'claude'; cwd?: string; name?: string },
): Promise<any> {
  const response = await api(harness.test.gateway, devicePath(harness, '/sessions'), {
    method: 'POST',
    cookie: harness.cookie,
    body: { cwd: harness.sessionCwd, ...body },
  })
  expect(response.status, await response.clone().text()).toBe(200)
  const payload = (await response.json()) as { session: any }
  return payload.session
}

/** 直接用 tmux 造一个带 @starhive_kind/@starhive_cwd 的存量会话（Phase C 起 REST 只允许新建 shell）。 */
function runTmux(socket: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('tmux', ['-L', socket, '-f', '/dev/null', ...args], error => {
      if (error) reject(error)
      else resolve()
    })
  })
}

async function listSessions(harness: Harness): Promise<any[]> {  const response = await api(harness.test.gateway, devicePath(harness, '/sessions'), {
    cookie: harness.cookie,
  })
  expect(response.status, await response.clone().text()).toBe(200)
  const payload = (await response.json()) as { sessions: any[] }
  return payload.sessions
}

async function startExec(
  harness: Harness,
  body: { cmd: string; cwd?: string; timeoutMs?: number; env?: Record<string, string> },
): Promise<string> {
  const response = await api(harness.test.gateway, devicePath(harness, '/exec'), {
    method: 'POST',
    cookie: harness.cookie,
    body,
  })
  expect(response.status, await response.clone().text()).toBe(200)
  const payload = (await response.json()) as { execId: string }
  return payload.execId
}

async function waitTerminalOutput(
  ui: WsClient,
  channel: number,
  predicate: (text: string) => boolean,
  timeoutMs: number,
  label: string,
): Promise<string> {
  let raw = ''
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    let frame: TerminalBinary
    try {
      frame = await ui.nextBinary(candidate => candidate.channel === channel, remaining)
    } catch {
      break
    }
    raw += Buffer.from(frame.payload).toString('utf8')
    const text = normalizeTerminal(raw)
    if (predicate(text)) return text
  }
  throw new Error(
    `timed out waiting for terminal ${label}; tail=${JSON.stringify(normalizeTerminal(raw).slice(-600))}`,
  )
}

interface ExecResult {
  stdout: string
  stderr: string
  exit: { execId: string; code: number | null; signal: string | null; reason: string }
}

async function waitExecResult(
  ui: WsClient,
  execId: string,
  timeoutMs = 10000,
): Promise<ExecResult> {
  let stdout = ''
  let stderr = ''
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`timed out waiting for exec.exit ${execId}`)
    const message = await ui.nextText(
      candidate =>
        candidate?.t === 'evt' &&
        (candidate.op === 'exec.output' || candidate.op === 'exec.exit') &&
        candidate.body?.execId === execId,
      remaining,
    )
    if (message.op === 'exec.output') {
      if (message.body.stream === 'stdout') stdout += message.body.data as string
      else stderr += message.body.data as string
      continue
    }
    return { stdout, stderr, exit: message.body as ExecResult['exit'] }
  }
}

function enrollPayload(token: string): Record<string, unknown> {
  return {
    token,
    hostname: 'e2e-enroll',
    os: 'linux',
    arch: 'x64',
    version: '0.1.0',
    protocol: 1,
  }
}

afterEach(async () => {
  for (const ui of uiClients.splice(0)) {
    try {
      ui.close()
    } catch {
      // 已关闭的连接无需处理。
    }
  }
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const test of gateways.splice(0)) await test.cleanup().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket).catch(() => undefined)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('gateway ⇄ broker e2e', () => {
  it('1. 登录 → join token → broker enroll → online，心跳刷新 metrics', async () => {
    const harness = await setup()
    const broker = harness.startBroker()
    const online = await bringOnline(harness, broker)
    expect(online.version).toBe('0.1.0')
    expect(online.deviceId).toBe(harness.device.deviceId)

    const withMetrics = await waitDevice(
      harness,
      device => device.metrics !== undefined,
      8000,
      'heartbeat metrics',
    )
    expect(withMetrics.metrics.mem.totalBytes).toBeGreaterThan(0)
    expect(withMetrics.metrics.uptimeSec).toBeGreaterThanOrEqual(0)

    const firstSeenAt = withMetrics.lastSeenAt as string
    const refreshed = await waitDevice(
      harness,
      device => device.lastSeenAt !== firstSeenAt,
      8000,
      'refreshed lastSeenAt',
    )
    expect(refreshed.lastSeenAt).not.toBe(firstSeenAt)
  }, 20000)

  it('1b. hello.home 持久化并下发；session.create 展开 ~，目录不存在回 BAD_REQUEST', async () => {
    const harness = await setup()
    const broker = harness.startBroker()
    const online = await bringOnline(harness, broker)
    expect(online.home).toBe(homedir())

    const homeSession = await createSession(harness, {
      kind: 'shell',
      cwd: '~',
      name: 'home-e2e',
    })
    expect(homeSession.cwd).toBe(homedir())

    const missingCwd = join(harness.brokerRoot, 'missing-dir')
    const response = await api(harness.test.gateway, devicePath(harness, '/sessions'), {
      method: 'POST',
      cookie: harness.cookie,
      body: { kind: 'shell', cwd: missingCwd },
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('BAD_REQUEST')
    expect(body.error.message).toBe(`目录不存在：${missingCwd}`)

    // 设备离线后 home 仍来自持久化行。
    await broker.stop()
    const offline = await waitDevice(
      harness,
      device => device.status === 'offline',
      8000,
      'device offline',
    )
    expect(offline.home).toBe(homedir())
  }, 25000)

  it('2. REST exec echo hi → stdout hi / exit 0；timeoutMs 生效', async () => {
    const harness = await setup()
    const broker = harness.startBroker()
    await bringOnline(harness, broker)
    const ui = await openUi(harness)
    await uiRequest(ui, 'devices.subscribe', { deviceIds: [harness.device.deviceId] })

    const hiId = await startExec(harness, { cmd: 'echo hi' })
    const hi = await waitExecResult(ui, hiId)
    expect(hi.stdout.trim()).toBe('hi')
    expect(hi.exit).toMatchObject({ execId: hiId, code: 0, signal: null, reason: 'exited' })

    const slowId = await startExec(harness, { cmd: 'exec sleep 30', timeoutMs: 250 })
    const timedOut = await waitExecResult(ui, slowId)
    expect(timedOut.exit.reason).toBe('timeout')
    expect(timedOut.exit.code).toBeNull()
  }, 20000)

  it('exec.kill：REST 入口杀掉进行中的 exec', async () => {
    const harness = await setup()
    const broker = harness.startBroker()
    await bringOnline(harness, broker)
    const ui = await openUi(harness)

    const execId = await startExec(harness, { cmd: 'exec sleep 30' })
    const response = await api(
      harness.test.gateway,
      devicePath(harness, `/exec/${encodeURIComponent(execId)}/kill`),
      { method: 'POST', cookie: harness.cookie },
    )
    expect(response.status, await response.clone().text()).toBe(200)

    const killed = await waitExecResult(ui, execId, 10000)
    expect(killed.exit.reason).toBe('killed')
  }, 20000)

  it('3. shell 会话 → term.open → 写 echo $((40+2)) 得 42；resize 100 后 tput cols 为 100', async () => {
    const harness = await setup()
    const broker = harness.startBroker()
    await bringOnline(harness, broker)
    const session = await createSession(harness, { kind: 'shell' })
    const ui = await openUi(harness)

    const { channel } = (await uiRequest(ui, 'term.open', {
      deviceId: harness.device.deviceId,
      session: session.name,
      cols: 80,
      rows: 24,
    })) as { channel: number }

    await waitTerminalOutput(ui, channel, text => /[$#] /.test(text), 8000, 'shell prompt')

    ui.sendTerminal(channel, 'echo $((40+2))\r')
    await waitTerminalOutput(ui, channel, text => hasExactLine(text, '42'), 8000, 'echo output 42')

    await uiRequest(ui, 'term.resize', { channel, cols: 100, rows: 30 })
    await delay(400)
    ui.sendTerminal(channel, 'tput cols\r')
    await waitTerminalOutput(ui, channel, text => hasExactLine(text, '100'), 8000, 'tput cols 100')
  }, 25000)

  it('4. codex/claude 存量会话：session.list 的 kind 与 pid 正确', async () => {
    const harness = await setup()
    const broker = harness.startBroker()
    await bringOnline(harness, broker)

    // Phase C 起 session.create 只允许 shell；存量 agent 会话仍要能被正确列出。
    for (const kind of ['codex', 'claude'] as const) {
      const name = `${kind}-e2e`
      await runTmux(harness.tmuxSocket, [
        'new-session',
        '-d',
        '-s',
        name,
        '-c',
        harness.sessionCwd,
      ])
      await runTmux(harness.tmuxSocket, ['set-option', '-t', name, '@starhive_kind', kind])
      await runTmux(harness.tmuxSocket, ['set-option', '-t', name, '@starhive_cwd', harness.sessionCwd])
    }

    const listed = await listSessions(harness)
    for (const [name, kind] of [
      ['codex-e2e', 'codex'],
      ['claude-e2e', 'claude'],
    ] as const) {
      const found = listed.find(session => session.name === name)
      expect(found).toBeDefined()
      expect(found?.kind).toBe(kind)
      expect(found?.pid as number).toBeGreaterThan(0)
      expect(isPidAlive(found?.pid as number)).toBe(true)
    }
  }, 20000)

  it('5. stop 后 onlineTimeout 内 offline；重启后 online 且会话对账一致', async () => {
    const harness = await setup({ config: { heartbeatIntervalMs: 200, onlineTimeoutMs: 5000 } })
    const broker = harness.startBroker()
    await bringOnline(harness, broker)
    const session = await createSession(harness, { kind: 'shell', name: 'persist-e2e' })
    const before = await listSessions(harness)
    expect(before.map(item => item.name)).toContain(session.name)

    const stoppedAt = Date.now()
    await broker.stop()
    await waitDevice(harness, device => device.status === 'offline', 5000, 'device offline')
    expect(Date.now() - stoppedAt).toBeLessThanOrEqual(5000)

    const broker2 = harness.startBroker()
    await broker2.start()
    await waitDevice(harness, device => device.status === 'online', 10000, 'device online again')

    const after = await listSessions(harness)
    const key = (item: any): string => `${item.name}:${item.kind}:${item.cwd}`
    expect(after.map(key).sort()).toEqual(before.map(key).sort())
    expect(after.find(item => item.name === session.name)).toBeDefined()
  }, 25000)

  it('6. 断线竞态：sleep 30 中断开 broker → UI exec.exit broker_offline 且进程组消失', async () => {
    const harness = await setup()
    const broker = harness.startBroker()
    await bringOnline(harness, broker)
    const ui = await openUi(harness)
    await uiRequest(ui, 'devices.subscribe', { deviceIds: [harness.device.deviceId] })

    const pgidFile = join(harness.brokerRoot, 'exec.pgid')
    const execId = await startExec(harness, {
      cmd: `echo $$ > ${shellQuote(pgidFile)}; exec sleep 30`,
    })
    const pgid = await waitFor(
      async () => {
        try {
          const parsed = Number.parseInt((await readFile(pgidFile, 'utf8')).trim(), 10)
          return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
        } catch {
          return undefined
        }
      },
      { timeoutMs: 8000, label: 'exec pgid' },
    )
    expect(isProcessGroupAlive(pgid)).toBe(true)

    await broker.stop()
    const result = await waitExecResult(ui, execId, 10000)
    expect(result.exit.reason).toBe('broker_offline')
    expect(result.exit.code).toBeNull()
    await waitFor(() => (isProcessGroupAlive(pgid) ? undefined : true), {
      timeoutMs: 8000,
      label: 'exec process group gone',
    })
  }, 25000)

  it('7. 浏览器断开后 tmux 会话仍在，新浏览器 attach 恢复旧屏幕输出', async () => {
    const harness = await setup()
    const broker = harness.startBroker()
    await bringOnline(harness, broker)
    const session = await createSession(harness, { kind: 'shell', name: 'resume-e2e' })

    const ui1 = await openUi(harness)
    const opened = (await uiRequest(ui1, 'term.open', {
      deviceId: harness.device.deviceId,
      session: session.name,
      cols: 80,
      rows: 24,
    })) as { channel: number }
    await waitTerminalOutput(ui1, opened.channel, text => /[$#] /.test(text), 8000, 'shell prompt')

    const marker = `E2E_MARKER_${randomBytes(4).toString('hex')}`
    ui1.sendTerminal(opened.channel, `echo ${marker}\r`)
    await waitTerminalOutput(ui1, opened.channel, text => text.includes(marker), 8000, 'marker')

    ui1.close()
    await ui1.waitClose(8000)

    await waitFor(
      async () => ((await listSessions(harness)).some(item => item.name === session.name) ? true : undefined),
      { timeoutMs: 8000, label: 'tmux session survives browser disconnect' },
    )

    const ui2 = await openUi(harness)
    const reopened = (await uiRequest(ui2, 'term.open', {
      deviceId: harness.device.deviceId,
      session: session.name,
      cols: 80,
      rows: 24,
    })) as { channel: number }
    const restored = await waitTerminalOutput(
      ui2,
      reopened.channel,
      text => text.includes(marker),
      8000,
      'reattached screen',
    )
    expect(restored).toContain(marker)
  }, 45000)

  it('8. 慢消费者：浏览器不读 + 随机流刷屏 → channel slow_consumer，gateway 仍响应', async () => {
    // /ws/ui 启用 perMessageDeflate 且 tmux 会合并高频帧，使用 512B 阈值与不可压缩随机流确保稳定触发背压
    const harness = await setup({ config: { maxWsBufferedBytes: 512 } })
    const broker = harness.startBroker()
    await bringOnline(harness, broker)
    const session = await createSession(harness, { kind: 'shell', name: 'slow-e2e' })
    const ui = await openUi(harness)

    const { channel } = (await uiRequest(ui, 'term.open', {
      deviceId: harness.device.deviceId,
      session: session.name,
      cols: 80,
      rows: 24,
    })) as { channel: number }
    await waitTerminalOutput(ui, channel, text => /[$#] /.test(text), 8000, 'shell prompt')

    ui.pause()
    ui.sendTerminal(channel, 'base64 /dev/urandom\r')
    // 浏览器不读时，服务端 bufferedAmount 涨到上限后由 gateway 关闭 channel。
    // 通过 gateway 进程内状态确认关闭已经发生，再恢复读取验证 term.closed 帧。
    await waitFor(
      () => (harness.test.gateway.hasTerminalChannel(channel) ? undefined : true),
      { timeoutMs: 30000, intervalMs: 100, label: 'slow_consumer channel closed' },
    )
    ui.resume()

    const closed = await ui.nextEvent('term.closed', 8000)
    expect(closed.body).toEqual({ channel, reason: 'slow_consumer' })

    const response = await api(harness.test.gateway, '/api/devices', { cookie: harness.cookie })
    expect(response.status).toBe(200)
  }, 40000)

  it('9. 安全：join token 重用 401、错误 deviceSecret 被拒、Origin 不匹配被拒', async () => {
    const harness = await setup()
    const { token } = await createJoinToken(harness.test.gateway, harness.cookie)

    const first = await api(harness.test.gateway, '/api/enroll', {
      method: 'POST',
      body: enrollPayload(token),
    })
    expect(first.status).toBe(200)
    const credentials = (await first.json()) as { deviceId: string; deviceSecret: string }

    const reused = await api(harness.test.gateway, '/api/enroll', {
      method: 'POST',
      body: enrollPayload(token),
    })
    expect(reused.status).toBe(401)

    await expect(
      WsClient.connect(wsUrl(harness.test.gateway, '/ws/broker'), {
        authorization: `Bearer ${credentials.deviceId}.wrong-secret`,
      }),
    ).rejects.toThrow(/401/)

    await expect(
      WsClient.connect(wsUrl(harness.test.gateway, '/ws/ui'), {
        cookie: harness.cookie,
        origin: 'http://evil.example',
      }),
    ).rejects.toThrow(/403/)

    // 同源 + 有效 cookie 才能建连。
    const ui = await openUi(harness)
    expect(ui.closed).toBe(false)
  }, 20000)
})
