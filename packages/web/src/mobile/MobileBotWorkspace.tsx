import {
  type BotDefinition,
  type ChatEngine,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentScope,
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
import { buildConfirmationReplyContext } from '../components/hostAgent/HostAgentConfirmationActions'
import { isClearCommand } from '../components/hostAgent/ClearContextConfirmModal'
import { useHostAgentSession } from '../components/hostAgent/useHostAgentSession'
import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge } from '../lib/clientBridge'
import { botDraftKey, mergeForwardDraft, readChatDraft, writeChatDraft } from '../state/persistence'
import { StatusDot } from '../ui'
import { MobileBotActionSheets, MobileBotSwitcherSheet } from './MobileBotActionSheets'
import { MobileBotChatPane } from './MobileBotChatPane'
import { MobileBotDisplayPane } from './MobileBotDisplayPane'
import { classifyHostAttentionBatchAction } from './MobileInboxView'
import { filterMobileChatsForBot, summarizeMobileBotTasks } from './mobileShellHelpers'
import { MobileTasksView } from './MobileTasksView'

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
  pendingForwardPrefill?: PendingBotForward | null
  onConsumeForwardPrefill?: (seq: number) => void
  ideaRefreshNonce?: number
  onBack: () => void
  onSwitchBot: (botId: string) => void
  onOpenChat?: (deviceId: string, chat: ChatSummary) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onCreateChat?: (
    deviceId: string,
    cwd: string,
    engine: ChatEngine,
    firstMessage: string,
  ) => Promise<void>
  onQuickApproveChat?: (
    deviceId: string,
    chat: ChatSummary,
    decision: 'once' | 'reject',
  ) => Promise<void>
  onOpenQuickIdea: (botId: string) => void
  onToast: (message: string) => void
}

function botIcon(bot: BotDefinition | undefined): string {
  if (bot?.avatar?.trim()) return bot.avatar.trim()
  return bot?.kind === 'starhive' ? '✦' : '🤖'
}

type BotWorkspacePane = 'chat' | 'tasks' | 'display'

/**
 * 移动端全屏 Bot 工作区：
 * - 顶栏：返回按钮 + Bot 切换胶囊（弹出快速切换 Bot Bottom Sheet）+ 在线态指示点；
 * - 顶部同维度 3-Tab 切换：`💬 对话` | `📋 任务` | `🧩 展示区`，采用懒挂载 + `display: none` 保活（零重载）；
 * - 对话分栏：复用 `createBotConnectionAdapter`、`useHostAgentSession`、`MarkdownView`，按 `botDraftKey(bot.id)` 隔离草稿；
 * - 任务分栏：复用 `MobileTasksView`（embedded + 按 Bot 过滤 + 预选宿主节点）；
 * - 展示区分栏：由 `MobileBotDisplayPane` 承载（概览 / Idea / Flows / 自定义页）。
 */
