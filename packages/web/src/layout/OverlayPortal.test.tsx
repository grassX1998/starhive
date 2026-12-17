import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { ContextRing } from '../components/chat/ContextRing'
import { UserMessage } from '../components/chat/UserMessage'
import { CHAT_UI } from '../copy'
import { FloatingMenu } from './FloatingMenu'
import {
  OVERLAY_ROOT_ID,
  OverlayPortal,
  PreviewOverlayScopeProvider,
  isTopOverlayLayer,
  usePreviewOverlayContainer,
} from './OverlayPortal'

describe('OverlayPortal 与 FloatingMenu', () => {
  it('OverlayPortal 将子节点挂载到 document.body 顶层容器而非局部容器中', () => {
    const { container } = render(
      <div data-testid="local-wrap">
        <OverlayPortal>
          <div data-testid="portal-child">顶层浮层</div>
        </OverlayPortal>
      </div>,
    )

    const localWrap = screen.getByTestId('local-wrap')
    const portalChild = screen.getByTestId('portal-child')
    const root = document.getElementById(OVERLAY_ROOT_ID)

    expect(localWrap).not.toContainElement(portalChild)
    expect(container).not.toContainElement(portalChild)
    expect(root).not.toBeNull()
    expect(root).toContainElement(portalChild)
  })

  it('FloatingMenu 支持 Escape 与外部点击关闭、方向键移动焦点，且点击锚点不误关', async () => {
    const onAction = vi.fn()

    function Harness() {
      const [anchorEl, setAnchorEl] = useState<HTMLButtonElement | null>(null)
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button
            type="button"
            ref={setAnchorEl}
            onClick={() => setOpen(v => !v)}
          >
            打开菜单
          </button>
          <FloatingMenu
            open={open}
            anchor={{ left: 10, top: 10, right: 90, bottom: 34 }}
            anchorEl={anchorEl}
            label="快捷菜单"
            onClose={() => setOpen(false)}
          >
            <button type="button" role="menuitem" onClick={onAction}>
              第一项
            </button>
            <button type="button" role="menuitem" onClick={onAction}>
              第二项
            </button>
          </FloatingMenu>
          <div data-testid="outside">外部区域</div>
        </div>
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开菜单' })
    fireEvent.click(trigger)

    const menu = await screen.findByRole('menu', { name: '快捷菜单' })
    expect(document.getElementById(OVERLAY_ROOT_ID)).toContainElement(menu)

    // 上下方向键立即切换菜单项焦点（无 setTimeout 延迟窗口）
    const first = screen.getByRole('menuitem', { name: '第一项' })
    const second = screen.getByRole('menuitem', { name: '第二项' })
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)
    fireEvent.keyDown(document, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(first)

    // 按 Escape 关闭
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: '快捷菜单' })).not.toBeInTheDocument()

    // 重新打开后点击外部关闭
    fireEvent.click(trigger)
    await screen.findByRole('menu', { name: '快捷菜单' })
    fireEvent.mouseDown(screen.getByTestId('outside'))
    expect(screen.queryByRole('menu', { name: '快捷菜单' })).not.toBeInTheDocument()
  })

  it('ContextRing 对话详情与 UserMessage 操作菜单均挂载到顶层 Portal 容器', async () => {
    const { container } = render(
      <div>
        <ContextRing usage={{ context: { usedTokens: 60000, limitTokens: 100000 } }} />
        <UserMessage
          v3
          item={{ kind: 'user', id: 'u1', text: '测试消息', at: '2026-11-24T00:00:00Z' }}
        />
      </div>,
    )

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.contextTitle }))
    const ctxDialog = await screen.findByRole('dialog', { name: CHAT_UI.contextTitle })
    const root = document.getElementById(OVERLAY_ROOT_ID)
    expect(root).toContainElement(ctxDialog)
    expect(container).not.toContainElement(ctxDialog)

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.msgActions }))
    const msgMenu = await screen.findByRole('menu', { name: CHAT_UI.msgActions })
    expect(root).toContainElement(msgMenu)
    expect(container).not.toContainElement(msgMenu)
  })

  it('PreviewOverlayScopeProvider 将局部预览传送至右侧宿主容器，为 null 时回退全局浮层根并支持顶层叠层判定', () => {
    function ScopedOverlay({ testId }: { testId: string }) {
      const target = usePreviewOverlayContainer()
      return (
        <OverlayPortal container={target}>
          <div data-testid={testId} data-overlay-layer="true" data-scoped={target !== null ? 'true' : 'false'}>
            {testId}
          </div>
        </OverlayPortal>
      )
    }

    function Harness({ mounted }: { mounted: boolean }) {
      const [host, setHost] = useState<HTMLDivElement | null>(null)
      return (
        <PreviewOverlayScopeProvider container={host}>
          {mounted ? <div ref={setHost} data-testid="right-host" /> : null}
          <ScopedOverlay testId="layer-1" />
          <ScopedOverlay testId="layer-2" />
        </PreviewOverlayScopeProvider>
      )
    }

    const { rerender } = render(<Harness mounted />)
    const rightHost = screen.getByTestId('right-host')
    const layer1 = screen.getByTestId('layer-1')
    const layer2 = screen.getByTestId('layer-2')
    expect(rightHost).toContainElement(layer1)
    expect(rightHost).toContainElement(layer2)
    expect(layer1).toHaveAttribute('data-scoped', 'true')
    expect(isTopOverlayLayer(layer1)).toBe(false)
    expect(isTopOverlayLayer(layer2)).toBe(true)

    rerender(<Harness mounted={false} />)
    const globalRoot = document.getElementById(OVERLAY_ROOT_ID)
    expect(globalRoot).toContainElement(screen.getByTestId('layer-1'))
    expect(screen.getByTestId('layer-1')).toHaveAttribute('data-scoped', 'false')
  })
})
