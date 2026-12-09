import type {
  ChatApprovalDecision,
  ChatSummary,
  DeviceSummary,
  EngineName,
  HostAgentReplyContext,
  HostAgentScope,
} from '@starhive/protocol'
import { useCallback, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { Splitter } from '../../layout'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { DEFAULT_WORKSPACE_LAYOUT, WORKSPACE_LIMITS } from '../../state/workspaceState'
import { loadChatImagePreview } from '../chat/chatImages'
import { HostCanvasView, type HostCanvasTabId } from './HostCanvasView'
import { HostControlPanel } from './HostControlPanel'
import { HostGovernancePanel } from './HostGovernancePanel'
import type { HostDeviceOperations } from './HostOverviewPanel'
import { useProposalApproveFlow } from './InplaceLockConflictDialog'
import styles from './HostWorkspace.module.css'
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
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  onToast: (message: string) => void
  /** 可选：仅旧项目兼容模式传入，单机设备 Host 工作区不传。 */
  editorSlot?: ReactNode
  /** 可选：非阻塞文件预览内嵌画布内容（canvasTab === 'file' 时交由 HostCanvasView 渲染）。 */
  filePreviewSlot?: ReactNode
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
  const enabledCronsCount = state.crons.filter(j => j.enabled).length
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
      props.onSideTabChange(
        tab === 'memory' || tab === 'crons' || tab.startsWith('cron:') ? 'governance' : 'control',
      )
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

  const handleCompress = async (): Promise<void> => {
    if (!conn) return
    await state.runAction(async isStillCurrent => {
      const res = await conn.hostAgent.compress(props.deviceId, props.scope)
      if (isStillCurrent()) {
        state.setSummary(prev => (prev ? { ...prev, compression: res.compression } : prev))
        props.onToast(`已压缩上下文（${res.compression.estimatedTokens} tokens）`)
      }
    })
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

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      if (conn === null) return Promise.reject(new Error('not connected'))
      return loadChatImagePreview(conn, props.deviceId, path, mimeType, MAX_PREVIEW_IMAGE_BYTES)
    },
    [conn, props.deviceId],
  )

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
          title="定时任务与记忆（定时任务 / 分层 memory.md / 上下文压缩）"
          aria-label="定时任务与记忆"
          onClick={() => clickTab('governance')}
        >
          <Icon name="worktree" />
          {enabledCronsCount > 0 ? <span className={styles.actBadge}>{enabledCronsCount}</span> : null}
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
                    onInspectProposal={id => openCanvasView(`proposal:${id}`)}
                  />
                ) : (
                  <HostGovernancePanel
                    jobs={state.crons}
                    tasks={tasks}
                    proposals={state.proposals}
                    recentRuns={state.recentRuns}
                    activeCanvasId={props.canvasTab}
                    memoryDraft={state.memoryDraft}
                    projectMemories={state.projectMemories}
                    {...(props.focusedProjectPath !== undefined
                      ? { focusedProjectPath: props.focusedProjectPath }
                      : {})}
                    compression={state.summary?.compression}
                    disabled={actionDisabled}
                    isRunning={isRunning}
                    onInspectCron={jobId => openCanvasView(`cron:${jobId}`)}
                    onToggleCron={async (jobId, enabled) => {
                      if (!conn) return
                      await state.runAction(async () => {
                        await conn.hostAgent.toggleCron(props.deviceId, jobId, enabled)
                        await state.reloadAll()
                      })
                    }}
                    onRunCronNow={async jobId => {
                      if (!conn) return
                      await state.runAction(async () => {
                        const res = await conn.hostAgent.runCronNow(props.deviceId, jobId)
                        await state.reloadAll()
                        props.onToast(`定时任务执行完成：${res.run.status}`)
                      })
                    }}
                    onManageCrons={() => openCanvasView('crons')}
                    onOpenMemoryEditor={proj => {
                      setMemoryInitProject(proj ?? null)
                      openCanvasView('memory')
                    }}
                    onCompressContext={handleCompress}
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
            jobs={state.crons}
            recentRuns={state.recentRuns}
            memoryDraft={state.memoryDraft}
            projectMemories={state.projectMemories}
            initialMemoryProject={memoryInitProject}
            disabled={actionDisabled}
            onSelectTab={openCanvasView}
            onOpenGovernance={() => props.onSideTabChange('governance')}
            {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
            {...(props.filePreviewSlot !== undefined
              ? { filePreviewSlot: props.filePreviewSlot }
              : {})}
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
            onUpsertCron={job =>
              state.runAction(async () => {
                if (!conn) return
                await conn.hostAgent.upsertCron(props.deviceId, job)
                await state.reloadAll()
              }, '已保存定时任务')
            }
            onToggleCron={(jobId, enabled) =>
              state.runAction(async () => {
                if (!conn) return
                await conn.hostAgent.toggleCron(props.deviceId, jobId, enabled)
                await state.reloadAll()
              })
            }
            onDeleteCron={jobId =>
              state.runAction(async () => {
                if (!conn) return
                await conn.hostAgent.deleteCron(props.deviceId, jobId)
                await state.reloadAll()
              }, '已删除定时任务')
            }
            onRunCronNow={jobId =>
              state.runAction(async () => {
                if (!conn) return
                const res = await conn.hostAgent.runCronNow(props.deviceId, jobId)
                await state.reloadAll()
                props.onToast(`定时任务执行完成：${res.run.status}`)
              })
            }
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
