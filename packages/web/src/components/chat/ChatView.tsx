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
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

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
import { ChatComposer, type ComposerSendOptions } from './ChatComposer'
import { ChatInteractionDock } from './ChatInteractionDock'
import type { PendingChatImage } from './chatImages'
import { MessageList, computeVisualBlockStarts } from './MessageList'
import type { PlanDecision } from './PlanCard'
import type { ProposalDecision } from './ProposalCard'
import type { BlobLoader } from './ToolBlobOutput'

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
  /** chat.v3 第三批：用户消息锚点操作（fork / rewindFiles / forkAndRewind / revert）。 */
  onUserAction?: (item: ChatUserItem, action: ChatMessageAction) => void
  /** chat.v3 第三批：撤销 OpenCode 暂存回退。 */
  onRevertClear?: () => void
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

/** 服务端已按尾部轮次分页；本地窗口保持宽松（仅在单页极大时按批展开），向上滚到顶时自动拉取服务端更早历史页。 */
const INITIAL_VISIBLE_BLOCKS = 40
const LOAD_OLDER_BLOCKS = 20
const AUTO_FILL_STEP_BLOCKS = 4
const STICKY_BOTTOM_THRESHOLD_PX = 48
const LOAD_OLDER_TOP_THRESHOLD_PX = 140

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
  const inChildView = props.childView !== null && props.childView !== undefined
  const listRef = useRef<HTMLDivElement>(null)
  const olderSentinelRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(true)
  const prependAnchorRef = useRef<{
    scrollHeight: number
    scrollTop: number
    firstItemId: string | undefined
    async: boolean
  } | null>(null)
  const loadingOlderRef = useRef(false)
  const viewKey = inChildView ? `child:${props.childView!.childRef}` : `chat:${state.deviceId}:${state.chatId}`
  const prevViewKeyRef = useRef(viewKey)
  const [visibleBlocks, setVisibleBlocks] = useState(INITIAL_VISIBLE_BLOCKS)
  const [showJumpBottom, setShowJumpBottom] = useState(false)

  // 切换对话或进出子会话时重置窗口与置底状态。
  useEffect(() => {
    if (prevViewKeyRef.current === viewKey) return
    prevViewKeyRef.current = viewKey
    setVisibleBlocks(INITIAL_VISIBLE_BLOCKS)
    pinnedRef.current = true
    prependAnchorRef.current = null
    loadingOlderRef.current = false
    setShowJumpBottom(false)
  }, [viewKey])

  const displayItems = inChildView ? props.childView!.items : state.items
  const itemCount = displayItems.length
  const blockStarts = computeVisualBlockStarts(
    displayItems,
    v3,
    features.has('subagents'),
    features.has('toolOutput'),
  )
  const totalBlocks = blockStarts.length
  const visibleStartBlock = Math.max(0, totalBlocks - visibleBlocks)
  const startIndex = blockStarts[visibleStartBlock] ?? 0
  const hiddenCount = visibleStartBlock
  const visibleItems = startIndex === 0 ? displayItems : displayItems.slice(startIndex)
  const hasRemoteOlder = !inChildView && props.hasMoreHistory === true && props.onLoadOlderHistory !== undefined
  const canLoadOlder = hiddenCount > 0 || hasRemoteOlder
  const firstVisibleId = visibleItems[0]?.id
  const lastText = displayItems[itemCount - 1]
  const signature = `${viewKey}:${itemCount}:${firstVisibleId ?? ''}:${lastText?.kind ?? ''}:${lastText !== undefined && 'text' in lastText ? lastText.text.length : 0}:${props.synced ? 1 : 0}`

  const loadOlder = useCallback((): void => {
    if (hiddenCount > 0) {
      if (loadingOlderRef.current) return
      const node = listRef.current
      if (node !== null) {
        prependAnchorRef.current = {
          scrollHeight: node.scrollHeight,
          scrollTop: node.scrollTop,
          firstItemId: firstVisibleId,
          async: false,
        }
      }
      loadingOlderRef.current = true
      setVisibleBlocks(count => count + LOAD_OLDER_BLOCKS)
      return
    }
    if (!hasRemoteOlder || props.loadingOlderHistory === true || loadingOlderRef.current) return
    const node = listRef.current
    if (node !== null) {
      prependAnchorRef.current = {
        scrollHeight: node.scrollHeight,
        scrollTop: node.scrollTop,
        firstItemId: firstVisibleId,
        async: true,
      }
    }
    loadingOlderRef.current = true
    setVisibleBlocks(count => Math.max(count, totalBlocks) + 120)
    void Promise.resolve(props.onLoadOlderHistory?.()).finally(() => {
      loadingOlderRef.current = false
    })
  }, [hiddenCount, hasRemoteOlder, props.loadingOlderHistory, props.onLoadOlderHistory, firstVisibleId, totalBlocks])

  useLayoutEffect(() => {
    const node = listRef.current
    if (node === null) return
    const anchor = prependAnchorRef.current
    if (anchor !== null) {
      if (anchor.async && firstVisibleId === anchor.firstItemId && props.loadingOlderHistory === true) {
        return
      }
      prependAnchorRef.current = null
      loadingOlderRef.current = false
      const delta = node.scrollHeight - anchor.scrollHeight
      if (delta > 0) node.scrollTop = anchor.scrollTop + delta
      return
    }
    loadingOlderRef.current = false
    if (pinnedRef.current) {
      node.scrollTop = node.scrollHeight
      if (hiddenCount > 0 && node.clientHeight > 0 && node.scrollHeight <= node.clientHeight + 16) {
        setVisibleBlocks(count => count + AUTO_FILL_STEP_BLOCKS)
      }
    }
  }, [signature, visibleBlocks, hiddenCount, firstVisibleId, props.loadingOlderHistory])

  // 顶部的加载哨兵进入视口（且用户已离开底部）时自动渐进加载更早历史。
  useEffect(() => {
    const root = listRef.current
    const sentinel = olderSentinelRef.current
    if (root === null || sentinel === null || !canLoadOlder || typeof IntersectionObserver === 'undefined') {
      return
    }
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting) && !pinnedRef.current) {
          loadOlder()
        }
      },
      { root, rootMargin: `${LOAD_OLDER_TOP_THRESHOLD_PX}px 0px 0px 0px` },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [canLoadOlder, loadOlder])

  const handleScroll = useCallback((): void => {
    const node = listRef.current
    if (node === null) return
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    const nearBottom = distance <= STICKY_BOTTOM_THRESHOLD_PX
    pinnedRef.current = nearBottom
    setShowJumpBottom(!nearBottom && node.scrollHeight > node.clientHeight + 120)
    if (
      !nearBottom &&
      node.scrollHeight > node.clientHeight + 40 &&
      node.scrollTop <= LOAD_OLDER_TOP_THRESHOLD_PX &&
      canLoadOlder &&
      !loadingOlderRef.current &&
      props.loadingOlderHistory !== true
    ) {
      loadOlder()
    }
  }, [canLoadOlder, loadOlder, props.loadingOlderHistory])

  const jumpToBottom = useCallback((): void => {
    const node = listRef.current
    pinnedRef.current = true
    setShowJumpBottom(false)
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [])

  const [focusTarget, setFocusTarget] = useState<{ toolId: string; seq: number } | undefined>(undefined)
  const externalFocusTool = props.externalFocusTool

  const focusTool = useCallback(
    (toolId: string): void => {
      setFocusTarget(previous => ({ toolId, seq: (previous?.seq ?? 0) + 1 }))
      const targetIndex = displayItems.findIndex(
        item => item.kind === 'tool' && item.toolId === toolId,
      )
      if (targetIndex >= 0 && targetIndex < startIndex) {
        let blockIdx = 0
        for (let i = 0; i < blockStarts.length; i += 1) {
          if (blockStarts[i]! <= targetIndex) blockIdx = i
          else break
        }
        pinnedRef.current = false
        setVisibleBlocks(Math.max(visibleBlocks, totalBlocks - blockIdx))
      }
      const scrollToNode = (): void => {
        const root = listRef.current
        if (root === null) return
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(toolId)
            : toolId.replace(/["\\]/g, '\\$&')
        const el = root.querySelector(`[data-tool-id="${escaped}"]`)
        if (el !== null && typeof el.scrollIntoView === 'function') {
          pinnedRef.current = false
          el.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(scrollToNode))
      } else {
        scrollToNode()
      }
    },
    [displayItems, startIndex, blockStarts, visibleBlocks, totalBlocks],
  )

  const focusToolRef = useRef(focusTool)
  focusToolRef.current = focusTool
  const handledExternalFocusSeqRef = useRef<number | null>(null)

  useEffect(() => {
    if (externalFocusTool === undefined) return
    if (handledExternalFocusSeqRef.current === externalFocusTool.seq) return
    handledExternalFocusSeqRef.current = externalFocusTool.seq
    focusToolRef.current(externalFocusTool.toolId)
  }, [externalFocusTool])

  const handleSend = useCallback(
    (text: string): void => {
      pinnedRef.current = true
      setShowJumpBottom(false)
      props.onSend(text)
    },
    [props.onSend],
  )

  const handleSendV3 = useCallback(
    (input: ChatSendV3Input, options: ComposerSendOptions): Promise<boolean> => {
      pinnedRef.current = true
      setShowJumpBottom(false)
      return props.onSendV3 ? props.onSendV3(input, options) : Promise.resolve(false)
    },
    [props.onSendV3],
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
  const baseModes = CHAT_ENGINE_MODES[state.engine as ChatEngine]?.modes ?? []
  const modes: readonly ChatMode[] =
    state.engine === 'opencode'
      ? (() => {
          const catalogModes = new Set(
            (props.catalog?.agents ?? [])
              .map(agent => agent.mode)
              .filter((mode): mode is ChatMode => mode !== undefined),
          )
          if (catalogModes.size > 0) {
            const filtered = baseModes.filter(
              mode => catalogModes.has(mode) || mode === state.mode,
            )
            if (filtered.length > 0) return filtered
          }
          if (state.mode === 'orchestrator') return baseModes
          return baseModes.filter(mode => mode !== 'orchestrator')
        })()
      : baseModes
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
                loadImage={props.loadImage}
                {...(v3 && props.loadBlob !== undefined ? { loadBlob: props.loadBlob } : {})}
                {...(focusTarget === undefined ? {} : { focusTarget })}
                v3={v3}
                features={features}
              />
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
        canStopTask={
          v3 &&
          features.has('stopTask') &&
          props.subtaskReadOnly === undefined &&
          props.onStopTask !== undefined
        }
        {...(props.stoppingToolIds === undefined
          ? {}
          : { stoppingToolIds: props.stoppingToolIds })}
        {...(props.onStopTask === undefined ? {} : { onStopTask: props.onStopTask })}
        onFocusTool={focusTool}
        {...(props.onAnswer === undefined ? {} : { onAnswer: props.onAnswer })}
        {...(props.onCancelQuestion === undefined
          ? {}
          : { onCancelQuestion: props.onCancelQuestion })}
        {...(props.onDecideProposal === undefined
          ? {}
          : { onDecideProposal: props.onDecideProposal })}
        {...(props.onDecidePlan === undefined ? {} : { onDecidePlan: props.onDecidePlan })}
        onDecide={props.onDecide}
        onOpenDiff={props.onOpenDiff}
      />
      {props.subtaskReadOnly !== undefined ? (
        <div className="subtask-ro-bar" role="status" aria-label="严格只读跨项目 Subtask">
          <Icon name="worktree" />
          <div className="subtask-ro-copy">
            <strong>严格只读 Subtask（由 {props.subtaskReadOnly.parentProjectName} 托管）</strong>
            <span className="muted small">
              仅用于追踪进展与审阅变更；如需调整，请回到父 Task 对话下达指令。
            </span>
          </div>
          {props.subtaskReadOnly.onOpenParent !== undefined ? (
            <button
              type="button"
              className="btn sm"
              onClick={props.subtaskReadOnly.onOpenParent}
            >
              返回父 Task
            </button>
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
          {...(features.has('usage') && state.usage !== undefined ? { usage: state.usage } : {})}
          {...(contextLimit === undefined ? {} : { contextLimit })}
          {...(sheetKinds.length > 0
            ? {
                onOpenSheet: (kind: CatalogSheetKind) => setSheet(kind),
                sheetKinds,
              }
            : {})}
        />
      )}
      {props.catalog !== null && props.catalog !== undefined && activeSheet !== null ? (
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
      ) : null}
    </div>
  )
}
