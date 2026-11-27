import { useEffect, useRef, type ReactNode } from 'react'

import { OverlayPortal } from '../layout'

interface ModalProps {
  label: string
  className?: string
  onClose: () => void
  children: ReactNode
}

const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

/** 浮层统一行为：焦点进入、Tab 陷阱、Esc 关闭、关闭后焦点归还。 */
export function Modal({ label, className, onClose, children }: ModalProps): ReactNode {
  const dialogRef = useRef<HTMLDivElement>(null)
  // 父组件每次渲染都会传入新的内联 onClose；键盘处理通过 ref 取最新引用，
  // 焦点只在挂载/卸载时处理一次，避免重渲染把用户输入打断。
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const node = dialogRef.current
    if (node !== null) {
      // 弹窗可用 data-autofocus 指定初始焦点（如路径输入框），否则落到第一个可聚焦元素。
      const first =
        node.querySelector<HTMLElement>('[data-autofocus]') ??
        node.querySelector<HTMLElement>(FOCUSABLE)
      first?.focus()
    }
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab' || node === null) return
      const items = [...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        element => element.offsetParent !== null || element === document.activeElement,
      )
      if (items.length === 0) return
      const first = items[0]
      const last = items[items.length - 1]
      if (first === undefined || last === undefined) return
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    node?.addEventListener('keydown', handleKey)
    return () => {
      node?.removeEventListener('keydown', handleKey)
      previous?.focus()
    }
  }, [])

  return (
    <OverlayPortal>
      <div
        className="scrim"
        onMouseDown={event => {
          if (event.target === event.currentTarget) onClose()
        }}
      >
        <div
          ref={dialogRef}
          className={`dlg${className === undefined ? '' : ` ${className}`}`}
          role="dialog"
          aria-modal="true"
          aria-label={label}
        >
          {children}
        </div>
      </div>
    </OverlayPortal>
  )
}
