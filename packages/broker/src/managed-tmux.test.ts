import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger, type Logger } from './log.js'
import { parseCliArgs } from './main.js'
import { createZeroHubTestNode, type ZeroHubTestNode } from './test/zeroHubTestHarness.js'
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
  root: string
  socket: string
  workDir: string
  confPath: string
}

const roots: string[] = []
const sockets: string[] = []
const nodes: ZeroHubTestNode[] = []

async function setup(): Promise<Context> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-broker-managed-'))
  roots.push(root)
  const socket = uniqueTmuxSocket('sh2managed')
  sockets.push(socket)
  const workDir = await mkdtemp(join(tmpdir(), 'starhive-broker-managed-cwd-'))
  roots.push(workDir)
  const confPath = join(workDir, 'tmux.conf')
  await writeManagedTmuxConf(confPath)
  return { root, socket, workDir, confPath }
}

function track(node: ZeroHubTestNode): ZeroHubTestNode {
  nodes.push(node)
  return node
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
  for (const node of nodes.splice(0)) await node.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('tmux 托管模式（-N）', () => {
  it('CLI 解析 --tmux-managed 并拒绝退役的 enroll / set-gateway / --gateway / --ca', () => {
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

    expect(() => parseCliArgs(['enroll', '--root', '/data/root'])).toThrow(/unknown command/)
    expect(() => parseCliArgs(['set-gateway', 'https://127.0.0.1:8443'])).toThrow(/unknown command/)
    expect(() => parseCliArgs(['run', '--gateway', 'https://127.0.0.1:8443'])).toThrow(/unknown option/)
    expect(() => parseCliArgs(['run', '--ca', '/data/ca.pem'])).toThrow(/unknown option/)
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
    const { root, socket, workDir, confPath } = await setup()
    const messages: string[] = []

    const baseOptions = {
      root,
      home: workDir,
      tmuxSocket: socket,
      tmuxManaged: true,
      timeouts: {
        requestTimeoutMs: 2_000,
        tmuxProbeMinMs: 50,
        tmuxProbeMaxMs: 200,
      },
    } as const

    const node = track(
      await createZeroHubTestNode({ ...baseOptions, logger: recordingLogger(messages) }),
    )
    const connection = node.peer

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
    await node.stop()
    const node2 = track(await createZeroHubTestNode({ ...baseOptions, logger: silentLogger }))

    const listed = await node2.peer.request('session.list', {})
    const persisted = listed.sessions.find(session => session.name === 'persist')
    expect(persisted).toBeDefined()
    expect(persisted?.pid).toBe(sessionPid)
    expect(await tmuxServerPid(socket)).toBe(serverPid)
  })
})
