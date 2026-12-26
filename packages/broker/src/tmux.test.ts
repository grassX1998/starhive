import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger, type Logger } from './log.js'
import { disposeTmuxServer, uniqueTmuxSocket } from './test-helpers.js'
import {
  TmuxOperationError,
  TmuxServerUnavailableError,
  TmuxSessionNotFoundError,
  createTmuxManager,
  type TmuxManager,
} from './tmux.js'
import {
  collectSensitiveEnvValues,
  redactTmuxArgs,
  redactTmuxError,
  redactTmuxText,
} from './tmuxSecurity.js'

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
  it('没有 LANG/LC_*（macOS launchd 环境）时仍能读回新建会话', async () => {
    // 无 locale 时 tmux 会把格式串里的 Tab 替换成 `_`，曾导致「终端会话创建后无法读取」。
    const cwd = await newDir()
    const socket = uniqueTmuxSocket()
    sockets.push(socket)
    // 与 launchd plist 一致的最小环境：只有 PATH/HOME/USER/SHELL/TMUX_TMPDIR，没有 locale 与 TERM。
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? cwd,
      USER: process.env.USER ?? 'starhive',
      SHELL: '/bin/sh',
      ...(process.env.TMUX_TMPDIR !== undefined ? { TMUX_TMPDIR: process.env.TMUX_TMPDIR } : {}),
    }
    const manager = createTmuxManager({ socket, logger: silentLogger, env })

    const session = await manager.create({ kind: 'shell', cwd })
    expect(session.cwd).toBe(cwd)
    const listed = await manager.list()
    expect(listed.map(item => item.name)).toContain(session.name)
  })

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

  it('codex/claude/opencode/agy 命令可替换为替身，kind/cwd 记录正确', async () => {
    const cwd = await newDir()
    const { manager } = setup({
      codex: 'sleep 3600',
      claude: 'sleep 3600',
      opencode: 'sleep 3600',
      agy: 'sleep 3600',
    })

    for (const kind of ['codex', 'claude', 'opencode', 'agy'] as const) {
      const session = await manager.create({ kind, cwd, name: `${kind}-test` })
      expect(session.name).toBe(`${kind}-test`)
      expect(session.kind).toBe(kind)
      expect(session.cwd).toBe(cwd)
      expect(session.pid as number).toBeGreaterThan(0)
    }

    const listed = await manager.list()
    for (const kind of ['codex', 'claude', 'opencode', 'agy'] as const) {
      expect(listed.find(item => item.name === `${kind}-test`)).toMatchObject({
        name: `${kind}-test`,
        kind,
        cwd,
      })
      await manager.kill(`${kind}-test`)
    }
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

  it('统一开启鼠标并让 copy-mode 不显眼，对已有会话也生效', async () => {
    const cwd = await newDir()
    const { socket, manager } = setup({ codex: 'sleep 3600' })

    const session = await manager.create({ kind: 'codex', cwd })
    // 模拟 tmux 3.8 的默认值（mouse on、黄底指示器）或被改动过的旧 server。
    await tmuxValue(socket, ['set-option', '-g', 'mouse', 'off'])
    await tmuxValue(socket, ['set-option', '-g', 'set-clipboard', 'off'])
    await tmuxValue(socket, ['set-option', '-g', 'mode-style', 'bg=yellow,fg=black'])
    await manager.configure()
    expect(await tmuxValue(socket, ['show-options', '-gv', 'mouse'])).toBe('on')
    expect(await tmuxValue(socket, ['show-options', '-gv', 'set-clipboard'])).toBe('on')
    expect(await tmuxValue(socket, ['show-options', '-gv', 'mode-style'])).toBe('bg=#3b4252,fg=#d9d9de')
    expect(await tmuxValue(socket, ['show-options', '-sv', 'terminal-features[10]'])).toBe(
      'xterm-256color:RGB:sync:clipboard',
    )
    // 再次 configure 保持幂等，不重复追加槽位。
    await manager.configure()
    const features = await tmuxValue(socket, ['show-options', '-s', 'terminal-features'])
    expect(
      features.split('\n').filter(line => line.includes('xterm-256color:RGB:sync:clipboard')),
    ).toHaveLength(1)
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

  it('createInternal 将 STARHIVE_SUPERVISOR 透传进 agent-host tmux 会话环境', async () => {
    const cwd = await newDir()
    const socket = uniqueTmuxSocket()
    sockets.push(socket)
    const outFile = join(cwd, 'supervisor.txt')
    const manager = createTmuxManager({
      socket,
      logger: silentLogger,
      env: { ...process.env, STARHIVE_SUPERVISOR: 'launchd' },
    })

    await manager.createInternal({
      name: 'chat-launchd-env',
      cwd,
      command: ['/bin/sh', '-c', `printf '%s' "$STARHIVE_SUPERVISOR" > "${outFile}"; sleep 30`],
    })

    const { readFile } = await import('node:fs/promises')
    const deadline = Date.now() + 3_000
    let captured = ''
    while (Date.now() < deadline) {
      captured = await readFile(outFile, 'utf8').catch(() => '')
      if (captured.length > 0) break
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    expect(captured).toBe('launchd')
    await manager.kill('chat-launchd-env')
  })

  it('new-session 失败时，logger.warn、logger.debug 与抛出错误均不泄露 resolveEngineEnv 密钥明文', async () => {
    const cwd = await newDir()
    const socket = uniqueTmuxSocket()
    sockets.push(socket)

    const logs = { debug: [] as string[], info: [] as string[], warn: [] as string[], error: [] as string[] }
    const logger: Logger = {
      debug: msg => logs.debug.push(msg),
      info: msg => logs.info.push(msg),
      warn: msg => logs.warn.push(msg),
      error: msg => logs.error.push(msg),
    }

    const sentinelKey = 'sk-test-sentinel-secret-9f8e7d6c'
    const sentinelToken = 'mcp-test-sentinel-xyz789'
    const manager = createTmuxManager({
      socket,
      logger,
      commands: { claude: 'sleep 3600' },
      resolveEngineEnv: () => ({
        ANTHROPIC_API_KEY: sentinelKey,
        MCP_AUTH_TOKEN: sentinelToken,
      }),
    })

    // 先创建同名会话，第二次 create 稳定触发 tmux duplicate session 失败。
    await manager.create({ kind: 'claude', cwd, name: 'claude-secret-dup' })
    const err = await manager.create({ kind: 'claude', cwd, name: 'claude-secret-dup' }).then(
      () => null,
      (reason: unknown) => reason,
    )

    expect(err).toBeInstanceOf(TmuxOperationError)
    const errMsg = (err as Error).message
    const allLogs = [...logs.debug, ...logs.info, ...logs.warn, ...logs.error].join('\n')

    expect(logs.warn.length).toBeGreaterThan(0)
    expect(errMsg).not.toContain(sentinelKey)
    expect(errMsg).not.toContain(sentinelToken)
    expect(allLogs).not.toContain(sentinelKey)
    expect(allLogs).not.toContain(sentinelToken)

    await manager.kill('claude-secret-dup')
  })

  it('resolveEngineEnv 经 stdin 管道正确注入含特殊字符的环境变量', async () => {
    const cwd = await newDir()
    const socket = uniqueTmuxSocket()
    sockets.push(socket)
    const outFile = join(cwd, 'engine-env.txt')
    const sentinelKey = `sk-test-a'b"c$d#e;f\\g h`
    const manager = createTmuxManager({
      socket,
      logger: silentLogger,
      commands: {
        claude: `/bin/sh -c 'printf "%s" "$ANTHROPIC_API_KEY" > "${outFile}"; sleep 30'`,
      },
      resolveEngineEnv: () => ({ ANTHROPIC_API_KEY: sentinelKey }),
    })

    const session = await manager.create({ kind: 'claude', cwd, name: 'claude-env-inject' })
    const { readFile } = await import('node:fs/promises')
    const deadline = Date.now() + 3_000
    let captured = ''
    while (Date.now() < deadline) {
      captured = await readFile(outFile, 'utf8').catch(() => '')
      if (captured.length > 0) break
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    expect(captured).toBe(sentinelKey)
    await manager.kill(session.name)
  })

  it('managed 模式 server 未运行时，含 resolveEngineEnv 的 create 仍抛 TmuxServerUnavailableError 且不泄露密钥', async () => {
    const cwd = await newDir()
    const socket = uniqueTmuxSocket()
    sockets.push(socket)
    const logs: string[] = []
    const logger: Logger = {
      debug: msg => logs.push(msg),
      info: msg => logs.push(msg),
      warn: msg => logs.push(msg),
      error: msg => logs.push(msg),
    }
    const sentinelKey = 'sk-test-managed-secret-4242'
    const manager = createTmuxManager({
      socket,
      managed: true,
      logger,
      commands: { claude: 'sleep 3600' },
      resolveEngineEnv: () => ({ ANTHROPIC_API_KEY: sentinelKey }),
    })

    const err = await manager.create({ kind: 'claude', cwd, name: 'claude-no-server' }).then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(err).toBeInstanceOf(TmuxServerUnavailableError)
    expect((err as Error).message).not.toContain(sentinelKey)
    expect(logs.join('\n')).not.toContain(sentinelKey)
  })

  it.each([
    [
      '无引号 -e KEY=VALUE',
      'Command failed: tmux new-session -e ANTHROPIC_API_KEY=sk-secret-123 -e FOOBAR=xyz',
      ['sk-secret-123'],
      'Command failed: tmux new-session -e ANTHROPIC_API_KEY=[REDACTED] -e FOOBAR=[REDACTED]',
    ],
    [
      '单/双引号包裹与裸密钥值',
      `failed: -e 'API_KEY=sk-quoted-1' -e "TOKEN=tok-2" raw=sk-bare-999999`,
      ['sk-bare-999999'],
      `failed: -e 'API_KEY=[REDACTED]' -e "TOKEN=[REDACTED]" raw=[REDACTED]`,
    ],
  ])('redactTmuxText 脱敏 %s', (_label, input, secrets, expected) => {
    expect(redactTmuxText(input, secrets)).toBe(expected)
  })

  it('redactTmuxError 与 collectSensitiveEnvValues 脱敏敏感值且不误伤短标志位', () => {
    const secrets = collectSensitiveEnvValues({
      ANTHROPIC_API_KEY: 'sk-test-12345678',
      SHORT_FLAG: '1',
      AUTH_PIN: '9876',
    })
    expect(secrets).toContain('sk-test-12345678')
    expect(secrets).toContain('9876')
    expect(secrets).not.toContain('1')

    const err = Object.assign(
      new Error('Command failed: tmux -e ANTHROPIC_API_KEY=sk-test-12345678 (exit code 1)'),
      {
        stderr: 'rejected token sk-test-12345678 pin 9876 exit 1',
        cmd: 'tmux new-session -e ANTHROPIC_API_KEY=sk-test-12345678',
      },
    )
    redactTmuxError(err, secrets)
    expect(err.message).toBe('Command failed: tmux -e ANTHROPIC_API_KEY=[REDACTED] (exit code 1)')
    expect(err.stderr).toBe('rejected token [REDACTED] pin [REDACTED] exit 1')
    expect(err.cmd).toBe('tmux new-session -e ANTHROPIC_API_KEY=[REDACTED]')
    expect(redactTmuxArgs(['new-session', '-e', 'ANTHROPIC_API_KEY=sk-test-12345678'], secrets)).toBe(
      'new-session -e ANTHROPIC_API_KEY=[REDACTED]',
    )
  })
})
