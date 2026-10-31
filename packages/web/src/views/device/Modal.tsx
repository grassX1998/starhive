/**
 * Accessible modal for Device dialogs (enroll / approval / workspace / create).
 *
 * Native `<dialog>` is not used because the shell runs inside a keyed panel and
 * assertions need deterministic focus trapping. This component owns: focus on
 * open, Tab cycling, Esc close, backdrop close, and focus restoration to the
 * stable logical entry that opened it (oracle NOTE).
 *
 * @module @starhive/web/views/device/Modal
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { Icon } from '@starhive/web-icons'

export interface ModalProps {
  readonly title: string
  readonly children: ReactNode
  readonly onClose: () => void
  readonly footer?: ReactNode
  readonly wide?: boolean
  readonly testId?: string
  /** Optional selector for the entry focus target (e.g. a safe cancel button). */
  readonly initialFocus?: string
}

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'

export function Modal({ title, children, onClose, footer, wide, testId, initialFocus }: ModalProps) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  const restoreRef = useRef<Element | null>(null)
  // Keep the latest callback without re-running the focus trap on every render
  // (a re-render must not steal focus back from a just-focused invalid field).
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    restoreRef.current = document.activeElement
    const panel = panelRef.current
    const preferred =
      initialFocus === undefined ? null : panel?.querySelector<HTMLElement>(initialFocus) ?? null
    const first = preferred ?? panel?.querySelector<HTMLElement>(FOCUSABLE) ?? panel
    first?.focus()

    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const host = panelRef.current
      if (host === null) return
      const items = [...host.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (item) => item.offsetParent !== null || item === document.activeElement,
      )
      if (items.length === 0) return
      const firstItem = items[0] as HTMLElement
      const lastItem = items[items.length - 1] as HTMLElement
      if (event.shiftKey && document.activeElement === firstItem) {
        event.preventDefault()
        lastItem.focus()
      } else if (!event.shiftKey && document.activeElement === lastItem) {
        event.preventDefault()
        firstItem.focus()
      }
    }

    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      const previous = restoreRef.current
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
    // Mount-only: `initialFocus` identifies the entry target for this dialog.
  }, [])

  return (
    <div
      className="sh-modal-backdrop"
      data-device-modal={testId ?? title}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        className={`sh-modal${wide === true ? ' sh-modal--wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sh-device-modal-title"
        tabIndex={-1}
      >
        <div className="sh-device-modal-head">
          <h2 id="sh-device-modal-title">{title}</h2>
          <button
            type="button"
            className="sh-icon-button"
            aria-label="关闭对话框"
            data-device-modal-close
            onClick={onClose}
          >
            <Icon id="close" size={16} />
          </button>
        </div>
        <div className="sh-device-modal-body">{children}</div>
        {footer === undefined ? null : <div className="sh-modal-actions">{footer}</div>}
      </div>
    </div>
  )
}
