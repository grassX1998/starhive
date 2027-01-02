import {
  type BotDefinition,
  type ChatEngine,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentDelivery,
  type HostAgentModelSelection,
  type HostAgentReplyContext,
  type HostAgentScope,
  type HostAgentStopKind,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
  type MissionGetResponse,
  type Project,
} from '@starhive/protocol'
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react'

import { createBotConnectionAdapter } from '../components/bot/botConnectionAdapter'
import type { PendingBotForward } from '../components/chat/BotForwardContext'
import { downloadRemoteAttachment, useChatAttachments } from '../components/chat/chatAttachments'
import { isClearCommand } from '../components/hostAgent/ClearContextConfirmModal'
import { useHostAgentFilePreview } from '../components/hostAgent/HostAgentFilePreviewModal'
import { buildQuickQueueSendOptions, continueQueueKey, formatHostCompressToast } from '../components/hostAgent/hostAgentQuickSend'
import { continuePromptForStopKind } from '../components/hostAgent/HostAgentStopBanner'
import { useHostAgentReply } from '../components/hostAgent/useHostAgentReply'
import { useHostAgentScrollWindow } from '../components/hostAgent/useHostAgentScrollWindow'
import { useHostAgentSession } from '../components/hostAgent/useHostAgentSession'
import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import type { UiConnection } from '../conn/UiConnection'
import { CHAT_UI } from '../copy'
import { getClientBridge } from '../lib/clientBridge'
import { botDraftKey, mergeForwardDraft, readChatDraft, writeChatDraft } from '../state/persistence'
import {
  MobileBotActionSheets,
  MobileBotWorkspaceHeader,
  type BotWorkspacePane,
} from './MobileBotActionSheets'
import {
  buildMobileBotMessageListProps,
  buildMobileBotTriggerContext,
  createMobileBotImageLoader,
  MobileBotChatPane,
  useMobileBotNotificationFocus,
} from './MobileBotChatPane'
import {
  MobileBotCustomPagesPane,
  MobileBotCustomPageSkeleton,
  useMobileBotCustomPane,
} from './MobileBotCustomPagesPane'
import { MobileBotDisplayPane } from './MobileBotDisplayPane'
import { MobileChatLightbox } from './MobileChatMessageItem'
import { MobileFilePreviewLayer } from './MobileFilePreviewLayer'
import {
  filterMobileChatsForBot,
  mergeBotBoardTasksIntoMobileChats,
  summarizeMobileBotTasks,
} from './mobileShellHelpers'
import { useMobileBotDecisions } from './useMobileBotDecisions'
import { useMobileBotFlows } from './useMobileBotTaskActions'
import { useHorizontalTabSwipe } from './useHorizontalTabSwipe'

const BOT_DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

export interface MobileBotWorkspaceProps {
  bot: BotDefinition | undefined
  botId: string
  allBots: readonly BotDefinition[]
  botSummaries: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds: ReadonlySet<string>
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice?: Record<string, readonly ChatSummary[]>
  initialMissionDataByChatId?: Readonly<Record<string, MissionGetResponse>>
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  enabledEnginesByDevice?: Readonly<Record<string, ReadonlySet<ChatEngine>>>
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  now?: number
  fallbackConfirmations?: readonly HostAgentTaskConfirmation[]
  initialPrefillPrompt?: string
  initialReplyTo?: HostAgentReplyContext
  replyNonce?: number
  focusReportSeq?: number
  focusConfirmationId?: string
  focusNonce?: number
  pendingForwardPrefill?: PendingBotForward | null
  onConsumeForwardPrefill?: (seq: number) => void
  ideaRefreshNonce?: number
  /** 由 `MobileShell` 传入：在无全屏二级页时响应 Android 返回键将展示区退回对话（pane 1 → 0）。 */
  paneBackHandlerRef?: MutableRefObject<(() => boolean) | null>
  /** 切 Bot 方向，用于触发 120ms 纯合成层方向微过渡。 */
  switchDirection?: 'up' | 'down' | null
  showBack?: boolean
  onBack?: () => void
  onSwitchBot?: (botId: string) => void
  onOpenChat?: (deviceId: string, chat: ChatSummary) => void
  onOpenMission?: (deviceId: string, chat: ChatSummary) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onCreateChat?: (deviceId: string, cwd: string, engine: ChatEngine, firstMessage: string, accountOptions?: { accountId?: string; accountPinned?: boolean }) => Promise<void>
  onQuickApproveChat?: (deviceId: string, chat: ChatSummary, decision: 'once' | 'reject') => Promise<void>
  onOpenQuickIdea: (botId: string) => void
  onRefreshChats?: (deviceId: string) => void
  onToast: (message: string) => void
}

