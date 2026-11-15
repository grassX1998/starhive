import { useEffect, useRef, type ReactNode } from 'react'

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

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const node = dialogRef.current
    if (node !== null) {
      const first = node.querySelector<HTMLElement>(FOCUSABLE)
      first?.focus()
    }
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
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
  }, [onClose])

  return (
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
  )
}
