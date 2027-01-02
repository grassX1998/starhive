import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatCatalogResponse,
  ChatErrorKind,
  ChatMessageAction,
  ChatMode,
  ChatModelState,
  ChatSendV3Input,
} from '@starhive/protocol'
import { Suspense, useCallback, useMemo, useState, type ReactNode } from 'react'

import type { UnifiedChatController } from '../../chatCore'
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
import { lazyWithRecovery } from '../../lazy'
import { activeBackgroundTasks } from './BackgroundTasksBar'
import type { CatalogSheetKind, ChangesDiffData } from './CatalogSheet'

const CatalogSheet = lazyWithRecovery(() =>
  import('./CatalogSheet').then(module => ({ default: module.CatalogSheet })),
)
import { UnifiedChatSurface } from '../chatSurface'
import { ChatComposer, type ComposerSendOptions } from './ChatComposer'
import { resolveActiveChatAccountSelector, useSubscriptionAccountsContext } from './SubscriptionAccountsContext'
import { ChatInteractionDock } from './ChatInteractionDock'
import type { PendingChatAttachment } from './chatAttachments'
import { ChatViewBanners, chatErrorText, type ChatCatalogStatus, type ChatStallControl } from './ChatViewBanners'
import {
  CLOSED_REPLAY_FEATURES,
  buildFallbackChatController,
  catalogFeatureSet,
  computeChatCompactionStats,
  findLastRetryableUserItem,
  resolveChatModes,
} from './chatViewHelpers'
import type { DelegationTaskTarget } from './DelegationToolCard'
import type { FileAttachmentCardTarget } from './FileAttachmentCard'
import { MessageList } from './MessageList'
import type { InlinePromotionActions } from '../hostAgent/promotionDecisionActions'
import type { PlanDecision } from './PlanCard'
import type { ProposalDecision } from './ProposalCard'
import type { BlobLoader } from './ToolBlobOutput'
import { useChatScrollWindow } from './useChatScrollWindow'

export { chatErrorText, type ChatCatalogStatus }

export interface ChatViewProps {
  /** 公共会话控制器（由 ChatSession 传入；缺省时由 props 自动合成兜底对象）。 */
  controller?: UnifiedChatController
  state: ChatState
  /** 当前会话/项目工作目录（缺省时取 `state.summary?.cwd`）。 */
  cwd?: string
  /** 当前设备 home 目录（用于把项目外路径缩短为 `~/`）。 */
  deviceHome?: string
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
  /** 待发送的上传附件/图片；省略时输入区不接收文件上传。 */
  images?: readonly PendingChatAttachment[]
  onPasteImages?: (files: File[]) => void
  onRemoveImage?: (id: string) => void
  /** 按设备路径加载历史消息里的图片（返回可用作 img src 的 URL）。 */
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onDownloadAttachment?: (target: FileAttachmentCardTarget) => Promise<void> | void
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
  /** 独立重试上一条用户消息（保留原附件、不干扰输入框草稿附件）。 */
  onRetryMessage?: (item: ChatUserItem) => Promise<boolean>
  onInterrupt: () => void
  onStopTask?: (toolId: string, childRef?: string) => void
  stoppingToolIds?: ReadonlySet<string>
  onDecide: (requestId: string, decision: ChatApprovalDecision) => void
  /** chat.v3：回答问题 / 取消问题。 */
  onAnswer?: (requestId: string, answers: Record<string, string[]>) => void
  onCancelQuestion?: (requestId: string) => void
  /** chat.v3：单次提案审阅。 */
  onDecideProposal?: (requestId: string, decision: ProposalDecision) => void
  /** chat.v3 第三批：计划审阅。 */
  onDecidePlan?: (requestId: string, decision: PlanDecision) => void
  promotionActions?: InlinePromotionActions
  /** chat.v3 第三批：用户消息锚点操作（fork / rewindFiles / forkAndRewind / revert）。 */
  onUserAction?: (item: ChatUserItem, action: ChatMessageAction) => void
  /** chat.v3 第三批：撤销 OpenCode 暂存回退。 */
  onRevertClear?: () => void
  stallControl?: ChatStallControl
  /** subtasks.v1：当前对话为严格只读跨项目 Subtask，隐藏输入框仅展示只读托管提示。 */
  subtaskReadOnly?: {
    parentProjectName: string
    goal: string
    onOpenParent?: () => void
  }
  /** chat.v3 第三批：回退文件部分失败的文件路径列表（可在编辑器查看）。 */
  rewindFailedFiles?: readonly string[]
  onDismissRewindFiles?: () => void
  externalFocusTool?: { toolId: string; seq: number }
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
    error?: boolean | string
  } | null
  onOpenChildSession?: (childRef: string, summary: string) => void
  onCloseChildSession?: () => void
  onOpenTask?: (target: DelegationTaskTarget) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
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
  onOpenFile?: (path: string, line?: number) => void
  /** 服务端仍有更早事件可按页向上加载（`chat.history`）。 */
  hasMoreHistory?: boolean
  loadingOlderHistory?: boolean
  onLoadOlderHistory?: () => Promise<void> | void
  /** 摘要估算的运行中子 Agent 数（供尾页同步期间兜底提示）。 */
  expectedRunningSubagents?: number
}

