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
import { useCallback, useMemo, useState, type ReactNode, type Ref } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import type { BatchArchiveProgress } from '../hostAgent/batchArchiveMerged'
import styles from '../hostAgent/HostWorkspace.module.css'
import { buildTriggerTaskTitleMap } from '../hostAgent/taskTriggerFormat'
import type { BotOnboardingBridge } from './BotRightCanvasOverview'
import { BotDefaultOverviewPage } from './display/BotDefaultOverviewPage'
import { BotDisplayShell, type BotDisplayTabId } from './display/BotDisplayShell'
import { useBotDisplayPages } from './display/useBotDisplayPages'
import { useBotIdeas } from './display/useBotIdeas'
import { useBotTelemetry } from './display/useBotTelemetry'
import { createIdeaImageBridge } from './display/useIdeaImages'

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
  connection?: UiConnection | null
  connectionOpen?: boolean
  onPrefillChat?: (text: string) => void
  memorySummary?: string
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
  onReloadBoard?: () => void
  busyAction: boolean
  previewOverlayHostRef?: Ref<HTMLDivElement>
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

  const handleOpenTaskById = useCallback(
    (chatId: string, targetDeviceId?: string): void => {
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
    },
    [bot.hostDeviceId, props, subtasks.tasks],
  )

  const canWrite = props.canWrite ?? true
  const online = !hostOffline && (props.connectionOpen ?? true)
  const ideasState = useBotIdeas(props.connection, bot.id, online, props.onToast)
  const telemetryState = useBotTelemetry(props.connection, bot.id, online, {
    ...(props.onReloadBoard !== undefined ? { onBoardMutated: props.onReloadBoard } : {}),
    ...(props.onToast !== undefined ? { onToast: props.onToast } : {}),
  })
  const hostDeviceHome = devices.find(d => d.deviceId === bot.hostDeviceId)?.home
  const ideaImageBridge = useMemo(
    () =>
      createIdeaImageBridge({
        connection: props.connection,
        hostDeviceId: bot.hostDeviceId,
        botId: bot.id,
        ...(hostDeviceHome !== undefined ? { hostHome: hostDeviceHome } : {}),
      }),
    [bot.hostDeviceId, bot.id, hostDeviceHome, props.connection],
  )

  const hostMeta = useMemo(
    () => ({
      tasks: subtasks.tasks,
      decisions: subtasks.decisions,
      confirmations: subtasks.confirmations,
      flows: unifiedFlows,
      triggers,
      scope: bot.scope,
      devices: devices.map(d => ({
        deviceId: d.deviceId,
        hostname: d.hostname,
        status: d.status,
        os: d.os,
        arch: d.arch,
      })),
      scopedProjects: scopedProjects.map(p => ({ deviceId: p.deviceId, path: p.path })),
      memorySummary: props.memorySummary ?? '',
    }),
    [
      bot.scope,
      devices,
      props.memorySummary,
      scopedProjects,
      subtasks.confirmations,
      subtasks.decisions,
      subtasks.tasks,
      triggers,
      unifiedFlows,
    ],
  )

  const resolveFlowName = useCallback(
    (flowId: string): string | undefined => {
      const flow = unifiedFlows.find(f => f.id === flowId)
      if (flow !== undefined) return flow.name
      const cron = props.crons.find(c => c.id === flowId || `cron_${c.id}` === flowId)
      return cron?.name
    },
    [props.crons, unifiedFlows],
  )

  const handleSandboxRunFlow = useCallback(
    (flowId: string): Promise<unknown> => {
      if (props.onRunFlowNow !== undefined) return props.onRunFlowNow(flowId)
      return props.onRunCronNow(flowId.replace(/^cron_/, ''))
    },
    [props],
  )

  const displayPages = useBotDisplayPages({
    connection: props.connection,
    botId: bot.id,
    botKind: bot.kind,
    botName: bot.name,
    hostDeviceId: bot.hostDeviceId,
    online,
    canWrite,
    activeTabId,
    onSelectTab: handleSelectTab,
    hostMeta,
    onPrefillChat: props.onPrefillChat ?? (() => undefined),
    onOpenTask: chatId => handleOpenTaskById(chatId),
    onRunFlow: handleSandboxRunFlow,
    resolveFlowName,
    ...(props.onToast !== undefined ? { onToast: props.onToast } : {}),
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

  return (
    <div className={styles.hostPane} data-testid="bot-workspace-right-pane">
      <BotDisplayShell
        activeTabId={activeTabId}
        onSelectTab={handleSelectTab}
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
        canRequestNewPage={!hostOffline && canWrite}
        {...(effectiveHeaderActions !== undefined ? { headerActions: effectiveHeaderActions } : {})}
        testId="bot-right-canvas"
        ariaLabel="Bot 展示区页签"
        {...(props.previewOverlayHostRef !== undefined ? { overlayHostRef: props.previewOverlayHostRef } : {})}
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
            ideasState={ideasState}
            {...(ideaImageBridge !== undefined ? { ideaImageBridge } : {})}
            telemetryState={telemetryState}
          />
        }
      />
      {displayPages.modalsNode}
    </div>
  )
}
