/**
 * 轻量级 rAF + 兜底定时器合帧调度器：
 * - 前台优先通过 `requestAnimationFrame` 将同一帧内的高频增量合并为一次提交；
 * - 同步挂接 `fallbackMs`（默认 32ms）定时器兜底，避免后台页签或无 rAF 环境饥饿；
 * - 支持在关键边界事件（如 `turn_end` / `entry_appended` / `context_cleared`）同步 `flush()` 保证零丢字。
 */
export interface RafScheduler {
  schedule: () => void
  flush: () => void
  cancel: () => void
  isPending: () => boolean
}

export const DEFAULT_RAF_FALLBACK_MS = 32

export function createRafScheduler(
  onFlush: () => void,
  fallbackMs = DEFAULT_RAF_FALLBACK_MS,
): RafScheduler {
  let pending = false
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null

  const clearHandles = (): void => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = null
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
  }

  const runFlush = (): void => {
    if (!pending) return
    pending = false
    clearHandles()
    onFlush()
  }

  return {
    schedule(): void {
      if (pending) return
      pending = true
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(runFlush)
      }
      timerId = setTimeout(runFlush, fallbackMs)
    },
    flush(): void {
      runFlush()
    },
    cancel(): void {
      pending = false
      clearHandles()
    },
    isPending(): boolean {
      return pending
    },
  }
}

export interface StreamDeltaBatch {
  readonly text: string
  readonly reasoning: string
  readonly clearRetry: boolean
}

export interface StreamDeltaBatcher {
  appendText: (delta: string) => void
  appendReasoning: (delta: string) => void
  flush: () => void
  clear: () => void
}

/**
 * Host Agent 流式 `text_delta` / `reasoning_delta` 专用合帧缓冲器：
 * 将同一帧内的逐 token 增量聚合为一次批量提交，并在 `turn_end` / `entry_appended` 等边界同步刷出。
 */
export function createStreamDeltaBatcher(
  onCommit: (batch: StreamDeltaBatch) => void,
  fallbackMs = DEFAULT_RAF_FALLBACK_MS,
): StreamDeltaBatcher {
  let text = ''
  let reasoning = ''
  let clearRetry = false

  const commit = (): void => {
    if (text === '' && reasoning === '' && !clearRetry) return
    const batch: StreamDeltaBatch = { text, reasoning, clearRetry }
    text = ''
    reasoning = ''
    clearRetry = false
    onCommit(batch)
  }

  const scheduler = createRafScheduler(commit, fallbackMs)

  return {
    appendText(delta: string): void {
      text += delta
      clearRetry = true
      scheduler.schedule()
    },
    appendReasoning(delta: string): void {
      reasoning += delta
      clearRetry = true
      scheduler.schedule()
    },
    flush(): void {
      scheduler.cancel()
      commit()
    },
    clear(): void {
      scheduler.cancel()
      text = ''
      reasoning = ''
      clearRetry = false
    },
  }
}
