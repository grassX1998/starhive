import type { ChatErrorKind } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatState } from '../../state/chat/types'
import { StallAlertBanner, type ChatStallControl } from './StallAlertBanner'
export type { ChatStallControl }

/** chat.v3 协商结果：只有 ready 时才显示 v3 专属 UI。 */
export type ChatCatalogStatus =
  | 'loading'
  | 'ready'
  /** catalog 明确不可用（旧 host）：显示「需重新打开」限制态。 */
  | 'host-unsupported'
  /** 设备 / broker 未协商 chat.v3：整套 v3 UI 隐藏。 */
  | 'device-unsupported'
  | 'error'

export function chatErrorText(kind: ChatErrorKind): string {
  switch (kind) {
    case 'auth':
      return CHAT_UI.errorAuth
    case 'network':
      return CHAT_UI.errorNetwork
    case 'engine':
      return CHAT_UI.errorEngine
    case 'unsupported':
      return CHAT_UI.errorUnsupported
    case 'internal':
      return CHAT_UI.errorInternal
  }
}

export interface ChatViewBannersProps {
  connectionOpen: boolean
  deviceOnline: boolean
  reconcile: boolean
  offline: boolean
  catalogStatus?: ChatCatalogStatus
  inChildView: boolean
  childTitle?: string
  revert?: ChatState['revert']
  error?: ChatState['error']
  canRetryLast?: boolean
  onRetryLast?: () => void
  onDismissError?: () => void
  onCloseChildSession?: () => void
  onRevertClear?: () => void
  stallControl?: ChatStallControl
}

/** 对话视图顶部状态横幅：断线/重连、旧宿主提示、子会话返回条、回退暂存条与错误提示。 */
export function ChatViewBanners({
  connectionOpen,
  deviceOnline,
  reconcile,
  offline,
  catalogStatus,
  inChildView,
  childTitle,
  revert,
  error,
  canRetryLast,
  onRetryLast,
  onDismissError,
  onCloseChildSession,
  onRevertClear,
  stallControl,
}: ChatViewBannersProps): ReactNode {
  return (
    <>
      {!connectionOpen ? (
        <div className="cbreak" role="status">
          <span className="spin" aria-hidden="true" />
          {CHAT_UI.reconnectBar}
        </div>
      ) : !deviceOnline ? (
        <div className="cbreak" role="status">
          <Icon name="warn" />
          {CHAT_UI.offlineBar}
        </div>
      ) : reconcile ? (
        <div className="cbreak" role="status">
          <span className="spin" aria-hidden="true" />
          {CHAT_UI.syncingBar}
        </div>
      ) : null}
      {catalogStatus === 'host-unsupported' ? (
        <div className="cbreak warn" role="status">
          <Icon name="refresh" />
          <span className="grow">{CHAT_UI.catalogReopen}</span>
        </div>
      ) : null}
      {inChildView ? (
        <div className="cbreak info" role="status">
          <Icon name="agent" />
          <span className="grow">{CHAT_UI.childBanner(childTitle ?? '')}</span>
          <button
            type="button"
            className="btn sm"
            onClick={() => onCloseChildSession?.()}
          >
            {CHAT_UI.childBack}
          </button>
        </div>
      ) : revert?.staged === true ? (
        <div className="cbreak warn" role="status">
          <Icon name="undo" />
          <span className="grow">{CHAT_UI.revertBanner(revert.files?.length ?? 0)}</span>
          {onRevertClear !== undefined ? (
            <button
              type="button"
              className="btn sm"
              disabled={offline}
              onClick={onRevertClear}
            >
              <Icon name="redo" />
              {CHAT_UI.revertRestore}
            </button>
          ) : null}
        </div>
      ) : null}
      {!inChildView && stallControl !== undefined ? (
        <StallAlertBanner control={stallControl} offline={offline} />
      ) : null}
      {error === undefined ? null : (
        <div className="cerror" role="alert" title={error.message}>
          <Icon name="alert" className="cerror-icon" />
          <div className="cerror-body">
            <span className="cerror-text">
              {chatErrorText(error.kind)}
              {(error.kind === 'auth' ||
                error.kind === 'network' ||
                error.kind === 'engine' ||
                error.kind === 'internal') &&
              error.message.trim().length > 0 ? (
                <small className="cerror-detail">{error.message}</small>
              ) : null}
            </span>
            {(canRetryLast === true && onRetryLast !== undefined) || onDismissError !== undefined ? (
              <div className="cerror-actions">
                {canRetryLast === true && onRetryLast !== undefined ? (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={offline}
                    onClick={onRetryLast}
                  >
                    <Icon name="refresh" />
                    {CHAT_UI.errorRetry}
                  </button>
                ) : null}
                {onDismissError !== undefined ? (
                  <button
                    type="button"
                    className="btn sm ghost"
                    aria-label={CHAT_UI.errorDismiss}
                    title={CHAT_UI.errorDismiss}
                    onClick={onDismissError}
                  >
                    <Icon name="x" />
                    {CHAT_UI.errorDismiss}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </>
  )
}
