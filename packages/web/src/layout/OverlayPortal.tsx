import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'

export const OVERLAY_ROOT_ID = 'starhive-overlay-root'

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

/** 将所有弹层、右键菜单、Popover 与 Toast 统一传送至顶层 Portal。 */
export function OverlayPortal({ children }: { children: ReactNode }): ReactNode {
  const root = getOverlayRoot()
  if (root === null) return null
  return createPortal(children, root)
}
