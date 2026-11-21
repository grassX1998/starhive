import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Modal } from './Modal'

describe('Modal 焦点生命周期', () => {
  it('父组件换新的 onClose 引用重渲染时，不重新聚焦、不打断输入', () => {
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    const body = (
      <>
        <button type="button">关闭</button>
        <input aria-label="文件夹路径" defaultValue="" />
      </>
    )
    const { rerender } = render(
      <Modal label="测试" onClose={firstClose}>
        {body}
      </Modal>,
    )
    const input = screen.getByLabelText('文件夹路径')
    input.focus()
    fireEvent.change(input, { target: { value: 'hello' } })
    expect(document.activeElement).toBe(input)

    // App 每次重渲染都会传入新的内联 onClose，焦点必须保持不动。
    rerender(
      <Modal label="测试" onClose={() => secondClose()}>
        {body}
      </Modal>,
    )

    expect(document.activeElement).toBe(input)
    expect(input).toHaveValue('hello')
  })

  it('Esc 使用最新的 onClose，而不是挂载时的那一个', () => {
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    const { rerender } = render(
      <Modal label="测试" onClose={firstClose}>
        <input aria-label="名称" />
      </Modal>,
    )
    const input = screen.getByLabelText('名称')

    rerender(
      <Modal label="测试" onClose={() => secondClose()}>
        <input aria-label="名称" />
      </Modal>,
    )
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(firstClose).not.toHaveBeenCalled()
  })

  it('打开时优先聚焦 data-autofocus 元素', () => {
    render(
      <Modal label="测试" onClose={vi.fn()}>
        <button type="button">关闭</button>
        <input aria-label="路径" data-autofocus />
      </Modal>,
    )
    expect(document.activeElement).toBe(screen.getByLabelText('路径'))
  })
})
