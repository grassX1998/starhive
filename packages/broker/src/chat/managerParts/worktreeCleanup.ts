import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { lstat, readdir, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { isPathWithin } from '../../git/worktree.js'
import type { Logger } from '../../log.js'
import { parseLinuxProcStat, type LinuxProcessInfo } from '../adapters/shared/process.js'
import { probeLiveListener } from '../socket-path.js'

export interface WorktreeOrphanCleanupResult {
  killedPids: number[]
  removedSockets: string[]
}

export interface CleanupWorktreeOrphansOptions {
  worktreePath: string
  logger?: Logger
  /** 仅测试注入：额外受保护 PID 集合。 */
  extraProtectedPids?: ReadonlySet<number>
  /** SIGTERM 后的宽限毫秒数（默认 300ms）。 */
  graceMs?: number
  /** SIGKILL 后的退出等待上限（默认 500ms）。 */
  killWaitMs?: number
}

export const PROTECTED_COMM_NAMES = new Set([
  'init',
  'systemd',
  'tmux',
  'tmux: server',
  'tmux: client',
  'redis-server',
  'headscale',
  'dockerd',
  'containerd',
  'sshd',
  'dbus-daemon',
])

export const PROTECTED_CMDLINE_TOKENS = [
  'starhive-broker',
  'starhive-launcher',
  'starhive-net-front',
  'starhive-net-tunnel',
  'gluttonous-agent',
]

export function isProtectedCommOrCmdline(comm: string, cmdline: string): boolean {
  if (PROTECTED_COMM_NAMES.has(comm.trim())) return true
  for (const token of PROTECTED_CMDLINE_TOKENS) {
    if (cmdline.includes(token)) return true
  }
  return false
}

function readProcStat(pid: number): LinuxProcessInfo | null {
  try {
    return parseLinuxProcStat(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return null
  }
}

export function collectAncestorPids(startPid: number): Set<number> {
  const ancestors = new Set<number>([startPid])
  let current = startPid
  for (let depth = 0; depth < 64 && current > 1; depth += 1) {
    const info = readProcStat(current)
    if (info === null || info.ppid <= 1 || ancestors.has(info.ppid)) break
    ancestors.add(info.ppid)
    current = info.ppid
  }
  return ancestors
}

function isProtectedProcess(pid: number): boolean {
  let comm: string
  try {
    comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
  } catch {
    return true
  }
  let cmdline: string
  try {
    cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ')
  } catch {
    // cmdline 不可读时按已退出或内核线程保守跳过
    return true
  }
  return isProtectedCommOrCmdline(comm, cmdline)
}

function resolveSafeTargetDir(worktreePath: string): string | null {
  let target: string
  try {
    target = realpathSync(worktreePath)
  } catch {
    target = resolve(worktreePath)
  }
  const normalized = resolve(target)
  const forbidden = new Set([resolve('/'), resolve(homedir()), resolve(tmpdir())])
  if (forbidden.has(normalized)) return null
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length < 2) return null
  return normalized
}

function findWorktreeResidentProcesses(
  targetDir: string,
  protectedPids: ReadonlySet<number>,
): LinuxProcessInfo[] {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') return []
  const myUid = process.getuid()
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return []
  }

  const matched: LinuxProcessInfo[] = []
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid <= 1 || protectedPids.has(pid)) continue
    try {
      if (lstatSync(`/proc/${pid}`).uid !== myUid) continue
    } catch {
      continue
    }
    let cwd: string
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, '')
    } catch {
      continue
    }
    if (!isPathWithin(cwd, targetDir)) continue
    const info = readProcStat(pid)
    if (info === null) continue
    if (isProtectedProcess(pid)) continue
    matched.push(info)
  }
  return matched
}

function isStillMatching(info: LinuxProcessInfo): boolean {
  const current = readProcStat(info.pid)
  return current !== null && current.startTime === info.startTime
}

function signalTarget(info: LinuxProcessInfo, signal: NodeJS.Signals): boolean {
  if (!isStillMatching(info)) return false
  try {
    process.kill(info.pid, signal)
    return true
  } catch {
    return false
  }
}

