import type { ReactNode } from 'react'

import { APP_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { Modal } from '../../Modal'
import type { BotPageConfirmRequest } from './pageBridge'
import styles from './pageHost.module.css'

export interface BotPageConfirmDialogProps {
  request: BotPageConfirmRequest | null
  onConfirm: () => void
  onCancel: () => void
}

function extractHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** 宿主原生 Origin Gate 确认弹窗：严守来源自举页与目标动作的显式人工确认。 */
export function BotPageConfirmDialog({
  request,
  onConfirm,
  onCancel,
}: BotPageConfirmDialogProps): ReactNode {
  if (request === null) return null

  const isFlow = request.kind === 'runFlow'
  const title = isFlow ? '确认执行 Flow' : '确认打开外部链接'
  const confirmLabel = isFlow ? '确认执行' : '确认打开'

  return (
    <Modal label={title} onClose={onCancel}>
      <div className="dh">
        <h2>{title}</h2>
        <button type="button" className="ib" onClick={onCancel} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db">
        <div className={styles.confirmOrigin}>
          <span className={styles.confirmOriginBadge}>自举页请求</span>
          <span>
            来源页面：<strong>{request.pageTitle}</strong>（<code>{request.pageId}</code>）
          </span>
        </div>

        {isFlow ? (
          <div className={styles.confirmTarget}>
            <div className={styles.confirmLabel}>目标 Flow</div>
            <div className={styles.confirmValue}>{request.flowName ?? request.flowId}</div>
            <div className="muted small">
              Flow ID：<code>{request.flowId}</code>
            </div>
            <p className="muted small" style={{ margin: '8px 0 0' }}>
              该动作由沙箱内的自定义页面发起，确认后将立即在当前 Bot 下触发此 Flow。
            </p>
          </div>
        ) : (
          <div className={styles.confirmTarget}>
            <div className={styles.confirmLabel}>目标域名：{extractHost(request.url)}</div>
            <div className={styles.confirmUrl}>{request.url}</div>
            <p className="muted small" style={{ margin: '8px 0 0' }}>
              请确认该外部链接可信；取消后沙箱页面不会获得外链跳转权限。
            </p>
          </div>
        )}
      </div>
      <div className="df">
        <button type="button" className="btn" onClick={onCancel}>
          {APP_UI.cancel}
        </button>
        <button type="button" className="btn pri" data-autofocus onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </Modal>
  )
}
