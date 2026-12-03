import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const initializeMock = vi.fn()
const renderMock = vi.fn()

vi.mock('mermaid', () => ({
  default: {
    initialize: initializeMock,
    render: renderMock,
  },
}))

import { CHAT_UI } from '../../copy'
import { MermaidBlock } from './MermaidBlock'
import { resetMermaidRendererForTests } from './mermaidRenderer'

beforeEach(() => {
  resetMermaidRendererForTests()
  initializeMock.mockReset()
  renderMock.mockReset()
})

afterEach(() => {
  document.getElementById('starhive-overlay-root')?.remove()
})

describe('MermaidBlock 独立模式与 Lightbox 交互回归测试', () => {
  it('实例 SVG ID 使用独立 starhive-mmd-inst- 前缀，standalone 模式报错时清空旧 SVG', async () => {
    renderMock
      .mockResolvedValueOnce({ svg: '<svg id="starhive-mmd-tmp-1"><text>First</text></svg>' })
      .mockRejectedValueOnce(new Error('Syntax error in text'))

    const { container, rerender } = render(
      <MermaidBlock code={'flowchart LR\n  A --> B'} standalone />,
    )

    await waitFor(() => {
      expect(container.querySelector('.cmermaid-canvas svg')).not.toBeNull()
    })
    expect(container.querySelector('.cmermaid-canvas svg')?.getAttribute('id')).toMatch(
      /^starhive-mmd-inst-/,
    )

    rerender(<MermaidBlock code={'flowchart LR\n  A --> ['} standalone />)

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Syntax error in text')
    })
    expect(container.querySelector('.cmermaid-canvas svg')).toBeNull()
    expect(container.querySelector('pre code')?.textContent).toContain('A --> [')
  })

  it('Lightbox 通过非被动 wheel 监听器处理缩放并可阻止默认滚动', async () => {
    renderMock.mockResolvedValueOnce({
      svg: '<svg id="starhive-mmd-tmp-1"><text>Zoomable</text></svg>',
    })

    const addListenerSpy = vi.spyOn(HTMLDivElement.prototype, 'addEventListener')
    try {
      const { container } = render(<MermaidBlock code={'flowchart LR\n  A --> B'} />)
      await waitFor(() => {
        expect(container.querySelector('.cmermaid-canvas svg')).not.toBeNull()
      })

      fireEvent.click(screen.getByRole('button', { name: CHAT_UI.mermaidExpand }))
      const dialog = screen.getByRole('dialog', { name: 'Mermaid 图表预览' })
      const canvas = dialog.querySelector('.cmermaid-modal-canvas') as HTMLDivElement
      expect(canvas).not.toBeNull()

      const wheelRegistration = addListenerSpy.mock.calls.find(
        ([type, , options]) =>
          type === 'wheel' &&
          typeof options === 'object' &&
          options !== null &&
          (options as AddEventListenerOptions).passive === false,
      )
      expect(wheelRegistration).toBeDefined()

      const wheelEvent = new WheelEvent('wheel', { deltaY: -100, cancelable: true })
      canvas.dispatchEvent(wheelEvent)
      expect(wheelEvent.defaultPrevented).toBe(true)
      await waitFor(() => {
        expect(dialog.querySelector('.cmermaid-zoom-pct')?.textContent).toBe('115%')
      })
    } finally {
      addListenerSpy.mockRestore()
    }
  })
})
