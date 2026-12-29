import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import { useMobileBackHandler } from './mobileBackStack'

export interface MobileBottomSheetProps {
  open: boolean
  title: string
  size?: 'default' | 'full'
  dataTestId?: string
  onClose: () => void
  children: ReactNode
}

/**
 * 移动端统一底部抽屉（默认 ~82vh，`size="full"` 铺满 ~88vh）：
 * - 自动向 `MobileBackStackProvider` 注册 Android 返回键关闭回调；
 * - 下拉关闭手势仅绑定在顶部手柄/标题区，避免内部滚动内容时误关抽屉。
 */
export function MobileBottomSheet(props: MobileBottomSheetProps): ReactNode {
  const { open, title, size = 'default', dataTestId, onClose, children } = props
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const startYRef = useRef<number | null>(null)

  useMobileBackHandler(open, () => onCloseRef.current())

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('[data-overlay-layer="true"]') !== null) return
      event.preventDefault()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  if (!open) return null

  const content = (
    <div
      className="m-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={dataTestId}
      onClick={() => onCloseRef.current()}
    >
      <div
        className={`m-sheet${size === 'full' ? ' m-sheet-full' : ''}`}
        onClick={e => e.stopPropagation()}
      >
        <div
          onTouchStart={e => {
            startYRef.current = e.touches[0]?.clientY ?? null
          }}
          onTouchEnd={e => {
            const startY = startYRef.current
            const endY = e.changedTouches[0]?.clientY ?? null
            startYRef.current = null
            if (startY !== null && endY !== null && endY - startY > 72) {
              onCloseRef.current()
            }
          }}
        >
          <div className="m-sheet-handle" aria-hidden="true" />
          <div className="m-sheet-head">
            <strong style={{ flex: 1, fontSize: 15 }}>{title}</strong>
            <button
              type="button"
              className="m-icon-btn"
              aria-label="关闭抽屉"
              onClick={() => onCloseRef.current()}
            >
              ✕
            </button>
          </div>
        </div>
        <div className="m-sheet-body">{children}</div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
