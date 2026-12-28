import {
  CHAT_IMAGE_MIME_TYPES,
  type BotDefinition,
  type DeviceSummary,
  type HostAgentScope,
  type HostAgentStopKind,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
  type Project,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { createBotConnectionAdapter } from '../components/bot/botConnectionAdapter'
import type { PendingBotForward } from '../components/chat/BotForwardContext'
import { loadChatImagePreview, useChatImages } from '../components/chat/chatImages'
import { isClearCommand } from '../components/hostAgent/ClearContextConfirmModal'
import { buildConfirmationReplyContext } from '../components/hostAgent/HostAgentConfirmationActions'
import { HostAgentMessageList } from '../components/hostAgent/HostAgentMessageList'
import { continuePromptForStopKind } from '../components/hostAgent/HostAgentStopBanner'
import type { HostAgentTriggerContext } from '../components/hostAgent/HostAgentToolCalls'
import { buildTriggerTaskTitleMap } from '../components/hostAgent/taskTriggerFormat'
import { useHostAgentReply } from '../components/hostAgent/useHostAgentReply'
import { useHostAgentScrollWindow } from '../components/hostAgent/useHostAgentScrollWindow'
import { useHostAgentSession } from '../components/hostAgent/useHostAgentSession'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge } from '../lib/clientBridge'
import { MAX_PREVIEW_IMAGE_BYTES } from '../lib/filePreviewUtils'
import { botDraftKey, mergeForwardDraft, readChatDraft, writeChatDraft } from '../state/persistence'
import { Button, StatusDot } from '../ui'
import { botIcon, MobileBotActionSheets } from './MobileBotActionSheets'
import { MobileBotComposerDock } from './MobileBotComposerDock'
import { MobileBotDisplayPane } from './MobileBotDisplayPane'
import { classifyHostAttentionBatchAction } from './MobileInboxView'

const BOT_DEVICE_SCOPE: HostAgentScope = { kind: 'device' }
const IMAGE_ACCEPT = CHAT_IMAGE_MIME_TYPES.join(',')

export interface MobileBotWorkspaceProps {
  bot: BotDefinition | undefined
  botId: string
  allBots: readonly BotDefinition[]
  botSummaries: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds: ReadonlySet<string>
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  fallbackConfirmations?: readonly HostAgentTaskConfirmation[]
  initialPrefillPrompt?: string
  pendingForwardPrefill?: PendingBotForward | null
  onConsumeForwardPrefill?: (seq: number) => void
  ideaRefreshNonce?: number
  onBack: () => void
  onSwitchBot: (botId: string) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onOpenQuickIdea: (botId: string) => void
  onToast: (message: string) => void
}

/**
 * 移动端全屏 Bot 工作区（决策 2A + 3A）：
 * - 顶栏：返回按钮 + Bot 切换胶囊（弹出快速切换 Bot Bottom Sheet）+ 在线态指示点；
 * - 顶部双段切换：`💬 对话` | `🧩 展示区`；
 * - 对话分栏：复用 `createBotConnectionAdapter`、`useHostAgentSession`、`MarkdownView`（含引用复制与跨 Bot 转发卡），
 *   强制按 `botDraftKey(bot.id)` 隔离草稿，吸底 Fail-Closed 待确认停靠条与支持图片附件的输入框；
 * - 展示区分栏：由 `MobileBotDisplayPane` 承载（概览 / Idea / Flows / 自定义页）。
 */
