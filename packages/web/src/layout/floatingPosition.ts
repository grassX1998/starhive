export type FloatingPlacement = 'bottom-start' | 'bottom-end' | 'top-start' | 'top-end'

export interface FloatingRectAnchor {
  left: number
  top: number
  right: number
  bottom: number
}

export interface FloatingPointAnchor {
  x: number
  y: number
}

export type FloatingAnchor = FloatingRectAnchor | FloatingPointAnchor

export interface ComputeFloatingPositionInput {
  anchor: FloatingAnchor
  menuSize: { width: number; height: number }
  viewport: { width: number; height: number }
  placement?: FloatingPlacement
  gap?: number
  margin?: number
}

export interface FloatingPositionResult {
  left: number
  top: number
  placement: FloatingPlacement
  /** 按选定方向可用空间计算的菜单最大高度（px），防止选项过多溢出视口。 */
  maxHeight: number
}

function normalizeAnchor(anchor: FloatingAnchor): FloatingRectAnchor {
  // DOMRect 同时带有 x/y 与 left/top/right/bottom，需优先按矩形锚点处理。
  if ('bottom' in anchor && 'right' in anchor) {
    return {
      left: anchor.left,
      top: anchor.top,
      right: anchor.right,
      bottom: anchor.bottom,
    }
  }
  return {
    left: anchor.x,
    top: anchor.y,
    right: anchor.x,
    bottom: anchor.y,
  }
}

/**
 * 纯视口边界钳制与自动上下翻转定位：
 * - 当首选方向空间不足且对侧可用空间更大时自动翻转（`bottom-* ↔ top-*`）；
 * - 最后按 `[margin, viewport - size - margin]` 安全钳制，防止被窗口边缘裁切。
 */
export function computeFloatingPosition(
  input: ComputeFloatingPositionInput,
): FloatingPositionResult {
  const { anchor, menuSize, viewport, placement = 'bottom-start', gap = 4, margin = 8 } = input
  const rect = normalizeAnchor(anchor)

  const [vertical, horizontal] = placement.split('-') as ['bottom' | 'top', 'start' | 'end']
  const spaceBelow = viewport.height - margin - (rect.bottom + gap)
  const spaceAbove = rect.top - gap - margin

  let resolvedVertical = vertical
  if (vertical === 'bottom' && spaceBelow < menuSize.height && spaceAbove > spaceBelow) {
    resolvedVertical = 'top'
  } else if (vertical === 'top' && spaceAbove < menuSize.height && spaceBelow > spaceAbove) {
    resolvedVertical = 'bottom'
  }

  const viewportAvailHeight = Math.max(120, viewport.height - margin * 2)
  const dirSpace = resolvedVertical === 'bottom' ? spaceBelow : spaceAbove
  const maxHeight = Math.round(Math.min(viewportAvailHeight, Math.max(120, dirSpace)))
  const effectiveHeight = Math.min(menuSize.height, maxHeight)

  const rawTop =
    resolvedVertical === 'bottom' ? rect.bottom + gap : rect.top - gap - effectiveHeight
  const rawLeft = horizontal === 'end' ? rect.right - menuSize.width : rect.left

  const maxLeft = Math.max(margin, viewport.width - margin - menuSize.width)
  const maxTop = Math.max(margin, viewport.height - margin - effectiveHeight)

  return {
    left: Math.round(Math.max(margin, Math.min(rawLeft, maxLeft))),
    top: Math.round(Math.max(margin, Math.min(rawTop, maxTop))),
    placement: `${resolvedVertical}-${horizontal}`,
    maxHeight,
  }
}
