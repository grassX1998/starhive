import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SessionInfo } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { FakeConnection, FakeGateway } from './fake-gateway.js'
import { createBroker, type Broker } from './index.js'
import { silentLogger } from './log.js'
import {
  delay,
  disposeTmuxServer,
  tmuxHasSession,
  uniqueTmuxSocket,
  waitFor,
} from './test-helpers.js'

interface TerminalContext {
  gateway: FakeGateway
  root: string
  tmuxSocket: string
  broker: Broker
  connection: FakeConnection
  session: SessionInfo
}

const brokers: Broker[] = []
const gateways: FakeGateway[] = []
const roots: string[] = []
const sockets: string[] = []

function tmuxValue(socket: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'tmux',
      ['-L', socket, '-f', '/dev/null', ...args],
      { encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) reject(error)
        else resolve(stdout.trim())
      },
    )
  })
}

async function setup(): Promise<TerminalContext> {
  const gateway = new FakeGateway()
  gateways.push(gateway)
  gateway.helloConfig = { rev: 1, params: { heartbeatIntervalMs: 60_000 } }
  await gateway.start()

  const root = await mkdtemp(join(tmpdir(), 'starhive-broker-term-'))
  roots.push(root)
  const tmuxSocket = uniqueTmuxSocket()
  sockets.push(tmuxSocket)

  const broker = createBroker({
    credentials: {
      gatewayUrl: gateway.url,
      deviceId: gateway.deviceId,
      deviceSecret: gateway.deviceSecret,
    },
    tmuxSocket,
    logger: silentLogger,
    timeouts: {
      reconnectMinMs: 1_000,
      reconnectMaxMs: 1_000,
      requestTimeoutMs: 3_000,
      execKillGraceMs: 50,
    },
  })
  brokers.push(broker)
  await broker.start()

  const connection = await gateway.waitForConnection()
  await connection.waitForHello()
  const created = await connection.request('session.create', { kind: 'shell', cwd: root })
  return { gateway, root, tmuxSocket, broker, connection, session: created.session }
}

afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('TerminalManager', () => {
  it('term.open 前关闭已有会话的 tmux 状态栏', async () => {
    const context = await setup()
    const { connection, session, tmuxSocket } = context

    await tmuxValue(tmuxSocket, ['set-option', '-g', 'status', 'on'])
    expect(await tmuxValue(tmuxSocket, ['show-options', '-gv', 'status'])).toBe('on')

    await connection.request('term.open', {
      channel: 11,
      session: session.name,
      cols: 80,
      rows: 24,
    })
    expect(await tmuxValue(tmuxSocket, ['show-options', '-gv', 'status'])).toBe('off')
    await connection.request('term.close', { channel: 11 })
  }, 15_000)

  it('attach shell：echo 输出 42；resize 后 tput cols 为 100；term.close 不杀 session', async () => {
    const context = await setup()
    const { connection, session, tmuxSocket } = context

    await connection.request('term.open', {
      channel: 7,
      session: session.name,
      cols: 80,
      rows: 24,
    })

    // 等 tmux attach 完成、shell 打出提示符后再输入，避免早期字节被 attach 初始化吞掉。
    await connection.waitForTerminalOutput(7, output => /[$#] /.test(output), 10_000)
    await delay(200)
    connection.sendBinary(7, Buffer.from('echo $((40+2))\r'))
    await connection.waitForTerminalOutput(7, output => /\n42\r?\n/.test(output), 10_000)

    await connection.request('term.resize', { channel: 7, cols: 100, rows: 30 })
    await delay(500)
    connection.sendBinary(7, Buffer.from('tput cols\r'))
    const resizedOutput = await connection.waitForTerminalOutput(
      7,
      output => /\n100\r?\n/.test(output),
      10_000,
    )
    expect(resizedOutput).toMatch(/\n42\r?\n/)

    await connection.request('term.close', { channel: 7 })
    expect(await tmuxHasSession(tmuxSocket, session.name)).toBe(true)
    await waitFor(
      async () => {
        const listed = await connection.request('session.list', {})
        const found = listed.sessions.find(item => item.name === session.name)
        return found !== undefined && found.attachedClients === 0 ? true : undefined
      },
      3_000,
      'tmux attachedClients back to 0',
    )
  }, 25_000)

  it('session 被 kill 后 pty 退出并发送 term.closed{session_gone}', async () => {
    const context = await setup()
    const { connection, session } = context

    await connection.request('term.open', {
      channel: 8,
      session: session.name,
      cols: 80,
      rows: 24,
    })
    await connection.request('session.kill', { name: session.name })

    const closed = await connection.waitForEvent(
      'term.closed',
      frame => frame.op === 'term.closed' && frame.body.channel === 8,
      5_000,
    )
    expect(closed.body).toEqual({ channel: 8, reason: 'session_gone' })
  })

  it('open 不存在的 session 返回 NOT_FOUND', async () => {
    const context = await setup()
    await expect(
      context.connection.request('term.open', {
        channel: 9,
        session: 'missing-session',
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/NOT_FOUND/)
  })
})
