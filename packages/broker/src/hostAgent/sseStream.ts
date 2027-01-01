export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 120_000
export const DEFAULT_IDLE_TIMEOUT_MS = 120_000
export const DEFAULT_TOTAL_TIMEOUT_MS = 600_000

export type StreamTimeoutKind = 'first_byte_timeout' | 'idle_timeout' | 'total_timeout'

export type StreamAbortSource =
  | StreamTimeoutKind
  | 'user_abort'
  | 'upstream_eof'
  | 'transport_error'

export interface StreamTimeoutOptions {
  /** 兼容显式单值总超时覆写（未分别指定细粒度超时时同时作为首包/空闲上限）。 */
  timeoutMs?: number
  /** 首包超时（建连至收到首个上游数据字节，默认 120s）。 */
  firstByteTimeoutMs?: number
  /** 帧间空闲超时（每次收到非空数据块/SSE 帧/心跳注释均刷新，默认 120s）。 */
  idleTimeoutMs?: number
  /** 整条流硬总超时上限（防止长思考无限挂死，默认 600s）。 */
  totalTimeoutMs?: number
}

export interface ResolvedStreamTimeouts {
  firstByteTimeoutMs: number
  idleTimeoutMs: number
  totalTimeoutMs: number
}

export interface StreamAbortGuard {
  readonly signal: AbortSignal
  readonly timeouts: ResolvedStreamTimeouts
  readonly isTimedOut: () => boolean
  readonly getTimeoutKind: () => StreamTimeoutKind | undefined
  readonly getAbortSource: () => StreamTimeoutKind | 'user_abort' | undefined
  readonly abortReason: () => Error
  /** 收到上游任意非空字节流、SSE 帧或心跳注释时调用：首次切换为空闲超时，后续刷新空闲计时器。 */
  readonly markActivity: () => void
  readonly race: <T>(promise: Promise<T>) => Promise<T>
  readonly dispose: () => void
}

export interface IterateSseLinesHooks {
  onChunkBytes?: (byteLength: number) => void
  onFrame?: () => void
}

export class StreamTimeoutError extends Error {
  readonly timeoutKind: StreamTimeoutKind
  readonly timeoutMs: number

  constructor(timeoutKind: StreamTimeoutKind, timeoutMs: number) {
    const secs = Math.max(1, Math.round(timeoutMs / 1000))
    const message =
      timeoutKind === 'first_byte_timeout'
        ? `LLM 首包响应超时（超过 ${secs}s 未收到上游数据）`
        : timeoutKind === 'idle_timeout'
          ? `LLM 流式响应空闲超时（超过 ${secs}s 未收到新数据）`
          : `LLM 流式响应总耗时超时（超过 ${secs}s 仍未完成）`
    super(message)
    this.name = 'TimeoutError'
    this.timeoutKind = timeoutKind
    this.timeoutMs = timeoutMs
  }
}

export function isStreamTimeoutError(error: unknown): error is StreamTimeoutError {
  return error instanceof StreamTimeoutError
}

