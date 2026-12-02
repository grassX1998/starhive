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

/**
 * 终止子进程（若子进程在 POSIX 下以 `detached: true` 启动为独立进程组长，则优先终止整个进程组，
 * 确保引擎启动的后台命令/子进程树在会话关闭或归档时彻底回收，避免孤儿进程残留）。
 */
export function killChildOrGroup(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  signal: NodeJS.Signals,
  killGroup = process.platform !== 'win32',
): boolean {
  if (
    killGroup &&
    process.platform !== 'win32' &&
    typeof child.pid === 'number' &&
    child.pid > 0 &&
    child.pid !== process.pid
  ) {
    try {
      process.kill(-child.pid, signal)
      return true
    } catch {
      // 非进程组长或已退出时回退为单进程信号。
    }
  }
  try {
    return child.kill(signal)
  } catch {
    return false
  }
}

/**
 * 优雅终止子进程：关闭 stdin（可选）→ 等待 graceMs → SIGTERM（含进程组）→ 等待 sigtermMs → SIGKILL（含进程组）。
 * 所有 Chat Adapter（claude / codex / agy / opencode）共用此关闭序列。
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
    if (await wait(graceMs)) return
  }
  if (!killChildOrGroup(child, 'SIGTERM', killGroup)) return
  if (await wait(sigtermMs)) return
  if (!killChildOrGroup(child, 'SIGKILL', killGroup)) return
  await wait(sigtermMs)
}
