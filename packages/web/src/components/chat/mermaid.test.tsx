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
import { BUILTIN_THEMES } from '../../theme'
import { MarkdownView } from './MarkdownView'
import {
  buildMermaidThemeSpec,
  resetMermaidRendererForTests,
} from './mermaidRenderer'

beforeEach(() => {
  resetMermaidRendererForTests()
  initializeMock.mockReset()
  renderMock.mockReset()
  renderMock.mockImplementation(async (id: string, source: string) => ({
    svg: `<svg id="${id}" data-source="${source.replace(/"/g, '&quot;')}"><g><text>Rendered Diagram</text></g></svg>`,
  }))
})

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
  document.getElementById('starhive-overlay-root')?.remove()
})

describe('Mermaid 图表预览', () => {
  it('MarkdownView 将 mermaid 与 mmd 代码块渲染为 SVG 图表，并保持安全配置', async () => {
    const { container } = render(
      <MarkdownView
        text={['```mermaid', 'flowchart TB', '  A["客户端"] --> B["Broker"]', '```'].join('\n')}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('.cmermaid-canvas svg')).not.toBeNull()
    })

    expect(initializeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        theme: 'base',
      }),
    )
    expect(container.querySelector('.cmermaid .ccode-lang')?.textContent).toBe('mermaid')
    expect(container.querySelector('.cmermaid')?.getAttribute('data-mermaid-mode')).toBe('diagram')
  })

  it('同页重复 Mermaid 块命中缓存且派生独立 SVG ID，互不冲突', async () => {
    const md = [
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      '```mmd',
      'flowchart LR',
      '  A --> B',
      '```',
    ].join('\n')

    const { container } = render(<MarkdownView text={md} />)
    await waitFor(() => {
      expect(container.querySelectorAll('.cmermaid-canvas svg')).toHaveLength(2)
    })

    const svgs = Array.from(container.querySelectorAll('.cmermaid-canvas svg'))
    expect(svgs[0]?.getAttribute('id')).toBeTruthy()
    expect(svgs[1]?.getAttribute('id')).toBeTruthy()
    expect(svgs[0]?.getAttribute('id')).not.toBe(svgs[1]?.getAttribute('id'))
    expect(renderMock).toHaveBeenCalledTimes(1)
  })

  it('支持图表/源码切换、缩放、大图弹层（Portal + Esc 关闭）与一键复制', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const { container } = render(
      <MarkdownView text={'```mermaid\nsequenceDiagram\n  Alice->>Bob: Hi\n```'} />,
    )

    await waitFor(() => {
      expect(container.querySelector('.cmermaid-canvas svg')).not.toBeNull()
    })

    // 放大 / 重置
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.mermaidZoomIn }))
    expect(screen.getByRole('button', { name: CHAT_UI.mermaidZoomReset }).textContent).toBe('125%')
    expect(container.querySelector('.cmermaid-canvas')?.classList.contains('scaled')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.mermaidZoomReset }))
    expect(screen.getByRole('button', { name: CHAT_UI.mermaidZoomReset }).textContent).toBe('100%')

    // 大图查看弹层挂到全局 overlay root，且支持 Esc 关闭
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.mermaidExpand }))
    const dialog = screen.getByRole('dialog', { name: 'Mermaid 图表预览' })
    expect(document.getElementById('starhive-overlay-root')?.contains(dialog)).toBe(true)
    expect(dialog.querySelector('svg')).not.toBeNull()

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Mermaid 图表预览' })).toBeNull()
    })

    // 切换到源码再切回图表
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.mermaidSource }))
    expect(container.querySelector('pre code')?.textContent).toContain('sequenceDiagram')
    expect(container.querySelector('.cmermaid')?.getAttribute('data-mermaid-mode')).toBe('source')

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.mermaidDiagram }))
    expect(container.querySelector('.cmermaid-canvas svg')).not.toBeNull()

    // 一键复制源码
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.codeCopy }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('sequenceDiagram\n  Alice->>Bob: Hi'))
    expect(await screen.findByRole('button', { name: CHAT_UI.codeCopied })).toBeInTheDocument()
  })

  it('语法解析失败时平滑降级展示源码与错误提示，不抛出异常', async () => {
    renderMock.mockRejectedValueOnce(new Error('Parse error on line 2: unexpected token'))

    const { container } = render(
      <MarkdownView text={'```mermaid\nflowchart TB\n  A --> [\n```'} />,
    )

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(CHAT_UI.mermaidRenderFailed)
    })
    expect(screen.getByRole('status')).toHaveTextContent('Parse error on line 2')
    expect(container.querySelector('pre code')?.textContent).toContain('flowchart TB')
    expect(container.querySelector('.cmermaid-canvas svg')).toBeNull()
  })

  it('buildMermaidThemeSpec 为浅色与深色 Starhive 主题生成对应色板', () => {
    const lightTheme = BUILTIN_THEMES.find(item => item.meta.appearance === 'light')!
    const darkTheme = BUILTIN_THEMES.find(item => item.meta.appearance === 'dark')!

    const lightSpec = buildMermaidThemeSpec(lightTheme)
    const darkSpec = buildMermaidThemeSpec(darkTheme)

    expect(lightSpec.darkMode).toBe(false)
    expect(darkSpec.darkMode).toBe(true)
    expect(lightSpec.key).not.toBe(darkSpec.key)
    expect(lightSpec.variables.darkMode).toBe(false)
    expect(darkSpec.variables.darkMode).toBe(true)
    expect(lightSpec.variables.textColor).not.toBe(darkSpec.variables.textColor)
  })
})
