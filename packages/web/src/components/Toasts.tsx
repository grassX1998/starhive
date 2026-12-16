import { useEffect, type ReactNode } from 'react'

import { Icon } from '../icons'
import { OverlayPortal } from '../layout'
import type { Toast, ToastTone } from '../state/appState'

export const MAX_VISIBLE_TOASTS = 3

const ERROR_TOAST_RE =
  /失败|没有[^，。；！]*(?:成功|完成)|未能|保存未完成|无法|不可用|错误|异常|被拒绝|无权|没有权限|已过期|不兼容|找不到|超时|已离线|设备离线|当前离线|参数有误|过大|过于频繁|需要更新|未找到/
const WARN_TOAST_RE =
  /告警|请先|请填写|请选择|不能|需为|格式非法|正在更新|已在别处修改|有其他更新|需要处理|暂不支持|未配置|尚未|先保存|未填完|不合规范/
const INFO_TOAST_RE = /^正在/

const TOAST_ICON_MAP = {
  success: 'check',
  error: 'alert',
  warn: 'warn',
  info: 'info',
} as const

/** 按显式 tone 优先、缺省按消息语义推断 Toast 视觉级别，避免报错提示错挂成功对勾。 */
export function resolveToastTone(toast: Pick<Toast, 'message' | 'tone'>): ToastTone {
  if (toast.tone !== undefined) return toast.tone
  if (ERROR_TOAST_RE.test(toast.message)) return 'error'
  if (WARN_TOAST_RE.test(toast.message)) return 'warn'
  if (INFO_TOAST_RE.test(toast.message)) return 'info'
  return 'success'
}

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }): ReactNode {
  const tone = resolveToastTone(toast)

  useEffect(() => {
    const timer = setTimeout(onDismiss, tone === 'error' ? 7200 : 5200)
    return () => clearTimeout(timer)
    // 只按 toast id 计时；父组件重渲染不应续命。
  }, [toast.id])

  return (
    <div
      className="toast"
      data-tone={tone}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      <span className="toast-icon" aria-hidden="true">
        <Icon name={TOAST_ICON_MAP[tone]} />
      </span>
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
      <button
        type="button"
        className="ibtn"
        aria-label="关闭提示"
        data-testid="toast-dismiss-btn"
        style={{ padding: '2px 4px', marginLeft: 4, lineHeight: 1 }}
        onClick={onDismiss}
      >
        ×
      </button>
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
  const visible = toasts.slice(-MAX_VISIBLE_TOASTS)
  return (
    <OverlayPortal>
      <div className="toasts" aria-live="polite">
        {visible.map(toast => (
          <ToastItem key={toast.id} toast={toast} onDismiss={() => onDismiss(toast.id)} />
        ))}
      </div>
    </OverlayPortal>
  )
}
