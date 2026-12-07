export interface StreamAbortGuard {
  readonly signal: AbortSignal
  readonly isTimedOut: () => boolean
  readonly race: <T>(promise: Promise<T>) => Promise<T>
  readonly dispose: () => void
}

function createAbortError(message = 'This operation was aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function createTimeoutError(timeoutMs: number): Error {
  const err = new Error(`LLM 请求超时（超过 ${Math.max(1, Math.round(timeoutMs / 1000))}s 未完成响应）`)
  err.name = 'TimeoutError'
  return err
}

function abortReasonOf(signal: AbortSignal, timedOut: boolean, timeoutMs: number): Error {
  if (signal.reason instanceof Error) return signal.reason
  if (timedOut) return createTimeoutError(timeoutMs)
  return createAbortError(typeof signal.reason === 'string' ? signal.reason : undefined)
}

/**
 * 显式受控的 Abort + Timeout 合并守卫：
 * - 不使用 `AbortSignal.any` / `AbortSignal.timeout`，规避 Node.js 22 中组合信号偶发失联、
 *   超时与手动中止均不生效直至上游断链的已知问题；
 * - 提供 `race()` 将 `fetch` 与流式读取和本地 `AbortController` 直接竞争，确保用户点击中止或超时后毫秒级退出。
 */
export function createStreamAbortGuard(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): StreamAbortGuard {
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let rejectAbort: ((reason: Error) => void) | null = null

  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject
  })
  // 预挂 catch 防止中止早于 race() 绑定时触发 unhandledRejection
  abortPromise.catch(() => undefined)

  const triggerAbort = (reason: Error): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (!controller.signal.aborted) {
      controller.abort(reason)
    }
    rejectAbort?.(reason)
    rejectAbort = null
  }

  const onParentAbort = (): void => {
    const reason =
      parentSignal?.reason instanceof Error
        ? parentSignal.reason
        : createAbortError(typeof parentSignal?.reason === 'string' ? parentSignal.reason : undefined)
    triggerAbort(reason)
  }

  if (parentSignal !== undefined) {
    if (parentSignal.aborted) {
      onParentAbort()
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  if (!controller.signal.aborted && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true
      triggerAbort(createTimeoutError(timeoutMs))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  const race = <T>(promise: Promise<T>): Promise<T> => {
    if (controller.signal.aborted) {
      promise.catch(() => undefined)
      return Promise.reject(abortReasonOf(controller.signal, timedOut, timeoutMs))
    }
    return Promise.race([promise, abortPromise])
  }

  const dispose = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    parentSignal?.removeEventListener('abort', onParentAbort)
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    race,
    dispose,
  }
}

/**
 * 可即时中止的 SSE 行帧迭代器：
 * - 在 `guard.signal` 触发时主动取消底层 reader 并通过 `guard.race` 立即打断挂起的 `reader.read()`；
 * - 避免 `finally` 中 `reader.cancel()` 在已中止或半关闭连接上反向阻塞退出。
 */
export async function* iterateSseLines(
  body: ReadableStream<Uint8Array>,
  guard?: Pick<StreamAbortGuard, 'signal' | 'race'>,
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let currentEvent: string | undefined
  let dataLines: string[] = []
  let completed = false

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
    while (true) {
      const readResult =
        guard !== undefined ? await guard.race(reader.read()) : await reader.read()
      if (readResult.done) {
        completed = true
        break
      }
      buffer += decoder.decode(readResult.value, { stream: true })
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        const item = processLine(line)
        if (item !== null) yield item
        newlineIdx = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode()
    if (buffer.length > 0) {
      for (const line of buffer.split('\n')) {
        const item = processLine(line)
        if (item !== null) yield item
      }
    }
    const tail = flush()
    if (tail !== null) yield tail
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