function positiveFinite(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function resolveStreamTimeouts(
  input?: number | StreamTimeoutOptions,
): ResolvedStreamTimeouts {
  if (typeof input === 'number') {
    const t = positiveFinite(input)
    if (t !== undefined) {
      return { firstByteTimeoutMs: t, idleTimeoutMs: t, totalTimeoutMs: t }
    }
    return {
      firstByteTimeoutMs: DEFAULT_FIRST_BYTE_TIMEOUT_MS,
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      totalTimeoutMs: DEFAULT_TOTAL_TIMEOUT_MS,
    }
  }
  const explicitTotal = positiveFinite(input?.totalTimeoutMs) ?? positiveFinite(input?.timeoutMs)
  const totalTimeoutMs = explicitTotal ?? DEFAULT_TOTAL_TIMEOUT_MS
  const firstByteTimeoutMs =
    positiveFinite(input?.firstByteTimeoutMs) ??
    Math.min(DEFAULT_FIRST_BYTE_TIMEOUT_MS, totalTimeoutMs)
  const idleTimeoutMs =
    positiveFinite(input?.idleTimeoutMs) ?? Math.min(DEFAULT_IDLE_TIMEOUT_MS, totalTimeoutMs)
  return { firstByteTimeoutMs, idleTimeoutMs, totalTimeoutMs }
}

function createAbortError(message = 'This operation was aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function fallbackAbortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  return createAbortError(typeof signal.reason === 'string' ? signal.reason : undefined)
}

/**
 * 显式受控的 Abort + 三段式 Timeout（首包 / 帧间空闲 / 硬总上限）守卫：
 * - 不使用 `AbortSignal.any` / `AbortSignal.timeout`，规避 Node.js 22 组合信号偶发失联问题；
 * - 触发中止时严格先 reject `abortPromise` 再调用 `controller.abort()`，杜绝同步 `reader.cancel()`
 *   把挂起的 `reader.read()` 抢先 resolve 为 `{ done: true }` 并伪装为正常 EOF。
 */
export function createStreamAbortGuard(
  parentSignal: AbortSignal | undefined,
  timeoutOrOptions: number | StreamTimeoutOptions = {},
): StreamAbortGuard {
  const timeouts = resolveStreamTimeouts(timeoutOrOptions)
  const controller = new AbortController()
  let aborted = false
  let disposed = false
  let timeoutKind: StreamTimeoutKind | undefined
  let abortSource: StreamTimeoutKind | 'user_abort' | undefined
  let storedReason: Error | undefined
  let phaseTimer: ReturnType<typeof setTimeout> | null = null
  let totalTimer: ReturnType<typeof setTimeout> | null = null
  let rejectAbort: ((reason: Error) => void) | null = null

  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject
  })
  // 预挂 catch 防止中止早于 race() 绑定时触发 unhandledRejection
  abortPromise.catch(() => undefined)

  const clearTimers = (): void => {
    if (phaseTimer !== null) {
      clearTimeout(phaseTimer)
      phaseTimer = null
    }
    if (totalTimer !== null) {
      clearTimeout(totalTimer)
      totalTimer = null
    }
  }

  const triggerAbort = (reason: Error, source: StreamTimeoutKind | 'user_abort'): void => {
    if (aborted) return
    aborted = true
    storedReason = reason
    abortSource = source
    if (source !== 'user_abort') timeoutKind = source
    clearTimers()
    // 关键顺序：先拒绝 abortPromise，再触发 controller.abort()，确保竞争中的 reader.read() 不会以 done:true 抢赢
    const reject = rejectAbort
    rejectAbort = null
    reject?.(reason)
    if (!controller.signal.aborted) {
      controller.abort(reason)
    }
  }

  const onParentAbort = (): void => {
    const reason =
      parentSignal?.reason instanceof Error
        ? parentSignal.reason
        : createAbortError(typeof parentSignal?.reason === 'string' ? parentSignal.reason : undefined)
    triggerAbort(reason, 'user_abort')
  }

  if (parentSignal !== undefined) {
    if (parentSignal.aborted) {
      onParentAbort()
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  if (!aborted) {
    // 先挂首包定时器，再挂总超时定时器：当两者相等且未收到任何字节时优先归因为 first_byte_timeout
    phaseTimer = setTimeout(() => {
      triggerAbort(
        new StreamTimeoutError('first_byte_timeout', timeouts.firstByteTimeoutMs),
        'first_byte_timeout',
      )
    }, timeouts.firstByteTimeoutMs)
    if (typeof phaseTimer.unref === 'function') phaseTimer.unref()

    totalTimer = setTimeout(() => {
      triggerAbort(
        new StreamTimeoutError('total_timeout', timeouts.totalTimeoutMs),
        'total_timeout',
      )
    }, timeouts.totalTimeoutMs)
    if (typeof totalTimer.unref === 'function') totalTimer.unref()
  }

  const markActivity = (): void => {
    if (aborted || disposed) return
    if (phaseTimer !== null) {
      clearTimeout(phaseTimer)
      phaseTimer = null
    }
    phaseTimer = setTimeout(() => {
      triggerAbort(
        new StreamTimeoutError('idle_timeout', timeouts.idleTimeoutMs),
        'idle_timeout',
      )
    }, timeouts.idleTimeoutMs)
    if (typeof phaseTimer.unref === 'function') phaseTimer.unref()
  }

  const abortReason = (): Error => storedReason ?? fallbackAbortReason(controller.signal)

  const race = <T>(promise: Promise<T>): Promise<T> => {
    if (aborted || controller.signal.aborted) {
      promise.catch(() => undefined)
      return Promise.reject(abortReason())
    }
    return Promise.race([promise, abortPromise])
  }

  const dispose = (): void => {
    disposed = true
    clearTimers()
    parentSignal?.removeEventListener('abort', onParentAbort)
  }

  return {
    signal: controller.signal,
    timeouts,
    isTimedOut: () => timeoutKind !== undefined,
    getTimeoutKind: () => timeoutKind,
    getAbortSource: () => abortSource,
    abortReason,
    markActivity,
    race,
    dispose,
  }
}

/**
 * 可即时中止且带活动续期的 SSE 行帧迭代器：
 * - 在 `guard.signal` 触发时主动取消底层 reader，并在 `readResult.done` 与退出路径显式校验
 *   `guard.signal.aborted`，彻底杜绝中止/超时被伪装成正常 EOF；
 * - 收到任意非空字节流（含 SSE 注释心跳与各类 delta）即调用 `guard.markActivity()` 刷新空闲超时。
 */
export async function* iterateSseLines(
  body: ReadableStream<Uint8Array>,
  guard?: Pick<StreamAbortGuard, 'signal' | 'race'> &
    Partial<Pick<StreamAbortGuard, 'markActivity' | 'abortReason'>>,
  hooks?: IterateSseLinesHooks,
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let currentEvent: string | undefined
  let dataLines: string[] = []
  let completed = false

  const throwIfAborted = (): void => {
    if (guard?.signal.aborted !== true) return
    if (typeof guard.abortReason === 'function') throw guard.abortReason()
    throw fallbackAbortReason(guard.signal)
  }

  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  if (guard !== undefined) {
    if (guard.signal.aborted) {
      onAbort()
    } else {
      guard.signal.addEventListener('abort', onAbort, { once: true })
    }
  }

  const flush = (): { event?: string; data: string } | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined
      return null
    }
    const payload = {
      ...(currentEvent !== undefined ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    }
    currentEvent = undefined
    dataLines = []
    return payload
  }

  const processLine = (rawLine: string): { event?: string; data: string } | null => {
    const line = rawLine.replace(/\r$/, '')
    if (line.length === 0) return flush()
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
    return null
  }

  try {
    throwIfAborted()
    while (true) {
      throwIfAborted()
      const readResult =
        guard !== undefined ? await guard.race(reader.read()) : await reader.read()
      throwIfAborted()
      if (readResult.done) {
        completed = true
        break
      }
      if (readResult.value.byteLength > 0) {
        guard?.markActivity?.()
        hooks?.onChunkBytes?.(readResult.value.byteLength)
      }
      buffer += decoder.decode(readResult.value, { stream: true })
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        const item = processLine(line)
        if (item !== null) {
          hooks?.onFrame?.()
          yield item
          throwIfAborted()
        }
        newlineIdx = buffer.indexOf('\n')
      }
    }
    throwIfAborted()
    buffer += decoder.decode()
    if (buffer.length > 0) {
      for (const line of buffer.split('\n')) {
        const item = processLine(line)
        if (item !== null) {
          hooks?.onFrame?.()
          yield item
          throwIfAborted()
        }
      }
    }
    const tail = flush()
    if (tail !== null) {
      hooks?.onFrame?.()
      yield tail
    }
    throwIfAborted()
  } finally {
    guard?.signal.removeEventListener('abort', onAbort)
    if (!completed) {
      if (guard?.signal.aborted) {
        void reader.cancel().catch(() => undefined)
      } else {
        await Promise.race([
          reader.cancel().catch(() => undefined),
          new Promise<void>(resolve => {
            const t = setTimeout(resolve, 200)
            if (typeof t.unref === 'function') t.unref()
          }),
        ])
      }
    }
    try {
      reader.releaseLock()
    } catch {
      // reader 已在 cancel 中释放锁时忽略
    }
  }
}
