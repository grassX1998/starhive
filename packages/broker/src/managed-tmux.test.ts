import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { enrollDevice } from './enroll.js'
import { FakeGateway } from './fake-gateway.js'
import { createBroker, type Broker } from './index.js'
import { silentLogger, type Logger } from './log.js'
import { parseCliArgs } from './main.js'
import {
  disposeTmuxServer,
  startExternalTmuxServer,
  tmuxServerPid,
  tmuxSocketPath,
  uniqueTmuxSocket,
  waitFor,
  writeManagedTmuxConf,
} from './test-helpers.js'
import { createTmuxManager } from './tmux.js'

interface Context {
  gateway: FakeGateway
  root: string
  socket: string
  workDir: string
  confPath: string
}

const gateways: FakeGateway[] = []
const roots: string[] = []
const sockets: string[] = []
const brokers: Broker[] = []

async function setup(): Promise<Context> {
  const gateway = new FakeGateway()
  gateways.push(gateway)
  const url = await gateway.start()
  const root = await mkdtemp(join(tmpdir(), 'starhive-broker-managed-'))
  roots.push(root)
  const socket = uniqueTmuxSocket('sh2managed')
  sockets.push(socket)
  await enrollDevice({ gatewayUrl: url, token: gateway.token, root })
  const workDir = await mkdtemp(join(tmpdir(), 'starhive-broker-managed-cwd-'))
  roots.push(workDir)
  const confPath = join(workDir, 'tmux.conf')
  await writeManagedTmuxConf(confPath)
  return { gateway, root, socket, workDir, confPath }
}

function track(broker: Broker): Broker {
  brokers.push(broker)
  return broker
}

function recordingLogger(messages: string[]): Logger {
  const record = (message: string): void => {
    messages.push(message)
  }
  return {
    debug: record,
    info: record,
    warn: record,
    error: record,
  }
}

afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('tmux 托管模式（-N）', () => {
  it('CLI 解析 --tmux-managed / --token-stdin / --ca', () => {
    const command = parseCliArgs([
      'run',
      '--tmux-socket',
      'sock',
      '--tmux-managed',
      '--root',
      '/data/root',
    ])
    expect(command.tmuxManaged).toBe(true)
    expect(command.tmuxSocket).toBe('sock')

    const enroll = parseCliArgs([
      'enroll',
      '--gateway',
      'https://127.0.0.1:8443',
      '--token-stdin',
      '--ca',
      '/data/ca.pem',
      '--root',
      '/data/root',
    ])
    expect(enroll.tokenStdin).toBe(true)
    expect(enroll.caFile).toBe('/data/ca.pem')
    expect(() => parseCliArgs(['run', '--tmux-managed=1'])).toThrow(/does not take a value/)
  })

  it('server 不存在时 create 返回人话错误且不拉起 server；list 返回空', async () => {
    const { socket, workDir } = await setup()
    const manager = createTmuxManager({ socket, managed: true, logger: silentLogger })

    await expect(manager.create({ kind: 'shell', cwd: workDir })).rejects.toThrow(
      '终端服务未运行，正在恢复',
    )
    expect(await manager.list()).toEqual([])
    expect(await manager.hasServer()).toBe(false)
    expect(existsSync(tmuxSocketPath(socket))).toBe(false)
    expect(await manager.hasServer()).toBe(false)
    // 多次操作后仍未创建 socket。
    expect(existsSync(tmuxSocketPath(socket))).toBe(false)
  })

  it('外部 server 恢复后可创建会话；重启 broker 后会话与 server pid 不变', async () => {
    const context = await setup()
    const { gateway, root, socket, workDir, confPath } = context
    const messages: string[] = []

    const baseOptions = {
      root,
      tmuxSocket: socket,
      tmuxManaged: true,
      toolsDetector: async () => ({ codex: false, claude: false }),
      timeouts: {
        reconnectMinMs: 50,
        reconnectMaxMs: 200,
        requestTimeoutMs: 2_000,
        tmuxProbeMinMs: 50,
        tmuxProbeMaxMs: 200,
      },
    } as const

    const broker = track(createBroker({ ...baseOptions, logger: recordingLogger(messages) }))
    await broker.start()
    const connection = await gateway.waitForConnection(0, 5_000)
    await connection.waitForHello(5_000)

    // server 不在：list 空、create/term.open 都是 BAD_REQUEST 人话错误。
    expect(await connection.request('session.list', {})).toEqual({ sessions: [] })
    await expect(
      connection.request('session.create', { kind: 'shell', cwd: workDir }),
    ).rejects.toThrow(/BAD_REQUEST: 终端服务未运行，正在恢复/)
    await expect(
      connection.request('term.open', {
        channel: 1,
        session: 'missing',
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/BAD_REQUEST: 终端服务未运行，正在恢复/)
    expect(existsSync(tmuxSocketPath(socket))).toBe(false)

    // 模拟 systemd 拉起 tmux server；broker 的退避探测应观察到恢复。
    await startExternalTmuxServer(socket, confPath)
    await waitFor(
      () => messages.find(message => message.includes('tmux server recovered')),
      5_000,
      'tmux server recovered log',
    )

    const created = await connection.request('session.create', {
      kind: 'shell',
      cwd: workDir,
      name: 'persist',
    })
    expect(created.session.name).toBe('persist')
    expect(created.session.pid).not.toBeNull()
    const sessionPid = created.session.pid
    const serverPid = await tmuxServerPid(socket)

    // 模拟 broker 进程重启：停掉客户端，再起一个连同一 root/socket。
    await broker.stop()
    const broker2 = track(createBroker({ ...baseOptions, logger: silentLogger }))
    await broker2.start()
    const connection2 = await gateway.waitForConnection(1, 5_000)
    await connection2.waitForHello(5_000)

    const listed = await connection2.request('session.list', {})
    const persisted = listed.sessions.find(session => session.name === 'persist')
    expect(persisted).toBeDefined()
    expect(persisted?.pid).toBe(sessionPid)
    expect(await tmuxServerPid(socket)).toBe(serverPid)
  })
})
