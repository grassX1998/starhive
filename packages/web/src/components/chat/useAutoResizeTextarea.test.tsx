import { act, render } from '@testing-library/react'
import { useRef, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useAutoResizeTextarea } from './useAutoResizeTextarea'

function Harness(props: { value: string; minHeight?: number; maxHeight?: number }): ReactNode {
  const ref = useRef<HTMLTextAreaElement>(null)
  useAutoResizeTextarea(ref, props.value, {
    ...(props.minHeight === undefined ? {} : { minHeight: props.minHeight }),
    ...(props.maxHeight === undefined ? {} : { maxHeight: props.maxHeight }),
  })
  return <textarea ref={ref} value={props.value} readOnly />
}

describe('useAutoResizeTextarea', () => {
  const originalResizeObserver = globalThis.ResizeObserver

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver
  })

  it('在内容未超过上限时隐藏横纵滚动条并按 minHeight 兜底', () => {
    const { container, rerender } = render(<Harness value="" minHeight={22} maxHeight={132} />)
    const textarea = container.querySelector('textarea')!

    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 18 })
    rerender(<Harness value="a" minHeight={22} maxHeight={132} />)
    expect(textarea.style.height).toBe('22px')
    expect(textarea.style.overflowX).toBe('hidden')
    expect(textarea.style.overflowY).toBe('hidden')

    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 64 })
    rerender(<Harness value={'line1\nline2\nline3'} minHeight={22} maxHeight={132} />)
    expect(textarea.style.height).toBe('64px')
    expect(textarea.style.overflowX).toBe('hidden')
    expect(textarea.style.overflowY).toBe('hidden')
  })

  it('在内容超过 maxHeight 时锁定高度并仅开启纵向滚动条', () => {
    const { container, rerender } = render(<Harness value="" minHeight={22} maxHeight={132} />)
    const textarea = container.querySelector('textarea')!

    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 240 })
    rerender(<Harness value={'x\n'.repeat(12)} minHeight={22} maxHeight={132} />)
    expect(textarea.style.height).toBe('132px')
    expect(textarea.style.overflowX).toBe('hidden')
    expect(textarea.style.overflowY).toBe('auto')
  })

  it('宽度变化时通过 ResizeObserver 自动重新计算折行高度，高度变化不重复触发', () => {
    let observerCallback: ResizeObserverCallback | null = null
    const disconnect = vi.fn()
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        disconnect()
      }
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver

    const { container, rerender, unmount } = render(<Harness value="" minHeight={22} maxHeight={132} />)
    const textarea = container.querySelector('textarea')!
    let clientWidth = 420
    let scrollHeight = 22
    Object.defineProperty(textarea, 'clientWidth', { configurable: true, get: () => clientWidth })
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => scrollHeight })

    // 重新挂载 effect 使初始宽度为 420
    rerender(<Harness value="a" minHeight={22} maxHeight={132} />)
    expect(textarea.style.height).toBe('22px')

    // 仅高度变化（宽度不变）不应重算
    scrollHeight = 40
    act(() => {
      observerCallback?.([], {} as ResizeObserver)
    })
    expect(textarea.style.height).toBe('22px')

    // 宽度收窄后触发重算并保持不出现滚动条
    clientWidth = 300
    act(() => {
      observerCallback?.([], {} as ResizeObserver)
    })
    expect(textarea.style.height).toBe('40px')
    expect(textarea.style.overflowX).toBe('hidden')
    expect(textarea.style.overflowY).toBe('hidden')

    unmount()
    expect(disconnect).toHaveBeenCalled()
  })
})
