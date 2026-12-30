import type { ChildProcess } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

/** 截断式 stderr 尾部环形缓冲，保留最近 `maxChars` 字符供退出诊断使用。 */
export function appendTail(current: string, chunk: string, maxChars: number): string {
  if (chunk.length === 0) return current
  const combined = current + chunk
  return combined.length <= maxChars ? combined : combined.slice(-maxChars)
}

/** 等待子进程退出（支持 `close` 或 `exit` 事件），超时返回 `false`。 */
export function waitForExit(
  child: Pick<ChildProcess, 'exitCode' | 'signalCode' | 'once' | 'off'>,
  timeoutMs: number,
  event: 'close' | 'exit' = 'close',
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise<boolean>(resolve => {
    let settled = false
    const finish = (exited: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off(event, onDone)
      resolve(exited)
    }
    const onDone = (): void => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once(event, onDone)
  })
}

const cleanedProcessGroups = new WeakSet<object>()

export interface LinuxProcessInfo {
  pid: number
  ppid: number
  pgid: number
  startTime: string
}

/** 解析 Linux `/proc/<pid>/stat`，容忍 `comm` 包含空格与右括号。 */
export function parseLinuxProcStat(pid: number, raw: string): LinuxProcessInfo | null {
  const closeParen = raw.lastIndexOf(')')
  if (closeParen < 0) return null
  const fields = raw.slice(closeParen + 2).trim().split(/\s+/)
  // fields[0]=state, [1]=ppid, [2]=pgrp, [19]=starttime (第 22 字段)
  if (fields.length <= 19) return null
  const ppid = Number(fields[1])
  const pgid = Number(fields[2])
  const startTime = fields[19]
  if (!Number.isInteger(ppid) || ppid < 0 || !Number.isInteger(pgid) || !startTime) return null
  return { pid, ppid, pgid, startTime }
}

function readLinuxProcStat(pid: number): LinuxProcessInfo | null {
  try {
    return parseLinuxProcStat(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 在 Linux 下遍历 `/proc/<pid>/stat` 收集 `rootPid` 的全部后代进程（自底向上顺序：叶子优先，父进程在后）。
 * 覆盖调用 `setsid`/`setpgid` 新建独立进程组而逃逸 `kill(-rootPid)` 的孙进程。
 */
export function collectLinuxDescendants(rootPid: number): LinuxProcessInfo[] {
  if (process.platform !== 'linux' || !Number.isInteger(rootPid) || rootPid <= 0) return []
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return []
  }
  const byPpid = new Map<number, LinuxProcessInfo[]>()
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid <= 1) continue
    const info = readLinuxProcStat(pid)
    if (info === null) continue
    const list = byPpid.get(info.ppid)
    if (list !== undefined) list.push(info)
    else byPpid.set(info.ppid, [info])
  }
  const visited = new Set<number>([rootPid, process.pid])
  const queue: number[] = [rootPid]
  const bfsOrder: LinuxProcessInfo[] = []
  while (queue.length > 0) {
    const parent = queue.shift()!
    for (const child of byPpid.get(parent) ?? []) {
      if (visited.has(child.pid)) continue
      visited.add(child.pid)
      bfsOrder.push(child)
      queue.push(child.pid)
    }
  }
  return bfsOrder.reverse()
}

function isLinuxProcessAliveWithStartTime(info: LinuxProcessInfo): boolean {
  const current = readLinuxProcStat(info.pid)
  return current !== null && current.startTime === info.startTime
}

function signalLinuxDescendants(
  descendants: readonly LinuxProcessInfo[],
  signal: NodeJS.Signals,
): number {
  if (process.platform !== 'linux' || descendants.length === 0) return 0
  let signaled = 0
  for (const info of descendants) {
    if (info.pid <= 1 || info.pid === process.pid) continue
    if (!isLinuxProcessAliveWithStartTime(info)) continue
    let sent = false
    if (info.pgid === info.pid) {
      try {
        process.kill(-info.pid, signal)
        sent = true
      } catch {
        // 进程组已退出或非组长，回退单进程信号
      }
    }
    if (!sent) {
      try {
        process.kill(info.pid, signal)
        sent = true
      } catch {
        // 进程已退出
      }
    }
    if (sent) signaled += 1
  }
  return signaled
}

function mergeLinuxDescendants(
  target: Map<number, LinuxProcessInfo>,
  fresh: readonly LinuxProcessInfo[],
): LinuxProcessInfo[] {
  const merged: LinuxProcessInfo[] = []
  const seen = new Set<number>()
  for (const info of fresh) {
    target.set(info.pid, info)
    if (!seen.has(info.pid)) {
      seen.add(info.pid)
      merged.push(info)
    }
  }
  for (const info of target.values()) {
    if (!seen.has(info.pid)) {
      seen.add(info.pid)
      merged.push(info)
    }
  }
  return merged
}

function isChildReaped(
  child: Pick<ChildProcess, 'exitCode' | 'signalCode'>,
): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * 在主进程退出后、标记 `groupCleaned` 之前，向其独立进程组及已知后代进程树执行一次性清理
 * （SIGTERM → 短等待 → 按需 SIGKILL），回收可能残留或自建 PGID 脱管的后台子进程；
 * 清理完成后标记 `cleanedProcessGroups`，禁止后续对已回收 PID 再次 `kill(-pid)` 防 PID 复用误杀。
 */
