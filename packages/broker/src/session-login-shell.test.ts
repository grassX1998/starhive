import { spawn, type ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from './log.js'
import {
  disposeTmuxServer,
  tmuxServerAlive,
  uniqueTmuxSocket,
  waitFor,
  writeManagedTmuxConf,
} from './test-helpers.js'
import {
  TmuxSessionExitedError,
  createTmuxManager,
  type TmuxCommands,
  type TmuxManager,
} from './tmux.js'

const sockets: string[] = []
const dirs: string[] = []
const children: ChildProcess[] = []

interface Context {
  home: string
  manager: TmuxManager
}

/**
 * 模拟 systemd 拉起的 tmux server：外部前台 `-D` 启动，环境用受限 PATH
 * （只含系统目录，不含 ~/.local/bin）、临时 HOME 与 SHELL=/bin/bash。
 */
async function startRestrictedServer(
  socket: string,
  confPath: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const child = spawn('env', ['PATH=/usr/bin:/bin', 'tmux', '-L', socket, '-f', confPath, '-D'], {
    env,
    detached: true,
    stdio: 'ignore',
  })
  children.push(child)
  child.unref()
  await waitFor(() => tmuxServerAlive(socket), 3_000, `tmux server ${socket} started`)
}

async function setup(commands: TmuxCommands = { codex: 'fakecodex' }): Promise<Context> {
  const home = await mkdtemp(join(tmpdir(), 'starhive-broker-login-'))
  dirs.push(home)
  const socket = uniqueTmuxSocket('sh2login')
  sockets.push(socket)

  // 只存在于 ~/.local/bin 的替身命令：服务端 PATH 找不到，登录 shell 才能找到。
  const binDir = join(home, '.local', 'bin')
  await mkdir(binDir, { recursive: true })
  const fakeCodex = join(binDir, 'fakecodex')
  await writeFile(fakeCodex, '#!/bin/sh\nexec sleep 300\n', 'utf8')
  await chmod(fakeCodex, 0o755)

  const profileLine = 'export PATH="$HOME/.local/bin:$PATH"\n'
  await writeFile(join(home, '.profile'), profileLine, 'utf8')
  await writeFile(join(home, '.bash_profile'), profileLine, 'utf8')

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    SHELL: '/bin/bash',
    PATH: '/usr/bin:/bin',
  }
  const confPath = join(home, 'tmux.conf')
  await writeManagedTmuxConf(confPath)
  await startRestrictedServer(socket, confPath, env)

  const manager = createTmuxManager({
    socket,
    managed: true,
    env,
    commands,
    logger: silentLogger,
  })
  return { home, manager }
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    try {
      child.kill('SIGTERM')
    } catch {
      // 进程可能已随 kill-server 退出。
    }
  }
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('会话经用户登录 shell 启动', () => {
  it('受限 PATH 下 codex 会话能找到 ~/.local/bin 的 fakecodex 并保持存活，kind 正确', async () => {
    const { home, manager } = await setup()

    const session = await manager.create({ kind: 'codex', cwd: home, name: 'codex-login' })
    expect(session.name).toBe('codex-login')
    expect(session.kind).toBe('codex')
    expect(session.cwd).toBe(home)
    expect(session.pid).not.toBeNull()
    expect(session.pid as number).toBeGreaterThan(0)
    expect(await manager.has('codex-login')).toBe(true)

    const listed = (await manager.list()).find(item => item.name === 'codex-login')
    expect(listed).toMatchObject({ name: 'codex-login', kind: 'codex', cwd: home })

    await manager.kill(session.name)
  }, 15_000)

  it('命令不存在时返回人话错误，message 不含 tmux/set-option', async () => {
    const { home, manager } = await setup({ codex: 'starhive-missing-codex-binary' })

    const error = await manager.create({ kind: 'codex', cwd: home }).then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(TmuxSessionExitedError)
    const message = (error as Error).message
    expect(message).toBe(
      'codex 启动后立即退出，请确认该设备上已安装并能在登录 shell 中运行 `starhive-missing-codex-binary`',
    )
    expect(message).not.toMatch(/tmux/i)
    expect(message).not.toMatch(/set-option/i)
    expect(await manager.list()).toEqual([])
  }, 15_000)
})
