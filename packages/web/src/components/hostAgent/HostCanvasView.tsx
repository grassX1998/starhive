import {
  DEFAULT_ENGINE,
  type ChatApprovalDecision,
  type ChatSummary,
  type DeviceSummary,
  type EngineName,
  type HostAgentAutoArchivedTask,
  type HostAgentPendingDecision,
  type HostAgentProjectOverview,
  type HostAgentReplyContext,
  type HostAgentScope,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import dualStyles from '../chat/PlanMissionDualFaceBar.module.css'
import { isMissionTask } from './HostCanvasMissionPreview'
import { HostCanvasTaskPreview } from './HostCanvasTaskPreview'
import {
  HostOverviewPanel,
  type HostCanvasTabId,
  type HostDeviceOperations,
} from './HostOverviewPanel'
import styles from './HostWorkspace.module.css'

export type { HostCanvasTabId }

export interface HostCanvasViewProps {
  projectName: string
  deviceId: string
  device?: DeviceSummary
  deviceHome?: string
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  unsupported?: boolean
  deviceOps?: HostDeviceOperations
  deviceChats?: readonly ChatSummary[]
  scope: HostAgentScope
  managedProjects?: readonly string[]
  projectOverviews?: readonly HostAgentProjectOverview[]
  focusedProjectPath?: string | null
  onSelectProjectFilter?: (projectPath: string | null) => void
  onEnterProject?: (projectPath: string) => void
  onOpenUpdates?: () => void
  activeTab: HostCanvasTabId
  tasks: readonly HostAgentTaskDigest[]
  recentAutoArchived?: readonly HostAgentAutoArchivedTask[]
  decisions: readonly HostAgentPendingDecision[]
  confirmations?: readonly HostAgentTaskConfirmation[]
  disabled: boolean
  onSelectTab: (tab: HostCanvasTabId) => void
  onOpenGovernance: () => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onFocusDecision: (decisionKey: string) => void
  onAnswerApproval?: (
    chatId: string,
    requestId: string,
    decision: ChatApprovalDecision,
    message?: string,
    targetDeviceId?: string,
  ) => Promise<boolean>
  onAnswerQuestion?: (
    chatId: string,
    requestId: string,
    answers: Record<string, string[]>,
    targetDeviceId?: string,
  ) => Promise<boolean>
  onCancelQuestion?: (
    chatId: string,
    requestId: string,
    targetDeviceId?: string,
  ) => Promise<boolean>
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onReopenArchivedTask?: (item: HostAgentAutoArchivedTask) => void | Promise<void>
  reopeningArchivedChatId?: string | null
  onToast?: (message: string) => void
  onAskHostAdvice?: (prefillText: string) => void
}

function viewTitleOf(
  tab: HostCanvasTabId,
  tasks: readonly HostAgentTaskDigest[],
  recentAutoArchived?: readonly HostAgentAutoArchivedTask[],
): string {
  if (tab === 'overview') return '态势总览'
  const chatId = tab.slice('task:'.length)
  const t = tasks.find(item => item.chatId === chatId)
  if (t !== undefined) return `任务进展 · ${t.title}`
  const archived = recentAutoArchived?.find(item => item.chatId === chatId)
  return archived ? `已归档回溯 · ${archived.title}` : '任务进展预览'
}

function buildSummaryDigest(summary: ChatSummary): HostAgentTaskDigest {
  return {
    chatId: summary.chatId,
    title: summary.title ?? summary.chatId,
    engine: summary.engine ?? DEFAULT_ENGINE,
    projectPath: summary.projectPath ?? summary.cwd,
    turnState: summary.turnState ?? 'idle',
    updatedAt: summary.updatedAt,
    ...(summary.worktree?.branch !== undefined ? { branch: summary.worktree.branch } : {}),
    ...(summary.taskKind !== undefined ? { taskKind: summary.taskKind } : {}),
    ...(summary.taskIntent !== undefined ? { taskIntent: summary.taskIntent } : {}),
    ...(summary.missionProgress !== undefined ? { missionProgress: summary.missionProgress } : {}),
    ...(summary.managedMissionId !== undefined ? { managedMissionId: summary.managedMissionId } : {}),
  }
}

interface CanvasPlanMissionPair {
  activeFace: 'mission' | 'plan'
  missionChatId: string
  planChatId: string
  planAttention: boolean
}

function resolveCanvasPlanMissionPair(params: {
  chatId: string
  task: HostAgentTaskDigest | undefined
  liveSummary: ChatSummary | undefined
  discoveredOwnerPlanId: string | undefined
  tasks: readonly HostAgentTaskDigest[]
  deviceChats: readonly ChatSummary[] | undefined
}): CanvasPlanMissionPair | null {
  const { chatId, task, liveSummary, discoveredOwnerPlanId, tasks, deviceChats = [] } = params
  if (task === undefined && liveSummary === undefined) return null
  if (isMissionTask(task, liveSummary)) {
    const planId =
      task?.ownerPlanChatId ??
      discoveredOwnerPlanId ??
      tasks.find(t => t.managedMissionId === chatId)?.chatId ??
      deviceChats.find(c => c.managedMissionId === chatId && c.archived !== true)?.chatId
    if (planId === undefined || planId === chatId) return null
    const planTask = tasks.find(t => t.chatId === planId)
    const planSummary = deviceChats.find(c => c.chatId === planId)
    if (planTask === undefined && planSummary === undefined) return null
    return {
      activeFace: 'mission',
      missionChatId: chatId,
      planChatId: planId,
      planAttention: planTask?.blockedKind !== undefined || (planSummary?.pendingApprovals ?? 0) > 0,
    }
  }
  const missionId =
    task?.managedMissionId ??
    liveSummary?.managedMissionId ??
    tasks.find(t => t.ownerPlanChatId === chatId)?.chatId
  if (missionId === undefined || missionId === chatId) return null
  const missionTask = tasks.find(t => t.chatId === missionId)
  const missionSummary = deviceChats.find(c => c.chatId === missionId)
  if (missionSummary?.archived === true) return null
  if (missionTask === undefined && missionSummary === undefined) return null
  return {
    activeFace: 'plan',
    missionChatId: missionId,
    planChatId: chatId,
    planAttention: task?.blockedKind !== undefined || (liveSummary?.pendingApprovals ?? 0) > 0,
  }
}

/**
 * 单预览主画布视图（不堆叠多任务 Tab）：
 * - 在「态势总览」与「当前选中详情预览（任务进展）」间清爽切换；
 * - 点击任意任务直接替换当前预览内容，顶部提供一键返回「态势总览」；
 * - Plan ↔ Mission 复合条目支持顶栏双面切换（「⊞ 推进图 ⇄ 💬 来源 Plan」）。
 */
export function HostCanvasView(props: HostCanvasViewProps): ReactNode {
  const [discoveredOwnerByMission, setDiscoveredOwnerByMission] = useState<Record<string, string>>({})
  const pendingConfirmations = (props.confirmations ?? []).filter(c => c.state === 'pending')
  const activeTaskChatId = props.activeTab.startsWith('task:') ? props.activeTab.slice('task:'.length) : null
  const activeArchivedItem =
    activeTaskChatId !== null ? props.recentAutoArchived?.find(a => a.chatId === activeTaskChatId) : undefined
  const activeLiveSummary =
    activeTaskChatId !== null ? props.deviceChats?.find(c => c.chatId === activeTaskChatId) : undefined
  const activeTask: HostAgentTaskDigest | undefined =
    activeTaskChatId === null
      ? undefined
      : (props.tasks.find(t => t.chatId === activeTaskChatId) ??
        (activeArchivedItem !== undefined
          ? {
              chatId: activeArchivedItem.chatId,
              title: activeArchivedItem.title,
              engine: activeLiveSummary?.engine ?? DEFAULT_ENGINE,
              projectPath: activeArchivedItem.projectPath,
              turnState: 'idle',
              updatedAt: activeArchivedItem.archivedAt,
              ...(activeArchivedItem.taskIntent !== undefined ? { taskIntent: activeArchivedItem.taskIntent } : {}),
              ...(activeArchivedItem.deviceId !== undefined ? { deviceId: activeArchivedItem.deviceId } : {}),
              ...(activeArchivedItem.deviceHostname !== undefined
                ? { deviceHostname: activeArchivedItem.deviceHostname }
                : {}),
            }
          : activeLiveSummary !== undefined
            ? buildSummaryDigest(activeLiveSummary)
            : undefined))
  const dualPair =
    activeTaskChatId !== null
      ? resolveCanvasPlanMissionPair({
          chatId: activeTaskChatId,
          task: activeTask,
          liveSummary: activeLiveSummary,
          discoveredOwnerPlanId: discoveredOwnerByMission[activeTaskChatId],
          tasks: props.tasks,
          deviceChats: props.deviceChats,
        })
      : null

  const renderContent = (): ReactNode => {
    if (activeTaskChatId !== null) {
      const chatId = activeTaskChatId
      const taskDecisions = props.decisions.filter(d => d.chatId === chatId)
      const conf = (props.confirmations ?? []).find(
        c => c.taskRef.chatId === chatId && c.state !== 'resolved',
      )
      const isArchivedTask = activeArchivedItem !== undefined && props.tasks.every(t => t.chatId !== chatId)
      return (
        <HostCanvasTaskPreview
          deviceId={props.deviceId}
          {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
          connection={props.connection}
          connectionOpen={props.connectionOpen}
          deviceOnline={props.deviceOnline}
          task={activeTask}
          {...(activeLiveSummary !== undefined ? { liveSummary: activeLiveSummary } : {})}
          archived={isArchivedTask || activeLiveSummary?.archived === true}
          reopening={props.reopeningArchivedChatId === chatId}
          {...(activeArchivedItem !== undefined && props.onReopenArchivedTask !== undefined
            ? { onReopenTask: () => props.onReopenArchivedTask?.(activeArchivedItem) }
            : {})}
          decisions={taskDecisions}
          confirmation={conf}
          disabled={props.disabled}
          onFocusDecision={props.onFocusDecision}
          {...(props.onAnswerApproval !== undefined ? { onAnswerApproval: props.onAnswerApproval } : {})}
          {...(props.onAnswerQuestion !== undefined ? { onAnswerQuestion: props.onAnswerQuestion } : {})}
          {...(props.onCancelQuestion !== undefined ? { onCancelQuestion: props.onCancelQuestion } : {})}
          {...(props.onLocateReport !== undefined ? { onLocateReport: props.onLocateReport } : {})}
          {...(props.onQuickReplyTask !== undefined ? { onQuickReplyTask: props.onQuickReplyTask } : {})}
          onEnterTask={props.onEnterTask}
          onPreviewOwnerPlan={target => props.onSelectTab(`task:${target.chatId}`)}
          onMissionOwnerPlanResolved={ownerId => {
            if (ownerId !== undefined) {
              setDiscoveredOwnerByMission(prev => (prev[chatId] === ownerId ? prev : { ...prev, [chatId]: ownerId }))
            }
          }}
          onPreviewStageTask={target => {
            if (props.tasks.some(t => t.chatId === target.chatId)) {
              props.onSelectTab(`task:${target.chatId}`)
              return
            }
            const isActiveDeviceChat =
              props.deviceChats === undefined ||
              props.deviceChats.some(c => c.chatId === target.chatId && c.archived !== true)
            if (!isActiveDeviceChat) {
              props.onToast?.('该子任务已归档，请在阶段详情抽屉查看归档摘要或 PR 链接')
              return
            }
            if (target.deviceId !== undefined) {
              props.onEnterTask(target.chatId, target.projectPath, target.deviceId)
            } else {
              props.onEnterTask(target.chatId, target.projectPath)
            }
          }}
          {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
          {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
          {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
        />
      )
    }

    // 默认：设备态势总览
    return (
      <HostOverviewPanel
        projectName={props.projectName}
        deviceId={props.deviceId}
        {...(props.device !== undefined ? { device: props.device } : {})}
        {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
        deviceOnline={props.deviceOnline}
        {...(props.unsupported !== undefined ? { unsupported: props.unsupported } : {})}
        scope={props.scope}
        {...(props.managedProjects !== undefined ? { managedProjects: props.managedProjects } : {})}
        {...(props.projectOverviews !== undefined ? { projectOverviews: props.projectOverviews } : {})}
        {...(props.focusedProjectPath !== undefined ? { focusedProjectPath: props.focusedProjectPath } : {})}
        decisions={props.decisions}
        pendingConfirmations={pendingConfirmations}
        {...(props.deviceOps !== undefined ? { deviceOps: props.deviceOps } : {})}
        {...(props.onSelectProjectFilter !== undefined
          ? { onSelectProjectFilter: props.onSelectProjectFilter }
          : {})}
        {...(props.onEnterProject !== undefined ? { onEnterProject: props.onEnterProject } : {})}
        onSelectTab={props.onSelectTab}
        onOpenGovernance={props.onOpenGovernance}
        {...(props.onOpenUpdates !== undefined ? { onOpenUpdates: props.onOpenUpdates } : {})}
      />
    )
  }

  return (
    <main className={styles.canvas} data-testid="host-canvas-view">
      {props.activeTab !== 'overview' ? (
        <div className={styles.tabsBar} data-testid="host-canvas-nav-bar">
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
            data-testid="host-canvas-back-overview"
            onClick={() => props.onSelectTab('overview')}
          >
            ← 返回态势总览
          </button>
          <span
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--text)',
              marginLeft: 8,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {viewTitleOf(props.activeTab, props.tasks, props.recentAutoArchived)}
          </span>
          {dualPair !== null ? (
            <div
              className={dualStyles.tabs}
              role="tablist"
              aria-label="推进图与来源 Plan 切换"
              data-testid="host-canvas-dual-tabs"
              style={{ marginLeft: 10 }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={dualPair.activeFace === 'mission'}
                className={`${dualStyles.tab}${dualPair.activeFace === 'mission' ? ` ${dualStyles.tabActive}` : ''}`}
                data-testid="host-canvas-tab-mission"
                onClick={() => props.onSelectTab(`task:${dualPair.missionChatId}`)}
              >
                ⊞ 推进图
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={dualPair.activeFace === 'plan'}
                className={`${dualStyles.tab}${dualPair.activeFace === 'plan' ? ` ${dualStyles.tabActive}` : ''}`}
                data-testid="host-canvas-tab-plan"
                onClick={() => props.onSelectTab(`task:${dualPair.planChatId}`)}
              >
                💬 来源 Plan
                {dualPair.planAttention ? (
                  <span className={`${dualStyles.dot} ${dualStyles.dotWarn}`} aria-label="需关注" />
                ) : null}
              </button>
            </div>
          ) : null}
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
            style={{ marginLeft: 'auto' }}
            aria-label="关闭当前预览"
            onClick={() => props.onSelectTab('overview')}
          >
            ×
          </button>
        </div>
      ) : null}
      <div
        className={
          activeTaskChatId !== null && activeTask !== undefined
            ? styles.canvasBodyFlush
            : styles.canvasBody
        }
      >
        {renderContent()}
      </div>
    </main>
  )
}