/** 单个对话的完整视图：断线条 / 错误条 / 消息流 / 审批条 / 输入区。 */
export function ChatView(props: ChatViewProps): ReactNode {
  const { state } = props
  const v3 = props.v3 === true
  const retiredEngine = state.summary?.retiredEngine
  const closedChat = state.summary?.closedAt !== undefined || retiredEngine !== undefined
  const readOnlyChat = props.subtaskReadOnly !== undefined || retiredEngine !== undefined
  const features = catalogFeatureSet(props.catalog, v3)
  const listV3 = v3 || closedChat
  const listFeatures = v3 ? features : closedChat ? CLOSED_REPLAY_FEATURES : features
  const [internalSheet, setInternalSheet] = useState<CatalogSheetKind | null>(null)
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null)
  const subAccounts = useSubscriptionAccountsContext()
  const activeAccountSelector = useMemo(() => resolveActiveChatAccountSelector({ accounts: subAccounts, deviceId: state.deviceId, engine: state.engine, ...(state.summary?.accountId !== undefined ? { accountId: state.summary.accountId } : {}), ...(state.summary?.accountPinned === true ? { accountPinned: true } : {}) }), [subAccounts, state.deviceId, state.engine, state.summary?.accountId, state.summary?.accountPinned])
  const sheet = props.sheet !== undefined ? props.sheet : internalSheet
  const setSheet = (next: CatalogSheetKind | null): void => { setInternalSheet(next); props.onSetSheet?.(next) }
  const inChildView = props.childView !== null && props.childView !== undefined
  const viewKey = inChildView ? `child:${props.childView!.childRef}` : `chat:${state.deviceId}:${state.chatId}`
  const displayItems = inChildView ? props.childView!.items : state.items
  const hasRemoteOlder = !inChildView && props.hasMoreHistory === true && props.onLoadOlderHistory !== undefined

  const {
    listRef,
    olderSentinelRef,
    visibleItems,
    startIndex,
    hiddenCount,
    canLoadOlder,
    showJumpBottom,
    focusTarget,
    loadOlder,
    handleScroll,
    jumpToBottom,
    pinToBottom,
    focusTool,
  } = useChatScrollWindow({
    viewKey,
    displayItems,
    v3: listV3,
    hasSubagents: listFeatures.has('subagents'),
    hasToolOutput: listFeatures.has('toolOutput'),
    synced: props.synced,
    hasRemoteOlder,
    loadingOlderHistory: props.loadingOlderHistory === true,
    ...(props.onLoadOlderHistory === undefined ? {} : { onLoadOlderHistory: props.onLoadOlderHistory }),
    ...(props.externalFocusTool === undefined ? {} : { externalFocusTool: props.externalFocusTool }),
  })

  const handleSend = useCallback(
    (text: string): void => {
      pinToBottom()
      props.onSend(text)
    },
    [pinToBottom, props.onSend],
  )

  const handleSendV3 = useCallback(
    (input: ChatSendV3Input, options: ComposerSendOptions): Promise<boolean> => {
      pinToBottom()
      return props.onSendV3 ? props.onSendV3(input, options) : Promise.resolve(false)
    },
    [pinToBottom, props.onSendV3],
  )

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
  const modes = resolveChatModes(state, props.catalog)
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
  const revertedMessageId =
    !inChildView && state.revert?.staged === true ? state.revert.messageId : undefined
  const initialDimmed =
    revertedMessageId !== undefined &&
    startIndex > 0 &&
    displayItems
      .slice(0, startIndex)
      .some(item => item.kind === 'user' && item.id === revertedMessageId)
  const rewindFailed = props.rewindFailedFiles ?? []
  const bgTasks = inChildView ? [] : activeBackgroundTasks(state.items, state.turnState, v3)
  const errorKey =
    state.error !== undefined
      ? `${state.chatId}:${state.error.kind}:${state.error.message}:${state.items.length}`
      : undefined
  const visibleError =
    state.error !== undefined && dismissedErrorKey !== errorKey ? state.error : undefined
  const lastRetryableUserItem = findLastRetryableUserItem(state.items)
  const canRetryLast =
    !inChildView && !busy && !offline && props.subtaskReadOnly === undefined && lastRetryableUserItem !== undefined
  const handleRetryLast = (): void => {
    if (lastRetryableUserItem === undefined) return
    const keyToDismiss = errorKey
    if (props.onRetryMessage !== undefined) {
      void props.onRetryMessage(lastRetryableUserItem).then(ok => {
        if (ok && keyToDismiss !== undefined) setDismissedErrorKey(keyToDismiss)
      })
      return
    }
    if (props.onSendV3 !== undefined) {
      const promptInput: ChatSendV3Input =
        lastRetryableUserItem.attachments && lastRetryableUserItem.attachments.length > 0
          ? { kind: 'prompt', text: lastRetryableUserItem.text, attachments: lastRetryableUserItem.attachments }
          : { kind: 'prompt', text: lastRetryableUserItem.text }
      void handleSendV3(promptInput, { displayText: lastRetryableUserItem.text }).then(ok => {
        if (ok && keyToDismiss !== undefined) setDismissedErrorKey(keyToDismiss)
      })
      return
    }
    if (keyToDismiss !== undefined) setDismissedErrorKey(keyToDismiss)
    handleSend(lastRetryableUserItem.text)
  }

  const fallbackController = useMemo<UnifiedChatController>(
    () =>
      buildFallbackChatController({
        state,
        connectionOpen: props.connectionOpen,
        deviceOnline: props.deviceOnline,
        synced: props.synced,
        reconnected: props.reconnected === true,
        readOnly: props.subtaskReadOnly !== undefined,
        hasMoreHistory: props.hasMoreHistory === true,
        loadingOlderHistory: props.loadingOlderHistory === true,
        ...(props.onLoadOlderHistory === undefined ? {} : { onLoadOlderHistory: props.onLoadOlderHistory }),
      }),
    [props.connectionOpen, props.deviceOnline, props.hasMoreHistory, props.loadingOlderHistory, props.onLoadOlderHistory, props.reconnected, props.subtaskReadOnly, props.synced, state],
  )
  const effectiveController = props.controller ?? fallbackController
  const syncError = !inChildView ? effectiveController.error : undefined

  const timelineNode = (
      <div className="cscroll-wrap">
        <div className="cscroll" ref={listRef} onScroll={handleScroll}>
          {inChildView && props.childView!.loading ? (
            <div className="cthinking">
              <span className="spin" aria-hidden="true" />
              {CHAT_UI.childLoading}
            </div>
          ) : inChildView &&
            props.childView!.error !== undefined &&
            props.childView!.error !== false ? (
            <div className="cnotice error" role="status">
              {typeof props.childView!.error === 'string'
                ? props.childView!.error
                : CHAT_UI.childFailed}
            </div>
          ) : !inChildView && empty && syncError !== undefined ? (
            <div className="cnotice error" role="status">
              <span>{syncError.message}</span>
              {syncError.retryable !== false && effectiveController.retrySync !== undefined ? (
                <button
                  type="button"
                  className="btn sm"
                  style={{ marginLeft: 8 }}
                  onClick={effectiveController.retrySync}
                >
                  重试
                </button>
              ) : null}
            </div>
          ) : !inChildView && empty && reconcile ? (
            <div className="cthinking">
              <span className="spin" aria-hidden="true" />
              {CHAT_UI.syncingBar}
            </div>
          ) : empty ? (
            <div className="cempty-chat">
              <Icon name={state.engine} />
              <b>{KIND_LABEL[state.engine]}</b>
              <p>{inChildView ? CHAT_UI.childEmpty : CHAT_UI.placeholder(KIND_LABEL[state.engine])}</p>
            </div>
          ) : (
            <>
              {canLoadOlder ? (
                <div className="cload-older" ref={olderSentinelRef}>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={props.loadingOlderHistory === true}
                    onClick={loadOlder}
                  >
                    {props.loadingOlderHistory === true ? (
                      <>
                        <span className="spin" aria-hidden="true" />
                        {CHAT_UI.loadOlderLoading}
                      </>
                    ) : hiddenCount > 0 ? (
                      CHAT_UI.loadOlderCount(hiddenCount)
                    ) : (
                      CHAT_UI.loadOlder
                    )}
                  </button>
                </div>
              ) : null}
              <MessageList
                items={visibleItems}
                engine={state.engine}
                {...((props.cwd ?? state.summary?.cwd) === undefined
                  ? {}
                  : { cwd: props.cwd ?? state.summary?.cwd })}
                {...(props.deviceHome === undefined ? {} : { deviceHome: props.deviceHome })}
                {...(revertedMessageId === undefined ? {} : { revertedMessageId })}
                initialDimmed={initialDimmed}
                onOpenDiff={props.onOpenDiff}
                {...(props.onOpenFile === undefined ? {} : { onOpenFile: props.onOpenFile })}
                {...(!inChildView && props.onUserAction !== undefined
                  ? { onUserAction: props.onUserAction }
                  : {})}
                {...(props.onOpenChildSession !== undefined
                  ? { onOpenChildSession: props.onOpenChildSession }
                  : {})}
                {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
                {...(props.onOpenProject !== undefined
                  ? { onOpenProject: props.onOpenProject }
                  : {})}
                loadImage={props.loadImage} imageCacheScope={state.deviceId}
                {...(props.onDownloadAttachment !== undefined ? { onDownloadAttachment: props.onDownloadAttachment } : {})}
                {...(listV3 && props.loadBlob !== undefined ? { loadBlob: props.loadBlob } : {})}
                {...(focusTarget === undefined ? {} : { focusTarget })}
                {...(!inChildView && props.promotionActions !== undefined ? { promotionActions: props.promotionActions } : {})}
                v3={listV3} features={listFeatures} />
            </>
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
        {showJumpBottom ? (
          <button
            type="button"
            className="btn sm cscroll-bottom"
            aria-label={CHAT_UI.jumpToBottom}
            onClick={jumpToBottom}
          >
            <Icon name="chev" className="chev dn" />
            {CHAT_UI.jumpToBottom}
          </button>
        ) : null}
      </div>
  )

  const compactionStats = useMemo(() => computeChatCompactionStats(state.items, state.usage?.context?.usedTokens), [state.items, state.usage?.context?.usedTokens])

  return (
    <UnifiedChatSurface
      variant="workspace"
      className="chat-view"
      controller={effectiveController}
      showBuiltInStatusBanner={false}
      banners={
        <ChatViewBanners
          connectionOpen={props.connectionOpen}
          deviceOnline={props.deviceOnline}
          reconcile={reconcile && syncError === undefined}
          offline={offline}
          {...(props.catalogStatus === undefined ? {} : { catalogStatus: props.catalogStatus })}
          inChildView={inChildView}
          {...(props.childView === null || props.childView === undefined
            ? {}
            : { childTitle: props.childView.title })}
          {...(state.revert === undefined ? {} : { revert: state.revert })}
          {...(visibleError === undefined ? {} : { error: visibleError })}
          canRetryLast={canRetryLast}
          onRetryLast={handleRetryLast}
          onDismissError={() => {
            if (errorKey !== undefined) setDismissedErrorKey(errorKey)
          }}
          {...(props.onCloseChildSession === undefined ? {} : { onCloseChildSession: props.onCloseChildSession })}
          {...(props.onRevertClear === undefined ? {} : { onRevertClear: props.onRevertClear })}
          {...(props.stallControl === undefined || props.subtaskReadOnly !== undefined ? {} : { stallControl: props.stallControl })}
        />
      }
      timeline={timelineNode}
      interactionDock={
        <ChatInteractionDock
        visible={!inChildView}
        engine={state.engine}
        v3={v3}
        offline={offline}
        synced={props.synced}
        reconnected={props.reconnected === true}
        features={features}
        bgTasks={bgTasks}
        allItems={state.items}
        expectedRunningSubagents={
          inChildView ? 0 : (props.expectedRunningSubagents ?? state.summary?.runningSubagents ?? 0)
        }
        {...(state.todo === undefined ? {} : { todo: state.todo })}
        {...(question === undefined ? {} : { question })}
        {...(proposal === undefined ? {} : { proposal })}
        {...(expiredProposal === undefined ? {} : { expiredProposal })}
        {...(plan === undefined ? {} : { plan })}
        {...(expiredPlan === undefined ? {} : { expiredPlan })}
        pendingApprovals={pending}
        {...(expired === undefined ? {} : { expiredApproval: expired })}
        submittingApproval={props.submittingApproval}
        {...(props.submittingQuestion === undefined
          ? {}
          : { submittingQuestion: props.submittingQuestion })}
        {...(props.submittingProposal === undefined
          ? {}
          : { submittingProposal: props.submittingProposal })}
        {...(props.submittingPlan === undefined ? {} : { submittingPlan: props.submittingPlan })}
        {...(props.loadBlob === undefined ? {} : { loadBlob: props.loadBlob })}
        {...(props.onOpenChildSession === undefined
          ? {}
          : { onOpenChildSession: props.onOpenChildSession })}
        canStopTask={v3 && features.has('stopTask') && !readOnlyChat && props.onStopTask !== undefined}
        {...(props.stoppingToolIds === undefined ? {} : { stoppingToolIds: props.stoppingToolIds })}
        {...(props.onStopTask === undefined ? {} : { onStopTask: props.onStopTask })}
        onFocusTool={focusTool}
        {...(props.onAnswer === undefined ? {} : { onAnswer: props.onAnswer })}
        {...(props.onCancelQuestion === undefined ? {} : { onCancelQuestion: props.onCancelQuestion })}
        {...(props.onDecideProposal === undefined ? {} : { onDecideProposal: props.onDecideProposal })}
        {...(props.onDecidePlan === undefined ? {} : { onDecidePlan: props.onDecidePlan })}
        onDecide={props.onDecide}
        onOpenDiff={props.onOpenDiff}
      />}
      footer={
        retiredEngine !== undefined ? (
          <div className="subtask-ro-bar" role="status" aria-label={`已下线引擎 ${retiredEngine} 只读历史对话`}>
            <Icon name="info" />
            <div className="subtask-ro-copy">
              <strong>该引擎（{retiredEngine}）已下线，历史对话仅支持只读查看</strong>
              <span className="muted small">可继续浏览历史消息与改动记录；如需继续开发，请使用 Antigravity / Codex / DeepSeek Harness 新建对话。</span>
            </div>
          </div>
        ) : props.subtaskReadOnly !== undefined ? (
          <div className="subtask-ro-bar" role="status" aria-label="严格只读跨项目 Subtask">
            <Icon name="worktree" />
            <div className="subtask-ro-copy">
              <strong>严格只读 Subtask（由 {props.subtaskReadOnly.parentProjectName} 托管）</strong>
              <span className="muted small">仅用于追踪进展与审阅变更；如需调整，请回到父 Task 对话下达指令。</span>
            </div>
            {props.subtaskReadOnly.onOpenParent !== undefined ? (
              <button type="button" className="btn sm" onClick={props.subtaskReadOnly.onOpenParent}>返回父 Task</button>
            ) : null}
          </div>
        ) : (
          <ChatComposer
            engine={state.engine}
            mode={state.mode}
            modes={modes}
            busy={busy}
            connectionOpen={props.connectionOpen}
            deviceOnline={props.deviceOnline}
            readonly={inChildView}
            {...(inChildView ? {} : { draftKey: `${state.deviceId}:${state.chatId}` })}
            {...(props.prefill === undefined ? {} : { prefill: props.prefill })}
            {...(props.compacting === undefined ? {} : { compacting: props.compacting })}
            {...(props.onCompact === undefined ? {} : { onCompact: props.onCompact })}
            attachments={props.attachments}
            onAttach={props.onAttach}
            onRemoveAttachment={props.onRemoveAttachment}
            images={props.images}
            onPasteImages={props.onPasteImages}
            onRemoveImage={props.onRemoveImage}
            onSend={handleSend}
            {...(props.onSendV3 === undefined ? {} : { onSendV3: handleSendV3 })}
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
            {...(activeAccountSelector === undefined ? {} : { accountSelector: activeAccountSelector })}
            {...(features.has('usage') && state.usage !== undefined ? { usage: state.usage } : {})}
            {...(contextLimit === undefined ? {} : { contextLimit })}
            {...(compactionStats === undefined ? {} : { compaction: compactionStats })}
            {...(sheetKinds.length > 0 ? { onOpenSheet: (kind: CatalogSheetKind) => setSheet(kind), sheetKinds } : {})}
          />
        )
      }
      overlays={
        props.catalog !== null && props.catalog !== undefined && activeSheet !== null ? (
          <Suspense fallback={null}>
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
          </Suspense>
        ) : null
      }
    />
  )
}
