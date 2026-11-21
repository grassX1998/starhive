/**
 * 极简单消费者异步队列：adapter 事件与异步迭代器之间解耦。
 * `push` 同步入队；`close` 后迭代结束。
 */
export class AsyncQueue<T> {
  private readonly items: T[] = []
  private waiter: ((result: IteratorResult<T>) => void) | null = null
  private closed = false

  push(item: T): void {
    if (this.closed) return
    const waiter = this.waiter
    if (waiter !== null) {
      this.waiter = null
      waiter({ value: item, done: false })
      return
    }
    this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const waiter = this.waiter
    if (waiter !== null) {
      this.waiter = null
      waiter({ value: undefined, done: true })
    }
  }

  isClosed(): boolean {
    return this.closed
  }

  iterator(): AsyncIterableIterator<T> {
    return {
      next: () => this.next(),
      return: () => {
        this.close()
        return Promise.resolve({ value: undefined, done: true })
      },
      [Symbol.asyncIterator]() {
        return this
      },
    }
  }

  private next(): Promise<IteratorResult<T>> {
    const item = this.items.shift()
    if (item !== undefined) return Promise.resolve({ value: item, done: false })
    if (this.closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise<IteratorResult<T>>(resolve => {
      this.waiter = resolve
    })
  }
}
