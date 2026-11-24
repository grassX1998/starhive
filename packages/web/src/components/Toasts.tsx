import { useEffect, type ReactNode } from 'react'

import { OverlayPortal } from '../layout'
import type { Toast } from '../state/appState'

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }): ReactNode {
  useEffect(() => {
    const timer = setTimeout(onDismiss, 5200)
    return () => clearTimeout(timer)
    // 只按 toast id 计时；父组件重渲染不应续命。
  }, [toast.id])

  return (
    <div className="toast" role="status">
      <span aria-hidden="true">✓</span>
      <span className="grow">{toast.message}</span>
      {toast.actionLabel === undefined || toast.action === undefined ? null : (
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            toast.action?.()
            onDismiss()
          }}
        >
          {toast.actionLabel}
        </button>
      )}
    </div>
  )
}

export function ToastList({
  toasts,
  onDismiss,
}: {
  toasts: Toast[]
  onDismiss: (id: number) => void
}): ReactNode {
  return (
    <OverlayPortal>
      <div className="toasts" aria-live="polite">
        {toasts.map(toast => (
          <ToastItem key={toast.id} toast={toast} onDismiss={() => onDismiss(toast.id)} />
        ))}
      </div>
    </OverlayPortal>
  )
}
