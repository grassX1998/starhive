import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from './log.js'
import { disposeTmuxServer, uniqueTmuxSocket } from './test-helpers.js'
import { TmuxSessionNotFoundError, createTmuxManager, type TmuxManager } from './tmux.js'

const sockets: string[] = []
const dirs: string[] = []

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

function setup(commands?: Parameters<typeof createTmuxManager>[0]['commands']): {
  socket: string
  manager: TmuxManager
} {
  const socket = uniqueTmuxSocket()
  sockets.push(socket)
  const manager = createTmuxManager({ socket, logger: silentLogger, ...(commands ? { commands } : {}) })
  return { socket, manager }
}

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-broker-tmux-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('TmuxManager', () => {
  it('创建 shell 会话 → list 可见（kind/cwd/pid 正确）→ kill', async () => {
    const cwd = await newDir()
    const { manager } = setup()

    const session = await manager.create({ kind: 'shell', cwd })
    expect(session.kind).toBe('shell')
    expect(session.cwd).toBe(cwd)
    expect(session.name).toMatch(/^shell-/)
    expect(session.pid).not.toBeNull()
    expect(session.pid as number).toBeGreaterThan(0)
    expect(session.attachedClients).toBe(0)
    expect(new Date(session.createdAt).toISOString()).toBe(session.createdAt)

    const sessions = await manager.list()
    expect(sessions.map(item => item.name)).toContain(session.name)
    expect(await manager.has(session.name)).toBe(true)

    await manager.kill(session.name)
    expect(await manager.has(session.name)).toBe(false)
    await expect(manager.kill(session.name)).rejects.toBeInstanceOf(TmuxSessionNotFoundError)
  })

  it('codex 命令可替换为替身，kind/cwd 记录正确', async () => {
    const cwd = await newDir()
    const { manager } = setup({ codex: 'sleep 3600' })

    const session = await manager.create({ kind: 'codex', cwd, name: 'codex-test' })
    expect(session.name).toBe('codex-test')
    expect(session.kind).toBe('codex')
    expect(session.cwd).toBe(cwd)
    expect(session.pid as number).toBeGreaterThan(0)

    const listed = (await manager.list()).find(item => item.name === 'codex-test')
    expect(listed).toMatchObject({ name: 'codex-test', kind: 'codex', cwd })

    await manager.kill(session.name)
    expect(await manager.list()).toHaveLength(0)
  })

  it('server 级关闭 tmux 状态栏，对已有会话也生效', async () => {
    const cwd = await newDir()
    const { socket, manager } = setup({ codex: 'sleep 3600' })

    const session = await manager.create({ kind: 'codex', cwd })
    expect(await tmuxValue(socket, ['show-options', '-gv', 'status'])).toBe('off')

    // 模拟旧 server 的状态栏重新开启；configure 必须对已存在的会话再次生效。
    await tmuxValue(socket, ['set-option', '-g', 'status', 'on'])
    expect(await tmuxValue(socket, ['show-options', '-gv', 'status'])).toBe('on')
    await manager.configure()
    expect(await tmuxValue(socket, ['show-options', '-gv', 'status'])).toBe('off')
    expect(await manager.has(session.name)).toBe(true)

    await manager.kill(session.name)
  })

  it('未指定名称时生成唯一会话名', async () => {
    const cwd = await newDir()
    const { manager } = setup({ codex: 'sleep 3600' })

    const first = await manager.create({ kind: 'codex', cwd })
    const second = await manager.create({ kind: 'codex', cwd })
    expect(first.name).not.toBe(second.name)
    expect((await manager.list()).map(item => item.kind)).toEqual(['codex', 'codex'])

    await manager.kill(first.name)
    await manager.kill(second.name)
    expect(await manager.list()).toHaveLength(0)
  })
})
