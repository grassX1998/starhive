import type {
  BotDefinition,
  BotScopedSubtasks,
  CronJob,
  DeviceSummary,
  HostAgentAutoArchivedTask,
  HostAgentCompressionStats,
  HostAgentReplyContext,
  HostAgentTaskDigest,
  Project,
  ScenarioFlow,
  ScenarioFlowRunRecord,
  ScenarioFlowUpsertInput,
  TaskTriggerRecord,
  TaskTriggerRunRecord,
  TaskTriggerTaskMeta,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { basename } from '../../../copy'
import { Button } from '../../../ui'
import type { BatchArchiveProgress } from '../../hostAgent/batchArchiveMerged'
import { HostControlPanel } from '../../hostAgent/HostControlPanel'
import hostStyles from '../../hostAgent/HostWorkspace.module.css'
import { computeHostTaskOverviewCounts, type HostTaskFilter } from '../../hostAgent/taskDigestStatus'
import { TaskTriggerPanelCard } from '../../hostAgent/TaskTriggerSection'
import { computeOnboardingReadiness } from '../../onboarding/readiness'
import type { BotOnboardingBridge } from '../BotRightCanvasOverview'
import { FlowPanel } from '../FlowPanel'
import {
  readOnboardingDismissed,
  StarhiveOnboardingCards,
  writeOnboardingDismissed,
  type OnboardingPanelMode,
} from '../OnboardingCards'
import shellStyles from './BotDisplayShell.module.css'
import { BotIdeaListCard, type BotIdeaProjectOption } from './BotIdeaListCard'
import type { UseBotIdeasResult } from './useBotIdeas'

export interface BotDefaultOverviewPageProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  scopedProjects: readonly Project[]
  allProjects: readonly Project[]
  hostManagedProjects: readonly string[]
  hostName: string
  hostOffline: boolean
  overlappingBots: readonly BotDefinition[]
  subtasks: BotScopedSubtasks
  recentAutoArchived?: readonly HostAgentAutoArchivedTask[]
  unifiedFlows: readonly ScenarioFlow[]
  flowRuns: readonly ScenarioFlowRunRecord[]
  crons: readonly CronJob[]
  triggers: readonly TaskTriggerRecord[]
  triggerRecentRuns?: readonly TaskTriggerRunRecord[]
  triggerTaskTitles: Readonly<Record<string, string>>
  triggerTaskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>
  compression?: HostAgentCompressionStats | undefined
  canWrite: boolean
  busyAction: boolean
  onboarding?: BotOnboardingBridge
  onboardingDismissed?: boolean
  onReopenOnboarding?: () => void
  onToast?: (message: string) => void
  onCompressNow: () => Promise<void>
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onOpenTaskById: (chatId: string, targetDeviceId?: string) => void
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
  onCancelTrigger?: (triggerId: string) => Promise<boolean>
  onCancelTriggersBatch?: (triggerIds: readonly string[], reason?: string) => Promise<boolean>
  onUpsertFlow: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
  onToggleFlow: (flowId: string, enabled: boolean) => Promise<boolean>
  onDeleteFlow: (flowId: string) => Promise<boolean>
  onRunFlowNow: (flowId: string) => Promise<boolean>
  onEditBot?: () => void
  onCreateBot?: () => void
  onOpenSettings?: () => void
  onRequestNewPage?: () => void
  onRequestMemoryInspect?: () => void
  ideasState?: UseBotIdeasResult
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

/**
 * BotWorkspace 固定 Tab 1「概览」默认状态页：
 * - 顶部：条件展示 StarhiveOnboardingCards（仅 bot:starhive）+ 快捷操作栏；
 * - 宽屏（展示区 ≥ 860px）双栏（左 1.35fr / 右 1fr），窄屏单列纵向流；
 * - 左主列：HostControlPanel(embedded)（KPI、活跃任务、Plan↔Mission、批量归档/暂停、自动归档回溯）；
 * - 右辅列：Unified Flow 卡片 + TaskTriggerPanelCard + 宿主/领地/同领地协作提示 + 分层记忆与 Dreaming 入口。
 */
export function BotDefaultOverviewPage(props: BotDefaultOverviewPageProps): ReactNode {
  const {
    bot,
    allBots,
    devices,
    scopedProjects,
    allProjects,
    hostManagedProjects,
    hostName,
    hostOffline,
    overlappingBots,
    subtasks,
    unifiedFlows,
    flowRuns,
    triggers,
    triggerTaskTitles,
    compression,
    canWrite,
    busyAction,
    onboarding,
  } = props

  const isStarhive = bot.kind === 'starhive'
  const onlineDevices = devices.filter(d => d.status === 'online')
  const scenarioBots = allBots.filter(b => b.kind === 'scenario' && b.archived !== true)
  const [localDismissed, setLocalDismissed] = useState<boolean>(() => readOnboardingDismissed())
  const [manualRecall, setManualRecall] = useState<OnboardingPanelMode | null>(null)
  const [taskFilter, setTaskFilter] = useState<HostTaskFilter>('all')
  const [govOpen, setGovOpen] = useState(false)
  const dismissed = props.onboardingDismissed ?? localDismissed

  const kpiCounts = useMemo(
    () => computeHostTaskOverviewCounts(subtasks.tasks, subtasks.confirmations),
    [subtasks.tasks, subtasks.confirmations],
  )
  const ideaProjectOptions = useMemo<BotIdeaProjectOption[]>(
    () =>
      scopedProjects.map(p => ({
        projectPath: p.path,
        deviceId: p.deviceId,
        label: basename(p.path),
      })),
    [scopedProjects],
  )
  const backlogIdeaCount = useMemo(
    () =>
      (props.ideasState?.ideas ?? []).filter(
        i => i.status === 'backlog' || i.status === 'promoting',
      ).length,
    [props.ideasState?.ideas],
  )
  const toggleKpiFilter = (id: HostTaskFilter): void =>
    setTaskFilter(cur => (id === 'all' ? 'all' : cur === id ? 'all' : id))

  const readiness = computeOnboardingReadiness({
    devices,
    projects: allProjects,
    ...(onboarding?.enabledEnginesByDevice !== undefined
      ? { enabledEnginesByDevice: onboarding.enabledEnginesByDevice }
      : {}),
    preferredDeviceId: bot.hostDeviceId,
  })

  const hasOnboardingFlow = isStarhive && onboarding?.api !== undefined
  const showOnboarding =
    hasOnboardingFlow && (manualRecall !== null || (!dismissed && !readiness.allReady))

  const reopenOnboarding = (mode: OnboardingPanelMode): void => {
    writeOnboardingDismissed(false)
    setLocalDismissed(false)
    onboarding?.onDismissChange?.(false)
    props.onReopenOnboarding?.()
    setManualRecall(mode)
  }

  const handleDismissOnboarding = (): void => {
    writeOnboardingDismissed(true)
    setLocalDismissed(true)
    onboarding?.onDismissChange?.(true)
    setManualRecall(null)
  }

  const usedTokens = compression?.estimatedTokens ?? 0
  const hardBudget =
    compression !== undefined && compression.hardBudgetTokens > 0
      ? compression.hardBudgetTokens
      : undefined
  const budgetPct = hardBudget !== undefined ? Math.min(100, Math.round((usedTokens / hardBudget) * 100)) : undefined
  const archiveDigestCount = compression?.archiveDigestCount ?? 0
  const memoryBytes = compression?.memoryBytes ?? 0

  const overlapHintNode =
    overlappingBots.length > 0 ? (
      <div data-testid="bot-overlap-hint" style={{ color: 'var(--faint)' }}>
        同领地协作提示：与 {overlappingBots.map(b => `「${b.name}」`).join('、')} 共享部分设备或项目；Git 项目默认独立 Worktree 并行，非 Git 原地任务由独占锁防冲突。
      </div>
    ) : null

  return (
    <div className={shellStyles.overviewRoot} data-testid="bot-right-overview">
      {showOnboarding && onboarding?.api !== undefined ? (
        <StarhiveOnboardingCards
          embedded
          botsApi={onboarding.api.bots}
          api={onboarding.api}
          rootDeviceId={bot.hostDeviceId}
          devices={devices}
          projects={allProjects}
          {...(onboarding.enabledEnginesByDevice !== undefined
            ? { enabledEnginesByDevice: onboarding.enabledEnginesByDevice }
            : {})}
          canWrite={canWrite}
          onToast={props.onToast ?? (() => undefined)}
          {...(props.onOpenSettings !== undefined ? { onOpenSettings: props.onOpenSettings } : {})}
          {...(props.onCreateBot !== undefined ? { onCreateBot: props.onCreateBot } : {})}
          {...(onboarding.onOpenFolder !== undefined ? { onOpenFolder: onboarding.onOpenFolder } : {})}
          {...(onboarding.onActivateProject !== undefined
            ? { onActivateProject: onboarding.onActivateProject }
            : {})}
          {...(onboarding.onAddDevice !== undefined ? { onAddDevice: onboarding.onAddDevice } : {})}
          {...(manualRecall !== null ? { initialPanelMode: manualRecall } : {})}
          onDismiss={handleDismissOnboarding}
        />
      ) : null}

      <section className={shellStyles.heroShell} data-testid="bot-overview-hero">
        <div className={shellStyles.heroTop}>
          <div className={shellStyles.heroTitleWrap}>
            <h2 className={shellStyles.heroTitle}>
              <span>{isStarhive ? '✦ Starhive 集群概览' : `${bot.avatar || '🧭'} ${bot.name} · 场景概览`}</span>
              <span
                className={`${shellStyles.heroStatusPill} ${hostOffline ? shellStyles.heroStatusPillOffline : ''}`}
              >
                {hostOffline ? '宿主机离线' : '宿主机在线'}
              </span>
            </h2>
            <div className={shellStyles.heroSub}>
              <span>
                在线设备 {onlineDevices.length}/{devices.length}
              </span>
              <span>· {isStarhive ? '纳管项目' : '领地项目'} {scopedProjects.length}</span>
              {isStarhive ? <span>· 场景 Bot {scenarioBots.length}</span> : null}
              <span>· 活跃任务 {kpiCounts.total}</span>
              <span>· 待调研 Idea {backlogIdeaCount}</span>
              <span>· Flow {unifiedFlows.filter(f => f.enabled).length}/{unifiedFlows.length}</span>
            </div>
          </div>

          <div className={shellStyles.quickActions} data-testid="bot-overview-quick-actions">
            {isStarhive && props.onCreateBot !== undefined ? (
              <Button
                size="sm"
                variant="primary"
                disabled={!canWrite}
                onClick={props.onCreateBot}
                data-testid="overview-create-bot-btn"
              >
                + 新建场景 Bot
              </Button>
            ) : null}
            {hasOnboardingFlow && !showOnboarding ? (
              <div className={shellStyles.quickActions} data-testid="overview-onboarding-recall">
                <Button
                  size="sm"
                  onClick={() => reopenOnboarding('collapsed')}
                  data-testid="overview-reopen-onboarding-btn"
                >
                  新手向导
                </Button>
                <Button
                  size="sm"
                  disabled={!canWrite}
                  onClick={() => reopenOnboarding('ssh')}
                  data-testid="overview-open-ssh-btn"
                >
                  SSH 纳管
                </Button>
              </div>
            ) : null}
            {props.onOpenSettings !== undefined ? (
              <Button size="sm" onClick={props.onOpenSettings} data-testid="overview-open-settings-btn">
                ⚙ 配置引擎
              </Button>
            ) : null}
          </div>
        </div>

        <div className={shellStyles.kpiStrip} data-testid="bot-overview-kpi-strip">
          {([
            { id: 'attention', label: '待确认', value: kpiCounts.attention, dot: shellStyles.kpiDotWarn },
            { id: 'running', label: '运行中', value: kpiCounts.running, dot: shellStyles.kpiDotRun },
            { id: 'merged', label: '最近回收', value: kpiCounts.merged, dot: shellStyles.kpiDotOk },
            { id: 'all', label: '全部活跃', value: kpiCounts.total, dot: undefined },
          ] as const).map(cell => (
            <button
              key={cell.id}
              type="button"
              data-testid={`overview-kpi-${cell.id}`}
              aria-pressed={taskFilter === cell.id}
              className={`${shellStyles.kpiCell} ${taskFilter === cell.id ? shellStyles.kpiCellActive : ''}`}
              onClick={() => toggleKpiFilter(cell.id)}
            >
              <span className={shellStyles.kpiLabel}>
                {cell.dot ? <span className={`${shellStyles.kpiDot} ${cell.dot}`} aria-hidden="true" /> : null}
                <span>{cell.label}</span>
              </span>
              <span className={shellStyles.kpiVal}>{cell.value}</span>
            </button>
          ))}
        </div>
      </section>

      <div
        className={`${shellStyles.overviewColumns} ${shellStyles.overviewColumnsThree}`}
        data-testid="bot-overview-columns"
      >
        <div className={shellStyles.colStack} data-testid="bot-overview-primary-col">
          <HostControlPanel
            embedded
            hideKpiGrid
            taskFilter={taskFilter}
            onTaskFilterChange={setTaskFilter}
            {...(props.ideasState !== undefined
              ? { highlightedChatIds: props.ideasState.recentlyPromotedTaskIds }
              : {})}
            title="子任务"
            viewerBotId={bot.id}
            tasks={subtasks.tasks}
            decisions={subtasks.decisions}
            confirmations={subtasks.confirmations}
            activeCanvasId=""
            disabled={hostOffline || busyAction}
            emptyTasksText="暂无本 Bot 派发的子任务。可在左侧对话中下达指令，Bot 会按领地派发并追踪子任务。"
            onFocusDecision={props.onFocusDecision}
            {...(props.onLocateReport !== undefined ? { onLocateReport: props.onLocateReport } : {})}
            {...(props.onQuickReplyTask !== undefined ? { onQuickReplyTask: props.onQuickReplyTask } : {})}
            onPreviewTask={props.onOpenTaskById}
            onEnterTask={props.onEnterTask}
            {...(props.recentAutoArchived !== undefined ? { recentAutoArchived: props.recentAutoArchived } : {})}
            {...(props.onInspectArchivedTask !== undefined ? { onInspectArchivedTask: props.onInspectArchivedTask } : {})}
            {...(props.onReopenArchivedTask !== undefined ? { onReopenArchivedTask: props.onReopenArchivedTask } : {})}
            {...(props.reopeningArchivedChatId !== undefined ? { reopeningArchivedChatId: props.reopeningArchivedChatId } : {})}
            {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
            {...(props.onArchiveMergedTasks !== undefined ? { onArchiveMergedTasks: props.onArchiveMergedTasks } : {})}
            {...(props.onBatchPauseDelivery !== undefined ? { onBatchPauseDelivery: props.onBatchPauseDelivery } : {})}
          />
        </div>

        <div className={shellStyles.colStack} data-testid="bot-overview-secondary-col">
          <FlowPanel
            hostDeviceId={bot.hostDeviceId}
            managedProjects={hostManagedProjects}
            flows={unifiedFlows}
            recentRuns={flowRuns}
            disabled={hostOffline || busyAction}
            onUpsertFlow={props.onUpsertFlow}
            onToggleFlow={props.onToggleFlow}
            onDeleteFlow={props.onDeleteFlow}
            onRunFlowNow={props.onRunFlowNow}
          />

          <TaskTriggerPanelCard
            triggers={triggers}
            {...(props.triggerRecentRuns !== undefined ? { recentRuns: props.triggerRecentRuns } : {})}
            taskTitles={triggerTaskTitles}
            {...(props.triggerTaskMeta !== undefined ? { taskMeta: props.triggerTaskMeta } : {})}
            disabled={hostOffline || busyAction}
            testId="bot-triggers-card"
            {...(props.onCancelTrigger !== undefined ? { onCancel: props.onCancelTrigger } : {})}
            {...(props.onCancelTriggersBatch !== undefined ? { onCancelBatch: props.onCancelTriggersBatch } : {})}
            onOpenTask={props.onOpenTaskById}
          />
        </div>

        <div
          className={`${shellStyles.colStack} ${shellStyles.overviewColSpan}`}
          data-testid="bot-overview-ideas-col"
        >
          <BotIdeaListCard
            ideas={props.ideasState?.ideas ?? []}
            loading={props.ideasState?.loading ?? false}
            error={props.ideasState?.error ?? null}
            {...(props.ideasState !== undefined
              ? {
                  onClearError: props.ideasState.clearError,
                  promotingIds: props.ideasState.promotingIds,
                }
              : {})}
            projectOptions={ideaProjectOptions}
            canWrite={canWrite}
            offline={hostOffline}
            onUpsertIdea={props.ideasState?.upsertIdea ?? (async () => null)}
            onDeleteIdea={props.ideasState?.deleteIdea ?? (async () => false)}
            onPromoteIdea={props.ideasState?.promoteIdea ?? (async () => null)}
            onOpenTask={props.onOpenTaskById}
          />
        </div>
      </div>

      <section className={shellStyles.govBar} data-testid="bot-governance-bar">
        <button
          type="button"
          className={shellStyles.govSummary}
          aria-expanded={govOpen}
          data-testid="bot-governance-toggle"
          onClick={() => setGovOpen(v => !v)}
        >
          <div className={shellStyles.govItems}>
            <span>
              🖥 宿主：<strong className={shellStyles.govStrong}>{hostName}</strong> ({hostOffline ? '离线' : '在线'})
            </span>
            <span>
              · 📂 领地：
              {bot.scope.mode === 'cluster'
                ? `全集群 ${devices.length} 台设备`
                : `${scopedProjects.length} 项目`}
              {overlappingBots.length > 0 ? ` (同领地协作：${overlappingBots.length} Bot)` : ''}
            </span>
            <span className={shellStyles.govMeter}>
              · 🧠 上下文 {budgetPct !== undefined ? `${budgetPct}%` : `${formatCompactTokens(usedTokens)}`}
              {budgetPct !== undefined ? (
                <span className={shellStyles.govMeterTrack} aria-hidden="true">
                  <span className={shellStyles.govMeterFill} style={{ width: `${budgetPct}%` }} />
                </span>
              ) : null}
              {hardBudget !== undefined ? (
                <span>
                  {formatCompactTokens(usedTokens)}/{formatCompactTokens(hardBudget)}
                </span>
              ) : null}
            </span>
          </div>
          <span className={hostStyles.cardHint}>
            {govOpen ? '收起 ▴' : '展开宿主 / 领地 / Dreaming ▾'}
          </span>
        </button>

        {govOpen ? (
          <div className={shellStyles.govDrawer} data-testid="bot-governance-drawer">
            <div className={shellStyles.govBox} data-testid="bot-scope-panel">
              <div className={shellStyles.govBoxHead}>
                <span>宿主与领地</span>
                {bot.kind === 'scenario' && props.onEditBot !== undefined ? (
                  <button
                    type="button"
                    className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                    disabled={!canWrite}
                    onClick={props.onEditBot}
                    data-testid="bot-drawer-edit-btn"
                  >
                    编辑 / 迁移
                  </button>
                ) : null}
              </div>
              <div>
                宿主设备：<strong className={shellStyles.govStrong}>{hostName}</strong> ({hostOffline ? '离线' : '在线'}) · 领地模式：
                {bot.scope.mode === 'cluster'
                  ? `全集群设备与项目（${devices.length} 台设备）`
                  : `${scopedProjects.length} 个匹配项目`}
              </div>
              {(bot.scope.tags ?? []).length > 0 ? (
                <div className={shellStyles.tagWrap}>
                  {(bot.scope.tags ?? []).map(tag => (
                    <span key={tag} className={hostStyles.pill}>
                      #{tag}
                    </span>
                  ))}
                </div>
              ) : null}
              {scopedProjects.length > 0 ? (
                <div className={shellStyles.tagWrap}>
                  {scopedProjects.slice(0, 8).map(proj => (
                    <span key={`${proj.deviceId}:${proj.path}`} className={hostStyles.pill} title={proj.path}>
                      {basename(proj.path)}
                    </span>
                  ))}
                </div>
              ) : null}
              {overlapHintNode}
            </div>

            <div className={shellStyles.govBox} data-testid="bot-memory-dreaming-card">
              <div className={shellStyles.govBoxHead}>
                <span>分层记忆与 Dreaming</span>
                <span className={hostStyles.cardHint}>
                  {budgetPct !== undefined ? `上下文 ${budgetPct}%` : '4 阶段后台巩固'}
                </span>
              </div>
              <div className={shellStyles.kvRow}>
                <span>上下文估算占用</span>
                <strong style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>
                  {hardBudget !== undefined
                    ? `${formatCompactTokens(usedTokens)} / ${formatCompactTokens(hardBudget)}`
                    : `${formatCompactTokens(usedTokens)} tokens`}
                </strong>
              </div>
              {budgetPct !== undefined ? (
                <div className={hostStyles.meterTrack}>
                  <div className={hostStyles.meterFill} style={{ width: `${budgetPct}%` }} />
                </div>
              ) : null}
              <div>
                已归档 {archiveDigestCount} 条里程碑 · 分层记忆 {memoryBytes > 0 ? `${Math.max(1, Math.round(memoryBytes / 1024))} KB` : '就绪'}（Dreaming 4 阶段后台自动巩固）
              </div>
              <div className={shellStyles.quickActions} style={{ marginTop: 2 }}>
                {props.onRequestMemoryInspect !== undefined ? (
                  <button
                    type="button"
                    className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                    disabled={hostOffline}
                    data-testid="bot-inspect-memory-btn"
                    onClick={props.onRequestMemoryInspect}
                  >
                    查看分层记忆与 Dreaming
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                  disabled={hostOffline || busyAction}
                  data-testid="bot-compress-context-btn"
                  onClick={() => void props.onCompressNow()}
                >
                  立即压缩上下文
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  )
}
