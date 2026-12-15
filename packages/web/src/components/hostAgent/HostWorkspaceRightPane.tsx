import type {
  ChatApprovalDecision,
  ChatSummary,
  DeviceSummary,
  EngineName,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentTaskDigest,
} from '@starhive/protocol'
import { useCallback, useMemo, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import type { ArchivedChatEntry } from '../../hooks/useProjectChatActions'
import { Icon } from '../../icons'
import { Splitter } from '../../layout'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { DEFAULT_WORKSPACE_LAYOUT, WORKSPACE_LIMITS } from '../../state/workspaceState'
import { loadChatImagePreview } from '../chat/chatImages'
import { batchArchiveMerged, type BatchArchiveProgress } from './batchArchiveMerged'
import { HostCanvasView, type HostCanvasTabId } from './HostCanvasView'
import { HostControlPanel } from './HostControlPanel'
import { HostGovernancePanel } from './HostGovernancePanel'
import type { HostDeviceOperations } from './HostOverviewPanel'
import { useProposalApproveFlow } from './InplaceLockConflictDialog'
import styles from './HostWorkspace.module.css'
import { buildTriggerTaskTitleMap } from './taskTriggerFormat'
import { TaskTriggerPanelCard } from './TaskTriggerSection'
import type { HostAgentSessionState } from './useHostAgentSession'

export type HostSideTab = 'control' | 'governance' | 'files' | 'scm'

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
  sideTab: HostSideTab
  canvasTab: HostCanvasTabId
  treeCollapsed: boolean
  treeWidth: number
  onSideTabChange: (tab: HostSideTab) => void
  onCanvasTabChange: (tab: HostCanvasTabId) => void
  onTreeWidth: (width: number) => void
  onToggleTree: () => void
  onShowTree: () => void
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onAskHostAdvice?: (prefillText: string) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onTasksArchived?: (entries: readonly ArchivedChatEntry[]) => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  onToast: (message: string) => void
  /** 可选：仅旧项目兼容模式传入，单机设备 Host 工作区不传。 */
  editorSlot?: ReactNode
}

