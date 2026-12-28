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
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { createBotConnectionAdapter } from '../components/bot/botConnectionAdapter'
import type { PendingBotForward } from '../components/chat/BotForwardContext'
import { useChatImages } from '../components/chat/chatImages'
import { formatTokenCount } from '../components/chat/formatTokens'
import { isClearCommand } from '../components/hostAgent/ClearContextConfirmModal'
import { useHostAgentFilePreview } from '../components/hostAgent/HostAgentFilePreviewModal'
import { buildQuickQueueSendOptions, continueQueueKey } from '../components/hostAgent/hostAgentQuickSend'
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
  MobileBotSwitcherSheet,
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
import { MobileBotDisplayPane } from './MobileBotDisplayPane'
import { MobileChatLightbox } from './MobileChatMessageItem'
import { MobileFilePreviewLayer } from './MobileFilePreviewLayer'
import {
  filterMobileChatsForBot,
  mergeBotBoardTasksIntoMobileChats,
  summarizeMobileBotTasks,
} from './mobileShellHelpers'
import { useMobileBotDecisions } from './useMobileBotDecisions'
import { useHorizontalTabSwipe } from './useHorizontalTabSwipe'

const BOT_DEVICE_SCOPE: HostAgentScope = { kind: 'device' }
const BOT_WORKSPACE_PANES: readonly BotWorkspacePane[] = ['chat', 'display']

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
  onBack: () => void
  onSwitchBot: (botId: string) => void
  onOpenChat?: (deviceId: string, chat: ChatSummary) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onCreateChat?: (deviceId: string, cwd: string, engine: ChatEngine, firstMessage: string) => Promise<void>
  onQuickApproveChat?: (deviceId: string, chat: ChatSummary, decision: 'once' | 'reject') => Promise<void>
  onOpenQuickIdea: (botId: string) => void
  onRefreshChats?: (deviceId: string) => void
  onToast: (message: string) => void
}

/**
 * 移动端全屏 Bot 工作区：
 * - 顶栏：返回按钮 + Bot 切换胶囊（弹出快速切换 Bot Bottom Sheet）+ 在线态指示点；
 * - 顶部同维度 2-Tab 切换：`💬 对话` | `🧩 展示区`，采用懒挂载 + `display: none` 保活（零重载）；
 * - 对话分栏：经 `MobileBotChatPane` 复用桌面端 `HostAgentMessageList`、`useHostAgentScrollWindow` 与 `useHostAgentReply`，按 `botDraftKey(bot.id)` 隔离草稿；
 * - 展示区分栏：由 `MobileBotDisplayPane` 承载（概览并入任务与 Mission、折叠 Idea / Flows 与自定义页）。
 */