async function waitTargetsExit(
  targets: readonly LinuxProcessInfo[],
  timeoutMs: number,
): Promise<LinuxProcessInfo[]> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  let remaining = targets.filter(isStillMatching)
  while (remaining.length > 0 && Date.now() < deadline) {
    await new Promise<void>(resolveSleep => {
      const timer = setTimeout(resolveSleep, 25)
      timer.unref?.()
    })
    remaining = remaining.filter(isStillMatching)
  }
  return remaining
}

/**
 * 匹配并清理位于 worktree 父目录中属于该 worktree 的死 Unix socket 文件（含 108 字节路径截断残留）。
 * 删除前必须通过 `probeLiveListener` 确认为死 socket，绝不误删存活监听者或非 socket 文件。
 */
async function cleanupWorktreeOrphanSockets(worktreePath: string): Promise<string[]> {
  if (process.platform === 'win32') return []
  const normalized = resolve(worktreePath)
  const parentDir = dirname(normalized)
  const baseName = basename(normalized)
  if (!baseName || parentDir === normalized) return []

  let entries: string[]
  try {
    entries = await readdir(parentDir)
  } catch {
    return []
  }

  const removed: string[] = []
  for (const entry of entries) {
    const matches =
      entry === baseName ||
      entry === `${baseName}.sock` ||
      (entry.length >= 16 && baseName.startsWith(entry))
    if (!matches) continue
    const candidate = join(parentDir, entry)
    let st
    try {
      st = await lstat(candidate)
    } catch {
      continue
    }
    if (!st.isSocket()) continue
    const alive = await probeLiveListener(candidate).catch(() => true)
    if (alive) continue
    try {
      await unlink(candidate)
      removed.push(candidate)
    } catch {
      // 已被其他流程清理时忽略
    }
  }
  return removed
}

/**
 * Worktree / Copy 工作区归档前清查：
 * 1. Linux 下扫描同 UID 且 `cwd` 位于该工作区目录内的非受保护残留进程，按确认 PID 执行 `SIGTERM` → `SIGKILL`；
 * 2. POSIX 下清查工作区父目录中属于该工作区的死 Unix socket 文件（如 108 字节截断残留）。
 */
export async function cleanupWorktreeOrphans(
  options: CleanupWorktreeOrphansOptions,
): Promise<WorktreeOrphanCleanupResult> {
  const killedPids: number[] = []
  const targetDir = resolveSafeTargetDir(options.worktreePath)

  if (targetDir !== null && process.platform === 'linux') {
    const protectedPids = collectAncestorPids(process.pid)
    if (options.extraProtectedPids !== undefined) {
      for (const pid of options.extraProtectedPids) protectedPids.add(pid)
    }
    const targets = findWorktreeResidentProcesses(targetDir, protectedPids)
    if (targets.length > 0) {
      const signaled: LinuxProcessInfo[] = []
      for (const target of targets) {
        if (signalTarget(target, 'SIGTERM')) signaled.push(target)
      }
      const survivors = await waitTargetsExit(signaled, options.graceMs ?? 300)
      for (const survivor of survivors) {
        signalTarget(survivor, 'SIGKILL')
      }
      if (survivors.length > 0) {
        await waitTargetsExit(survivors, options.killWaitMs ?? 500)
      }
      for (const target of signaled) {
        if (!isStillMatching(target)) killedPids.push(target.pid)
      }
      if (killedPids.length > 0) {
        options.logger?.info(
          `worktree cleanup terminated ${killedPids.length} lingering process(es) in ${targetDir}: ${killedPids.join(', ')}`,
        )
      }
    }
  }

  const removedSockets = await cleanupWorktreeOrphanSockets(options.worktreePath)
  if (removedSockets.length > 0) {
    options.logger?.info(
      `worktree cleanup removed ${removedSockets.length} dead socket(s) for ${options.worktreePath}`,
    )
  }

  return { killedPids, removedSockets }
}
