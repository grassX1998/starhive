import {
  hostBotIdForDevice,
  type BotUiPageDefinition,
  type ChatApprovalDecision,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentAutoArchivedTask,
  type HostAgentReplyContext,
  type HostAgentScope,
  type HostAgentTaskDigest,
} from '@starhive/protocol'
import { useCallback, useMemo, useState, type ReactNode, type Ref } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import type { ArchivedChatEntry } from '../../hooks/useProjectChatActions'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { BotDisplayShell, type BotDisplayTabId } from '../bot/display/BotDisplayShell'
import { DeviceHostOverviewPage } from '../bot/display/DeviceHostOverviewPage'
import { useBotDisplayPages } from '../bot/display/useBotDisplayPages'
import { useBotIdeas } from '../bot/display/useBotIdeas'
import { createIdeaImageBridge } from '../bot/display/useIdeaImages'
import { loadChatImagePreview } from '../chat/chatImages'
import { batchArchiveMerged, type BatchArchiveProgress } from './batchArchiveMerged'
import { HostCanvasView, type HostCanvasTabId } from './HostCanvasView'
import type { HostDeviceOperations } from './HostOverviewPanel'
import styles from './HostWorkspace.module.css'
import { buildTriggerTaskTitleMap } from './taskTriggerFormat'
import type { HostAgentSessionState } from './useHostAgentSession'

export interface HostWorkspaceRightPaneProps {
  projectName: string
  deviceId: string
  device?: DeviceSummary
  deviceHome?: string
  deviceOps?: HostDeviceOperations
  scope: HostAgentScope
  managedProjects?: readonly string[]
  deviceChats?: readonly ChatSummary[]
  focusedProjectPath?: string | null
  onFocusedProjectChange?: (projectPath: string | null) => void
  onEnterProject?: (projectPath: string) => void
  onOpenUpdates?: () => void
  connection: UiConnection | null
  connectionOpen?: boolean
  deviceOnline?: boolean
  ready: boolean
  session: HostAgentSessionState
  canvasTab: HostCanvasTabId
  onCanvasTabChange: (tab: HostCanvasTabId) => void
  chatCollapsed?: boolean
  onToggleChatCollapsed?: () => void
  sidebarVisible?: boolean
  onShowSidebar?: () => void
  narrow?: boolean
  activeTabId?: BotDisplayTabId
  onSelectTab?: (tabId: BotDisplayTabId) => void
  pages?: readonly BotUiPageDefinition[]
  pageBadges?: Readonly<Record<string, string | number>>
  renderCustomPage?: (page: BotUiPageDefinition) => ReactNode
  onRequestNewPage?: () => void
  headerActions?: ReactNode
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onAskHostAdvice?: (prefillText: string) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onTasksArchived?: (entries: readonly ArchivedChatEntry[]) => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  onToast: (message: string) => void
  previewOverlayHostRef?: Ref<HTMLDivElement>
}

/**
 * DeviceHostWorkspace 右侧展示区（共享 Top-Tab 展示壳 + 默认状态概览页 + Tab 1 内原地任务钻取）。
 */
