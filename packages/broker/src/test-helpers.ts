import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 测试专用 tmux socket 名，绝不复用默认 socket。 */
export function uniqueTmuxSocket(prefix = 'sh2test'): string {
  return `${prefix}-${process.pid}-${randomBytes(4).toString('hex')}`
}

export function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 轮询等待 predicate 返回非 undefined/false 的值。
 * predicate 抛错会直接向上传播（便于暴露真实故障而不是超时）。
 */
export async function waitFor<T>(
  predicate: () => T | undefined | false | null | Promise<T | undefined | false | null>,
  timeoutMs = 3_000,
  label = 'condition',
  intervalMs = 10,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value !== undefined && value !== false && value !== null) return value
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    }
    await delay(intervalMs)
  }
}

/** 进程组是否仍存在；EPERM 视为存在（不是 ESRCH）。 */
export function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function tmuxInvocation(socket: string, args: string[]): Promise<void> {
  return new Promise(resolve => {
    execFile('tmux', ['-L', socket, '-f', '/dev/null', ...args], () => resolve())
  })
}

export async function killTmuxServer(socket: string): Promise<void> {
  await tmuxInvocation(socket, ['kill-server'])
}

/** tmux 退出后仍可能留下 socket 文件；server 确认死亡后再删。 */
export function tmuxSocketPath(socket: string): string {
  const base = process.env.TMUX_TMPDIR ?? '/tmp'
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return join(base, `tmux-${uid}`, socket)
}

export async function removeTmuxSocket(socket: string): Promise<void> {
  try {
    await unlink(tmuxSocketPath(socket))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** 测试收尾：kill-server → 确认 server 已退出 → 删除残留 socket 文件。 */
export async function disposeTmuxServer(socket: string): Promise<void> {
  await killTmuxServer(socket)
  await waitFor(
    async () => !(await tmuxServerAlive(socket)),
    2_000,
    `tmux server ${socket} gone`,
  ).catch(() => undefined)
  await removeTmuxSocket(socket)
}

/** tmux server 是否仍在监听（list-sessions 成功即视为存活）。 */
export function tmuxServerAlive(socket: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('tmux', ['-L', socket, '-f', '/dev/null', 'list-sessions'], error => {
      resolve(error === null)
    })
  })
}

export function tmuxHasSession(socket: string, name: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('tmux', ['-L', socket, '-f', '/dev/null', 'has-session', '-t', `=${name}`], error => {
      resolve(error === null)
    })
  })
}

/** 写托管 tmux server 的配置（与 systemd unit / 安装器一致）。 */
export async function writeManagedTmuxConf(path: string): Promise<void> {
  await writeFile(path, 'set -g exit-empty off\nset -g status off\n', 'utf8')
}

/**
 * 模拟 systemd 拉起的托管 tmux server：前台 `-D` 不适合测试，这里用
 * `start-server` + `exit-empty off`，server 会常驻直到 kill-server。
 */
export async function startExternalTmuxServer(socket: string, confPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile('tmux', ['-L', socket, '-f', confPath, 'start-server'], error => {
      if (error !== null) reject(error)
      else resolve()
    })
  })
  await waitFor(() => tmuxServerAlive(socket), 2_000, `tmux server ${socket} started`)
}

/** 读取 tmux server 主进程 pid（#{pid} 在 display-message 中是 server pid）。 */
export function tmuxServerPid(socket: string): Promise<number> {
  return new Promise((resolve, reject) => {
    execFile(
      'tmux',
      ['-L', socket, '-f', '/dev/null', 'display-message', '-p', '#{pid}'],
      { encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) reject(error)
        else resolve(Number.parseInt(stdout.trim(), 10))
      },
    )
  })
}
