import {
  CHAT_ENGINE_MODES,
  type ChatApprovalDecision,
  type ChatAttachment,
  type ChatEngine,
  type ChatErrorKind,
  type ChatMode,
} from '@starhive/protocol'
import { useEffect, useRef, type ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import { pendingApprovals, recentlyExpiredApproval, type ChatState } from '../../state/chatStore'
import { ApprovalBar } from './ApprovalBar'
import { ChatComposer } from './ChatComposer'
import type { PendingChatImage } from './chatImages'
import { MessageList } from './MessageList'

export interface ChatViewProps {
  state: ChatState
  connectionOpen: boolean
  deviceOnline: boolean
  /** 订阅回放与 pending 对账完成；未完成时审批按钮保持禁用。 */
  synced: boolean
  /** 曾经断线、现已重连但仍在对账。 */
  reconnected?: boolean
  attachments: readonly ChatAttachment[]
  /** 待发送的粘贴图片；省略时输入区不接收图片粘贴。 */
  images?: readonly PendingChatImage[]
  onPasteImages?: (files: File[]) => void
  onRemoveImage?: (id: string) => void
  /** 按设备路径加载历史消息里的图片（返回可用作 img src 的 URL）。 */
  loadImage?: (path: string, mimeType: string) => Promise<string>
  submittingApproval: string | null
  onAttach: () => void
  onRemoveAttachment: (index: number) => void
  onSend: (text: string) => void
  onInterrupt: () => void
  onDecide: (requestId: string, decision: ChatApprovalDecision) => void
  onSetMode: (mode: ChatMode) => void
  onOpenDiff: (path: string) => void
}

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

/** 单个对话的完整视图：断线条 / 错误条 / 消息流 / 审批条 / 输入区。 */
export function ChatView(props: ChatViewProps): ReactNode {
  const { state } = props
  const listRef = useRef<HTMLDivElement>(null)
  const itemCount = state.items.length
  const lastText = state.items[itemCount - 1]
  const signature = `${itemCount}:${lastText?.kind ?? ''}:${lastText !== undefined && 'text' in lastText ? lastText.text.length : 0}`

  useEffect(() => {
    const node = listRef.current
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [signature])

  const offline = !props.connectionOpen || !props.deviceOnline
  const pending = pendingApprovals(state)
  const expired = recentlyExpiredApproval(state)
  const busy = state.turnState === 'running'
  const modes = CHAT_ENGINE_MODES[state.engine as ChatEngine]?.modes ?? []
  const empty = state.items.length === 0
  const reconcile = props.connectionOpen && props.deviceOnline && !props.synced

  return (
    <div className="chat-view">
      {!props.connectionOpen ? (
        <div className="cbreak" role="status">
          <span className="spin" aria-hidden="true" />
          {CHAT_UI.reconnectBar}
        </div>
      ) : !props.deviceOnline ? (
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
      {state.error === undefined ? null : (
        <div className="cerror" role="alert" title={state.error.message}>
          <Icon name="alert" />
          <span className="grow">
            {chatErrorText(state.error.kind)}
            {state.error.kind === 'engine' || state.error.kind === 'internal' ? (
              <small className="cerror-detail">{state.error.message}</small>
            ) : null}
          </span>
        </div>
      )}
      <div className="cscroll" ref={listRef}>
        {empty ? (
          <div className="cempty-chat">
            <Icon name={state.engine} />
            <b>{KIND_LABEL[state.engine]}</b>
            <p>{CHAT_UI.placeholder(KIND_LABEL[state.engine])}</p>
          </div>
        ) : (
          <MessageList items={state.items} onOpenDiff={props.onOpenDiff} loadImage={props.loadImage} />
        )}
        {busy && state.items.length === 0 ? (
          <div className="cthinking">
            <span className="spin" aria-hidden="true" />
            {CHAT_UI.thinking}
          </div>
        ) : null}
      </div>
      <ApprovalBar
        approvals={pending}
        expired={expired}
        disabled={offline || !props.synced}
        reconnected={props.reconnected === true && props.synced}
        submittingRequestId={props.submittingApproval}
        onDecide={props.onDecide}
      />
      <ChatComposer
        engine={state.engine}
        mode={state.mode}
        modes={modes}
        busy={busy}
        connectionOpen={props.connectionOpen}
        deviceOnline={props.deviceOnline}
        attachments={props.attachments}
        onAttach={props.onAttach}
        onRemoveAttachment={props.onRemoveAttachment}
        images={props.images}
        onPasteImages={props.onPasteImages}
        onRemoveImage={props.onRemoveImage}
        onSend={props.onSend}
        onInterrupt={props.onInterrupt}
        onSetMode={props.onSetMode}
      />
    </div>
  )
}
