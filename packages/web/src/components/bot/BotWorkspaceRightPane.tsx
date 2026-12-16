import {
  cronJobToScenarioFlow,
  filterBotOwnedSubtasks,
  inferBotKindFromId,
  isTargetInBotScope,
  listActiveScenarioBotIdsFromBots,
  type BotDefinition,
  type BotScopedSubtasks,
  type BotTagsRecord,
  type BotUiPageDefinition,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type DeviceSummary,
  type HostAgentAutoArchivedTask,
  type HostAgentCompressionStats,
  type HostAgentReplyContext,
  type HostAgentStateBoard,
  type HostAgentTaskDigest,
  type Project,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
  type TaskTriggerRecord,
  type TaskTriggerRunRecord,
  type TaskTriggerTaskMeta,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import type { BatchArchiveProgress } from '../hostAgent/batchArchiveMerged'
import styles from '../hostAgent/HostWorkspace.module.css'
import { buildTriggerTaskTitleMap } from '../hostAgent/taskTriggerFormat'
import type { BotOnboardingBridge } from './BotRightCanvasOverview'
import { BotDefaultOverviewPage } from './display/BotDefaultOverviewPage'
import { BotDisplayShell, type BotDisplayTabId } from './display/BotDisplayShell'

export type { BotScopedSubtasks }

/** 按统一 Bot 任务归属规则（与左侧卡片摘要共用 `@starhive/protocol` `isTaskOwnedByBot`）筛选子任务与关联待决策/待确认项。 */
export function filterBotDispatchedSubtasks(
  board: HostAgentStateBoard | null,
  botOrId: string | Pick<BotDefinition, 'id' | 'kind'>,
  allBots?: readonly Pick<BotDefinition, 'id' | 'kind' | 'archived'>[],
): BotScopedSubtasks {
  const botId = typeof botOrId === 'string' ? botOrId : botOrId.id
  const botKind = typeof botOrId === 'string' ? inferBotKindFromId(botOrId) : botOrId.kind
  return filterBotOwnedSubtasks(board, {
    botId,
    botKind,
    ...(allBots !== undefined
      ? { listActiveScenarioBotIds: () => listActiveScenarioBotIdsFromBots(allBots) }
      : {}),
  })
}

export interface BotWorkspaceRightPaneProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  tags: BotTagsRecord
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  hostOffline: boolean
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
  onRequestMemoryInspect?: () => void
  headerActions?: ReactNode
  subtasks: BotScopedSubtasks
  recentAutoArchived?: readonly HostAgentAutoArchivedTask[]
  compression?: HostAgentCompressionStats | undefined
  crons: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  triggers?: readonly TaskTriggerRecord[]
  triggerRecentRuns?: readonly TaskTriggerRunRecord[]
  triggerTaskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>
  onCancelTrigger?: (triggerId: string) => Promise<boolean>
  onCancelTriggersBatch?: (triggerIds: readonly string[], reason?: string) => Promise<boolean>
  onToast?: (message: string) => void
  flows?: readonly ScenarioFlow[]
  flowRuns?: readonly ScenarioFlowRunRecord[]
  onCompressNow: () => Promise<void>
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onInspectTask?: (chatId: string) => void
  onInspectArchivedTask?: (item: HostAgentAutoArchivedTask) => void
  onReopenArchivedTask?: (item: HostAgentAutoArchivedTask) => void | Promise<void>
  reopeningArchivedChatId?: string | null
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveMergedTasks?: (
    tasks: readonly HostAgentTaskDigest[],
    onProgress?: (progress: BatchArchiveProgress) => void,
  ) => void | Promise<void>
  onBatchPauseDelivery?: (tasks: readonly HostAgentTaskDigest[]) => void | Promise<void>
  onEditBot?: () => void
  onCreateBot?: () => void
  onOpenSettings?: () => void
  onboarding?: BotOnboardingBridge
  canWrite?: boolean
  onUpsertCron: (job: CronJobUpsertInput) => Promise<boolean>
  onToggleCron: (jobId: string, enabled: boolean) => Promise<boolean>
  onDeleteCron: (jobId: string) => Promise<boolean>
  onRunCronNow: (jobId: string) => Promise<boolean>
  onUpsertFlow?: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
  onToggleFlow?: (flowId: string, enabled: boolean) => Promise<boolean>
  onDeleteFlow?: (flowId: string) => Promise<boolean>
  onRunFlowNow?: (flowId: string) => Promise<boolean>
  onboardingDismissed?: boolean
  onReopenOnboarding?: () => void
  busyAction: boolean
}

