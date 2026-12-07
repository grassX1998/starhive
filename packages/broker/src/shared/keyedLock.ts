function createLockAbortError(): Error {
  const error = new Error('lock wait aborted')
  error.name = 'AbortError'
  return error
}

/**
 * 按 key 串行化异步临界区（进程内 Promise 链式互斥锁）。
 *
 * 支持在等锁阶段响应 `AbortSignal` 提前取消而不破坏互斥语义，自动在队列清空时回收 key。
 */
export class KeyedLock {
  private readonly chains = new Map<string, Promise<unknown>>()

  async run<T>(
    key: string,
    action: () => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T> {
    const signal = options?.signal
    if (signal?.aborted) throw createLockAbortError()

    const previous = this.chains.get(key) ?? Promise.resolve()
    let releaseGate!: () => void
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve
    })
    const nextTail = previous.then(
      () => gate,
      () => gate,
    )
    this.chains.set(key, nextTail)
    void nextTail.finally(() => {
      if (this.chains.get(key) === nextTail) this.chains.delete(key)
    })

    try {
      if (signal !== undefined) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(createLockAbortError())
            return
          }
          const onAbort = (): void => {
            reject(createLockAbortError())
          }
          signal.addEventListener('abort', onAbort, { once: true })
          void previous.then(
            () => {
              signal.removeEventListener('abort', onAbort)
              resolve()
            },
            () => {
              signal.removeEventListener('abort', onAbort)
              resolve()
            },
          )
        })
      } else {
        await previous
      }
      if (signal?.aborted) throw createLockAbortError()
      return await action()
    } finally {
      releaseGate()
    }
  }
}
