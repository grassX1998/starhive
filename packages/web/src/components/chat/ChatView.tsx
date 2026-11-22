import {
  CHAT_CATALOG_FEATURES,
  CHAT_ENGINE_MODES,
  type ChatApprovalDecision,
  type ChatAttachment,
  type ChatCatalogFeature,
  type ChatCatalogResponse,
  type ChatEngine,
  type ChatErrorKind,
  type ChatMode,
} from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import {
  isGenericApprovalRequest,
  pendingApprovals,
  recentlyExpiredApproval,
  type ChatState,
} from '../../state/chatStore'
import { ApprovalBar } from './ApprovalBar'
import { CatalogSheet, type CatalogSheetKind } from './CatalogSheet'
import { ChatComposer } from './ChatComposer'
import type { PendingChatImage } from './chatImages'
import { MessageList } from './MessageList'
import type { BlobLoader } from './ToolBlobOutput'
import { TodoBar } from './TodoBar'

const KNOWN_CATALOG_FEATURES = new Set<string>(CHAT_CATALOG_FEATURES)

function catalogFeatureSet(
  catalog: ChatCatalogResponse | null | undefined,
  enabled: boolean,
): ReadonlySet<ChatCatalogFeature> {
  if (!enabled || catalog === null || catalog === undefined) return new Set()
  return new Set(
    catalog.features.filter((feature): feature is ChatCatalogFeature =>
      KNOWN_CATALOG_FEATURES.has(feature),
    ),
  )
}

/** chat.v3 协商结果：只有 ready 时才显示 v3 专属 UI。 */
export type ChatCatalogStatus =
  | 'loading'
  | 'ready'
  /** catalog 明确不可用（旧 host）：显示「需重新打开」限制态。 */
  | 'host-unsupported'
  /** 设备 / broker 未协商 chat.v3：整套 v3 UI 隐藏。 */
  | 'device-unsupported'
  | 'error'

export interface ChatViewProps {
  state: ChatState
  connectionOpen: boolean
  deviceOnline: boolean
  /** 订阅回放与 pending 对账完成；未完成时审批按钮保持禁用。 */
  synced: boolean
  /** chat.v3 是否可用（catalog 成功）。 */
  v3?: boolean
  catalog?: ChatCatalogResponse | null
  catalogStatus?: ChatCatalogStatus
  loadBlob?: BlobLoader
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
  const v3 = props.v3 === true
  const features = catalogFeatureSet(props.catalog, v3)
  const [sheet, setSheet] = useState<CatalogSheetKind | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const itemCount = state.items.length
  const lastText = state.items[itemCount - 1]
  const signature = `${itemCount}:${lastText?.kind ?? ''}:${lastText !== undefined && 'text' in lastText ? lastText.text.length : 0}`

  useEffect(() => {
    const node = listRef.current
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [signature])

  const offline = !props.connectionOpen || !props.deviceOnline
  const pending = pendingApprovals(state).filter(entry => isGenericApprovalRequest(entry.request))
  const expired = recentlyExpiredApproval(state)
  const busy = state.turnState === 'running'
  const modes = CHAT_ENGINE_MODES[state.engine as ChatEngine]?.modes ?? []
  const empty = state.items.length === 0
  const reconcile = props.connectionOpen && props.deviceOnline && !props.synced
  const currentModelId = state.model?.model ?? props.catalog?.current.model
  const currentModel =
    currentModelId === undefined
      ? undefined
      : props.catalog?.models.find(model => model.id === currentModelId)
  const modelLabel = v3
    ? currentModel?.label ?? currentModelId ?? undefined
    : undefined
  const contextLimit = currentModel?.contextWindow
  const sheetKinds: CatalogSheetKind[] = []
  if (features.has('mcpStatus')) sheetKinds.push('mcp')
  if (features.has('skills')) sheetKinds.push('skills')
  const activeSheet = sheet !== null && sheetKinds.includes(sheet) ? sheet : null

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
      {props.catalogStatus === 'host-unsupported' ? (
        <div className="cbreak warn" role="status">
          <Icon name="refresh" />
          <span className="grow">{CHAT_UI.catalogReopen}</span>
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
          <MessageList
            items={state.items}
            onOpenDiff={props.onOpenDiff}
            loadImage={props.loadImage}
            {...(v3 && props.loadBlob !== undefined ? { loadBlob: props.loadBlob } : {})}
            v3={v3}
            features={features}
          />
        )}
        {busy && state.items.length === 0 ? (
          <div className="cthinking">
            <span className="spin" aria-hidden="true" />
            {CHAT_UI.thinking}
          </div>
        ) : null}
      </div>
      {features.has('todo') && state.todo !== undefined ? <TodoBar todo={state.todo} /> : null}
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
        {...(modelLabel === undefined ? {} : { modelLabel })}
        {...(features.has('usage') && state.usage !== undefined ? { usage: state.usage } : {})}
        {...(contextLimit === undefined ? {} : { contextLimit })}
        {...(sheetKinds.length > 0
          ? {
              onOpenSheet: (kind: CatalogSheetKind) => setSheet(kind),
              sheetKinds,
            }
          : {})}
      />
      {props.catalog !== null && props.catalog !== undefined ? (
        <CatalogSheet kind={activeSheet} catalog={props.catalog} onClose={() => setSheet(null)} />
      ) : null}
    </div>
  )
}
