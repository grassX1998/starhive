import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export const OVERLAY_ROOT_ID = 'starhive-overlay-root'

const PreviewOverlayScopeContext = createContext<HTMLElement | null>(null)

/** 为 Bot 右侧主视窗等局部区域提供预览遮罩 Portal 宿主容器；默认为 `null`（回退全局浮层根）。 */
export function PreviewOverlayScopeProvider({
  container,
  children,
}: {
  container: HTMLElement | null
  children: ReactNode
}): ReactNode {
  return (
    <PreviewOverlayScopeContext.Provider value={container}>
      {children}
    </PreviewOverlayScopeContext.Provider>
  )
}

/** 读取当前上下文的局部预览遮罩容器；非 Bot 工作区或右侧未挂载时返回 `null`。 */
export function usePreviewOverlayContainer(): HTMLElement | null {
  return useContext(PreviewOverlayScopeContext)
}

/** 判断指定弹层根节点是否处于当前文档最顶层（兼容局部预览叠层与全局模态窗）。 */
export function isTopOverlayLayer(layerEl: HTMLElement | null): boolean {
  if (layerEl === null || typeof document === 'undefined') return true
  const layers = document.querySelectorAll('[data-overlay-layer="true"], [aria-modal="true"]')
  const top = layers[layers.length - 1]
  return top === undefined || top === layerEl || layerEl.contains(top)
}

/** 获取并惰性挂载全局浮层容器节点（直接挂在 `document.body` 下，脱离任何 overflow/stacking 上下文）。 */
export function getOverlayRoot(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const existing = document.getElementById(OVERLAY_ROOT_ID)
  if (existing !== null) return existing
  const root = document.createElement('div')
  root.id = OVERLAY_ROOT_ID
  root.dataset.starhiveOverlayRoot = 'true'
  document.body.appendChild(root)
  return root
}

/** 将弹层、右键菜单、Popover 与 Toast 传送至顶层 Portal，或按需收口至指定的局部容器。 */
export function OverlayPortal({
  container,
  children,
}: {
  container?: HTMLElement | null
  children: ReactNode
}): ReactNode {
  const target = container ?? getOverlayRoot()
  if (target === null) return null
  return createPortal(children, target)
}
