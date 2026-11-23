/**
 * 按 key 串行化异步临界区（进程内 Promise 链式互斥锁）。
 *
 * 用于替代散落在 storage / manager 中重复手写的 Map<string, Promise<unknown>> 锁，
 * 自动在队列清空时回收 key，避免内存泄漏。
 */
export class KeyedLock {
  private readonly chains = new Map<string, Promise<unknown>>()

  async run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve()
    const current = previous.then(action, action)
    const settled = current.then(
      () => undefined,
      () => undefined,
    )
    this.chains.set(key, settled)
    try {
      return await current
    } finally {
      if (this.chains.get(key) === settled) this.chains.delete(key)
    }
  }
}