export function MobileBotWorkspace(props: MobileBotWorkspaceProps): ReactNode {
  const { bot, botId, allBots, botSummaries, offlineBotIds, connection, connectionOpen, onToast } = props
  const bridge = useMemo(() => getClientBridge(), [])
  const [pane, setPane] = useState<'chat' | 'display'>('chat')
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [flows, setFlows] = useState<ScenarioFlow[]>([])
  const [flowRuns, setFlowRuns] = useState<ScenarioFlowRunRecord[]>([])

  const draftKey = botDraftKey(botId)
  const [draft, setDraft] = useState(() => readChatDraft(draftKey))
  const prevDraftKeyRef = useRef(draftKey)
  const appliedInitialPrefillRef = useRef<string | undefined>(undefined)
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

  const reply = useHostAgentReply({
    viewKey: `bot:${botId}`,
    listRef: scroll.listRef,
    composerRef,
    loadHistoryAround: session.loadHistoryAround,
  })

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      if (connection === null) return Promise.reject(new Error('not connected'))
      return loadChatImagePreview(connection, hostDeviceId, path, mimeType, MAX_PREVIEW_IMAGE_BYTES)
    },
    [connection, hostDeviceId],
  )

  // 切换 Bot 时按 `bot:${botId}` 严格隔离草稿，不串线
  useEffect(() => {
    if (prevDraftKeyRef.current !== draftKey) {
      prevDraftKeyRef.current = draftKey
      setDraft(readChatDraft(draftKey))
      setPane('chat')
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
  const ready = online && props.canWrite
  const actionDisabled = !ready || session.loading || session.busyAction || session.unsupported
  const hasContextToClear =
    session.entries.length > 0 || isRunning || session.queue.length > 0 || session.streamingText.length > 0

  const activeTaskIds = useMemo<ReadonlySet<string> | undefined>(
    () => (session.board != null ? new Set(session.board.activeTasks.map(t => t.chatId)) : undefined),
    [session.board],
  )

  const triggerContext = useMemo<HostAgentTriggerContext>(() => {
    const activeTasks = session.board?.activeTasks ?? []
    return {
      triggers: session.triggers,
      recentRuns: session.triggerRecentRuns,
      taskTitles: buildTriggerTaskTitleMap(activeTasks),
      taskMeta: session.triggerTaskMeta,
      disabled: actionDisabled,
      onCancelTrigger: session.cancelTrigger,
      onOpenTask: (chatId, targetDeviceId) => {
        const digest = activeTasks.find(t => t.chatId === chatId)
        if (digest !== undefined) {
          props.onOpenTask(chatId, digest.projectPath, targetDeviceId ?? digest.deviceId)
          return
        }
        onToast('该目标任务已归档或不在当前活跃列表中')
      },
    }
  }, [
    actionDisabled,
    onToast,
    props.onOpenTask,
    session.board,
    session.cancelTrigger,
    session.triggerRecentRuns,
    session.triggerTaskMeta,
    session.triggers,
  ])

  const handleStopTask = useCallback(
    async (chatId: string, targetDeviceId?: string): Promise<void> => {
      if (connection === null) return
      try {
        await connection.interruptChat(targetDeviceId ?? hostDeviceId, chatId)
        onToast('已发送停止指令')
      } catch (err) {
        onToast(err instanceof Error ? err.message : '停止任务失败')
      }
    },
    [connection, hostDeviceId, onToast],
  )

  const handleContinueTurn = useCallback(
    async (stopKind: HostAgentStopKind): Promise<void> => {
      if (!ready || adaptedConn === null || sending) return
      scroll.pinToBottom()
      await session.runAction(async () => {
        await adaptedConn.hostAgent.send(
          hostDeviceId,
          BOT_DEVICE_SCOPE,
          continuePromptForStopKind(stopKind),
        )
      })
    },
    [adaptedConn, hostDeviceId, ready, scroll, sending, session],
  )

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
    scroll.pinToBottom()
    try {
      const attachments = images.attachments.length > 0 ? images.attachments : undefined
      const replyContext = reply.replyTo ?? undefined
      if (replyContext !== undefined) {
        await adaptedConn.hostAgent.send(hostDeviceId, BOT_DEVICE_SCOPE, text, attachments, replyContext)
      } else {
        await adaptedConn.hostAgent.send(hostDeviceId, BOT_DEVICE_SCOPE, text, attachments)
      }
      setDraft('')
      writeChatDraft(draftKey, '')
      images.clear()
      reply.clearReply()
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

      <div className="m-segmented m-segmented-2" role="tablist" aria-label="Bot 工作区视图">
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'chat'}
          className={pane === 'chat' ? 'active' : undefined}
          data-testid="mobile-bot-seg-chat"
          onClick={() => setPane('chat')}
        >
          💬 对话
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'display'}
          className={pane === 'display' ? 'active' : undefined}
          data-testid="mobile-bot-seg-display"
          onClick={() => setPane('display')}
        >
          🧩 展示区
        </button>
      </div>

      {pane === 'chat' ? (
        <>
          <div
            ref={scroll.listRef}
            className="m-scroll"
            data-testid="mobile-bot-chat-scroll"
            onScroll={scroll.handleScroll}
          >
            <HostAgentMessageList
              title={bot?.name ?? botId}
              scopeKind="device"
              {...(hostDevice?.home !== undefined ? { baseDir: hostDevice.home } : {})}
              online={online}
              {...(hostDevice?.hostname !== undefined ? { hostname: hostDevice.hostname } : {})}
              deviceId={hostDeviceId}
              unsupported={session.unsupported}
              loading={session.loading}
              errorMsg={session.errorMsg}
              hasMore={session.hasMore}
              loadingOlder={session.loadingOlder}
              entries={session.entries}
              isRunning={isRunning}
              ready={ready}
              streamingText={session.streamingText}
              streamingReasoning={session.streamingReasoning}
              retryStatus={session.retryStatus}
              liveTools={session.liveTools}
              olderSentinelRef={scroll.olderSentinelRef}
              onTriggerLoadOlder={scroll.triggerLoadOlder}
              loadImage={loadImage}
              onRetryFailedTurn={() => {
                if (ready) void session.retryFailedTurn()
              }}
              retryingFailedTurn={session.retryingFailedTurn}
              retryFailedTurnError={session.retryFailedTurnError}
              onDismissError={session.clearError}
              onOpenTask={(chatId, projectPath, targetDeviceId) =>
                props.onOpenTask(chatId, projectPath, targetDeviceId)
              }
              {...(connection !== null ? { onStopTask: handleStopTask } : {})}
              {...(activeTaskIds !== undefined ? { activeTaskIds } : {})}
              {...(session.board != null ? { activeTasks: session.board.activeTasks } : {})}
              triggerContext={triggerContext}
              highlightedSeq={reply.highlightedSeq}
              onReplyToEntry={reply.replyToEntry}
              onJumpToSeq={seq => void reply.jumpToSeq(seq)}
              {...(!isRunning && ready ? { onContinueTurn: stopKind => void handleContinueTurn(stopKind) } : {})}
            />
          </div>

          {scroll.showJumpBottom ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '4px 0', flexShrink: 0 }}>
              <button
                type="button"
                className="m-chip"
                data-testid="mobile-bot-scroll-bottom-btn"
                style={{ minHeight: 30, fontSize: 12 }}
                onClick={scroll.jumpToBottom}
              >
                ↓ {scroll.unreadCount > 0 ? `${scroll.unreadCount} 条新消息` : '回到底部'}
              </button>
            </div>
          ) : null}

          <MobileBotComposerDock
            pendingConfirmCount={pendingConfirmCount}
            confirmBatch={confirmBatch}
            canWrite={props.canWrite}
            online={online}
            confirmBusy={confirmBusy}
            replyTo={reply.replyTo}
            images={images.images}
            onConfirmRecommendedAll={() => void handleConfirmRecommendedAll()}
            onPrefillConfirm={handlePrefillFromChild}
            onCancelReply={reply.clearReply}
            onRemoveImage={images.remove}
          />

          <div className="m-composer">
            <input
              ref={fileInputRef}
              type="file"
              accept={IMAGE_ACCEPT}
              multiple
              style={{ display: 'none' }}
              data-testid="mobile-bot-image-input"
              onChange={e => {
                const files = Array.from(e.target.files ?? [])
                if (files.length > 0) images.add(files)
                e.target.value = ''
              }}
            />
            <button
              type="button"
              className="m-icon-btn"
              aria-label="添加图片附件"
              data-testid="mobile-bot-attach-btn"
              disabled={!online || !props.canWrite}
              onClick={() => fileInputRef.current?.click()}
            >
              📷
            </button>
            <textarea
              ref={composerRef}
              rows={1}
              aria-label="Bot 对话输入框"
              data-testid="mobile-bot-composer-input"
              placeholder={offline ? '宿主离线，可先编写草稿…' : `向 ${bot?.name ?? botId} 发送指令…`}
              value={draft}
              onChange={e => setDraft(e.target.value)}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter' && !e.shiftKey && images.attachments.length === 0 && isClearCommand(draft)) {
                  e.preventDefault()
                  handleRequestClear()
                }
              }}
            />
            {isRunning ? (
              <Button
                size="sm"
                variant="danger"
                loading={session.aborting}
                onClick={() => void session.abortTurn()}
              >
                停止
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                data-testid="mobile-bot-send-btn"
                loading={sending}
                disabled={
                  !online ||
                  !props.canWrite ||
                  (draft.trim() === '' && images.attachments.length === 0)
                }
                onClick={() => void handleSend()}
              >
                发送
              </Button>
            )}
          </div>
        </>
      ) : bot !== undefined ? (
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
          {...(props.ideaRefreshNonce !== undefined
            ? { ideaRefreshNonce: props.ideaRefreshNonce }
            : {})}
          onPrefillChat={handlePrefillFromChild}
          onOpenTask={props.onOpenTask}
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

      <MobileBotActionSheets
        menuOpen={menuOpen}
        clearConfirmOpen={clearConfirmOpen}
        switcherOpen={switcherOpen}
        botId={botId}
        switchableBots={switchableBots}
        botSummaries={botSummaries}
        offlineBotIds={offlineBotIds}
        isRunning={isRunning}
        clearing={session.clearing}
        onCloseMenu={() => setMenuOpen(false)}
        onRequestClear={handleRequestClear}
        onCloseClearConfirm={() => setClearConfirmOpen(false)}
        onConfirmClear={() => void handleConfirmClear()}
        onCloseSwitcher={() => setSwitcherOpen(false)}
        onSwitchBot={props.onSwitchBot}
      />
    </div>
  )
}