export function HostWorkspaceRightPane(props: HostWorkspaceRightPaneProps): ReactNode {
  const [memoryInitProject, setMemoryInitProject] = useState<string | null>(null)
  const state = props.session
  const conn = props.connection
  const isRunning = state.summary?.turnState === 'running'
  const actionDisabled = !props.ready || state.loading || state.busyAction || state.unsupported
  const tasks = state.board?.activeTasks ?? []
  const decisions = state.board?.pendingDecisions ?? []
  const confirmations = state.board?.pendingTaskConfirmations ?? []
  const pendingProposalsCount = state.proposals.filter(p => p.status === 'pending').length
  const attentionCount =
    decisions.length + confirmations.filter(c => c.state === 'pending').length

  const hasEditorSlot = props.editorSlot !== undefined
  const isEditorTab = hasEditorSlot && (props.sideTab === 'files' || props.sideTab === 'scm')

  const clickTab = (target: HostSideTab): void => {
    if (props.sideTab === target && !props.treeCollapsed && !isEditorTab) {
      props.onToggleTree()
      return
    }
    props.onSideTabChange(target)
    if (props.treeCollapsed) props.onShowTree()
  }

  const openCanvasView = (tab: HostCanvasTabId): void => {
    props.onCanvasTabChange(tab)
    if (isEditorTab) {
      props.onSideTabChange(tab === 'memory' ? 'governance' : 'control')
    }
  }

  const { handleApproveProposal, conflictDialog } = useProposalApproveFlow({
    connection: conn,
    deviceId: props.deviceId,
    scope: props.scope,
    proposals: state.proposals,
    activeTasks: state.board?.activeTasks ?? [],
    runAction: state.runAction,
    reloadAll: state.reloadAll,
    onToast: props.onToast,
    onOpenTask: props.onEnterTask,
  })

  const handleRejectProposal = async (
    proposalId: string,
    opts: { reason?: string; dismissPermanently: boolean },
  ): Promise<void> => {
    if (!conn) return
    await state.runAction(async () => {
      await conn.hostAgent.rejectProposal(props.deviceId, {
        scope: props.scope,
        proposalId,
        ...opts,
      })
      await state.reloadAll()
    }, '已驳回提案')
  }

  const handleSaveMemory = async (projectPath?: string): Promise<void> => {
    if (!conn) return
    const normProj = projectPath?.replace(/[\\/]+$/, '')
    const content = normProj ? (state.projectMemories[normProj] ?? '') : state.memoryDraft
    await state.runAction(async isStillCurrent => {
      const res = await conn.hostAgent.configure(props.deviceId, {
        scope: props.scope,
        memory: content,
        ...(normProj ? { memoryTarget: { kind: 'project', projectPath: normProj } } : {}),
      })
      if (isStillCurrent()) state.setSummary(res.summary)
    }, normProj ? '已保存项目专属记忆' : '已保存设备全局长期记忆')
  }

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

  return (
    <div className={styles.hostPane} data-testid="host-workspace-right-pane">
      <nav className={styles.actbar} role="tablist" aria-label="Host Agent 工作区视图">
        <button
          type="button"
          role="tab"
          aria-selected={props.sideTab === 'control' && !props.treeCollapsed}
          className={`${styles.actBtn} ${props.sideTab === 'control' && !props.treeCollapsed ? styles.actBtnOn : ''}`}
          title="设备总控（活跃任务、待确认与提案）"
          aria-label="设备总控"
          onClick={() => clickTab('control')}
        >
          <Icon name="agent" />
          {attentionCount > 0 ? (
            <span className={styles.actDot} aria-hidden="true" />
          ) : pendingProposalsCount > 0 ? (
            <span className={styles.actBadge}>{pendingProposalsCount}</span>
          ) : null}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={props.sideTab === 'governance' && !props.treeCollapsed}
          className={`${styles.actBtn} ${props.sideTab === 'governance' && !props.treeCollapsed ? styles.actBtnOn : ''}`}
          title="长期记忆与上下文（分层 memory.md / 上下文压缩）"
          aria-label="长期记忆与上下文"
          onClick={() => clickTab('governance')}
        >
          <Icon name="worktree" />
        </button>

        {hasEditorSlot ? (
          <>
            <div className={styles.actSep} />
            <button
              type="button"
              role="tab"
              aria-selected={props.sideTab === 'files'}
              className={`${styles.actBtn} ${props.sideTab === 'files' ? styles.actBtnOn : ''}`}
              title="项目文件（主分支浏览）"
              aria-label="项目文件"
              onClick={() => clickTab('files')}
            >
              <Icon name="file" />
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={props.sideTab === 'scm'}
              className={`${styles.actBtn} ${props.sideTab === 'scm' ? styles.actBtnOn : ''}`}
              title="主分支 Git 状态"
              aria-label="主分支 Git"
              onClick={() => clickTab('scm')}
            >
              <Icon name="git" />
            </button>
          </>
        ) : null}
      </nav>

      {!isEditorTab ? (
        <>
          {!props.treeCollapsed ? (
            <>
              <aside
                className={styles.sidePane}
                style={{ width: props.treeWidth || DEFAULT_WORKSPACE_LAYOUT.treeWidth }}
              >
                {props.sideTab === 'control' ? (
                  <HostControlPanel
                    title={props.scope.kind === 'device' ? '设备总控' : '项目总控'}
                    {...(props.managedProjects !== undefined
                      ? { managedProjects: props.managedProjects }
                      : {})}
                    {...(props.focusedProjectPath !== undefined
                      ? { focusedProjectPath: props.focusedProjectPath }
                      : {})}
                    {...(props.onFocusedProjectChange !== undefined
                      ? { onFocusedProjectChange: props.onFocusedProjectChange }
                      : {})}
                    tasks={tasks}
                    decisions={decisions}
                    confirmations={confirmations}
                    proposals={state.proposals}
                    activeCanvasId={props.canvasTab}
                    disabled={actionDisabled}
                    onOpenOverview={() => openCanvasView('overview')}
                    onFocusDecision={props.onFocusDecision}
                    {...(props.onLocateReport !== undefined
                      ? { onLocateReport: props.onLocateReport }
                      : {})}
                    {...(props.onQuickReplyTask !== undefined
                      ? { onQuickReplyTask: props.onQuickReplyTask }
                      : {})}
                    onPreviewTask={chatId => openCanvasView(`task:${chatId}`)}
                    onEnterTask={props.onEnterTask}
                    {...(props.onArchiveTask !== undefined
                      ? { onArchiveTask: props.onArchiveTask }
                      : {})}
                    {...(conn !== null
                      ? { onArchiveMergedTasks: handleArchiveMergedTasks }
                      : {})}
                    {...(conn?.scm !== undefined
                      ? { onBatchPauseDelivery: handleBatchPauseDelivery }
                      : {})}
                    onInspectProposal={id => openCanvasView(`proposal:${id}`)}
                    {...(state.board?.recentAutoArchived !== undefined
                      ? { recentAutoArchived: state.board.recentAutoArchived }
                      : {})}
                    onInspectArchivedTask={item => openCanvasView(`task:${item.chatId}`)}
                    footer={
                      <TaskTriggerPanelCard
                        triggers={state.triggers}
                        taskTitles={triggerTaskTitles}
                        disabled={actionDisabled}
                        testId="host-triggers-section"
                        onCancel={state.cancelTrigger}
                        onOpenTask={handleOpenTriggerTask}
                      />
                    }
                  />
                ) : (
                  <HostGovernancePanel
                    memoryDraft={state.memoryDraft}
                    projectMemories={state.projectMemories}
                    {...(props.focusedProjectPath !== undefined
                      ? { focusedProjectPath: props.focusedProjectPath }
                      : {})}
                    compression={state.summary?.compression}
                    disabled={actionDisabled}
                    isRunning={isRunning}
                    onOpenMemoryEditor={proj => {
                      setMemoryInitProject(proj ?? null)
                      openCanvasView('memory')
                    }}
                  />
                )}
              </aside>
              <Splitter
                orientation="vertical"
                value={props.treeWidth}
                min={WORKSPACE_LIMITS.treeWidth.min}
                max={WORKSPACE_LIMITS.treeWidth.max}
                onChange={props.onTreeWidth}
                label="调整 Host 侧栏宽度"
              />
            </>
          ) : null}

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
            {...(props.managedProjects !== undefined
              ? { managedProjects: props.managedProjects }
              : {})}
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
            proposals={state.proposals}
            memoryDraft={state.memoryDraft}
            projectMemories={state.projectMemories}
            initialMemoryProject={memoryInitProject}
            disabled={actionDisabled}
            onSelectTab={openCanvasView}
            onOpenGovernance={() => props.onSideTabChange('governance')}
            {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
            loadImage={loadImage}
            onFocusDecision={props.onFocusDecision}
            onAnswerApproval={handleAnswerApproval}
            onAnswerQuestion={handleAnswerQuestion}
            onCancelQuestion={handleCancelQuestion}
            {...(props.onLocateReport !== undefined
              ? { onLocateReport: props.onLocateReport }
              : {})}
            {...(props.onQuickReplyTask !== undefined
              ? { onQuickReplyTask: props.onQuickReplyTask }
              : {})}
            {...(props.onAskHostAdvice !== undefined
              ? { onAskHostAdvice: props.onAskHostAdvice }
              : {})}
            onEnterTask={props.onEnterTask}
            {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
            onToast={props.onToast}
            onApproveProposal={handleApproveProposal}
            onRejectProposal={handleRejectProposal}
            onMemoryChange={(next, proj) => {
              if (proj) state.setProjectMemoryDraft(proj, next)
              else state.setMemoryDraft(next)
            }}
            onSaveMemory={handleSaveMemory}
          />
        </>
      ) : null}

      {hasEditorSlot ? (
        <div className={isEditorTab ? styles.embeddedEditor : styles.hiddenPane}>
          {props.editorSlot}
        </div>
      ) : null}
      {conflictDialog}
    </div>
  )
}
