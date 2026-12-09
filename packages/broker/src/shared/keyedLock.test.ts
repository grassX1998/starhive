import { describe, expect, it } from 'vitest'

import { KeyedLock } from './keyedLock.js'

describe('KeyedLock AbortSignal 支持（Batch 5 P1-15）', () => {
  it('已中止的 signal 立即抛 AbortError 且不执行 action', async () => {
    const lock = new KeyedLock()
    const ctrl = new AbortController()
    ctrl.abort()
    let ran = false
    await expect(
      lock.run('k', async () => {
        ran = true
        return 1
      }, { signal: ctrl.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(ran).toBe(false)
  })

  it('等锁期间被中止立即返回，且保持前序持锁者与后续等待者的严格互斥', async () => {
    const lock = new KeyedLock()
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })

    const p1 = lock.run('k', async () => {
      order.push('1-start')
      await firstGate
      order.push('1-end')
      return 'one'
    })

    const ctrl2 = new AbortController()
    const p2 = lock.run(
      'k',
      async () => {
        order.push('2-ran')
        return 'two'
      },
      { signal: ctrl2.signal },
    )

    const p3 = lock.run('k', async () => {
      order.push('3-start')
      return 'three'
    })

    ctrl2.abort()
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' })

    // 1 尚未释放时，3 绝不能提前进入临界区
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(order).toEqual(['1-start'])

    releaseFirst()
    await expect(p1).resolves.toBe('one')
    await expect(p3).resolves.toBe('three')
    expect(order).toEqual(['1-start', '1-end', '3-start'])
  })
})
