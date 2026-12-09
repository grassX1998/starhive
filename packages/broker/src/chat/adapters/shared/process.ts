import type { ChildProcess } from 'node:child_process'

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
 * 在主进程退出后、标记 `groupCleaned` 之前，向其独立进程组执行一次性清理（SIGTERM → 短等待 → 按需 SIGKILL），
 * 回收可能残留的后台子进程；清理完成后标记 `cleanedProcessGroups`，禁止后续对已回收 PID 再次 `kill(-pid)` 防 PID 复用误杀。
 */
export async function cleanupExitedProcessGroup(
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>,
  killGroup = process.platform !== 'win32',
  waitMs = 200,
): Promise<void> {
  if (!killGroup || process.platform === 'win32' || cleanedProcessGroups.has(child)) return
  cleanedProcessGroups.add(child)
  if (typeof child.pid !== 'number' || child.pid <= 0 || child.pid === process.pid) return
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    return
  }
  const delay = Math.max(0, Math.min(waitMs, 300))
  if (delay > 0) await sleepMs(delay)
  if (!isProcessGroupAlive(child.pid)) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // 进程组已退出
  }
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
 * 优雅终止子进程：关闭 stdin（可选）→ 等待 graceMs → SIGTERM（含进程组）→ 等待 sigtermMs → SIGKILL（含进程组）。
 * 主进程在 `stdin.end()` 或 `SIGTERM` 后退出时，仍会在标记 `groupCleaned` 前对独立进程组做一次性清理。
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
  if (options.endStdin !== false && child.stdin !== null) {
    try {
      child.stdin.end()
    } catch {
      // stdin 已关闭或管道断开时直接进入信号阶段。
    }
    if (await wait(graceMs)) {
      await cleanupExitedProcessGroup(child, killGroup, Math.min(sigtermMs, 200))
      return
    }
  }
  if (!killChildOrGroup(child, 'SIGTERM', killGroup)) {
    if (isChildReaped(child)) {
      await cleanupExitedProcessGroup(child, killGroup, Math.min(sigtermMs, 200))
    }
    return
  }
  if (await wait(sigtermMs)) {
    await cleanupExitedProcessGroup(child, killGroup, Math.min(sigtermMs, 200))
    return
  }
  if (!killChildOrGroup(child, 'SIGKILL', killGroup)) {
    if (isChildReaped(child)) {
      await cleanupExitedProcessGroup(child, killGroup, Math.min(sigtermMs, 200))
    }
    return
  }
  await wait(sigtermMs)
}