export function MobileBotWorkspace(props: MobileBotWorkspaceProps): ReactNode {
  const { bot, botId, allBots, botSummaries, offlineBotIds, connection, connectionOpen, onToast } = props
  const bridge = useMemo(() => getClientBridge(), [])
  const [pane, setPane] = useState<BotWorkspacePane>('chat')
  const [mountedPanes, setMountedPanes] = useState<{ tasks: boolean; display: boolean }>({
    tasks: false,
    display: false,
  })
  const paneRef = useRef<BotWorkspacePane>(pane)
  paneRef.current = pane
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [flows, setFlows] = useState<ScenarioFlow[]>([])
  const [flowRuns, setFlowRuns] = useState<ScenarioFlowRunRecord[]>([])

  const openPane = useCallback((next: BotWorkspacePane): void => {
    setPane(next)
    if (next === 'tasks') {
      setMountedPanes(prev => (prev.tasks ? prev : { ...prev, tasks: true }))
    } else if (next === 'display') {
      setMountedPanes(prev => (prev.display ? prev : { ...prev, display: true }))
    }
  }, [])

  const draftKey = botDraftKey(botId)
  const [draft, setDraft] = useState(() => readChatDraft(draftKey))
  const prevDraftKeyRef = useRef(draftKey)
  const appliedInitialPrefillRef = useRef<string | undefined>(undefined)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  const hostDeviceId = bot?.hostDeviceId ?? ''
  const hostDevice = useMemo(
    () => props.devices.find(d => d.deviceId === hostDeviceId),
    [hostDeviceId, props.devices],
  )
  const offline = offlineBotIds.has(botId) || (hostDevice !== undefined && hostDevice.status !== 'online')
  const online = connection !== null && connectionOpen && !offline && bot !== undefined

  const adaptedConn = useMemo(
    () => (bot !== undefined ? createBotConnectionAdapter(connection, bot.id, bot.hostDeviceId) : null),
    [bot, connection],
  )

  const session = useHostAgentSession({
    enabled: online,
    connection: adaptedConn,
    deviceId: hostDeviceId,
    scope: BOT_DEVICE_SCOPE,
    onToast,
  })

  const images = useChatImages({
    connection,
    deviceId: hostDeviceId,
    chatId: `bot-${botId}`,
    home: hostDevice?.home,
    onNotice: onToast,
  })

  // 切换 Bot 时按 `bot:${botId}` 严格隔离草稿，不串线
  useEffect(() => {
    if (prevDraftKeyRef.current !== draftKey) {
      prevDraftKeyRef.current = draftKey
      setDraft(readChatDraft(draftKey))
      setPane('chat')
      setMountedPanes({ tasks: false, display: false })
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

  useEffect(() => {
    const el = scrollRef.current
    if (el && paneRef.current === 'chat') {
      el.scrollTop = el.scrollHeight
    }
  }, [session.entries.length, session.streamingText])

  const botScopedChatsByDevice = useMemo(
    () => filterMobileChatsForBot(props.chatsByDevice ?? {}, bot, allBots),
    [allBots, bot, props.chatsByDevice],
  )

  const taskStats = useMemo(
    () => summarizeMobileBotTasks(botScopedChatsByDevice),
    [botScopedChatsByDevice],
  )

  const effectiveConfirmations = useMemo(() => {
    const fromBoard = session.board?.pendingTaskConfirmations
    if (fromBoard !== undefined && fromBoard.length > 0) return fromBoard
    return props.fallbackConfirmations ?? []
  }, [props.fallbackConfirmations, session.board?.pendingTaskConfirmations])

  const confirmBatch = useMemo(
    () => classifyHostAttentionBatchAction(effectiveConfirmations),
    [effectiveConfirmations],
  )
  const pendingConfirmCount =
    confirmBatch.explicit.length + confirmBatch.prefill.length + confirmBatch.blockedCount

  const isRunning = online && session.summary?.turnState === 'running'
  const hasContextToClear =
    session.entries.length > 0 || isRunning || session.queue.length > 0 || session.streamingText.length > 0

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
    bridge.haptic('light')
    onToast('已清空会话上下文')
  }

  const handleSend = async (): Promise<void> => {
    const text = draft.trim()
    if (images.attachments.length === 0 && isClearCommand(text)) {
      handleRequestClear()
      return
    }
    if ((!text && images.attachments.length === 0) || !online || adaptedConn === null || sending) {
      return
    }
    if (images.uploading) {
      onToast('图片正在上传，请稍候…')
      return
    }
    setSending(true)
    try {
      const attachments = images.attachments.length > 0 ? images.attachments : undefined
      await adaptedConn.hostAgent.send(hostDeviceId, BOT_DEVICE_SCOPE, text, attachments)
      setDraft('')
      writeChatDraft(draftKey, '')
      images.clear()
      bridge.haptic('light')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '发送失败')
    } finally {
      setSending(false)
    }
  }

  const handleConfirmRecommendedAll = async (): Promise<void> => {
    if (!online || adaptedConn === null || confirmBusy || confirmBatch.explicit.length === 0) return
    setConfirmBusy(true)
    try {
      for (const { item, action } of confirmBatch.explicit) {
        await adaptedConn.hostAgent.send(
          hostDeviceId,
          BOT_DEVICE_SCOPE,
          action.prompt,
          undefined,
          buildConfirmationReplyContext(item),
        )
      }
      bridge.haptic('success')
      onToast(`已按推荐确认 ${confirmBatch.explicit.length} 项`)
      await session.reloadAll()
    } catch (err) {
      onToast(err instanceof Error ? err.message : '推荐确认发送失败')
    } finally {
      setConfirmBusy(false)
    }
  }

  const handlePrefillFromChild = useCallback((text: string) => {
    setDraft(prev => mergeForwardDraft(prev, text).nextDraft)
    setPane('chat')
    window.setTimeout(() => composerRef.current?.focus(), 10)
  }, [])

  const handleRunFlowNow = useCallback(
    async (flowId: string): Promise<void> => {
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
    },
    [botId, connection, onToast, online, reloadFlows, session],
  )

  const switchableBots = useMemo(
    () => allBots.filter(b => b.archived !== true),
    [allBots],
  )

  const hostName = hostDevice?.hostname ?? (hostDeviceId || '未知节点')

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-bot-workspace"
    >
      <header className="m-appbar">
        <button
          type="button"
          className="m-icon-btn"
          aria-label="返回"
          data-testid="mobile-bot-workspace-back"
          onClick={props.onBack}
        >
          ←
        </button>

        <button
          type="button"
          className="m-bot-switcher"
          data-testid="mobile-bot-switcher-btn"
          onClick={() => setSwitcherOpen(true)}
        >
          <span>{botIcon(bot)}</span>
          <span className="m-bot-switcher-name">{bot?.name ?? botId}</span>
          <span className="muted" style={{ fontSize: 11 }}>
            ▾
          </span>
        </button>

        <div style={{ flex: 1 }} />
        <StatusDot tone={offline ? 'off' : isRunning ? 'warn' : 'ok'} />
        <span className="muted small">{offline ? '离线' : isRunning ? '运行中' : '在线'}</span>
        <button
          type="button"
          className="m-icon-btn"
          aria-label="更多操作"
          data-testid="mobile-bot-menu-btn"
          disabled={!online || !props.canWrite}
          onClick={() => setMenuOpen(true)}
        >
          ⋯
        </button>
      </header>

      <div className="m-segmented" role="tablist" aria-label="Bot 工作区视图">
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'chat'}
          className={pane === 'chat' ? 'active' : undefined}
          data-testid="mobile-bot-seg-chat"
          onClick={() => openPane('chat')}
        >
          <span>💬 对话</span>
          {pendingConfirmCount > 0 ? (
            <span className="m-badge" data-testid="mobile-bot-seg-chat-badge">
              {pendingConfirmCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'tasks'}
          className={pane === 'tasks' ? 'active' : undefined}
          data-testid="mobile-bot-seg-tasks"
          onClick={() => openPane('tasks')}
        >
          <span>📋 任务</span>
          {taskStats.pendingApprovalCount > 0 ? (
            <span className="m-badge" data-testid="mobile-bot-seg-tasks-badge">
              {taskStats.pendingApprovalCount}
            </span>
          ) : taskStats.activeCount > 0 ? (
            <span className="m-badge subtle" data-testid="mobile-bot-seg-tasks-badge">
              {taskStats.activeCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'display'}
          className={pane === 'display' ? 'active' : undefined}
          data-testid="mobile-bot-seg-display"
          onClick={() => openPane('display')}
        >
          <span>🧩 展示区</span>
        </button>
      </div>

      <MobileBotChatPane
        visible={pane === 'chat'}
        botLabel={bot?.name ?? botId}
        hostName={hostName}
        offline={offline}
        online={online}
        canWrite={props.canWrite}
        loading={session.loading}
        hasMore={session.hasMore}
        loadingOlder={session.loadingOlder}
        isRunning={isRunning}
        aborting={session.aborting}
        sending={sending}
        confirmBusy={confirmBusy}
        entries={session.entries}
        streamingText={session.streamingText}
        draft={draft}
        images={images.images}
        hasAttachments={images.attachments.length > 0}
        pendingConfirmCount={pendingConfirmCount}
        confirmBatch={confirmBatch}
        scrollRef={scrollRef}
        fileInputRef={fileInputRef}
        composerRef={composerRef}
        onLoadOlderHistory={() => void session.loadOlderHistory()}
        onConfirmRecommendedAll={() => void handleConfirmRecommendedAll()}
        onPrefillConfirm={handlePrefillFromChild}
        onAddImages={files => images.add(files)}
        onRemoveImage={id => images.remove(id)}
        onDraftChange={setDraft}
        onRequestClear={handleRequestClear}
        onAbortTurn={() => void session.abortTurn()}
        onSend={() => void handleSend()}
      />

      {mountedPanes.tasks || pane === 'tasks' ? (
        <div
          style={{
            display: pane === 'tasks' ? 'flex' : 'none',
            flexDirection: 'column',
            flex: 1,
            minHeight: 0,
          }}
          data-testid="mobile-bot-pane-tasks"
        >
          <MobileTasksView
            embedded
            {...(bot?.hostDeviceId ? { defaultDeviceId: bot.hostDeviceId } : {})}
            devices={props.devices}
            projects={props.projects}
            chatsByDevice={botScopedChatsByDevice}
            connection={connection}
            connectionOpen={connectionOpen}
            {...(props.initialMissionDataByChatId !== undefined
              ? { initialMissionDataByChatId: props.initialMissionDataByChatId }
              : {})}
            {...(props.chatApprovalPreviews !== undefined
              ? { chatApprovalPreviews: props.chatApprovalPreviews }
              : {})}
            {...(props.enabledEnginesByDevice !== undefined
              ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
              : {})}
            canWrite={props.canWrite}
            now={props.now ?? Date.now()}
            onOpenChat={(deviceId, chat) => {
              if (props.onOpenChat !== undefined) {
                props.onOpenChat(deviceId, chat)
              } else {
                props.onOpenTask(chat.chatId, chat.projectPath ?? chat.cwd, deviceId)
              }
            }}
            onOpenStageTask={props.onOpenTask}
            {...(props.onCreateChat !== undefined ? { onCreateChat: props.onCreateChat } : {})}
            {...(props.onQuickApproveChat !== undefined
              ? { onQuickApproveChat: props.onQuickApproveChat }
              : {})}
          />
        </div>
      ) : null}

      {mountedPanes.display || pane === 'display' ? (
        <div
          style={{
            display: pane === 'display' ? 'flex' : 'none',
            flexDirection: 'column',
            flex: 1,
            minHeight: 0,
          }}
          data-testid="mobile-bot-pane-display"
        >
          {bot !== undefined ? (
            <MobileBotDisplayPane
              bot={bot}
              allBots={allBots}
              devices={props.devices}
              projects={props.projects}
              connection={connection}
              online={online}
              canWrite={props.canWrite}
              board={session.board}
              crons={session.crons}
              flows={flows}
              flowRuns={flowRuns}
              busyAction={session.busyAction}
              activeTasksCount={taskStats.activeCount}
              pendingApprovalsCount={taskStats.pendingApprovalCount}
              {...(props.ideaRefreshNonce !== undefined
                ? { ideaRefreshNonce: props.ideaRefreshNonce }
                : {})}
              onPrefillChat={handlePrefillFromChild}
              onOpenTask={props.onOpenTask}
              onOpenTasksTab={() => openPane('tasks')}
              onOpenQuickIdea={props.onOpenQuickIdea}
              onRunFlowNow={handleRunFlowNow}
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

      <MobileBotActionSheets
        menuOpen={menuOpen}
        clearConfirmOpen={clearConfirmOpen}
        isRunning={isRunning}
        clearing={session.clearing}
        onCloseMenu={() => setMenuOpen(false)}
        onRequestClear={handleRequestClear}
        onCloseClearConfirm={() => setClearConfirmOpen(false)}
        onConfirmClear={() => void handleConfirmClear()}
      />

      <MobileBotSwitcherSheet
        open={switcherOpen}
        activeBotId={botId}
        bots={switchableBots}
        botSummaries={botSummaries}
        offlineBotIds={offlineBotIds}
        onClose={() => setSwitcherOpen(false)}
        onSelectBot={props.onSwitchBot}
      />
    </div>
  )
}
