import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import {
  computeFloatingPosition,
  type FloatingAnchor,
  type FloatingPlacement,
} from './floatingPosition'
import styles from './FloatingMenu.module.css'
import { OverlayPortal } from './OverlayPortal'

export interface FloatingMenuProps {
  open: boolean
  anchor: FloatingAnchor | null
  anchorEl?: HTMLElement | null
  placement?: FloatingPlacement
  gap?: number
  margin?: number
  estimatedWidth?: number
  estimatedHeight?: number
  width?: number
  role?: 'menu' | 'dialog'
  label: string
  className?: string
  testId?: string
  onClose: () => void
  children: ReactNode
}

/**
 * Portal 化浮出菜单容器：
 * - 脱离局部 overflow / stacking context；
 * - 根据真实 DOM 尺寸自动翻转并钳制到视口内；
 * - 统一处理外部点击（忽略触发锚点自身）、Escape 与上下方向键导航。
 */
export function FloatingMenu(props: FloatingMenuProps): ReactNode {
  const {
    open,
    anchor,
    anchorEl,
    placement = 'bottom-start',
    gap = 4,
    margin = 8,
    estimatedWidth = 224,
    estimatedHeight = 220,
    width,
    role = 'menu',
    label,
    className,
    testId,
    onClose,
    children,
  } = props

  const menuRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const [coords, setCoords] = useState<{ left: number; top: number; maxHeight: number }>(() => {
    if (anchor === null || typeof window === 'undefined') {
      return { left: 8, top: 8, maxHeight: 340 }
    }
    const pos = computeFloatingPosition({
      anchor,
      menuSize: { width: width ?? estimatedWidth, height: estimatedHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      placement,
      gap,
      margin,
    })
    return { left: pos.left, top: pos.top, maxHeight: pos.maxHeight }
  })

  useLayoutEffect(() => {
    if (!open || anchor === null || typeof window === 'undefined') return
    const updatePosition = (): void => {
      const node = menuRef.current
      const rect = node?.getBoundingClientRect()
      const measuredWidth =
        rect !== undefined && rect.width > 0 ? rect.width : (width ?? estimatedWidth)
      const measuredHeight =
        rect !== undefined && rect.height > 0 ? rect.height : estimatedHeight
      const resolvedAnchor = anchorEl?.isConnected
        ? anchorEl.getBoundingClientRect()
        : anchor
      const next = computeFloatingPosition({
        anchor: resolvedAnchor,
        menuSize: { width: measuredWidth, height: measuredHeight },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        placement,
        gap,
        margin,
      })
      setCoords(prev =>
        prev.left === next.left && prev.top === next.top && prev.maxHeight === next.maxHeight
          ? prev
          : { left: next.left, top: next.top, maxHeight: next.maxHeight },
      )
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [anchor, anchorEl, estimatedHeight, estimatedWidth, gap, margin, open, placement, width])

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (menuRef.current?.contains(target) === true) return
      if (anchorEl?.contains(target) === true) return
      onCloseRef.current()
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (role !== 'menu') return
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      const items = [
        ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []),
      ]
      if (items.length === 0) return
      const activeIndex = items.indexOf(document.activeElement as HTMLButtonElement)
      event.preventDefault()
      if (event.key === 'ArrowDown') {
        items[(activeIndex + 1) % items.length]?.focus()
      } else {
        items[(activeIndex - 1 + items.length) % items.length]?.focus()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [anchorEl, open, role])

  if (!open || anchor === null) return null

  return (
    <OverlayPortal>
      <div
        ref={menuRef}
        className={`${styles.floatingMenu}${className === undefined ? '' : ` ${className}`}`}
        style={{
          left: coords.left,
          top: coords.top,
          maxHeight: Math.min(340, coords.maxHeight),
          ...(width === undefined ? {} : { width }),
        }}
        role={role}
        aria-label={label}
        {...(testId !== undefined ? { 'data-testid': testId } : {})}
      >
        {children}
      </div>
    </OverlayPortal>
  )
}