export function HostWorkspaceRightPane(props: HostWorkspaceRightPaneProps): ReactNode {
  const state = props.session
  const conn = props.connection
  const [localTabId, setLocalTabId] = useState<BotDisplayTabId>('overview')
  const [reopeningArchivedChatId, setReopeningArchivedChatId] = useState<string | null>(null)

  const activeTabId = props.activeTabId ?? localTabId
  const { onSelectTab: propsOnSelectTab, canvasTab: propsCanvasTab, onCanvasTabChange: propsOnCanvasTabChange } = props
  const handleSelectDisplayTab = useCallback(
    (tabId: BotDisplayTabId): void => {
      if (propsOnSelectTab !== undefined) propsOnSelectTab(tabId)
      else setLocalTabId(tabId)
      if (tabId === 'overview' && propsCanvasTab !== 'overview') {
        propsOnCanvasTabChange('overview')
      }
    },
    [propsCanvasTab, propsOnCanvasTabChange, propsOnSelectTab],
  )

  const actionDisabled = !props.ready || state.loading || state.busyAction || state.unsupported
  const tasks = useMemo(() => state.board?.activeTasks ?? [], [state.board?.activeTasks])
  const decisions = useMemo(() => state.board?.pendingDecisions ?? [], [state.board?.pendingDecisions])
  const confirmations = useMemo(
    () => state.board?.pendingTaskConfirmations ?? [],
    [state.board?.pendingTaskConfirmations],
  )
  const attentionCount =
    decisions.length + confirmations.filter(c => c.state === 'pending').length

  const openCanvasView = useCallback(
    (tab: HostCanvasTabId): void => {
      if (propsOnSelectTab !== undefined) propsOnSelectTab('overview')
      else setLocalTabId('overview')
      propsOnCanvasTabChange(tab)
    },
    [propsOnCanvasTabChange, propsOnSelectTab],
  )

  const handleAnswerApproval = (
    chatId: string,
    requestId: string,
    decision: ChatApprovalDecision,
    message?: string,
    targetDeviceId?: string,
  ): Promise<boolean> =>
    state.runAction(async () => {
      if (!conn) return
      await conn.approveChat(
        targetDeviceId ?? props.deviceId,
        chatId,
        requestId,
        decision,
        message !== undefined ? { message } : undefined,
      )
      await state.reloadAll()
    }, '已转发审批决策')

  const handleAnswerQuestion = (
    chatId: string,
    requestId: string,
    answers: Record<string, string[]>,
    targetDeviceId?: string,
  ): Promise<boolean> =>
    state.runAction(async () => {
      if (!conn) return
      await conn.chatAnswer(targetDeviceId ?? props.deviceId, chatId, requestId, { answers })
      await state.reloadAll()
    }, '已提交回答')

  const handleCancelQuestion = (
    chatId: string,
    requestId: string,
    targetDeviceId?: string,
  ): Promise<boolean> =>
    state.runAction(async () => {
      if (!conn) return
      await conn.chatAnswer(targetDeviceId ?? props.deviceId, chatId, requestId, { cancel: true })
      await state.reloadAll()
    }, '已跳过提问')

  const handleArchiveMergedTasks = async (
    targets: readonly HostAgentTaskDigest[],
    onProgress?: (progress: BatchArchiveProgress) => void,
  ): Promise<void> => {
    if (conn === null || targets.length === 0) return
    await state.runAction(async () => {
      const result = await batchArchiveMerged({
        connection: conn,
        defaultDeviceId: props.deviceId,
        tasks: targets,
        ...(onProgress !== undefined ? { onProgress } : {}),
      })
      if (result.archived.length > 0) {
        props.onTasksArchived?.(result.archived)
      }
      await state.reloadAll()
      if (result.toastMessage !== '') {
        props.onToast(result.toastMessage)
      }
    })
  }

  const handleReopenArchivedTask = async (item: HostAgentAutoArchivedTask): Promise<void> => {
    if (conn === null || reopeningArchivedChatId !== null) return
    setReopeningArchivedChatId(item.chatId)
    try {
      await state.runAction(async () => {
        const res = await conn.reopenTask(item.deviceId ?? props.deviceId, {
          chatId: item.chatId,
          recyclePolicy: 'manual',
        })
        await state.reloadAll()
        props.onToast(
          res.alreadyActive
            ? `任务「${item.title}」已处于活跃态`
            : `已恢复任务「${item.title}」，可继续对话`,
        )
      })
    } finally {
      setReopeningArchivedChatId(null)
    }
  }

  const handleBatchPauseDelivery = async (
    targets: readonly HostAgentTaskDigest[],
  ): Promise<void> => {
    if (!conn?.scm || targets.length === 0) return
    await state.runAction(async () => {
      const results = await Promise.allSettled(
        targets.map(task =>
          conn.scm!.taskDeliveryUpdate(task.deviceId ?? props.deviceId, {
            chatId: task.chatId,
            action: 'pause',
            reason: '总控面板批量暂停托管',
          }),
        ),
      )
      const okCount = results.filter(r => r.status === 'fulfilled').length
      await state.reloadAll()
      props.onToast(
        okCount === targets.length
          ? `已批量暂停 ${okCount} 个任务的自动托管`
          : `已暂停 ${okCount}/${targets.length} 个任务的自动托管`,
      )
    })
  }

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      if (conn === null) return Promise.reject(new Error('not connected'))
      return loadChatImagePreview(conn, props.deviceId, path, mimeType, MAX_PREVIEW_IMAGE_BYTES)
    },
    [conn, props.deviceId],
  )

  const triggerTaskTitles = useMemo(
    () =>
      buildTriggerTaskTitleMap([
        ...(props.deviceChats ?? []).map(c => ({ chatId: c.chatId, title: c.title })),
        ...tasks,
      ]),
    [props.deviceChats, tasks],
  )

  const handleOpenTriggerTask = (chatId: string, targetDeviceId?: string): void => {
    if (tasks.some(t => t.chatId === chatId)) {
      openCanvasView(`task:${chatId}`)
      return
    }
    const activeChat = props.deviceChats?.find(c => c.chatId === chatId && c.archived !== true)
    if (activeChat !== undefined) {
      if (targetDeviceId !== undefined) props.onEnterTask(chatId, activeChat.cwd, targetDeviceId)
      else props.onEnterTask(chatId, activeChat.cwd)
      return
    }
    props.onToast('该目标任务已归档或不在当前活跃列表中')
  }

  const isTaskDrilldown = props.canvasTab !== 'overview'
  const canWrite = props.deviceOps?.canWrite ?? true
  const online = (props.deviceOnline ?? props.ready) && (props.connectionOpen ?? props.ready)
  const canRequestNewPage = online && canWrite
  const hostBotId = useMemo(() => hostBotIdForDevice(props.deviceId), [props.deviceId])
  const ideasState = useBotIdeas(conn, hostBotId, online, props.onToast)
  const hostHome = props.deviceHome ?? props.device?.home
  const ideaImageBridge = useMemo(
    () =>
      createIdeaImageBridge({
        connection: conn,
        hostDeviceId: props.deviceId,
        botId: hostBotId,
        ...(hostHome !== undefined ? { hostHome } : {}),
      }),
    [conn, hostBotId, hostHome, props.deviceId],
  )

  const hostMeta = useMemo(
    () => ({
      tasks,
      decisions,
      confirmations,
      crons: state.crons,
      triggers: state.triggers,
      managedProjects: props.managedProjects ?? [],
      device:
        props.device !== undefined
          ? {
              deviceId: props.device.deviceId,
              hostname: props.device.hostname,
              status: props.device.status,
              os: props.device.os,
              arch: props.device.arch,
              version: props.device.version,
              ...(props.device.home !== undefined ? { home: props.device.home } : {}),
            }
          : { deviceId: props.deviceId, hostname: props.projectName, status: online ? 'online' : 'offline' },
      memorySummary: state.memoryDraft,
    }),
    [
      confirmations,
      decisions,
      online,
      props.device,
      props.deviceId,
      props.managedProjects,
      props.projectName,
      state.crons,
      state.memoryDraft,
      state.triggers,
      tasks,
    ],
  )

  const resolveHostFlowName = useCallback(
    (flowId: string): string | undefined => {
      const cron = state.crons.find(c => c.id === flowId || `cron_${c.id}` === flowId)
      return cron?.name
    },
    [state.crons],
  )

  const handleSandboxRunHostFlow = useCallback(
    async (flowId: string): Promise<unknown> => {
      if (conn === null || !online) return false
      const matchedCron = state.crons.find(c => c.id === flowId || `cron_${c.id}` === flowId)
      if (matchedCron !== undefined && conn.hostAgent?.runCronNow !== undefined) {
        return state.runAction(async () => {
          const res = await conn.hostAgent.runCronNow(props.deviceId, matchedCron.id)
          await state.reloadAll({ fetchMeta: true })
          props.onToast(
            res.run.status === 'running'
              ? '已在后台启动定时任务，完成后将自动汇报'
              : res.run.status === 'skipped'
                ? res.run.gateReason ?? '定时任务已在运行中，已跳过本次触发'
                : `定时任务执行完成：${res.run.status}`,
          )
        })
      }
      if (conn.bot?.runFlowNow !== undefined) {
        return state.runAction(async () => {
          const res = await conn.bot.runFlowNow(hostBotId, flowId)
          await state.reloadAll({ fetchMeta: true })
          props.onToast(
            res.accepted === false || res.run.status === 'skipped'
              ? res.run.preflightReason ?? 'Flow 正在运行中，已跳过本次触发'
              : '已在后台启动 Flow，完成后将自动汇报',
          )
        })
      }
      return false
    },
    [conn, hostBotId, online, props, state],
  )

  const displayPages = useBotDisplayPages({
    connection: conn,
    botId: hostBotId,
    botKind: 'host',
    botName: props.projectName,
    hostDeviceId: props.deviceId,
    online,
    canWrite,
    activeTabId,
    onSelectTab: handleSelectDisplayTab,
    hostMeta,
    onPrefillChat: props.onAskHostAdvice ?? (() => undefined),
    onOpenTask: chatId => openCanvasView(`task:${chatId}`),
    onRunFlow: handleSandboxRunHostFlow,
    resolveFlowName: resolveHostFlowName,
    onToast: props.onToast,
  })

  const effectivePages = props.pages ?? displayPages.pages
  const effectiveBadges = props.pageBadges ?? displayPages.pageBadges
  const effectiveMountedIds = props.pages !== undefined ? undefined : displayPages.mountedPageIds
  const effectiveRenderCustomPage = props.renderCustomPage ?? displayPages.renderCustomPage
  const effectiveHeaderActions =
    props.headerActions !== undefined || displayPages.menuNode !== null ? (
      <>
        {props.headerActions}
        {displayPages.menuNode}
      </>
    ) : undefined

  const overviewContent = isTaskDrilldown ? (
    <HostCanvasView
      projectName={props.projectName}
      deviceId={props.deviceId}
      {...(props.device !== undefined ? { device: props.device } : {})}
      {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
      connection={conn}
      connectionOpen={props.connectionOpen ?? props.ready}
      deviceOnline={props.deviceOnline ?? props.ready}
      unsupported={state.unsupported}
      {...(props.deviceOps !== undefined ? { deviceOps: props.deviceOps } : {})}
      {...(props.deviceChats !== undefined ? { deviceChats: props.deviceChats } : {})}
      {...(state.board?.recentAutoArchived !== undefined
        ? { recentAutoArchived: state.board.recentAutoArchived }
        : {})}
      scope={props.scope}
      {...(props.managedProjects !== undefined ? { managedProjects: props.managedProjects } : {})}
      {...(state.board?.projectOverviews !== undefined
        ? { projectOverviews: state.board.projectOverviews }
        : {})}
      {...(props.focusedProjectPath !== undefined
        ? { focusedProjectPath: props.focusedProjectPath }
        : {})}
      {...(props.onFocusedProjectChange !== undefined
        ? { onSelectProjectFilter: props.onFocusedProjectChange }
        : {})}
      {...(props.onEnterProject !== undefined ? { onEnterProject: props.onEnterProject } : {})}
      {...(props.onOpenUpdates !== undefined ? { onOpenUpdates: props.onOpenUpdates } : {})}
      activeTab={props.canvasTab}
      tasks={tasks}
      decisions={decisions}
      confirmations={confirmations}
      disabled={actionDisabled}
      onSelectTab={openCanvasView}
      onOpenGovernance={() => openCanvasView('overview')}
      {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
      loadImage={loadImage}
      onFocusDecision={props.onFocusDecision}
      onAnswerApproval={handleAnswerApproval}
      onAnswerQuestion={handleAnswerQuestion}
      onCancelQuestion={handleCancelQuestion}
      {...(props.onLocateReport !== undefined ? { onLocateReport: props.onLocateReport } : {})}
      {...(props.onQuickReplyTask !== undefined ? { onQuickReplyTask: props.onQuickReplyTask } : {})}
      {...(props.onAskHostAdvice !== undefined ? { onAskHostAdvice: props.onAskHostAdvice } : {})}
      onEnterTask={props.onEnterTask}
      {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
      {...(conn !== null ? { onReopenArchivedTask: handleReopenArchivedTask } : {})}
      reopeningArchivedChatId={reopeningArchivedChatId}
      onToast={props.onToast}
    />
  ) : (
    <DeviceHostOverviewPage
      projectName={props.projectName}
      deviceId={props.deviceId}
      {...(props.device !== undefined ? { device: props.device } : {})}
      {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
      deviceOnline={props.deviceOnline ?? props.ready}
      unsupported={state.unsupported}
      scope={props.scope}
      {...(props.managedProjects !== undefined ? { managedProjects: props.managedProjects } : {})}
      {...(state.board?.projectOverviews !== undefined
        ? { projectOverviews: state.board.projectOverviews }
        : {})}
      {...(props.focusedProjectPath !== undefined
        ? { focusedProjectPath: props.focusedProjectPath }
        : {})}
      {...(props.onFocusedProjectChange !== undefined
        ? { onFocusedProjectChange: props.onFocusedProjectChange }
        : {})}
      {...(props.onEnterProject !== undefined ? { onEnterProject: props.onEnterProject } : {})}
      {...(props.onOpenUpdates !== undefined ? { onOpenUpdates: props.onOpenUpdates } : {})}
      {...(props.deviceOps !== undefined ? { deviceOps: props.deviceOps } : {})}
      tasks={tasks}
      decisions={decisions}
      confirmations={confirmations}
      {...(state.board?.recentAutoArchived !== undefined
        ? { recentAutoArchived: state.board.recentAutoArchived }
        : {})}
      crons={state.crons}
      recentRuns={state.recentRuns}
      triggers={state.triggers}
      triggerRecentRuns={state.triggerRecentRuns}
      triggerTaskTitles={triggerTaskTitles}
      triggerTaskMeta={state.triggerTaskMeta}
      {...(state.summary?.compression !== undefined ? { compression: state.summary.compression } : {})}
      disabled={actionDisabled}
      reopeningArchivedChatId={reopeningArchivedChatId}
      onFocusDecision={props.onFocusDecision}
      {...(props.onLocateReport !== undefined ? { onLocateReport: props.onLocateReport } : {})}
      {...(props.onQuickReplyTask !== undefined ? { onQuickReplyTask: props.onQuickReplyTask } : {})}
      onPreviewTask={chatId => openCanvasView(`task:${chatId}`)}
      onInspectArchivedTask={item => openCanvasView(`task:${item.chatId}`)}
      {...(conn !== null ? { onReopenArchivedTask: handleReopenArchivedTask } : {})}
      onEnterTask={props.onEnterTask}
      {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
      {...(conn !== null ? { onArchiveMergedTasks: handleArchiveMergedTasks } : {})}
      {...(conn?.scm !== undefined ? { onBatchPauseDelivery: handleBatchPauseDelivery } : {})}
      onCancelTrigger={state.cancelTrigger}
      onCancelTriggersBatch={state.cancelTriggersBatch}
      onOpenTriggerTask={handleOpenTriggerTask}
      ideasState={ideasState}
      {...(ideaImageBridge !== undefined ? { ideaImageBridge } : {})}
    />
  )

  return (
    <div className={styles.hostPane} data-testid="host-workspace-right-pane">
      <BotDisplayShell
        activeTabId={activeTabId}
        onSelectTab={handleSelectDisplayTab}
        overviewAttentionCount={attentionCount}
        pages={effectivePages}
        pageBadges={effectiveBadges}
        {...(effectiveMountedIds !== undefined ? { mountedPageIds: effectiveMountedIds } : {})}
        renderCustomPage={effectiveRenderCustomPage}
        offlineReadOnly={displayPages.offlineReadOnly}
        chatCollapsed={props.chatCollapsed ?? false}
        onToggleChatCollapsed={props.onToggleChatCollapsed ?? (() => undefined)}
        {...(props.sidebarVisible !== undefined ? { sidebarVisible: props.sidebarVisible } : {})}
        {...(props.onShowSidebar !== undefined ? { onShowSidebar: props.onShowSidebar } : {})}
        {...(props.narrow !== undefined ? { narrow: props.narrow } : {})}
        {...(props.onRequestNewPage !== undefined ? { onRequestNewPage: props.onRequestNewPage } : {})}
        canRequestNewPage={canRequestNewPage}
        {...(effectiveHeaderActions !== undefined ? { headerActions: effectiveHeaderActions } : {})}
        overviewFlush={isTaskDrilldown}
        overviewContent={overviewContent}
        testId={isTaskDrilldown ? 'host-display-shell' : 'host-canvas-view'}
        ariaLabel="设备展示区页签"
        {...(props.previewOverlayHostRef !== undefined ? { overlayHostRef: props.previewOverlayHostRef } : {})}
      />
      {displayPages.modalsNode}
    </div>
  )
}