/**
 * 移动端 Bot 主工作区（338px @ 390×844，配合左侧常驻 52px Bot Icon Rail）：
 * - 单行紧凑 48px 顶栏 + 底边 2/3 点位置指示器；
 * - 视口基准 3 段固定主轨（`[对话] ↔ [概览] ↔ [自定义页容器]`，0 页自动退化为 2 槽，零闪屏）；
 * - 槽 2 零预热懒挂载、首次拖拽骨架预览、左侧 20px 把手右滑回概览、LRU `maxMounted=2` 与 `30s` 隐藏回收。
 */
export function MobileBotWorkspace(props: MobileBotWorkspaceProps): ReactNode {
  const { bot, botId, allBots, offlineBotIds, connection, connectionOpen, onToast } = props
  const bridge = useMemo(() => getClientBridge(), [])
  const [pane, setPane] = useState<BotWorkspacePane>('chat')
  const [displayMounted, setDisplayMounted] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [lightbox, setLightbox] = useState<{ url: string; path: string } | null>(null)
  const [sending, setSending] = useState(false)
  const enterAnim =
    props.switchDirection === 'up' || props.switchDirection === 'down'
      ? `m-ws-enter-${props.switchDirection}-a`
      : ''
  const botIdRef = useRef(botId); botIdRef.current = botId
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)

  const hostDeviceId = bot?.hostDeviceId ?? ''
  const hostDevice = useMemo(() => props.devices.find(d => d.deviceId === hostDeviceId), [hostDeviceId, props.devices])
  const offline = offlineBotIds.has(botId) || (hostDevice !== undefined && hostDevice.status !== 'online')
  const online = connection !== null && connectionOpen && !offline && bot !== undefined

  const fallbackToDisplay = useCallback((): void => {
    setPane('display')
    setDisplayMounted(true)
  }, [])
  const customPane = useMobileBotCustomPane({
    botId,
    botDefined: bot !== undefined,
    connection,
    online,
    pane,
    onFallbackToDisplay: fallbackToDisplay,
  })

  const filePreview = useHostAgentFilePreview({
    resetKey: `bot:${botId}`,
    resolveBaseDir: () => hostDevice?.home,
  })

  const openPane = useCallback((next: BotWorkspacePane): void => {
    setPane(next)
    if (next === 'display') setDisplayMounted(true)
    if (next === 'custom') {
      setDisplayMounted(true)
      customPane.setCustomMounted(true)
    }
  }, [customPane.setCustomMounted])

  // 向 MobileShell 暴露逐级返回键消费器（2 → 1 → 0：自定义页 → 概览 → 对话）
  const paneRef = useRef(pane)
  paneRef.current = pane
  const { paneBackHandlerRef } = props
  useEffect(() => {
    if (paneBackHandlerRef === undefined) return
    paneBackHandlerRef.current = () => {
      if (paneRef.current === 'custom') {
        setPane('display')
        setDisplayMounted(true)
        return true
      }
      if (paneRef.current === 'display') {
        setPane('chat')
        return true
      }
      return false
    }
    return () => {
      paneBackHandlerRef.current = null
    }
  }, [paneBackHandlerRef])

  const swipe = useHorizontalTabSwipe({
    tabs: customPane.workspacePanes,
    activeTab: pane,
    onChangeTab: openPane,
    trackMode: true,
    viewportRef,
    trackRef,
    edgeGuardPx: 0,
    rightEdgeGuardPx: 24,
    disabled: menuOpen || clearConfirmOpen || filePreview.active !== undefined || lightbox !== null,
    onDragStart: direction => {
      if (direction === 'left' && paneRef.current === 'chat') {
        startTransition(() => setDisplayMounted(true))
      }
    },
    onSwitch: () => bridge.haptic('light'),
  })

  const draftKey = botDraftKey(botId)
  const [draft, setDraft] = useState(() => readChatDraft(draftKey))
  const appliedInitialPrefillRef = useRef<string | undefined>(undefined)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  const adaptedConn = useMemo(() => (bot !== undefined ? createBotConnectionAdapter(connection, bot.id, bot.hostDeviceId) : null), [bot, connection])

  const session = useHostAgentSession({
    enabled: online,
    connection: adaptedConn,
    deviceId: hostDeviceId,
    scope: BOT_DEVICE_SCOPE,
    botId,
    onToast,
  })

  const images = useChatAttachments({
    connection,
    deviceId: hostDeviceId,
    chatId: `bot-${botId}`,
    home: hostDevice?.home,
    onNotice: onToast,
  })

  const scroll = useHostAgentScrollWindow({
    viewKey: `bot:${botId}`,
    entries: session.entries,
    streamingText: session.streamingText,
    liveToolsCount: session.liveTools.length,
    queueCount: session.queue.length,
    hasMore: session.hasMore,
    loadingOlder: session.loadingOlder,
    onLoadOlder: session.loadOlderHistory,
  })

  const externalReply = useMemo(
    () =>
      props.initialReplyTo !== undefined && props.replyNonce !== undefined
        ? { replyTo: props.initialReplyTo, seq: props.replyNonce }
        : null,
    [props.initialReplyTo, props.replyNonce],
  )

  const reply = useHostAgentReply({
    viewKey: `bot:${botId}`,
    entries: session.entries,
    listRef: scroll.listRef,
    composerRef,
    loadHistoryAround: session.loadHistoryAround,
    externalReply,
  })

  useEffect(() => {
    if (externalReply !== null) setPane('chat')
  }, [externalReply])

  const loadImage = useMemo(() => createMobileBotImageLoader(connection, hostDeviceId), [connection, hostDeviceId])

  // 持久化当前 Bot 草稿（MobileShell 通过 key={activeBotId} 隔离每个 Bot 实例生命周期）
  useEffect(() => {
    writeChatDraft(draftKey, draft)
  }, [draft, draftKey])

  // 接收待办页预填草稿（安全追加，绝不自动发送）
  useEffect(() => {
    const incoming = props.initialPrefillPrompt?.trim()
    if (!incoming || appliedInitialPrefillRef.current === `${botId}:${incoming}`) return
    appliedInitialPrefillRef.current = `${botId}:${incoming}`
    setDraft(prev => mergeForwardDraft(prev, incoming).nextDraft)
    setPane('chat')
  }, [botId, props.initialPrefillPrompt])

  // 接收跨 Bot ForwardBlock 预填（绝不自动发送）
  useEffect(() => {
    const pending = props.pendingForwardPrefill
    if (pending === undefined || pending === null || pending.botId !== botId) return
    setDraft(pending.text)
    setPane('chat')
    props.onConsumeForwardPrefill?.(pending.seq)
    window.setTimeout(() => composerRef.current?.focus(), 10)
  }, [botId, props.onConsumeForwardPrefill, props.pendingForwardPrefill])

  const { flows, flowRuns, runFlowNow: handleRunFlowNow } = useMobileBotFlows({
    botId,
    connection,
    online,
    runAction: session.runAction,
    onToast,
  })

  const { botScopedChatsByDevice, taskStats } = useMemo(() => {
    const merged = mergeBotBoardTasksIntoMobileChats(props.chatsByDevice ?? {}, session.board?.activeTasks, bot, allBots)
    const scoped = filterMobileChatsForBot(merged, bot, allBots)
    return { botScopedChatsByDevice: scoped, taskStats: summarizeMobileBotTasks(scoped) }
  }, [allBots, bot, props.chatsByDevice, session.board?.activeTasks])

  const isRunning = online && session.summary?.turnState === 'running'
  const ready = online && props.canWrite
  const actionDisabled = !ready || session.loading || session.busyAction || session.unsupported
  const hasContextToClear = session.entries.length > 0 || isRunning || session.queue.length > 0 || session.streamingText.length > 0

  const focusComposer = useCallback(() => {
    window.setTimeout(() => composerRef.current?.focus(), 10)
  }, [])
  const openChatPane = useCallback(() => setPane('chat'), [])

  const decisions = useMobileBotDecisions({
    connection,
    adaptedConn,
    hostDeviceId,
    resolvedBotId: botId,
    scope: BOT_DEVICE_SCOPE,
    online,
    canWrite: props.canWrite,
    isRunning,
    sending,
    setSending,
    session,
    fallbackConfirmations: props.fallbackConfirmations,
    bridge,
    pinToBottom: scroll.pinToBottom,
    startReply: reply.startReply,
    setDraft,
    openChatPane,
    focusComposer,
    onToast,
  })

  useMobileBotNotificationFocus({
    ...(props.focusReportSeq !== undefined ? { focusReportSeq: props.focusReportSeq } : {}),
    ...(props.focusConfirmationId !== undefined ? { focusConfirmationId: props.focusConfirmationId } : {}),
    ...(props.focusNonce !== undefined ? { focusNonce: props.focusNonce } : {}),
    loading: session.loading,
    entries: session.entries,
    confirmations: decisions.effectiveConfirmations,
    onOpenChatPane: openChatPane,
    onJumpToSeq: reply.jumpToSeq,
  })

  const activeTaskIds = useMemo<ReadonlySet<string> | undefined>(
    () => (session.board != null ? new Set(session.board.activeTasks.map(t => t.chatId)) : undefined),
    [session.board],
  )
  const triggerContext = useMemo(
    () => buildMobileBotTriggerContext({ session, hostDeviceId, actionDisabled, onOpenTask: props.onOpenTask, onToast }),
    [actionDisabled, hostDeviceId, onToast, props.onOpenTask, session],
  )

  const handleStopTask = useCallback(async (chatId: string, targetDeviceId?: string): Promise<void> => {
    if (connection === null) return
    try {
      await connection.interruptChat(targetDeviceId ?? hostDeviceId, chatId)
      onToast('已发送停止指令')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '停止任务失败')
    }
  }, [connection, hostDeviceId, onToast])

  const handleSelectModel = useCallback((modelSelection: HostAgentModelSelection): void => {
    if (adaptedConn === null) return
    void session.runAction(async isStillCurrent => {
      const res = await adaptedConn.hostAgent.configure(hostDeviceId, { scope: BOT_DEVICE_SCOPE, modelSelection })
      if (isStillCurrent()) session.setSummary(res.summary)
    }, '已更新模型')
  }, [adaptedConn, hostDeviceId, session])

  const handleCompress = useCallback((): void => {
    if (adaptedConn === null) return
    void session.runAction(async isStillCurrent => {
      const res = await adaptedConn.hostAgent.compress(hostDeviceId, BOT_DEVICE_SCOPE)
      if (!isStillCurrent()) return
      session.setSummary(prev => (prev ? { ...prev, compression: res.compression } : prev))
      onToast(formatHostCompressToast(res))
    })
  }, [adaptedConn, hostDeviceId, onToast, session])

  const handleContinueTurn = useCallback(async (stopKind: HostAgentStopKind, entrySeq?: number): Promise<void> => {
    if (!ready || adaptedConn === null || sending) return
    if (isRunning && !session.queueSupported) return
    const qKey = entrySeq !== undefined ? continueQueueKey(entrySeq) : undefined
    if (qKey !== undefined && decisions.queuedIds.has(qKey)) return
    scroll.pinToBottom()
    const prompt = continuePromptForStopKind(stopKind)
    const opts = buildQuickQueueSendOptions(session.queueSupported)
    const originScopeKey = session.scopeKey; const originConn = adaptedConn; const originBotId = botId
    await session.runAction(async () => {
      const res = await originConn.hostAgent.send(hostDeviceId, BOT_DEVICE_SCOPE, prompt, undefined, undefined, opts)
      session.recordSendReceipt({ connection: originConn, scopeKey: originScopeKey, resolvedBotId: originBotId, text: prompt, ...(opts !== undefined ? { delivery: opts.delivery, clientMessageId: opts.clientMessageId } : {}), res })
      if (res?.outcome === 'queued') {
        if (qKey !== undefined && opts !== undefined) decisions.markQueued(qKey, opts.clientMessageId)
        onToast(CHAT_UI.sendQueued)
      }
    })
  }, [adaptedConn, decisions, hostDeviceId, isRunning, onToast, ready, scroll, sending, session])

  const handleRequestClear = useCallback((): void => {
    setMenuOpen(false)
    if (!online || !props.canWrite || session.clearing) return
    if (!hasContextToClear) {
      if (isClearCommand(draft)) {
        setDraft('')
        writeChatDraft(draftKey, '')
      }
      onToast('当前上下文已为空')
      return
    }
    setClearConfirmOpen(true)
  }, [draft, draftKey, hasContextToClear, onToast, online, props.canWrite, session.clearing])

  const handleConfirmClear = async (): Promise<void> => {
    const ok = await session.clearContext()
    setClearConfirmOpen(false)
    if (!ok) return
    if (isClearCommand(draft)) {
      setDraft('')
      writeChatDraft(draftKey, '')
    }
    images.clear()
    reply.clearReply()
    bridge.haptic('light')
    onToast('已清空会话上下文')
  }

  const handleSend = async (delivery?: HostAgentDelivery, clientMessageId?: string): Promise<boolean> => {
    const text = draft.trim()
    if (images.attachments.length === 0 && isClearCommand(text)) { handleRequestClear(); return false }
    if ((!text && images.attachments.length === 0) || !online || adaptedConn === null || sending) return false
    if (images.uploading) { onToast('图片正在上传，请稍候…'); return false }
    const originBotId = botId; const originScopeKey = session.scopeKey; const originConn = adaptedConn
    setSending(true); scroll.pinToBottom()
    try {
      const attachments = images.attachments.length > 0 ? images.attachments : undefined
      const replyContext = reply.replyTo ?? undefined
      const opts = delivery !== undefined ? { delivery, ...(clientMessageId !== undefined ? { clientMessageId } : {}) } : undefined
      const res = await originConn.hostAgent.send(hostDeviceId, BOT_DEVICE_SCOPE, text, attachments, replyContext, opts)
      session.recordSendReceipt({ connection: originConn, scopeKey: originScopeKey, resolvedBotId: originBotId, text, ...(attachments !== undefined ? { attachments } : {}), ...(replyContext !== undefined ? { replyTo: replyContext } : {}), ...(delivery !== undefined ? { delivery } : {}), ...(clientMessageId !== undefined ? { clientMessageId } : {}), res })
      if (delivery !== undefined) {
        if (res.outcome === 'queued') onToast(delivery === 'steer' ? '后台事件处理中，已转为排队' : CHAT_UI.sendQueued)
        else if (res.outcome === 'steered') onToast(CHAT_UI.sendSteerQueued)
      }
      writeChatDraft(draftKey, '')
      if (botIdRef.current === originBotId) { setDraft(''); images.clear(); reply.clearReply() }
      bridge.haptic('light')
      return true
    } catch (err) {
      onToast(err instanceof Error ? err.message : '发送失败')
      return false
    } finally {
      if (botIdRef.current === originBotId) setSending(false)
    }
  }

  const handlePrefillFromChild = useCallback((text: string) => {
    setDraft(prev => mergeForwardDraft(prev, text).nextDraft)
    setPane('chat')
    focusComposer()
  }, [focusComposer])

  const handleQuoteTask = useCallback((replyTo: HostAgentReplyContext) => {
    reply.startReply(replyTo)
    setPane('chat')
    focusComposer()
    bridge.haptic('light')
    onToast(`已引用任务「${replyTo.taskRef?.title ?? '任务'}」`)
  }, [bridge, focusComposer, onToast, reply])

  const messageListProps = buildMobileBotMessageListProps({
    title: bot?.name ?? botId, sessionKey: `bot:${botId}`, restoreAnchorSeq: scroll.restoreAnchorSeq,
    hostDevice, hostDeviceId, online, ready, isRunning, connection, session,
    olderSentinelRef: scroll.olderSentinelRef,
    onTriggerLoadOlder: scroll.triggerLoadOlder,
    activeTaskIds,
    triggerContext, confirmationActions: decisions.confirmationActions, queuedIds: decisions.queuedIds,
    highlightedSeq: reply.highlightedSeq,
    onReplyToEntry: reply.replyToEntry,
    onJumpToSeq: seq => void reply.jumpToSeq(seq),
    onOpenTask: props.onOpenTask,
    onStopTask: handleStopTask,
    onContinueTurn: handleContinueTurn,
    loadImage,
    onOpenFile: filePreview.openFile,
    onDownloadAttachment: target => downloadRemoteAttachment(connection, hostDeviceId, target, onToast),
    onPreviewImage: (url, path) => setLightbox({ url, path }),
  })

  return (
    <div
      className={`m-workspace${enterAnim ? ` ${enterAnim}` : ''}`}
      data-testid="mobile-bot-workspace"
      data-switch-dir={props.switchDirection ?? undefined}
    >
      <MobileBotWorkspaceHeader
        bot={bot} botId={botId} offline={offline} isRunning={isRunning} online={online}
        canWrite={props.canWrite} pane={pane} pendingConfirmCount={decisions.totalPendingCount}
        taskPendingApprovalCount={taskStats.pendingApprovalCount} taskActiveCount={taskStats.activeCount}
        hasCustomPages={customPane.hasCustomPages} customPagesHasBadge={customPane.customPagesHasBadge}
        {...(session.summary?.resolvedModel !== undefined ? { resolvedModel: session.summary.resolvedModel } : {})}
        {...(props.showBack !== undefined ? { showBack: props.showBack } : {})}
        {...(props.onBack !== undefined ? { onBack: props.onBack } : {})}
        onOpenMenu={() => setMenuOpen(true)} onOpenPane={openPane}
      />

      <div
        ref={viewportRef}
        className="m-swipe-viewport"
        data-testid="mobile-bot-pane-stage"
        data-active-pane={pane}
        data-swipe-dragging={swipe.dragging ? 'true' : undefined}
        {...swipe.bind}
      >
        <div
          ref={trackRef}
          className={`m-swipe-track${swipe.dragging ? ' dragging' : ''}`}
          data-testid="mobile-bot-swipe-track"
          style={{ transform: swipe.trackTransform }}
        >
          <section className="m-swipe-pane" aria-hidden={pane !== 'chat'} data-testid="mobile-bot-pane-chat-slot">
            <MobileBotChatPane
              visible={pane === 'chat'} botLabel={bot?.name ?? botId} offline={offline} online={online}
              canWrite={props.canWrite} isRunning={isRunning} aborting={session.aborting} sending={sending}
              messageListProps={messageListProps}
              decisionDockProps={{
                pendingDecisions: decisions.pendingDecisions, confirmations: decisions.effectiveConfirmations,
                confirmBatch: decisions.confirmBatch, pendingConfirmCount: decisions.pendingConfirmCount,
                canWrite: props.canWrite, online, isRunning, queueSupported: session.queueSupported,
                queuedIds: decisions.queuedIds, confirmBusy: decisions.confirmBusy,
                confirmingItemId: decisions.confirmingItemId, busyDecisionKey: decisions.busyDecisionKey,
                onApproveDecision: decisions.handleApproveDecision, onAnswerDecision: decisions.handleAnswerDecision,
                onCancelDecision: decisions.handleCancelDecision, onConfirmSingle: decisions.handleConfirmSingle,
                onConfirmRecommendedAll: () => void decisions.handleConfirmRecommendedAll(),
                onPrefillConfirm: decisions.handlePrefillConfirmation, onReplyConfirm: decisions.handleReplyConfirmation,
                onOpenTask: props.onOpenTask,
              }}
              scrollRef={scroll.listRef} onScroll={scroll.handleScroll} showJumpBottom={scroll.showJumpBottom}
              unreadCount={scroll.unreadCount} onJumpToBottom={scroll.jumpToBottom} draft={draft}
              replyTo={reply.replyTo} availableTasks={session.board?.activeTasks ?? []}
              images={images.images} hasAttachments={images.attachments.length > 0}
              queue={session.queue} queueSupported={session.queueSupported}
              fileInputRef={fileInputRef} composerRef={composerRef}
              onCancelReply={reply.clearReply} onJumpToReplySeq={seq => void reply.jumpToSeq(seq)}
              onChangeReplyTask={reply.changeReplyTask} onAddImages={files => images.add(files)}
              onRemoveImage={id => images.remove(id)} onDraftChange={setDraft}
              onRequestClear={handleRequestClear} onAbortTurn={() => void session.abortTurn()}
              onSend={handleSend} onQueueEdit={session.queueEdit}
            />
          </section>

          <section className="m-swipe-pane" aria-hidden={pane !== 'display'} data-testid="mobile-bot-pane-display-slot">
            {displayMounted || pane === 'display' ? (
              <div className="m-bot-pane" data-testid="mobile-bot-pane-display">
                {bot !== undefined ? (
                  <MobileBotDisplayPane
                    bot={bot} allBots={allBots} devices={props.devices} projects={props.projects}
                    chatsByDevice={botScopedChatsByDevice} connection={connection} connectionOpen={connectionOpen}
                    online={online} canWrite={props.canWrite}
                    {...(props.now !== undefined ? { now: props.now } : {})}
                    board={session.board} flows={flows} flowRuns={flowRuns} busyAction={session.busyAction}
                    {...(props.initialMissionDataByChatId !== undefined ? { initialMissionDataByChatId: props.initialMissionDataByChatId } : {})}
                    {...(props.chatApprovalPreviews !== undefined ? { chatApprovalPreviews: props.chatApprovalPreviews } : {})}
                    {...(props.enabledEnginesByDevice !== undefined ? { enabledEnginesByDevice: props.enabledEnginesByDevice } : {})}
                    {...(props.ideaRefreshNonce !== undefined ? { ideaRefreshNonce: props.ideaRefreshNonce } : {})}
                    onPrefillChat={handlePrefillFromChild}
                    onOpenChat={(deviceId, chat) => (props.onOpenChat !== undefined ? props.onOpenChat(deviceId, chat) : props.onOpenTask(chat.chatId, chat.projectPath ?? chat.cwd, deviceId))}
                    {...(props.onOpenMission !== undefined ? { onOpenMission: props.onOpenMission } : {})}
                    onOpenTask={props.onOpenTask} onQuoteTask={handleQuoteTask}
                    {...(props.onCreateChat !== undefined ? { onCreateChat: props.onCreateChat } : {})}
                    {...(props.onQuickApproveChat !== undefined ? { onQuickApproveChat: props.onQuickApproveChat } : {})}
                    onOpenQuickIdea={props.onOpenQuickIdea} onRunFlowNow={handleRunFlowNow}
                    onReloadBoard={() => session.reloadAll()}
                    {...(props.onRefreshChats !== undefined ? { onRefreshChats: props.onRefreshChats } : {})}
                    onToast={onToast}
                  />
                ) : (
                  <div className="m-scroll"><div className="muted small" style={{ textAlign: 'center', marginTop: 32 }}>未找到该 Bot 定义（{botId}）。</div></div>
                )}
              </div>
            ) : null}
          </section>

          {customPane.hasCustomPages ? (
            <section className="m-swipe-pane" aria-hidden={pane !== 'custom'} data-testid="mobile-bot-pane-custom-slot">
              {customPane.customMounted || pane === 'custom' ? (
                <div className="m-bot-pane" data-testid="mobile-bot-pane-custom">
                  {bot !== undefined ? (
                    <MobileBotCustomPagesPane
                      bot={bot} allBots={allBots} devices={props.devices} projects={props.projects} connection={connection} online={online} canWrite={props.canWrite}
                      board={session.board} flows={flows}
                      triggers={session.triggers} memorySummary={session.memoryDraft}
                      uiPages={customPane.uiPages} activePageId={customPane.resolvedCustomPage?.id ?? null}
                      onSelectPage={customPane.selectCustomPage} hidden={pane !== 'custom'}
                      edgeBackBind={swipe.edgeBackBind} edgeHandleRef={swipe.edgeHandleRef} externalSwipe={swipe.externalSwipe}
                      onBackToOverview={() => openPane('display')}
                      onPrefillChat={handlePrefillFromChild} onOpenTask={props.onOpenTask} onRunFlowNow={handleRunFlowNow}
                    />
                  ) : null}
                </div>
              ) : pane === 'display' && swipe.dragging && swipe.dragDirection === 'left' ? (
                <MobileBotCustomPageSkeleton page={customPane.resolvedCustomPage} />
              ) : null}
            </section>
          ) : null}
        </div>
      </div>

      <MobileBotActionSheets
        menuOpen={menuOpen} clearConfirmOpen={clearConfirmOpen} isRunning={isRunning}
        clearing={session.clearing} models={session.models}
        {...(session.summary?.modelSelection !== undefined ? { modelSelection: session.summary.modelSelection } : {})}
        {...(session.summary?.resolvedModel !== undefined ? { resolvedModel: session.summary.resolvedModel } : {})}
        {...(session.summary?.compression !== undefined ? { compression: session.summary.compression } : {})}
        busyAction={session.busyAction}
        onSelectModel={handleSelectModel} onCompress={handleCompress}
        onOpenQuickIdea={() => props.onOpenQuickIdea(botId)}
        onCloseMenu={() => setMenuOpen(false)} onRequestClear={handleRequestClear}
        onCloseClearConfirm={() => setClearConfirmOpen(false)} onConfirmClear={() => void handleConfirmClear()}
      />

      <MobileFilePreviewLayer
        connection={connection} connectionOpen={online} deviceId={hostDeviceId}
        target={filePreview.active ?? null} canGoBack={filePreview.canGoBack}
        loadImage={loadImage} onOpenFile={filePreview.openFile}
        onGoBack={filePreview.goBack} onClose={filePreview.close} onToast={onToast}
      />
      <MobileChatLightbox lightbox={lightbox} onClose={() => setLightbox(null)} />
    </div>
  )
}