export function MobileBotWorkspace(props: MobileBotWorkspaceProps): ReactNode {
  const { bot, botId, allBots, botSummaries, offlineBotIds, connection, connectionOpen, onToast } = props
  const bridge = useMemo(() => getClientBridge(), [])
  const [pane, setPane] = useState<BotWorkspacePane>('chat')
  const [displayMounted, setDisplayMounted] = useState(false)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [lightbox, setLightbox] = useState<{ url: string; path: string } | null>(null)
  const [sending, setSending] = useState(false)
  const [flows, setFlows] = useState<ScenarioFlow[]>([])
  const [flowRuns, setFlowRuns] = useState<ScenarioFlowRunRecord[]>([])

  const hostDeviceId = bot?.hostDeviceId ?? ''
  const hostDevice = useMemo(() => props.devices.find(d => d.deviceId === hostDeviceId), [hostDeviceId, props.devices])
  const filePreview = useHostAgentFilePreview({
    resetKey: `bot:${botId}`,
    resolveBaseDir: () => hostDevice?.home,
  })

  const openPane = useCallback((next: BotWorkspacePane): void => {
    setPane(next)
    if (next === 'display') setDisplayMounted(true)
  }, [])

  const swipe = useHorizontalTabSwipe({
    tabs: BOT_WORKSPACE_PANES,
    activeTab: pane,
    onChangeTab: openPane,
    disabled: switcherOpen || menuOpen || clearConfirmOpen || filePreview.active !== undefined || lightbox !== null,
    onSwitch: () => bridge.haptic('light'),
  })
  const paneEnterClass =
    swipe.enterDirection === 'from-right'
      ? 'm-bot-pane-enter-from-right'
      : swipe.enterDirection === 'from-left'
        ? 'm-bot-pane-enter-from-left'
        : ''

  const draftKey = botDraftKey(botId)
  const [draft, setDraft] = useState(() => readChatDraft(draftKey))
  const prevDraftKeyRef = useRef(draftKey)
  const appliedInitialPrefillRef = useRef<string | undefined>(undefined)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  const offline = offlineBotIds.has(botId) || (hostDevice !== undefined && hostDevice.status !== 'online')
  const online = connection !== null && connectionOpen && !offline && bot !== undefined

  const adaptedConn = useMemo(() => (bot !== undefined ? createBotConnectionAdapter(connection, bot.id, bot.hostDeviceId) : null), [bot, connection])

  const session = useHostAgentSession({
    enabled: online,
    connection: adaptedConn,
    deviceId: hostDeviceId,
    scope: BOT_DEVICE_SCOPE,
    botId,
    onToast,
  })

  const images = useChatImages({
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

  // 切换 Bot 时按 `bot:${botId}` 严格隔离草稿，不串线
  useEffect(() => {
    if (prevDraftKeyRef.current !== draftKey) {
      prevDraftKeyRef.current = draftKey
      setDraft(readChatDraft(draftKey))
      setPane('chat')
      setDisplayMounted(false)
      setMenuOpen(false)
      setClearConfirmOpen(false)
      images.clear()
      return
    }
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

  // 加载 Flows
  const reloadFlows = useCallback(async () => {
    if (!online || connection?.bot?.listFlows === undefined) return
    try {
      const res = await connection.bot.listFlows(botId)
      setFlows(res.flows)
      setFlowRuns(res.recentRuns)
    } catch {
      // 静默降级至 session.crons
    }
  }, [botId, connection, online])

  useEffect(() => {
    void reloadFlows()
  }, [reloadFlows])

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
      onToast(`已压缩上下文，当前约 ${formatTokenCount(res.compression.estimatedTokens)} tokens`)
    })
  }, [adaptedConn, hostDeviceId, onToast, session])

  const handleContinueTurn = useCallback(async (stopKind: HostAgentStopKind, entrySeq?: number): Promise<void> => {
    if (!ready || adaptedConn === null || sending) return
    if (isRunning && !session.queueSupported) return
    const qKey = entrySeq !== undefined ? continueQueueKey(entrySeq) : undefined
    if (qKey !== undefined && decisions.queuedIds.has(qKey)) return
    scroll.pinToBottom()
    const opts = buildQuickQueueSendOptions(session.queueSupported)
    await session.runAction(async () => {
      const res = await adaptedConn.hostAgent.send(hostDeviceId, BOT_DEVICE_SCOPE, continuePromptForStopKind(stopKind), undefined, undefined, opts)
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

  const handleSend = async (
    delivery?: HostAgentDelivery,
    clientMessageId?: string,
  ): Promise<boolean> => {
    const text = draft.trim()
    if (images.attachments.length === 0 && isClearCommand(text)) {
      handleRequestClear()
      return false
    }
    if ((!text && images.attachments.length === 0) || !online || adaptedConn === null || sending) {
      return false
    }
    if (images.uploading) {
      onToast('图片正在上传，请稍候…')
      return false
    }
    setSending(true)
    scroll.pinToBottom()
    try {
      const attachments = images.attachments.length > 0 ? images.attachments : undefined
      const replyContext = reply.replyTo ?? undefined
      const opts = delivery !== undefined ? { delivery, ...(clientMessageId !== undefined ? { clientMessageId } : {}) } : undefined
      const res = await adaptedConn.hostAgent.send(hostDeviceId, BOT_DEVICE_SCOPE, text, attachments, replyContext, opts)
      if (delivery !== undefined) {
        if (res.outcome === 'queued') onToast(delivery === 'steer' ? '后台事件处理中，已转为排队' : CHAT_UI.sendQueued)
        else if (res.outcome === 'steered') onToast(CHAT_UI.sendSteerQueued)
      }
      setDraft('')
      writeChatDraft(draftKey, '')
      images.clear()
      reply.clearReply()
      bridge.haptic('light')
      return true
    } catch (err) {
      onToast(err instanceof Error ? err.message : '发送失败')
      return false
    } finally {
      setSending(false)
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

  const handleRunFlowNow = useCallback(async (flowId: string): Promise<void> => {
    if (!online || connection?.bot?.runFlowNow === undefined) return
    await session.runAction(async () => {
      const res = await connection.bot.runFlowNow(botId, flowId)
      await reloadFlows()
      onToast(
        res.accepted === false || res.run.status === 'skipped'
          ? (res.run.preflightReason ?? 'Flow 正在运行中，已跳过本次触发')
          : '已在后台启动 Flow',
      )
    })
  }, [botId, connection, onToast, online, reloadFlows, session])

  const switchableBots = useMemo(() => allBots.filter(b => b.archived !== true), [allBots])

  const messageListProps = buildMobileBotMessageListProps({
    title: bot?.name ?? botId,
    hostDevice,
    hostDeviceId,
    online,
    ready,
    isRunning,
    connection,
    session,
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
    onPreviewImage: (url, path) => setLightbox({ url, path }),
  })

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-bot-workspace"
      {...swipe.bind}
    >
      <MobileBotWorkspaceHeader
        bot={bot}
        botId={botId}
        offline={offline}
        isRunning={isRunning}
        online={online}
        canWrite={props.canWrite}
        pane={pane}
        pendingConfirmCount={decisions.totalPendingCount}
        taskPendingApprovalCount={taskStats.pendingApprovalCount}
        taskActiveCount={taskStats.activeCount}
        onBack={props.onBack}
        onOpenSwitcher={() => setSwitcherOpen(true)}
        onOpenMenu={() => setMenuOpen(true)}
        onOpenPane={openPane}
      />

      <div
        className="m-bot-pane-stage"
        data-testid="mobile-bot-pane-stage"
        data-swipe-dragging={swipe.dragging ? 'true' : undefined}
        style={swipe.offsetX !== 0 ? { transform: `translate3d(${swipe.offsetX}px, 0, 0)` } : undefined}
      >
        <MobileBotChatPane
          visible={pane === 'chat'}
          paneClassName={pane === 'chat' ? paneEnterClass : ''}
        botLabel={bot?.name ?? botId}
        offline={offline}
        online={online}
        canWrite={props.canWrite}
        isRunning={isRunning}
        aborting={session.aborting}
        sending={sending}
        messageListProps={messageListProps}
        decisionDockProps={{
          pendingDecisions: decisions.pendingDecisions,
          confirmations: decisions.effectiveConfirmations,
          confirmBatch: decisions.confirmBatch,
          pendingConfirmCount: decisions.pendingConfirmCount,
          canWrite: props.canWrite, online, isRunning, queueSupported: session.queueSupported, queuedIds: decisions.queuedIds,
          confirmBusy: decisions.confirmBusy,
          confirmingItemId: decisions.confirmingItemId,
          busyDecisionKey: decisions.busyDecisionKey,
          onApproveDecision: decisions.handleApproveDecision,
          onAnswerDecision: decisions.handleAnswerDecision,
          onCancelDecision: decisions.handleCancelDecision,
          onConfirmSingle: decisions.handleConfirmSingle,
          onConfirmRecommendedAll: () => void decisions.handleConfirmRecommendedAll(),
          onPrefillConfirm: decisions.handlePrefillConfirmation,
          onReplyConfirm: decisions.handleReplyConfirmation,
          onOpenTask: props.onOpenTask,
        }}
        scrollRef={scroll.listRef}
        onScroll={scroll.handleScroll}
        showJumpBottom={scroll.showJumpBottom}
        unreadCount={scroll.unreadCount}
        onJumpToBottom={scroll.jumpToBottom}
        draft={draft}
        replyTo={reply.replyTo}
        availableTasks={session.board?.activeTasks ?? []}
        images={images.images}
        hasAttachments={images.attachments.length > 0}
        queue={session.queue}
        queueSupported={session.queueSupported}
        fileInputRef={fileInputRef}
        composerRef={composerRef}
        onCancelReply={reply.clearReply}
        onJumpToReplySeq={seq => void reply.jumpToSeq(seq)}
        onChangeReplyTask={reply.changeReplyTask}
        onAddImages={files => images.add(files)}
        onRemoveImage={id => images.remove(id)}
        onDraftChange={setDraft}
        onRequestClear={handleRequestClear}
        onAbortTurn={() => void session.abortTurn()}
        onSend={handleSend}
        onQueueEdit={session.queueEdit}
      />

      {displayMounted || pane === 'display' ? (
        <div
          className={`m-bot-pane${pane === 'display' && paneEnterClass ? ` ${paneEnterClass}` : ''}`}
          style={{ display: pane === 'display' ? 'flex' : 'none' }}
          data-testid="mobile-bot-pane-display"
        >
          {bot !== undefined ? (
            <MobileBotDisplayPane
              bot={bot}
              allBots={allBots}
              devices={props.devices}
              projects={props.projects}
              chatsByDevice={botScopedChatsByDevice}
              connection={connection}
              connectionOpen={connectionOpen}
              online={online}
              canWrite={props.canWrite}
              hidden={pane !== 'display'}
              now={props.now ?? Date.now()}
              board={session.board}
              crons={session.crons}
              flows={flows}
              flowRuns={flowRuns}
              busyAction={session.busyAction}
              {...(props.initialMissionDataByChatId !== undefined ? { initialMissionDataByChatId: props.initialMissionDataByChatId } : {})}
              {...(props.chatApprovalPreviews !== undefined ? { chatApprovalPreviews: props.chatApprovalPreviews } : {})}
              {...(props.enabledEnginesByDevice !== undefined ? { enabledEnginesByDevice: props.enabledEnginesByDevice } : {})}
              {...(props.ideaRefreshNonce !== undefined ? { ideaRefreshNonce: props.ideaRefreshNonce } : {})}
              onPrefillChat={handlePrefillFromChild}
              onOpenChat={(deviceId, chat) =>
                props.onOpenChat !== undefined
                  ? props.onOpenChat(deviceId, chat)
                  : props.onOpenTask(chat.chatId, chat.projectPath ?? chat.cwd, deviceId)
              }
              onOpenTask={props.onOpenTask}
              onQuoteTask={handleQuoteTask}
              {...(props.onCreateChat !== undefined ? { onCreateChat: props.onCreateChat } : {})}
              {...(props.onQuickApproveChat !== undefined ? { onQuickApproveChat: props.onQuickApproveChat } : {})}
              onOpenQuickIdea={props.onOpenQuickIdea}
              onRunFlowNow={handleRunFlowNow}
              onReloadBoard={() => session.reloadAll()}
              {...(props.onRefreshChats !== undefined ? { onRefreshChats: props.onRefreshChats } : {})}
              onToast={onToast}
            />
          ) : (
            <div className="m-scroll">
              <div className="muted small" style={{ textAlign: 'center', marginTop: 32 }}>
                未找到该 Bot 定义（{botId}）。
              </div>
            </div>
          )}
        </div>
      ) : null}
      </div>

      <MobileBotActionSheets
        menuOpen={menuOpen} clearConfirmOpen={clearConfirmOpen} isRunning={isRunning}
        clearing={session.clearing} models={session.models}
        {...(session.summary?.modelSelection !== undefined ? { modelSelection: session.summary.modelSelection } : {})}
        {...(session.summary?.resolvedModel !== undefined ? { resolvedModel: session.summary.resolvedModel } : {})}
        {...(session.summary?.compression !== undefined ? { compression: session.summary.compression } : {})}
        busyAction={session.busyAction}
        onSelectModel={handleSelectModel} onCompress={handleCompress}
        onCloseMenu={() => setMenuOpen(false)} onRequestClear={handleRequestClear}
        onCloseClearConfirm={() => setClearConfirmOpen(false)} onConfirmClear={() => void handleConfirmClear()}
      />

      <MobileBotSwitcherSheet
        open={switcherOpen} activeBotId={botId} bots={switchableBots}
        botSummaries={botSummaries} offlineBotIds={offlineBotIds}
        onClose={() => setSwitcherOpen(false)} onSelectBot={props.onSwitchBot}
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