export async function cleanupExitedProcessGroup(
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>,
  killGroup = process.platform !== 'win32',
  waitMs = 200,
  knownDescendants: readonly LinuxProcessInfo[] = [],
): Promise<void> {
  if (!killGroup || process.platform === 'win32' || cleanedProcessGroups.has(child)) return
  cleanedProcessGroups.add(child)
  if (typeof child.pid !== 'number' || child.pid <= 0 || child.pid === process.pid) return

  const descendantsMap = new Map<number, LinuxProcessInfo>()
  for (const info of knownDescendants) descendantsMap.set(info.pid, info)
  const descendants =
    process.platform === 'linux'
      ? mergeLinuxDescendants(descendantsMap, collectLinuxDescendants(child.pid))
      : []

  let groupSignaled = false
  try {
    process.kill(-child.pid, 'SIGTERM')
    groupSignaled = true
  } catch {
    // 主进程组可能已空，但仍需检查独立 PGID 的后代进程
  }
  const descendantsSignaled = signalLinuxDescendants(descendants, 'SIGTERM')
  if (!groupSignaled && descendantsSignaled === 0) return

  const delay = Math.max(0, Math.min(waitMs, 300))
  if (delay > 0) await sleepMs(delay)

  if (groupSignaled && isProcessGroupAlive(child.pid)) {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      // 进程组已退出
    }
  }
  signalLinuxDescendants(descendants, 'SIGKILL')
}

/**
 * 终止子进程（若子进程在 POSIX 下以 `detached: true` 启动为独立进程组长，则优先终止整个进程组，
 * 确保引擎启动的后台命令/子进程树在会话关闭或归档时彻底回收，避免孤儿进程残留）。
 * 严禁对已退出回收且/或已完成组清理的 PID 再次调用 `process.kill(-pid)`，避免 PID 复用误杀。
 */
export function killChildOrGroup(
  child: Pick<ChildProcess, 'pid' | 'kill'> &
    Partial<Pick<ChildProcess, 'exitCode' | 'signalCode'>>,
  signal: NodeJS.Signals,
  killGroup = process.platform !== 'win32',
): boolean {
  if (cleanedProcessGroups.has(child)) return false
  const reaped =
    (child.exitCode !== undefined && child.exitCode !== null) ||
    (child.signalCode !== undefined && child.signalCode !== null)
  if (reaped) {
    // 不在此提前加入 cleanedProcessGroups：主进程刚退出时仍需后续 cleanupExitedProcessGroup
    // 向独立进程组执行一次性清理并由其标记，避免后台孙进程清理空转。
    return false
  }
  if (
    killGroup &&
    process.platform !== 'win32' &&
    typeof child.pid === 'number' &&
    child.pid > 0 &&
    child.pid !== process.pid
  ) {
    try {
      process.kill(-child.pid, signal)
      if (signal === 'SIGKILL') cleanedProcessGroups.add(child)
      return true
    } catch {
      // 非进程组长或已退出时回退为单进程信号。
    }
  }
  try {
    const ok = child.kill(signal)
    if (signal === 'SIGKILL') cleanedProcessGroups.add(child)
    return ok
  } catch {
    return false
  }
}

/**
 * 优雅终止子进程：关闭 stdin（可选）→ 等待 graceMs → SIGTERM（含进程组与 Linux 后代树）→ 等待 sigtermMs → SIGKILL（含进程组与 Linux 后代树）。
 * 主进程退出前先快照 Linux 全后代树，确保即使孙进程 `setsid`/自建 PGID 且主进程先退出，仍可精准回收。
 */
export async function terminateChildProcess(
  child: ChildProcess,
  options: {
    waitForExit?: (timeoutMs: number) => Promise<boolean>
    event?: 'close' | 'exit'
    graceMs?: number
    sigtermMs?: number
    endStdin?: boolean
    killGroup?: boolean
  } = {},
): Promise<void> {
  const graceMs = options.graceMs ?? 2_000
  const sigtermMs = options.sigtermMs ?? 1_000
  const killGroup = options.killGroup ?? process.platform !== 'win32'
  const wait =
    options.waitForExit ??
    ((timeoutMs: number) => waitForExit(child, timeoutMs, options.event ?? 'close'))

  const descendantSnapshot = new Map<number, LinuxProcessInfo>()
  const refreshDescendants = (): LinuxProcessInfo[] => {
    if (
      !killGroup ||
      process.platform !== 'linux' ||
      typeof child.pid !== 'number' ||
      child.pid <= 0
    ) {
      return []
    }
    const fresh = isChildReaped(child) ? [] : collectLinuxDescendants(child.pid)
    return mergeLinuxDescendants(descendantSnapshot, fresh)
  }
  refreshDescendants()

  if (options.endStdin !== false && child.stdin !== null) {
    try {
      child.stdin.end()
    } catch {
      // stdin 已关闭或管道断开时直接进入信号阶段。
    }
    if (await wait(graceMs)) {
      await cleanupExitedProcessGroup(
        child,
        killGroup,
        Math.min(sigtermMs, 200),
        refreshDescendants(),
      )
      return
    }
  }
  const termDescendants = refreshDescendants()
  if (!killChildOrGroup(child, 'SIGTERM', killGroup)) {
    if (isChildReaped(child)) {
      await cleanupExitedProcessGroup(child, killGroup, Math.min(sigtermMs, 200), termDescendants)
    }
    return
  }
  signalLinuxDescendants(termDescendants, 'SIGTERM')
  if (await wait(sigtermMs)) {
    await cleanupExitedProcessGroup(
      child,
      killGroup,
      Math.min(sigtermMs, 200),
      refreshDescendants(),
    )
    return
  }
  const killDescendants = refreshDescendants()
  if (!killChildOrGroup(child, 'SIGKILL', killGroup)) {
    if (isChildReaped(child)) {
      await cleanupExitedProcessGroup(child, killGroup, Math.min(sigtermMs, 200), killDescendants)
    }
    return
  }
  signalLinuxDescendants(killDescendants, 'SIGKILL')
  await wait(sigtermMs)
}
