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
import type { HostProposal } from '../../conn/legacyProposalTypes'
import type { ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { decisionKeyOf } from './DecisionDeck'
import { HostCanvasTaskPreview } from './HostCanvasTaskPreview'
import {
  HostOverviewPanel,
  type HostCanvasTabId,
  type HostDeviceOperations,
} from './HostOverviewPanel'
import { HostProposalDetailView } from './HostProposalDetailView'
import type { ProposalApproveOptions } from './ProposalStagingDrafts'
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
  proposals: readonly HostProposal[]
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
  onApproveProposal: (
    proposalId: string,
    opts: ProposalApproveOptions,
  ) => Promise<boolean | void>
  onRejectProposal: (
    proposalId: string,
    opts: { reason?: string; dismissPermanently: boolean },
  ) => Promise<void>
  onAskHostAdvice?: (prefillText: string) => void
}

function viewTitleOf(
  tab: HostCanvasTabId,
  tasks: readonly HostAgentTaskDigest[],
  proposals: readonly HostProposal[],
  recentAutoArchived?: readonly HostAgentAutoArchivedTask[],
): string {
  if (tab === 'overview') return '态势总览'
  if (tab.startsWith('proposal:')) {
    const id = tab.slice('proposal:'.length)
    const p = proposals.find(item => item.id === id)
    return p ? `提案审阅 · ${p.title}` : '提案审阅'
  }
  const chatId = tab.slice('task:'.length)
  const t = tasks.find(item => item.chatId === chatId)
  if (t !== undefined) return `任务进展 · ${t.title}`
  const archived = recentAutoArchived?.find(item => item.chatId === chatId)
  return archived ? `已归档回溯 · ${archived.title}` : '任务进展预览'
}

/**
 * 单预览主画布视图（不堆叠多任务 Tab）：
 * - 在「态势总览」与「当前选中详情预览（任务进展 / 提案审阅 / 分层 memory.md / 定时任务详情与配置）」间清爽切换；
 * - 点击任意任务直接替换当前预览内容，顶部提供一键返回「态势总览」。
 */
export function HostCanvasView(props: HostCanvasViewProps): ReactNode {
  const pendingProposals = props.proposals.filter(p => p.status === 'pending')
  const pendingConfirmations = (props.confirmations ?? []).filter(c => c.state === 'pending')

  const renderContent = (): ReactNode => {
    if (props.activeTab.startsWith('proposal:')) {
      const id = props.activeTab.slice('proposal:'.length)
      const prop = props.proposals.find(p => p.id === id)
      return (
        <HostProposalDetailView
          deviceId={props.deviceId}
          proposal={prop}
          disabled={props.disabled}
          {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
          {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})}
          onApproveProposal={props.onApproveProposal}
          onRejectProposal={props.onRejectProposal}
          {...(props.onAskHostAdvice !== undefined ? { onAskHostAdvice: props.onAskHostAdvice } : {})}
        />
      )
    }

    if (props.activeTab.startsWith('task:')) {
      const chatId = props.activeTab.slice('task:'.length)
      const archivedItem = props.recentAutoArchived?.find(a => a.chatId === chatId)
      const liveSummary = props.deviceChats?.find(c => c.chatId === chatId)
      const task: HostAgentTaskDigest | undefined =
        props.tasks.find(t => t.chatId === chatId) ??
        (archivedItem !== undefined
          ? {
              chatId: archivedItem.chatId,
              title: archivedItem.title,
              engine: liveSummary?.engine ?? DEFAULT_ENGINE,
              projectPath: archivedItem.projectPath,
              turnState: 'idle',
              updatedAt: archivedItem.archivedAt,
              ...(archivedItem.taskIntent !== undefined ? { taskIntent: archivedItem.taskIntent } : {}),
              ...(archivedItem.deviceId !== undefined ? { deviceId: archivedItem.deviceId } : {}),
              ...(archivedItem.deviceHostname !== undefined ? { deviceHostname: archivedItem.deviceHostname } : {}),
            }
          : undefined)
      const taskDecisions = props.decisions.filter(d => d.chatId === chatId)
      const conf = (props.confirmations ?? []).find(
        c => c.taskRef.chatId === chatId && c.state !== 'resolved',
      )
      const isArchivedTask = archivedItem !== undefined && props.tasks.every(t => t.chatId !== chatId)
      return (
        <HostCanvasTaskPreview
          deviceId={props.deviceId}
          {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
          connection={props.connection}
          connectionOpen={props.connectionOpen}
          deviceOnline={props.deviceOnline}
          task={task}
          {...(liveSummary !== undefined ? { liveSummary } : {})}
          archived={isArchivedTask || liveSummary?.archived === true}
          reopening={props.reopeningArchivedChatId === chatId}
          {...(archivedItem !== undefined && props.onReopenArchivedTask !== undefined
            ? { onReopenTask: () => props.onReopenArchivedTask?.(archivedItem) }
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
        pendingProposals={pendingProposals}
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
            {viewTitleOf(props.activeTab, props.tasks, props.proposals, props.recentAutoArchived)}
          </span>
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
          props.activeTab.startsWith('task:') &&
          props.tasks.some(t => t.chatId === props.activeTab.slice('task:'.length))
            ? styles.canvasBodyFlush
            : styles.canvasBody
        }
      >
        {renderContent()}
      </div>
    </main>
  )
}