/**
 * Scenario Bot / Starhive Bot 右侧展示区（共享 Top-Tab 展示壳 + 默认状态概览页 + 自举页插槽）。
 */
export function BotWorkspaceRightPane(props: BotWorkspaceRightPaneProps): ReactNode {
  const { bot, allBots, tags, devices, projects, hostOffline, subtasks } = props
  const [localTabId, setLocalTabId] = useState<BotDisplayTabId>('overview')
  const activeTabId = props.activeTabId ?? localTabId
  const handleSelectTab = props.onSelectTab ?? setLocalTabId

  const deviceNameById = useMemo(
    () => new Map(devices.map(d => [d.deviceId, d.hostname])),
    [devices],
  )
  const scopedProjects = useMemo(
    () =>
      projects.filter(p =>
        isTargetInBotScope(bot, { deviceId: p.deviceId, projectPath: p.path }, tags),
      ),
    [bot, projects, tags],
  )
  const hostManagedProjects = useMemo(
    () => scopedProjects.filter(p => p.deviceId === bot.hostDeviceId).map(p => p.path),
    [bot.hostDeviceId, scopedProjects],
  )
  const overlappingBots = useMemo(() => {
    if (bot.kind !== 'scenario') return []
    const out: BotDefinition[] = []
    for (const other of allBots) {
      if (other.id === bot.id || other.archived === true || other.kind !== 'scenario') continue
      const sharesProject = scopedProjects.some(p =>
        isTargetInBotScope(other, { deviceId: p.deviceId, projectPath: p.path }, tags),
      )
      const sharesDevice = (bot.scope.deviceIds ?? []).some(id =>
        isTargetInBotScope(other, { deviceId: id }, tags),
      )
      if (sharesProject || sharesDevice) out.push(other)
    }
    return out
  }, [allBots, bot, scopedProjects, tags])

  const unifiedFlows = useMemo<readonly ScenarioFlow[]>(() => {
    if (props.flows !== undefined) return props.flows
    return props.crons.map(job => cronJobToScenarioFlow(job, bot.id, bot.hostDeviceId))
  }, [bot.hostDeviceId, bot.id, props.crons, props.flows])

  const attentionCount =
    subtasks.decisions.length +
    subtasks.confirmations.filter(c => c.state === 'pending').length
  const triggers = props.triggers ?? []
  const triggerTaskTitles = useMemo(() => buildTriggerTaskTitleMap(subtasks.tasks), [subtasks.tasks])
  const hostName = deviceNameById.get(bot.hostDeviceId) ?? bot.hostDeviceId

  const handleOpenTaskById = (chatId: string, targetDeviceId?: string): void => {
    if (props.onInspectTask !== undefined) {
      props.onInspectTask(chatId)
      return
    }
    const task = subtasks.tasks.find(t => t.chatId === chatId)
    if (task === undefined) {
      props.onToast?.('该目标任务已归档或不在当前活跃列表中')
      return
    }
    props.onEnterTask(task.chatId, task.projectPath, targetDeviceId ?? task.deviceId ?? bot.hostDeviceId)
  }

  const canWrite = props.canWrite ?? true

  return (
    <div className={styles.hostPane} data-testid="bot-workspace-right-pane">
      <BotDisplayShell
        activeTabId={activeTabId}
        onSelectTab={handleSelectTab}
        overviewAttentionCount={attentionCount}
        {...(props.pages !== undefined ? { pages: props.pages } : {})}
        {...(props.pageBadges !== undefined ? { pageBadges: props.pageBadges } : {})}
        {...(props.renderCustomPage !== undefined ? { renderCustomPage: props.renderCustomPage } : {})}
        chatCollapsed={props.chatCollapsed ?? false}
        onToggleChatCollapsed={props.onToggleChatCollapsed ?? (() => undefined)}
        {...(props.sidebarVisible !== undefined ? { sidebarVisible: props.sidebarVisible } : {})}
        {...(props.onShowSidebar !== undefined ? { onShowSidebar: props.onShowSidebar } : {})}
        {...(props.narrow !== undefined ? { narrow: props.narrow } : {})}
        {...(props.onRequestNewPage !== undefined ? { onRequestNewPage: props.onRequestNewPage } : {})}
        canRequestNewPage={!hostOffline && canWrite}
        {...(props.headerActions !== undefined ? { headerActions: props.headerActions } : {})}
        testId="bot-right-canvas"
        ariaLabel="Bot 展示区页签"
        overviewContent={
          <BotDefaultOverviewPage
            bot={bot}
            allBots={allBots}
            devices={devices}
            scopedProjects={scopedProjects}
            allProjects={projects}
            hostManagedProjects={hostManagedProjects}
            hostName={hostName}
            hostOffline={hostOffline}
            overlappingBots={overlappingBots}
            subtasks={subtasks}
            {...(props.recentAutoArchived !== undefined ? { recentAutoArchived: props.recentAutoArchived } : {})}
            unifiedFlows={unifiedFlows}
            flowRuns={props.flowRuns ?? []}
            crons={props.crons}
            triggers={triggers}
            {...(props.triggerRecentRuns !== undefined ? { triggerRecentRuns: props.triggerRecentRuns } : {})}
            triggerTaskTitles={triggerTaskTitles}
            {...(props.triggerTaskMeta !== undefined ? { triggerTaskMeta: props.triggerTaskMeta } : {})}
            {...(props.compression !== undefined ? { compression: props.compression } : {})}
            canWrite={canWrite}
            busyAction={props.busyAction}
            {...(props.onboarding !== undefined ? { onboarding: props.onboarding } : {})}
            {...(props.onboardingDismissed !== undefined ? { onboardingDismissed: props.onboardingDismissed } : {})}
            {...(props.onReopenOnboarding !== undefined ? { onReopenOnboarding: props.onReopenOnboarding } : {})}
            {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
            onCompressNow={props.onCompressNow}
            onFocusDecision={props.onFocusDecision}
            {...(props.onLocateReport !== undefined ? { onLocateReport: props.onLocateReport } : {})}
            {...(props.onQuickReplyTask !== undefined ? { onQuickReplyTask: props.onQuickReplyTask } : {})}
            onOpenTaskById={handleOpenTaskById}
            {...(props.onInspectArchivedTask !== undefined ? { onInspectArchivedTask: props.onInspectArchivedTask } : {})}
            {...(props.onReopenArchivedTask !== undefined ? { onReopenArchivedTask: props.onReopenArchivedTask } : {})}
            {...(props.reopeningArchivedChatId !== undefined
              ? { reopeningArchivedChatId: props.reopeningArchivedChatId }
              : {})}
            onEnterTask={props.onEnterTask}
            {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
            {...(props.onArchiveMergedTasks !== undefined ? { onArchiveMergedTasks: props.onArchiveMergedTasks } : {})}
            {...(props.onBatchPauseDelivery !== undefined ? { onBatchPauseDelivery: props.onBatchPauseDelivery } : {})}
            {...(props.onCancelTrigger !== undefined ? { onCancelTrigger: props.onCancelTrigger } : {})}
            {...(props.onCancelTriggersBatch !== undefined
              ? { onCancelTriggersBatch: props.onCancelTriggersBatch }
              : {})}
            onUpsertFlow={props.onUpsertFlow ?? (async () => false)}
            onToggleFlow={
              props.onToggleFlow ??
              ((flowId, enabled) => props.onToggleCron(flowId.replace(/^cron_/, ''), enabled))
            }
            onDeleteFlow={
              props.onDeleteFlow ??
              (flowId => props.onDeleteCron(flowId.replace(/^cron_/, '')))
            }
            onRunFlowNow={
              props.onRunFlowNow ??
              (flowId => props.onRunCronNow(flowId.replace(/^cron_/, '')))
            }
            {...(props.onEditBot !== undefined ? { onEditBot: props.onEditBot } : {})}
            {...(props.onCreateBot !== undefined ? { onCreateBot: props.onCreateBot } : {})}
            {...(props.onOpenSettings !== undefined ? { onOpenSettings: props.onOpenSettings } : {})}
            {...(props.onRequestNewPage !== undefined ? { onRequestNewPage: props.onRequestNewPage } : {})}
            {...(props.onRequestMemoryInspect !== undefined
              ? { onRequestMemoryInspect: props.onRequestMemoryInspect }
              : {})}
          />
        }
      />
    </div>
  )
}
