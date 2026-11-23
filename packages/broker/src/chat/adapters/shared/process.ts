import type { ChildProcessWithoutNullStreams } from 'node:child_process'

/** 截断式 stderr 尾部环形缓冲，保留最近 `maxChars` 字符供退出诊断使用。 */
export function appendTail(current: string, chunk: string, maxChars: number): string {
  if (chunk.length === 0) return current
  const combined = current + chunk
  return combined.length <= maxChars ? combined : combined.slice(-maxChars)
}

/**
 * 优雅终止子进程：关闭 stdin → 等待 graceMs → SIGTERM → 等待 sigtermMs → SIGKILL。
 * 所有 stdio 类 Chat Adapter（claude / codex / agy）共用此关闭序列。
 */
export async function terminateChildProcess(
  child: ChildProcessWithoutNullStreams,
  options: {
    waitForExit: (timeoutMs: number) => Promise<boolean>
    graceMs?: number
    sigtermMs?: number
    endStdin?: boolean
  },
): Promise<void> {
  const graceMs = options.graceMs ?? 2_000
  const sigtermMs = options.sigtermMs ?? 1_000
  if (options.endStdin !== false) {
    try {
      child.stdin.end()
    } catch {
      // stdin 已关闭或管道断开时直接进入信号阶段。
    }
    if (await options.waitForExit(graceMs)) return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  if (await options.waitForExit(sigtermMs)) return
  try {
    child.kill('SIGKILL')
  } catch {
    return
  }
  await options.waitForExit(sigtermMs)
}
