import type {
  ChatApprovalDecision,
  DeviceSummary,
  HostAgentDelivery,
  HostAgentModelSelection,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentSendOutcome,
  HostAgentUsage,
  TaskLocalMergeStrategy,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { getAdaptedBotId, useHostAgentChatController } from '../../chatCore'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { readChatDraft, writeChatDraft } from '../../state/persistence'
import { downloadRemoteAttachment, useChatAttachments } from '../chat/chatAttachments'
import { loadChatImagePreview } from '../chat/chatImages'
import type { FileAttachmentCardTarget } from '../chat/FileAttachmentCard'
import { UnifiedChatSurface } from '../chatSurface'
import { ClearContextConfirmModal, isClearCommand } from './ClearContextConfirmModal'
import { DecisionDeck } from './DecisionDeck'
import { HostAgentComposer } from './HostAgentComposer'
import { HostAgentExtrasModal, type HostAgentExtrasKind } from './HostAgentExtrasModal'
import { HostAgentFilePreviewModal, useHostAgentFilePreview } from './HostAgentFilePreviewModal'
import type { BotDefaultEnginePickerProps } from './BotDefaultEnginePicker'
import { HostAgentHeader } from './HostAgentHeader'
import { HostAgentMessageList } from './HostAgentMessageList'
import { buildQuickQueueSendOptions, continueQueueKey, useQueuedConfirmations } from './hostAgentQuickSend'
import { continuePromptForStopKind } from './HostAgentStopBanner'
import type { HostAgentTriggerContext } from './HostAgentToolCalls'
import type { HostDeviceOperations } from './hostDeviceTypes'
import styles from './HostAgentView.module.css'
import { PendingConfirmationsStrip } from './PendingConfirmationsStrip'
import { buildTriggerTaskTitleMap } from './taskTriggerFormat'
import { useHostAgentReply } from './useHostAgentReply'
import { useHostAgentScrollWindow } from './useHostAgentScrollWindow'
import { scopeKeyOf, useHostAgentSession, type HostAgentSessionState } from './useHostAgentSession'

export interface HostAgentViewProps {
  variant: 'column' | 'page'
  deviceId: string
  device: DeviceSummary | undefined
  scope: HostAgentScope
  title: string
  connection: UiConnection | null
  connectionOpen: boolean
  /** 当外层工作区持有共享 session 时传入，避免重复订阅。 */
  session?: HostAgentSessionState
  focusedDecisionKey?: { key: string; seq: number } | null
  focusedProjectPath?: string | null
  externalReply?: { replyTo: HostAgentReplyContext; seq: number } | null
  externalJumpSeq?: { seq: number; nonce: number } | null
  externalPrefill?: { text: string; seq: number } | null
  /** 可选草稿隔离键覆盖（如 `bot:<botId>`），防止同宿主多 Bot 共享草稿。 */
  draftKeyOverride?: string
  sidebarVisible?: boolean
  onShowSidebar?: () => void
  onOpenUpdates?: () => void
  onOpenFile?: (path: string, line?: number) => void
  onOpenTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
  onInspectTask?: (chatId: string) => void
  /** 仅 Scenario Bot 视图开放头部定时任务快捷入口；Host Device 视图彻底隐藏。 */
  showCronMenu?: boolean; defaultEnginePicker?: BotDefaultEnginePickerProps
  onOpenGovernance?: (target: 'crons') => void; deviceOps?: HostDeviceOperations
  onToast: (message: string) => void
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

function sanitizeImageBucket(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return cleaned.length > 0 ? `host-${cleaned.slice(-48)}` : 'host-agent'
}

/**
 * 嵌入式 Host Agent 对话视图：
 * - `column`：嵌入项目工作区左侧对话列（Project Host Agent）；
 * - `page`：嵌入主内容区（Device Host Agent）；
 * - 对齐常规 Chat 的消息流、控制面工具工作块、思考过程、多模态图片粘贴与 MD 预览体验；
 * - 待拍板决策与待审提案统一由 `DecisionDeck` 承载，与 Host Agent 运行态完全解耦。
 */
export function HostAgentView(props: HostAgentViewProps): ReactNode {
  const resolvedBotId = getAdaptedBotId(props.connection)
  const viewKey = scopeKeyOf(props.deviceId, props.scope, resolvedBotId)
  const draftKey = props.draftKeyOverride ?? `host:${viewKey}`

  const [draftText, setDraftText] = useState(() => readChatDraft(draftKey))
  const prevDraftKeyRef = useRef(draftKey)
  const [menuOpen, setMenuOpen] = useState(false)
  const [deckCollapsed, setDeckCollapsed] = useState(false)
  const [extrasModal, setExtrasModal] = useState<HostAgentExtrasKind | null>(null)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  const online = props.device?.status === 'online'
  const ready = props.connection !== null && props.connectionOpen && online

  const internalSession = useHostAgentSession({
    enabled: props.session === undefined && ready,
    connection: props.connection,
    deviceId: props.deviceId,
    scope: props.scope,
    onToast: props.onToast,
  })
  const state = props.session ?? internalSession

  const imageBucket = sanitizeImageBucket(state.summary?.hostId ?? viewKey)
  const images = useChatAttachments({
    connection: props.connection,
    deviceId: props.deviceId,
    chatId: imageBucket,
    home: props.device?.home,
    onNotice: props.onToast,
  })

  const scroll = useHostAgentScrollWindow({
    viewKey,
    entries: state.entries,
    streamingText: state.streamingText,
    liveToolsCount: state.liveTools.length,
    queueCount: state.queue.length,
    hasMore: state.hasMore,
    loadingOlder: state.loadingOlder,
    onLoadOlder: state.loadOlderHistory,
  })

  const reply = useHostAgentReply({
    viewKey, entries: state.entries, listRef: scroll.listRef, composerRef,
    loadHistoryAround: state.loadHistoryAround,
    ...(props.externalReply !== undefined ? { externalReply: props.externalReply } : {}),
    ...(props.externalJumpSeq !== undefined ? { externalJumpSeq: props.externalJumpSeq } : {}),
  })

  useEffect(() => {
    setMenuOpen(false); setDeckCollapsed(false); setExtrasModal(null); setClearConfirmOpen(false); images.clear()
  }, [viewKey])

  useEffect(() => {
    if (!props.externalPrefill) return
    setDraftText(props.externalPrefill.text)
    window.setTimeout(() => composerRef.current?.focus(), 10)
  }, [props.externalPrefill])

  useEffect(() => {
    if (prevDraftKeyRef.current !== draftKey) {
      prevDraftKeyRef.current = draftKey
      setDraftText(readChatDraft(draftKey))
      return
    }
    writeChatDraft(draftKey, draftText)
  }, [draftKey, draftText])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      const conn = props.connection
      if (conn === null) return Promise.reject(new Error('not connected'))
      return loadChatImagePreview(conn, props.deviceId, path, mimeType, MAX_PREVIEW_IMAGE_BYTES)
    },
    [props.connection, props.deviceId],
  )
  const handleDownloadAttachment = useCallback(
    (target: FileAttachmentCardTarget): Promise<void> =>
      downloadRemoteAttachment(props.connection, props.deviceId, target, props.onToast),
    [props.connection, props.deviceId, props.onToast],
  )

  const conn = props.connection
  const draftKeyRef = useRef(draftKey); draftKeyRef.current = draftKey
  const isRunning = ready && state.summary?.turnState === 'running'
  const canQuickQueueSend = ready && (!isRunning || state.queueSupported)
  const queuedConfirmations = useQueuedConfirmations(state.queue, viewKey, isRunning)
  const actionDisabled = !ready || state.loading || state.busyAction || state.unsupported
  const decisionDisabled = !ready || state.unsupported
  const pendingDecisions = useMemo(() => {
    const all = state.board?.pendingDecisions ?? []
    if (!props.focusedProjectPath) return all
    const norm = props.focusedProjectPath.replace(/[\\/]+$/, '')
    return all.filter(d => d.projectPath.replace(/[\\/]+$/, '') === norm)
  }, [state.board?.pendingDecisions, props.focusedProjectPath])
  const pendingConfirmations = state.board?.pendingTaskConfirmations ?? []
  const activeTaskIds = useMemo<ReadonlySet<string> | undefined>(
    () => (state.board !== null ? new Set(state.board.activeTasks.map(t => t.chatId)) : undefined),
    [state.board],
  )
  const triggerContext = useMemo<HostAgentTriggerContext>(() => {
    const activeTasks = state.board?.activeTasks ?? []
    return {
      triggers: state.triggers,
      recentRuns: state.triggerRecentRuns,
      taskTitles: buildTriggerTaskTitleMap(activeTasks),
      taskMeta: state.triggerTaskMeta,
      disabled: actionDisabled,
      onCancelTrigger: state.cancelTrigger,
      onOpenTask: (chatId, targetDeviceId) => {
        const digest = activeTasks.find(t => t.chatId === chatId)
        if (digest !== undefined) {
          if (props.onInspectTask !== undefined) props.onInspectTask(chatId)
          else props.onOpenTask?.(chatId, digest.projectPath, targetDeviceId ?? digest.deviceId)
          return
        }
        props.onToast('该目标任务已归档或不在当前活跃列表中')
      },
    }
  }, [state.board, state.triggers, state.triggerRecentRuns, state.triggerTaskMeta, state.cancelTrigger, actionDisabled, props.onInspectTask, props.onOpenTask, props.onToast])
  const enabledCronsCount = state.crons.filter(item => item.enabled).length

  const lastUsage = useMemo<HostAgentUsage | undefined>(() => {
    for (let i = state.entries.length - 1; i >= 0; i -= 1) {
      const e = state.entries[i]
      if (e?.kind === 'assistant' && e.usage !== undefined) return e.usage
    }
    return undefined
  }, [state.entries])

  const lastUserMessage = useMemo(() => {
    for (let i = state.entries.length - 1; i >= 0; i -= 1) {
      const e = state.entries[i]
      if (e?.kind === 'user' && (e.text.trim().length > 0 || (e.attachments?.length ?? 0) > 0)) {
        return e
      }
    }
    return undefined
  }, [state.entries])

  const handleMergeLocalAndArchive = useCallback(
    async (chatId: string, strategy?: TaskLocalMergeStrategy, targetDeviceId?: string): Promise<void> => {
      if (props.connection === null) return
      try {
        const res = await props.connection.mergeTaskLocal(targetDeviceId ?? props.deviceId, {
          chatId,
          strategy: strategy ?? 'ff-only',
          autoArchive: true,
        })
        if (!res.merged) {
          props.onToast(res.message ?? '本地合并失败')
          return
        }
        props.onToast(res.archived === true ? '已合入基准分支并归档' : '已合入基准分支')
        if (res.archived === true) {
          void props.connection.hostAgent
            .dismissConfirmation(props.deviceId, chatId, targetDeviceId)
            .catch(() => undefined)
        }
      } catch (err) {
        props.onToast(`本地合并失败：${err instanceof Error ? err.message : String(err)}`)
      }
    },
    [props.connection, props.deviceId, props.onToast],
  )

  const handleApplyCopyAndArchive = useCallback(
    async (chatId: string, targetDeviceId?: string): Promise<void> => {
      if (props.connection === null) return
      try {
        const res = await props.connection.taskApplyCopy(targetDeviceId ?? props.deviceId, {
          chatId, overwriteConflicts: false, autoArchive: true, autoApply: false,
        })
        if (!res.applied) {
          props.onToast(
            res.conflicts.length > 0
              ? `回写存在 ${res.conflicts.length} 个主目录冲突文件，请进入任务处理`
              : (res.message ?? '回写主目录失败'),
          )
          return
        }
        props.onToast(res.archived === true ? '已回写主目录并归档' : '已回写主目录')
        if (res.archived === true) {
          void props.connection.hostAgent
            .dismissConfirmation(props.deviceId, chatId, targetDeviceId)
            .catch(() => undefined)
        }
      } catch (err) {
        props.onToast(`回写主目录失败：${err instanceof Error ? err.message : String(err)}`)
      }
    },
    [props.connection, props.deviceId, props.onToast],
  )

  const sendPayload = async (
    text: string,
    attachments: typeof images.attachments,
    clearInput: boolean,
    replyContext?: HostAgentReplyContext | null,
    delivery?: HostAgentDelivery,
    clientMessageId?: string,
    onOutcome?: (outcome: HostAgentSendOutcome | undefined) => void,
  ): Promise<boolean> => {
    if (!conn || !ready || (text.length === 0 && attachments.length === 0)) return false
    scroll.pinToBottom()
    const originDraftKey = draftKey; const originScopeKey = state.scopeKey; const originConn = conn; const originBotId = resolvedBotId
    const ok = await state.runAction(async isStillCurrent => {
      const att = attachments.length > 0 ? attachments : undefined
      const rep = replyContext ?? undefined
      const opts = delivery !== undefined ? { delivery, ...(clientMessageId !== undefined ? { clientMessageId } : {}) } : undefined
      const res = opts !== undefined ? await originConn.hostAgent.send(props.deviceId, props.scope, text, att, rep, opts) : rep !== undefined ? await originConn.hostAgent.send(props.deviceId, props.scope, text, att, rep) : att !== undefined ? await originConn.hostAgent.send(props.deviceId, props.scope, text, att) : await originConn.hostAgent.send(props.deviceId, props.scope, text)
      state.recordSendReceipt({ connection: originConn, scopeKey: originScopeKey, ...(originBotId !== undefined ? { resolvedBotId: originBotId } : {}), text, ...(att !== undefined ? { attachments: att } : {}), ...(rep !== undefined ? { replyTo: rep } : {}), ...(delivery !== undefined ? { delivery } : {}), ...(clientMessageId !== undefined ? { clientMessageId } : {}), res })
      if (!isStillCurrent()) return
      onOutcome?.(res.outcome)
      if (delivery === undefined) return
      if (res.outcome === 'queued') props.onToast(delivery === 'steer' ? '后台事件处理中，已转为排队' : CHAT_UI.sendQueued)
      else if (res.outcome === 'steered') props.onToast(CHAT_UI.sendSteerQueued)
    })
    if (ok && clearInput && draftKeyRef.current === originDraftKey) {
      setDraftText(current => (current.trim() === text ? '' : current))
      images.clear(); reply.clearReply()
    }
    return ok
  }

  const sendQuickPayload = (text: string, attachments: typeof images.attachments, replyContext?: HostAgentReplyContext | null, queueKey?: string): Promise<boolean> => {
    const opts = buildQuickQueueSendOptions(state.queueSupported)
    return sendPayload(text, attachments, false, replyContext, opts?.delivery, opts?.clientMessageId, outcome => {
      if (outcome === 'queued' && opts !== undefined && queueKey !== undefined) queuedConfirmations.markQueued(queueKey, opts.clientMessageId)
    })
  }

  const handleSend = (delivery?: HostAgentDelivery, clientMessageId?: string): Promise<boolean> =>
    images.uploading ? Promise.resolve(false) : sendPayload(draftText.trim(), images.attachments, true, reply.replyTo, delivery, clientMessageId)

  const handleQuickPrompt = (prompt: string): void => {
    if (!canQuickQueueSend || state.loading || state.unsupported) {
      setDraftText(prompt); window.setTimeout(() => composerRef.current?.focus(), 10); return
    }
    void sendQuickPayload(prompt, [])
  }

  const handlePrefillReply = (prompt: string, replyTo: HostAgentReplyContext): void => {
    reply.startReply(replyTo); setDraftText(prompt)
  }
  const confirmationActions = {
    items: pendingConfirmations,
    queuedIds: queuedConfirmations.queuedIds,
    onSend: (prompt: string, replyTo: HostAgentReplyContext) => sendQuickPayload(prompt, [], replyTo, replyTo.confirmationId),
    onPrefill: handlePrefillReply,
  }

  const handleSelectModel = (modelSelection: HostAgentModelSelection): void => {
    if (!conn) return
    void state.runAction(async isStillCurrent => {
      const res = await conn.hostAgent.configure(props.deviceId, { scope: props.scope, modelSelection })
      if (isStillCurrent()) state.setSummary(res.summary)
    }, '已更新模型')
  }

  const handleCompress = (): void => {
    if (!conn) return
    void state.runAction(async isStillCurrent => {
      const res = await conn.hostAgent.compress(props.deviceId, props.scope)
      if (isStillCurrent()) { state.setSummary(prev => (prev ? { ...prev, compression: res.compression } : prev)); props.onToast(`已压缩上下文，当前约 ${formatCompactTokens(res.compression.estimatedTokens)} tokens`) }
    })
  }
  const hasContextToClear = state.entries.length > 0 || isRunning || state.queue.length > 0 || state.streamingText.length > 0
  const handleRequestClear = (): void => {
    if (!ready || state.unsupported || state.clearing) return
    if (!hasContextToClear) { if (isClearCommand(draftText)) setDraftText(''); props.onToast('当前上下文已为空'); return }
    setClearConfirmOpen(true)
  }
  const handleConfirmClear = async (): Promise<void> => {
    const ok = await state.clearContext()
    setClearConfirmOpen(false)
    if (!ok) return
    if (isClearCommand(draftText)) setDraftText('')
    reply.clearReply(); images.clear(); props.onToast('已清空会话上下文')
  }
  const handleAnswerApproval = (chatId: string, requestId: string, decision: ChatApprovalDecision, message?: string, targetDeviceId?: string): Promise<boolean> =>
    state.runAction(async isStillCurrent => { if (!conn) return; await conn.approveChat(targetDeviceId ?? props.deviceId, chatId, requestId, decision, message !== undefined ? { message } : undefined); if (isStillCurrent()) await state.reloadAll() })
  const handleAnswerQuestion = (chatId: string, requestId: string, answers: Record<string, string[]>, targetDeviceId?: string): Promise<boolean> =>
    state.runAction(async isStillCurrent => { if (!conn) return; await conn.chatAnswer(targetDeviceId ?? props.deviceId, chatId, requestId, { answers }); if (isStillCurrent()) await state.reloadAll() })
  const handleCancelQuestion = (chatId: string, requestId: string, targetDeviceId?: string): Promise<boolean> =>
    state.runAction(async isStillCurrent => { if (!conn) return; await conn.chatAnswer(targetDeviceId ?? props.deviceId, chatId, requestId, { cancel: true }); if (isStillCurrent()) await state.reloadAll() })

  const baseDir =
    props.scope.kind === 'project'
      ? props.scope.projectPath
      : (props.focusedProjectPath ?? props.device?.home)
  const preview = useHostAgentFilePreview({
    resetKey: viewKey,
    ...(props.onOpenFile !== undefined ? { externalOpenFile: props.onOpenFile } : {}),
    resolveBaseDir: () => baseDir,
  })
  const hostController = useHostAgentChatController({
    source: state,
    online,
    connectionOpen: props.connectionOpen,
  })

  const inner = (
    <UnifiedChatSurface
      variant="host"
      controller={hostController}
      revalidatingLabel="正在后台同步 Host Agent 状态…"
      header={
        <HostAgentHeader
          variant={props.variant}
          title={props.title}
          {...(props.device !== undefined ? { device: props.device } : {})}
          {...(props.deviceOps !== undefined ? { deviceOps: props.deviceOps } : {})}
          {...(props.sidebarVisible === undefined ? {} : { sidebarVisible: props.sidebarVisible })}
          {...(props.onShowSidebar === undefined ? {} : { onShowSidebar: props.onShowSidebar })}
          isRunning={isRunning}
          ready={ready}
          unsupported={state.unsupported}
          menuOpen={menuOpen}
          onToggleMenu={() => setMenuOpen(open => !open)}
          onCloseMenu={() => setMenuOpen(false)}
          menuRef={menuRef}
          {...(props.showCronMenu === true ? {
            enabledCronsCount, cronsCount: state.crons.length,
            onOpenCrons: () => { if (props.onOpenGovernance) props.onOpenGovernance('crons'); else setExtrasModal('crons') },
          } : {})}
          clusterDevices={state.board?.clusterDevices ?? []}
          {...(props.defaultEnginePicker !== undefined ? { defaultEnginePicker: props.defaultEnginePicker } : {})}
        />
      }
      banners={
        online && !state.unsupported ? (
          <PendingConfirmationsStrip
            confirmations={pendingConfirmations}
            tasks={state.board?.activeTasks ?? []}
            {...(props.focusedProjectPath !== undefined ? { focusedProjectPath: props.focusedProjectPath } : {})}
            disabled={decisionDisabled}
            onLocateReport={seq => void reply.jumpToSeq(seq)}
            onQuickReply={reply.startReply}
            onPrefillReply={handlePrefillReply}
            onDismiss={(chatId, targetDeviceId) => void state.dismissConfirmation(chatId, targetDeviceId)}
            onMergeLocalAndArchive={handleMergeLocalAndArchive}
            onApplyCopyAndArchive={handleApplyCopyAndArchive}
            {...(props.onOpenTask !== undefined ? { onEnterTask: props.onOpenTask } : {})}
          />
        ) : undefined
      }
      timeline={
        <div className={styles.messagesWrap}>
          <div
            ref={scroll.listRef}
            className={styles.messages}
            data-testid="host-agent-messages"
            onScroll={scroll.handleScroll}
          >
            <HostAgentMessageList
              title={props.title}
              scopeKind={props.scope.kind}
              {...(baseDir !== undefined ? { baseDir } : {})}
              online={online}
              {...(props.device?.hostname !== undefined ? { hostname: props.device.hostname } : {})}
              deviceId={props.deviceId}
              unsupported={state.unsupported}
              loading={state.loading}
              errorMsg={state.errorMsg}
              hasMore={state.hasMore}
              loadingOlder={state.loadingOlder}
              entries={state.entries}
              isRunning={isRunning} ready={ready} queueSupported={state.queueSupported} queuedIds={queuedConfirmations.queuedIds}
              streamingText={state.streamingText}
              streamingReasoning={state.streamingReasoning}
              retryStatus={state.retryStatus}
              liveTools={state.liveTools}
              olderSentinelRef={scroll.olderSentinelRef}
              onTriggerLoadOlder={scroll.triggerLoadOlder}
              loadImage={loadImage}
              onQuickPrompt={handleQuickPrompt}
              onRetryFailedTurn={() => {
                if (ready) void state.retryFailedTurn()
              }}
              retryingFailedTurn={state.retryingFailedTurn}
              retryFailedTurnError={state.retryFailedTurnError}
              {...(lastUserMessage !== undefined && canQuickQueueSend
                ? { onRetryLast: () => void sendQuickPayload(lastUserMessage.text, lastUserMessage.attachments ?? []) }
                : {})}
              onDismissError={state.clearError}
              {...(props.onOpenUpdates !== undefined ? { onOpenUpdates: props.onOpenUpdates } : {})}
              onOpenFile={(path, line) => preview.openFile(path, line)}
              onDownloadAttachment={handleDownloadAttachment}
              {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
              {...(props.connection !== null
                ? {
                    onStopTask: async (chatId: string, targetDeviceId?: string) => {
                      try {
                        await props.connection!.interruptChat(targetDeviceId ?? props.deviceId, chatId)
                        props.onToast('已发送停止指令')
                      } catch (err) {
                        props.onToast(err instanceof Error ? err.message : '停止任务失败')
                      }
                    },
                  }
                : {})}
              {...(props.onOpenProject !== undefined ? { onOpenProject: props.onOpenProject } : {})}
              {...(activeTaskIds !== undefined ? { activeTaskIds } : {})}
              {...(state.board !== null ? { activeTasks: state.board.activeTasks } : {})}
              triggerContext={triggerContext}
              sessionKey={viewKey} restoreAnchorSeq={scroll.restoreAnchorSeq}
              highlightedSeq={reply.highlightedSeq}
              onReplyToEntry={reply.replyToEntry}
              onJumpToSeq={seq => void reply.jumpToSeq(seq)}
              confirmationActions={confirmationActions}
              {...(canQuickQueueSend ? { onContinueTurn: (stopKind, entrySeq) => void sendQuickPayload(continuePromptForStopKind(stopKind), [], undefined, entrySeq !== undefined ? continueQueueKey(entrySeq) : undefined) } : {})}
            />
          </div>

          {scroll.showJumpBottom ? (
            <button
              type="button"
              className={styles.jumpBottom}
              data-testid="host-agent-jump-bottom"
              onClick={scroll.jumpToBottom}
            >
              <span aria-hidden="true">↓</span>
              {scroll.unreadCount > 0 ? <span className={styles.unreadDot} /> : null}
              <span>{scroll.unreadCount > 0 ? `${scroll.unreadCount} 条新消息` : '回到底部'}</span>
            </button>
          ) : null}
        </div>
      }
      interactionDock={
        online && !state.unsupported ? (
          <div className={styles.inlineDock} data-testid="host-agent-inline-dock">
            <DecisionDeck
              key={viewKey}
              decisions={pendingDecisions}
              disabled={decisionDisabled}
              wide={props.variant === 'page'}
              collapsed={deckCollapsed}
              onCollapsedChange={setDeckCollapsed}
              {...(props.focusedDecisionKey !== undefined ? { focusedDecisionKey: props.focusedDecisionKey } : {})}
              onAnswerApproval={handleAnswerApproval}
              onAnswerQuestion={handleAnswerQuestion}
              onCancelQuestion={handleCancelQuestion}
              {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
              {...(props.onInspectTask !== undefined ? { onInspectTask: props.onInspectTask } : {})}
              onAskHostAdvice={prefill => {
                setDraftText(prefill)
                window.setTimeout(() => composerRef.current?.focus(), 10)
              }}
            />
          </div>
        ) : undefined
      }
      footer={
        <HostAgentComposer
          scopeKind={props.scope.kind}
          online={online}
          ready={ready}
          unsupported={state.unsupported}
          isRunning={isRunning}
          aborting={state.aborting}
          actionDisabled={actionDisabled}
          queueSupported={state.queueSupported}
          queue={state.queue}
          draftText={draftText}
          textareaRef={composerRef}
          images={images.images}
          uploadingImages={images.uploading}
          readyImageCount={images.attachments.length}
          models={state.models}
          modelSelection={state.summary?.modelSelection}
          resolvedModel={state.summary?.resolvedModel}
          resolvedProviderId={state.summary?.resolvedProviderId}
          compression={state.summary?.compression}
          lastUsage={lastUsage}
          replyTo={reply.replyTo}
          availableTasks={state.board?.activeTasks ?? []}
          {...(props.focusedProjectPath !== undefined ? { focusedProjectPath: props.focusedProjectPath } : {})}
          onCancelReply={reply.clearReply}
          onChangeReplyTask={reply.changeReplyTask}
          onDraftChange={setDraftText}
          onPasteImages={images.add}
          onRemoveImage={images.remove}
          onSend={handleSend}
          onQueueEdit={state.queueEdit}
          onAbort={() => void state.abortTurn()}
          onSelectModel={handleSelectModel}
          onCompress={handleCompress}
          clearing={state.clearing}
          onClear={handleRequestClear}
        />
      }
      overlays={
        <>
          {extrasModal !== null ? (
            <HostAgentExtrasModal
              kind={extrasModal}
              title={props.title}
              scope={props.scope}
              disabled={actionDisabled}
              jobs={state.crons}
              recentRuns={state.recentRuns}
              onUpsertCron={job => state.runAction(async () => { if (!conn) return; await conn.hostAgent.upsertCron(props.deviceId, job); await state.reloadAll() }, '已保存定时任务')}
              onToggleCron={(jobId, enabled) => state.runAction(async () => { if (!conn) return; await conn.hostAgent.toggleCron(props.deviceId, jobId, enabled); await state.reloadAll() })}
              onDeleteCron={jobId => state.runAction(async () => { if (!conn) return; await conn.hostAgent.deleteCron(props.deviceId, jobId); await state.reloadAll() }, '已删除定时任务')}
              onRunCronNow={jobId => state.runAction(async () => { if (!conn) return; const r = await conn.hostAgent.runCronNow(props.deviceId, jobId); await state.reloadAll(); props.onToast(`定时任务执行完成：${r.run.status}`) })}
              onClose={() => setExtrasModal(null)}
            />
          ) : null}
          {preview.active !== undefined ? (
            <HostAgentFilePreviewModal
              connection={conn}
              connectionOpen={props.connectionOpen}
              deviceId={props.deviceId}
              target={preview.active}
              canGoBack={preview.canGoBack}
              loadImage={loadImage}
              onOpenFile={(path, line) => preview.openFile(path, line)}
              onGoBack={preview.goBack}
              onClose={preview.close}
              onToast={props.onToast}
            />
          ) : null}
          <ClearContextConfirmModal open={clearConfirmOpen} isRunning={isRunning} clearing={state.clearing} onConfirm={() => void handleConfirmClear()} onCancel={() => setClearConfirmOpen(false)} />
        </>
      }
    />
  )

  const rootTestId = props.scope.kind === 'device' || props.variant === 'page' ? 'device-host-agent-view' : 'project-host-agent-view'
  return (
    <div className={styles.root} data-testid={rootTestId}>
      {props.variant === 'page' ? <div className={styles.pageShell}>{inner}</div> : inner}
    </div>
  )
}
