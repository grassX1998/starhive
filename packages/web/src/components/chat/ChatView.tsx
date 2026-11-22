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
  type ChatModelState,
  type ChatSendV3Input,
} from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import {
  isGenericApprovalRequest,
  pendingApprovals,
  pendingProposals,
  pendingQuestions,
  recentlyExpiredApproval,
  recentlyExpiredProposal,
  type ChatState,
} from '../../state/chatStore'
import { ApprovalBar } from './ApprovalBar'
import { CatalogSheet, type CatalogSheetKind } from './CatalogSheet'
import { ChatComposer, type ComposerSendOptions } from './ChatComposer'
import type { PendingChatImage } from './chatImages'
import { MessageList } from './MessageList'
import { ProposalCard, type ProposalDecision } from './ProposalCard'
import { QuestionCard } from './QuestionCard'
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
  /** chat.v3：正在提交的问题 / 提案请求。 */
  submittingQuestion?: string | null
  submittingProposal?: string | null
  /** chat.v3：已知项目文件路径，用于 @ 提及。 */
  mentionFiles?: readonly string[]
  onAttach: () => void
  onRemoveAttachment: (index: number) => void
  onSend: (text: string) => void
  /** chat.v3 发送：input 联合 + delivery + mentions。 */
  onSendV3?: (input: ChatSendV3Input, options: ComposerSendOptions) => Promise<boolean>
  onInterrupt: () => void
  onDecide: (requestId: string, decision: ChatApprovalDecision) => void
  /** chat.v3：回答问题 / 取消问题。 */
  onAnswer?: (requestId: string, answers: Record<string, string[]>) => void
  onCancelQuestion?: (requestId: string) => void
  /** chat.v3：单次提案审阅。 */
  onDecideProposal?: (requestId: string, decision: ProposalDecision) => void
  /** chat.v3：切换模型。 */
  onSetModel?: (patch: {
    model: string
    variant?: string
    effort?: string
    thinking?: boolean
  }) => Promise<boolean>
  /** chat.v3：排队项取消 / 插话。 */
  onQueueEdit?: (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ) => Promise<boolean>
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
  const expiredEntry = recentlyExpiredApproval(state)
  const expired =
    expiredEntry !== undefined && isGenericApprovalRequest(expiredEntry.request) ? expiredEntry : undefined
  const question = features.has('question') ? pendingQuestions(state)[0] : undefined
  const proposal = features.has('proposalReview') ? pendingProposals(state)[0] : undefined
  const expiredProposal = features.has('proposalReview') ? recentlyExpiredProposal(state) : undefined
  const busy = state.turnState === 'running'
  const modes = CHAT_ENGINE_MODES[state.engine as ChatEngine]?.modes ?? []
  const empty = state.items.length === 0
  const reconcile = props.connectionOpen && props.deviceOnline && !props.synced
  const catalogModel = props.catalog?.models.find(model => model.id === (state.model?.model ?? props.catalog?.current.model))
  const currentModelId = state.model?.model ?? props.catalog?.current.model
  const currentModel =
    catalogModel ?? (currentModelId === undefined ? undefined : props.catalog?.models.find(model => model.id === currentModelId))
  const modelLabel = v3
    ? currentModel?.label ?? currentModelId ?? undefined
    : undefined
  const contextLimit = currentModel?.contextWindow
  const modelState: ChatModelState | undefined =
    state.model ??
    (props.catalog === null || props.catalog === undefined
      ? undefined
      : {
          model: props.catalog.current.model,
          ...(props.catalog.current.variant === undefined ? {} : { variant: props.catalog.current.variant }),
          ...(props.catalog.current.effort === undefined ? {} : { effort: props.catalog.current.effort }),
          ...(props.catalog.current.thinking === undefined ? {} : { thinking: props.catalog.current.thinking }),
        })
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
      {question === undefined ? null : (
        <div className="cdock">
          <QuestionCard
            request={question.request}
            engineLabel={KIND_LABEL[state.engine]}
            disabled={offline || !props.synced}
            submitting={props.submittingQuestion === question.request.requestId}
            onAnswer={answers => props.onAnswer?.(question.request.requestId, answers)}
            onCancel={() => props.onCancelQuestion?.(question.request.requestId)}
          />
        </div>
      )}
      {proposal === undefined ? null : (
        <div className="cdock">
          <ProposalCard
            request={proposal.request}
            engineLabel={KIND_LABEL[state.engine]}
            features={features}
            disabled={offline || !props.synced}
            submitting={props.submittingProposal === proposal.request.requestId}
            {...(props.loadBlob === undefined ? {} : { loadBlob: props.loadBlob })}
            onDecide={decision => props.onDecideProposal?.(proposal.request.requestId, decision)}
            onOpenDiff={props.onOpenDiff}
          />
        </div>
      )}
      {expiredProposal !== undefined && proposal === undefined ? (
        <div className="cdock">
          <div className="capprove expired" role="status" aria-live="polite">
            <Icon name="warn" />
            <span className="grow">{CHAT_UI.proposalExpiredHint}</span>
            <span className="badge">{CHAT_UI.approvalExpired}</span>
          </div>
        </div>
      ) : null}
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
        {...(props.onSendV3 === undefined ? {} : { onSendV3: props.onSendV3 })}
        onInterrupt={props.onInterrupt}
        onSetMode={props.onSetMode}
        features={features}
        {...(props.catalog === undefined ? {} : { catalog: props.catalog })}
        {...(modelState === undefined ? {} : { model: modelState })}
        {...(props.mentionFiles === undefined ? {} : { mentionFiles: props.mentionFiles })}
        allowRuntimeMode={v3}
        {...(state.queue === undefined ? {} : { queue: state.queue })}
        {...(props.onQueueEdit === undefined ? {} : { onQueueEdit: props.onQueueEdit })}
        {...(props.onSetModel === undefined ? {} : { onSetModel: props.onSetModel })}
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
