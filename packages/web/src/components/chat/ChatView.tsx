import {
  CHAT_CATALOG_FEATURES,
  CHAT_ENGINE_MODES,
  type ChatApprovalDecision,
  type ChatAttachment,
  type ChatCatalogFeature,
  type ChatCatalogResponse,
  type ChatEngine,
  type ChatErrorKind,
  type ChatMessageAction,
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
  pendingPlans,
  pendingProposals,
  pendingQuestions,
  recentlyExpiredApproval,
  recentlyExpiredPlan,
  recentlyExpiredProposal,
  type ChatItem,
  type ChatState,
  type ChatUserItem,
} from '../../state/chatStore'
import { ApprovalBar } from './ApprovalBar'
import { CatalogSheet, type CatalogSheetKind, type ChangesDiffData } from './CatalogSheet'
import { ChatComposer, type ComposerSendOptions } from './ChatComposer'
import type { PendingChatImage } from './chatImages'
import { MessageList } from './MessageList'
import { PlanCard, type PlanDecision } from './PlanCard'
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
  /** chat.v3：正在提交的问题 / 提案 / 计划请求。 */
  submittingQuestion?: string | null
  submittingProposal?: string | null
  submittingPlan?: string | null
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
  /** chat.v3 第三批：计划审阅。 */
  onDecidePlan?: (requestId: string, decision: PlanDecision) => void
  /** chat.v3 第三批：用户消息锚点操作（fork / rewindFiles / forkAndRewind / revert）。 */
  onUserAction?: (item: ChatUserItem, action: ChatMessageAction) => void
  /** chat.v3 第三批：撤销 OpenCode 暂存回退。 */
  onRevertClear?: () => void
  /** chat.v3 第三批：回退文件部分失败的文件路径列表（可在编辑器查看）。 */
  rewindFailedFiles?: readonly string[]
  onDismissRewindFiles?: () => void
  /** chat.v3 第三批：预填输入框文本（分叉/回退恢复原输入）。 */
  prefill?: { seq: number; text: string } | null
  /** chat.v3 第三批：主动触发上下文压缩。 */
  compacting?: boolean
  onCompact?: () => void
  /** chat.v3 第三批：MCP 会话级启停与重连。 */
  onMcpAction?: (op: 'toggle' | 'reconnect', name: string, enabled?: boolean) => void
  /** chat.v3 第三批：受控抽屉与改动/导出回调。 */
  sheet?: CatalogSheetKind | null
  onSetSheet?: (sheet: CatalogSheetKind | null) => void
  changesScope?: 'turn' | 'chat'
  changesDiff?: ChangesDiffData
  onChangesScope?: (scope: 'turn' | 'chat') => void
  onExport?: (format: 'markdown' | 'json') => void
  /** chat.v3 第三批：只读子会话下钻视图。 */
  childView?: {
    childRef: string
    title: string
    items: readonly ChatItem[]
    loading: boolean
    error?: boolean
  } | null
  onOpenChildSession?: (childRef: string, summary: string) => void
  onCloseChildSession?: () => void
  /** chat.v3：切换模型。 */
  onSetModel?: (patch: {
    model: string
    variant?: string
    effort?: string
    thinking?: boolean
  }) => Promise<boolean>
  /** chat.v3：排队项取消 / 插话 / 替换。 */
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
  const [internalSheet, setInternalSheet] = useState<CatalogSheetKind | null>(null)
  const sheet = props.sheet !== undefined ? props.sheet : internalSheet
  const setSheet = (next: CatalogSheetKind | null): void => {
    setInternalSheet(next)
    props.onSetSheet?.(next)
  }
  const listRef = useRef<HTMLDivElement>(null)
  const displayItems = props.childView !== null && props.childView !== undefined ? props.childView.items : state.items
  const itemCount = displayItems.length
  const lastText = displayItems[itemCount - 1]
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
  const allPlans = pendingPlans(state)
  const plan = features.has('planReview') ? allPlans[0] : undefined
  const unsupportedPlan = !features.has('planReview') && allPlans.length > 0
  const expiredPlan = features.has('planReview') ? recentlyExpiredPlan(state) : undefined
  const busy = state.turnState === 'running'
  const modes = CHAT_ENGINE_MODES[state.engine as ChatEngine]?.modes ?? []
  const empty = displayItems.length === 0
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
  if (v3) sheetKinds.push('changes')
  const activeSheet = sheet !== null && sheetKinds.includes(sheet) ? sheet : null
  const inChildView = props.childView !== null && props.childView !== undefined
  const revertedMessageId =
    !inChildView && state.revert?.staged === true ? state.revert.messageId : undefined
  const rewindFailed = props.rewindFailedFiles ?? []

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
      {inChildView ? (
        <div className="cbreak info" role="status">
          <Icon name="agent" />
          <span className="grow">{CHAT_UI.childBanner(props.childView!.title)}</span>
          <button
            type="button"
            className="btn sm"
            onClick={() => props.onCloseChildSession?.()}
          >
            {CHAT_UI.childBack}
          </button>
        </div>
      ) : state.revert?.staged === true ? (
        <div className="cbreak warn" role="status">
          <Icon name="undo" />
          <span className="grow">
            {CHAT_UI.revertBanner(state.revert.files?.length ?? 0)}
          </span>
          {props.onRevertClear !== undefined ? (
            <button
              type="button"
              className="btn sm"
              disabled={offline}
              onClick={props.onRevertClear}
            >
              <Icon name="redo" />
              {CHAT_UI.revertRestore}
            </button>
          ) : null}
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
        {inChildView && props.childView!.loading ? (
          <div className="cthinking">
            <span className="spin" aria-hidden="true" />
            {CHAT_UI.childLoading}
          </div>
        ) : inChildView && props.childView!.error === true ? (
          <div className="cnotice error" role="status">
            {CHAT_UI.childFailed}
          </div>
        ) : empty ? (
          <div className="cempty-chat">
            <Icon name={state.engine} />
            <b>{KIND_LABEL[state.engine]}</b>
            <p>{inChildView ? CHAT_UI.childEmpty : CHAT_UI.placeholder(KIND_LABEL[state.engine])}</p>
          </div>
        ) : (
          <MessageList
            items={displayItems}
            engine={state.engine}
            {...(revertedMessageId === undefined ? {} : { revertedMessageId })}
            onOpenDiff={props.onOpenDiff}
            {...(!inChildView && props.onUserAction !== undefined
              ? { onUserAction: props.onUserAction }
              : {})}
            {...(!inChildView && props.onOpenChildSession !== undefined
              ? { onOpenChildSession: props.onOpenChildSession }
              : {})}
            loadImage={props.loadImage}
            {...(v3 && props.loadBlob !== undefined ? { loadBlob: props.loadBlob } : {})}
            v3={v3}
            features={features}
          />
        )}
        {unsupportedPlan ? (
          <div className="cnotice warn" role="status">
            {CHAT_UI.unsupportedInteraction}
          </div>
        ) : null}
        {rewindFailed.length > 0 ? (
          <div className="cnotice warn" role="status">
            <div>
              {CHAT_UI.msgRewoundPartial(0, rewindFailed.length)}
            </div>
            <ul className="crewind-fails">
              {rewindFailed.map(filePath => (
                <li key={filePath}>
                  <span className="mono">{filePath}</span>{' '}
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => props.onOpenDiff(filePath)}
                  >
                    {CHAT_UI.diffOpen}
                  </button>
                </li>
              ))}
            </ul>
            {props.onDismissRewindFiles !== undefined ? (
              <button
                type="button"
                className="btn sm ghost"
                onClick={props.onDismissRewindFiles}
              >
                {CHAT_UI.sheetClose}
              </button>
            ) : null}
          </div>
        ) : null}
        {!inChildView && busy && state.items.length === 0 ? (
          <div className="cthinking">
            <span className="spin" aria-hidden="true" />
            {CHAT_UI.thinking}
          </div>
        ) : null}
      </div>
      {!inChildView && features.has('todo') && state.todo !== undefined ? (
        <TodoBar todo={state.todo} />
      ) : null}
      {!inChildView && question !== undefined ? (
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
      ) : null}
      {!inChildView && proposal !== undefined ? (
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
      ) : null}
      {!inChildView && expiredProposal !== undefined && proposal === undefined ? (
        <div className="cdock">
          <div className="capprove expired" role="status" aria-live="polite">
            <Icon name="warn" />
            <span className="grow">{CHAT_UI.proposalExpiredHint}</span>
            <span className="badge">{CHAT_UI.approvalExpired}</span>
          </div>
        </div>
      ) : null}
      {!inChildView && plan !== undefined ? (
        <div className="cdock">
          <PlanCard
            request={plan.request}
            disabled={offline || !props.synced}
            submitting={props.submittingPlan === plan.request.requestId}
            {...(props.loadBlob === undefined ? {} : { loadBlob: props.loadBlob })}
            onDecide={decision => props.onDecidePlan?.(plan.request.requestId, decision)}
          />
        </div>
      ) : null}
      {!inChildView && expiredPlan !== undefined && plan === undefined ? (
        <div className="cdock">
          <div className="capprove expired" role="status" aria-live="polite">
            <Icon name="warn" />
            <span className="grow">{CHAT_UI.planExpiredHint}</span>
            <span className="badge">{CHAT_UI.approvalExpired}</span>
          </div>
        </div>
      ) : null}
      {inChildView ? null : (
        <ApprovalBar
          approvals={pending}
          expired={expired}
          disabled={offline || !props.synced}
          reconnected={props.reconnected === true && props.synced}
          submittingRequestId={props.submittingApproval}
          onDecide={props.onDecide}
        />
      )}
      <ChatComposer
        engine={state.engine}
        mode={state.mode}
        modes={modes}
        busy={busy}
        connectionOpen={props.connectionOpen}
        deviceOnline={props.deviceOnline}
        readonly={inChildView}
        {...(props.prefill === undefined ? {} : { prefill: props.prefill })}
        {...(props.compacting === undefined ? {} : { compacting: props.compacting })}
        {...(props.onCompact === undefined ? {} : { onCompact: props.onCompact })}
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
        <CatalogSheet
          kind={activeSheet}
          catalog={props.catalog}
          features={features}
          {...(props.onMcpAction === undefined ? {} : { onMcpAction: props.onMcpAction })}
          {...(props.changesScope === undefined ? {} : { changesScope: props.changesScope })}
          {...(props.changesDiff === undefined ? {} : { changesDiff: props.changesDiff })}
          {...(props.onChangesScope === undefined ? {} : { onChangesScope: props.onChangesScope })}
          {...(props.onExport === undefined ? {} : { onExport: props.onExport })}
          onClose={() => setSheet(null)}
        />
      ) : null}
    </div>
  )
}
