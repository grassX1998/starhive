import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ScrollPane } from './ScrollPane'

describe('ScrollPane 弹性滚动契约', () => {
  it('focusable=true 时允许键盘聚焦翻页并处理贴底与回到底部按钮', () => {
    const { rerender } = render(
      <ScrollPane
        focusable
        ariaLabel="日志内容"
        stickyBottom={{
          key: 'doc-1',
          initialPinned: false,
          signature: '1',
          jumpLabel: '回到底部',
        }}
      >
        <div>第一段</div>
      </ScrollPane>,
    )

    const scroller = screen.getByLabelText('日志内容')
    expect(scroller).toHaveAttribute('tabindex', '0')
    expect(screen.queryByRole('button', { name: '回到底部' })).not.toBeInTheDocument()

    // 模拟产生溢出且当前停在顶部
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1200 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 })
    scroller.scrollTop = 100
    fireEvent.scroll(scroller)

    const jumpBtn = screen.getByRole('button', { name: '回到底部' })
    expect(jumpBtn).toBeInTheDocument()

    fireEvent.click(jumpBtn)
    expect(scroller.scrollTop).toBe(1200)
    expect(screen.queryByRole('button', { name: '回到底部' })).not.toBeInTheDocument()

    // 已重新贴底后新内容到来继续自动滚到底部
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1500 })
    rerender(
      <ScrollPane
        focusable
        ariaLabel="日志内容"
        stickyBottom={{
          key: 'doc-1',
          initialPinned: false,
          signature: '2',
          jumpLabel: '回到底部',
        }}
      >
        <div>第二段</div>
      </ScrollPane>,
    )
    expect(scroller.scrollTop).toBe(1500)
  })
})
