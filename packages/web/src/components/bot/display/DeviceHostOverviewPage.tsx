import type {
  CronJob,
  CronRunRecord,
  DeviceSummary,
  HostAgentAutoArchivedTask,
  HostAgentCompressionStats,
  HostAgentPendingDecision,
  HostAgentProjectOverview,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
  TaskTriggerRecord,
  TaskTriggerRunRecord,
  TaskTriggerTaskMeta,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { basename, deviceStatusText, formatGigabytes } from '../../../copy'
import { Icon } from '../../../icons'
import type { BatchArchiveProgress } from '../../hostAgent/batchArchiveMerged'
import { HostControlPanel } from '../../hostAgent/HostControlPanel'
import type { HostDeviceOperations } from '../../hostAgent/HostOverviewPanel'
import hostStyles from '../../hostAgent/HostWorkspace.module.css'
import { computeHostTaskOverviewCounts, type HostTaskFilter } from '../../hostAgent/taskDigestStatus'
import { TaskTriggerPanelCard } from '../../hostAgent/TaskTriggerSection'
import shellStyles from './BotDisplayShell.module.css'
import { BotIdeaListCard, type BotIdeaProjectOption } from './BotIdeaListCard'
import { DeviceManagedProjectsCard } from './DeviceManagedProjectsCard'
import type { UseBotIdeasResult } from './useBotIdeas'

export interface DeviceHostOverviewPageProps {
  projectName: string
  deviceId: string
  device?: DeviceSummary
  deviceHome?: string
  deviceOnline: boolean
  unsupported?: boolean
  scope: HostAgentScope
  managedProjects?: readonly string[]
  projectOverviews?: readonly HostAgentProjectOverview[]
  focusedProjectPath?: string | null
  onFocusedProjectChange?: (projectPath: string | null) => void
  onEnterProject?: (projectPath: string) => void
  onOpenUpdates?: () => void
  deviceOps?: HostDeviceOperations
  tasks: readonly HostAgentTaskDigest[]
  decisions: readonly HostAgentPendingDecision[]
  confirmations: readonly HostAgentTaskConfirmation[]
  recentAutoArchived?: readonly HostAgentAutoArchivedTask[]
  crons: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  triggers: readonly TaskTriggerRecord[]
  triggerRecentRuns?: readonly TaskTriggerRunRecord[]
  triggerTaskTitles: Readonly<Record<string, string>>
  triggerTaskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>
  compression?: HostAgentCompressionStats | undefined
  disabled: boolean
  reopeningArchivedChatId?: string | null
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onPreviewTask: (chatId: string) => void
  onInspectArchivedTask: (item: HostAgentAutoArchivedTask) => void
  onReopenArchivedTask?: (item: HostAgentAutoArchivedTask) => void | Promise<void>
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveMergedTasks?: (
    tasks: readonly HostAgentTaskDigest[],
    onProgress?: (progress: BatchArchiveProgress) => void,
  ) => void | Promise<void>
  onBatchPauseDelivery?: (tasks: readonly HostAgentTaskDigest[]) => void | Promise<void>
  onCancelTrigger?: (triggerId: string) => Promise<boolean>
  onCancelTriggersBatch?: (triggerIds: readonly string[], reason?: string) => Promise<boolean>
  onOpenTriggerTask: (chatId: string, targetDeviceId?: string) => void
  ideasState?: UseBotIdeasResult
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

/**
 * DeviceHostWorkspace 固定 Tab 1「概览」默认状态页：
 * - 顶部：设备状态/版本/CPU/内存、deviceOps（更新/运行命令/新建终端/设备信息）与离线/旧版本提示条；
 * - 左主列（1.35fr）：项目筛选下拉 + HostControlPanel(embedded)（活跃任务、Plan↔Mission、批量归档/暂停、自动归档回溯）；
 * - 右辅列（1fr）：DeviceManagedProjectsCard + TaskTriggerPanelCard + 定时/Flow 摘要 + 上下文预算与分层记忆卡片。
 */
export function DeviceHostOverviewPage(props: DeviceHostOverviewPageProps): ReactNode {
  const ops = props.deviceOps
  const isDeviceScope = props.scope.kind === 'device'
  const device = props.device
  const online = props.deviceOnline
  const canWrite = ops?.canWrite ?? true
  const metrics = online ? device?.metrics : undefined
  const [taskFilter, setTaskFilter] = useState<HostTaskFilter>('all')
  const [govOpen, setGovOpen] = useState(false)

  const kpiCounts = useMemo(
    () => computeHostTaskOverviewCounts(props.tasks, props.confirmations, props.focusedProjectPath),
    [props.tasks, props.confirmations, props.focusedProjectPath],
  )
  const toggleKpiFilter = (id: HostTaskFilter): void =>
    setTaskFilter(cur => (id === 'all' ? 'all' : cur === id ? 'all' : id))
  const managedCount = props.managedProjects?.length ?? 0
  const ideaProjectOptions = useMemo<BotIdeaProjectOption[]>(
    () =>
      (props.managedProjects ?? []).map(projectPath => ({
        projectPath,
        deviceId: props.deviceId,
        label: basename(projectPath),
      })),
    [props.deviceId, props.managedProjects],
  )
  const backlogIdeaCount = useMemo(
    () =>
      (props.ideasState?.ideas ?? []).filter(
        i => i.status === 'backlog' || i.status === 'promoting',
      ).length,
    [props.ideasState?.ideas],
  )

  const enabledCrons = props.crons.filter(c => c.enabled)
  const latestRunByCron = new Map<string, CronRunRecord>()
  for (const run of props.recentRuns) {
    if (!latestRunByCron.has(run.jobId)) latestRunByCron.set(run.jobId, run)
  }

  const used = props.compression?.estimatedTokens ?? 0
  const budget =
    props.compression !== undefined && props.compression.hardBudgetTokens > 0
      ? props.compression.hardBudgetTokens
      : undefined
  const pct = budget !== undefined ? Math.min(100, Math.round((used / budget) * 100)) : undefined
  const archives = props.compression?.archiveDigestCount ?? 0
  const memoryBytes = props.compression?.memoryBytes ?? 0

  return (
    <div className={shellStyles.overviewRoot} data-testid="host-canvas-overview">
      <section className={shellStyles.heroShell} data-testid="device-overview-hero">
        <div className={shellStyles.heroTop}>
          <div className={shellStyles.heroTitleWrap}>
            <h2 className={shellStyles.heroTitle}>
              <span>{props.projectName} · {isDeviceScope ? '设备态势总览' : '态势总览'}</span>
              <span
                className={`${shellStyles.heroStatusPill} ${!online ? shellStyles.heroStatusPillOffline : ''}`}
              >
                {online ? '设备在线' : '设备离线'}
              </span>
            </h2>
            <div className={shellStyles.heroSub}>
              {device !== undefined && ops !== undefined ? (
                <>
                  <span>{deviceStatusText(device, ops.connectionPhase, ops.now)}</span>
                  <span>· 版本 {device.version}</span>
                  {metrics !== undefined ? (
                    <span>
                      · CPU {metrics.cpuLoad.load1.toFixed(2)} · 内存{' '}
                      {formatGigabytes(metrics.mem.usedBytes)}/{formatGigabytes(metrics.mem.totalBytes)}
                    </span>
                  ) : null}
                  <span>· 待调研 Idea {backlogIdeaCount}</span>
                </>
              ) : (
                <span>一屏统筹本机全部托管项目、并行子任务、待确认回复与自动化触发器</span>
              )}
            </div>
          </div>

          {isDeviceScope && ops !== undefined ? (
            <div className={hostStyles.actionRow}>
              {online && ops.availableVersion !== undefined && ops.onDeviceUpdate !== undefined ? (
                <button
                  type="button"
                  className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnPri}`}
                  disabled={!canWrite || ops.gatewayUpdating === true}
                  onClick={() => ops.onDeviceUpdate?.(ops.availableVersion!)}
                >
                  <Icon name="up" />
                  <span>更新到 {ops.availableVersion}</span>
                </button>
              ) : null}
              {ops.onRunCommand !== undefined ? (
                <button
                  type="button"
                  className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                  disabled={!online || !canWrite}
                  onClick={ops.onRunCommand}
                >
                  <Icon name="run" />
                  <span>运行命令</span>
                </button>
              ) : null}
              {ops.onNewSession !== undefined ? (
                <button
                  type="button"
                  className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                  disabled={!online || !canWrite}
                  onClick={ops.onNewSession}
                >
                  <Icon name="shell" />
                  <span>新建终端</span>
                </button>
              ) : null}
              {ops.onDeviceInfo !== undefined ? (
                <button
                  type="button"
                  className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                  data-testid="host-overview-device-info"
                  onClick={ops.onDeviceInfo}
                >
                  <Icon name="info" />
                  <span>设备信息</span>
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className={shellStyles.kpiStrip} data-testid="device-overview-kpi-strip">
          {([
            { id: 'attention', label: '待确认', value: kpiCounts.attention, dot: shellStyles.kpiDotWarn },
            { id: 'running', label: '运行中', value: kpiCounts.running, dot: shellStyles.kpiDotRun },
            { id: 'merged', label: '最近回收', value: kpiCounts.merged, dot: shellStyles.kpiDotOk },
            { id: 'all', label: '全部活跃', value: kpiCounts.total, dot: undefined },
          ] as const).map(cell => (
            <button
              key={cell.id}
              type="button"
              data-testid={`device-kpi-${cell.id}`}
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

      {isDeviceScope && !online ? (
        <div className={hostStyles.overviewNotice} role="status" data-testid="host-overview-offline-notice">
          <span>
            设备当前离线，无法与 Host Agent 对话或启动工作区；你仍可在上方打开设备信息进行重命名或移除。
          </span>
        </div>
      ) : isDeviceScope && props.unsupported === true ? (
        <div className={hostStyles.overviewNotice} role="status">
          <span>当前设备版本尚未支持 Host Agent，升级后可启用对话与自动化总控；托管项目工作区可正常进入。</span>
          {props.onOpenUpdates !== undefined ? (
            <button
              type="button"
              className={`${hostStyles.btn} ${hostStyles.btnXs}`}
              onClick={props.onOpenUpdates}
            >
              查看更新
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        className={`${shellStyles.overviewColumns} ${shellStyles.overviewColumnsThree}`}
        data-testid="device-overview-columns"
      >
        <div className={shellStyles.colStack} data-testid="device-overview-primary-col">
          <HostControlPanel
            embedded
            hideKpiGrid
            taskFilter={taskFilter}
            onTaskFilterChange={setTaskFilter}
            {...(props.ideasState !== undefined
              ? { highlightedChatIds: props.ideasState.recentlyPromotedTaskIds }
              : {})}
            title={isDeviceScope ? '设备总控' : '项目总控'}
            {...(props.managedProjects !== undefined ? { managedProjects: props.managedProjects } : {})}
            {...(props.focusedProjectPath !== undefined ? { focusedProjectPath: props.focusedProjectPath } : {})}
            {...(props.onFocusedProjectChange !== undefined
              ? { onFocusedProjectChange: props.onFocusedProjectChange }
              : {})}
            tasks={props.tasks}
            decisions={props.decisions}
            confirmations={props.confirmations}
            activeCanvasId="overview"
            disabled={props.disabled}
            onFocusDecision={props.onFocusDecision}
            {...(props.onLocateReport !== undefined ? { onLocateReport: props.onLocateReport } : {})}
            {...(props.onQuickReplyTask !== undefined ? { onQuickReplyTask: props.onQuickReplyTask } : {})}
            onPreviewTask={props.onPreviewTask}
            onEnterTask={props.onEnterTask}
            {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
            {...(props.onArchiveMergedTasks !== undefined ? { onArchiveMergedTasks: props.onArchiveMergedTasks } : {})}
            {...(props.onBatchPauseDelivery !== undefined ? { onBatchPauseDelivery: props.onBatchPauseDelivery } : {})}
            {...(props.recentAutoArchived !== undefined ? { recentAutoArchived: props.recentAutoArchived } : {})}
            onInspectArchivedTask={props.onInspectArchivedTask}
            {...(props.onReopenArchivedTask !== undefined ? { onReopenArchivedTask: props.onReopenArchivedTask } : {})}
            {...(props.reopeningArchivedChatId !== undefined
              ? { reopeningArchivedChatId: props.reopeningArchivedChatId }
              : {})}
          />
        </div>

        <div className={shellStyles.colStack} data-testid="device-overview-secondary-col">
          <DeviceManagedProjectsCard
            deviceId={props.deviceId}
            {...(props.device !== undefined ? { device: props.device } : {})}
            {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
            deviceOnline={props.deviceOnline}
            isDeviceScope={isDeviceScope}
            {...(props.managedProjects !== undefined ? { managedProjects: props.managedProjects } : {})}
            {...(props.projectOverviews !== undefined ? { projectOverviews: props.projectOverviews } : {})}
            {...(props.focusedProjectPath !== undefined ? { focusedProjectPath: props.focusedProjectPath } : {})}
            {...(props.deviceOps !== undefined ? { deviceOps: props.deviceOps } : {})}
            {...(props.onFocusedProjectChange !== undefined
              ? { onSelectProjectFilter: props.onFocusedProjectChange }
              : {})}
            {...(props.onEnterProject !== undefined ? { onEnterProject: props.onEnterProject } : {})}
          />

          <TaskTriggerPanelCard
            triggers={props.triggers}
            {...(props.triggerRecentRuns !== undefined ? { recentRuns: props.triggerRecentRuns } : {})}
            taskTitles={props.triggerTaskTitles}
            {...(props.triggerTaskMeta !== undefined ? { taskMeta: props.triggerTaskMeta } : {})}
            disabled={props.disabled}
            testId="host-triggers-section"
            {...(props.onCancelTrigger !== undefined ? { onCancel: props.onCancelTrigger } : {})}
            {...(props.onCancelTriggersBatch !== undefined ? { onCancelBatch: props.onCancelTriggersBatch } : {})}
            onOpenTask={props.onOpenTriggerTask}
          />

          <div className={hostStyles.card} data-testid="device-cron-summary-card">
            <div className={hostStyles.cardHead}>
              <span>定时与自动化摘要</span>
              <span className={hostStyles.cardHint}>
                {enabledCrons.length}/{props.crons.length} 启用
              </span>
            </div>
            {props.crons.length === 0 ? (
              <div className={hostStyles.emptyCard}>
                当前设备暂无定时任务。可在场景 Bot 或对话中配置周期巡检与自动化 Flow。
              </div>
            ) : (
              <div className={shellStyles.cronList}>
                {props.crons.slice(0, 5).map(job => {
                  const lastRun = latestRunByCron.get(job.id)
                  return (
                    <div key={job.id} className={shellStyles.cronRow}>
                      <span className={shellStyles.cronName} title={job.name}>
                        {job.name}
                      </span>
                      <span
                        className={`${hostStyles.pill} ${
                          !job.enabled
                            ? hostStyles.pillOffline
                            : lastRun?.status === 'failed'
                              ? hostStyles.pillErr
                              : lastRun?.status === 'running'
                                ? hostStyles.pillRun
                                : hostStyles.pillOk
                        }`}
                      >
                        {!job.enabled
                          ? '已暂停'
                          : lastRun !== undefined
                            ? lastRun.status === 'running'
                              ? '运行中'
                              : lastRun.status === 'failed'
                                ? '上次失败'
                                : '已启用'
                            : '已启用'}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        <div
          className={`${shellStyles.colStack} ${shellStyles.overviewColSpan}`}
          data-testid="device-overview-ideas-col"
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
            offline={!online}
            onUpsertIdea={props.ideasState?.upsertIdea ?? (async () => null)}
            onDeleteIdea={props.ideasState?.deleteIdea ?? (async () => false)}
            onPromoteIdea={props.ideasState?.promoteIdea ?? (async () => null)}
            onOpenTask={props.onOpenTriggerTask}
          />
        </div>
      </div>

      <section className={shellStyles.govBar} data-testid="host-governance-panel">
        <button
          type="button"
          className={shellStyles.govSummary}
          aria-expanded={govOpen}
          data-testid="device-governance-toggle"
          onClick={() => setGovOpen(v => !v)}
        >
          <div className={shellStyles.govItems}>
            <span>
              🖥 设备：<strong className={shellStyles.govStrong}>{props.projectName}</strong> ({online ? '在线' : '离线'})
            </span>
            <span>· 📂 托管项目：{managedCount}</span>
            <span className={shellStyles.govMeter}>
              · 🧠 上下文 {pct !== undefined ? `${pct}%` : formatCompactTokens(used)}
              {pct !== undefined ? (
                <span className={shellStyles.govMeterTrack} aria-hidden="true">
                  <span className={shellStyles.govMeterFill} style={{ width: `${pct}%` }} />
                </span>
              ) : null}
              {budget !== undefined ? (
                <span>
                  {formatCompactTokens(used)}/{formatCompactTokens(budget)}
                </span>
              ) : null}
            </span>
          </div>
          <span className={hostStyles.cardHint}>
            {govOpen ? '收起 ▴' : '展开上下文预算 / 分层记忆 ▾'}
          </span>
        </button>

        {govOpen ? (
          <div className={shellStyles.govDrawer} data-testid="device-governance-drawer">
            <div className={shellStyles.govBox}>
              <div className={shellStyles.govBoxHead}>
                <span>上下文预算与分层记忆</span>
                <span className={hostStyles.cardHint}>{pct !== undefined ? `${pct}%` : '只读'}</span>
              </div>
              <div className={shellStyles.kvRow}>
                <span>估算占用</span>
                <strong style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>
                  {budget !== undefined
                    ? `${formatCompactTokens(used)} / ${formatCompactTokens(budget)}`
                    : `${formatCompactTokens(used)} tokens`}
                </strong>
              </div>
              {pct !== undefined ? (
                <div className={hostStyles.meterTrack}>
                  <div className={hostStyles.meterFill} style={{ width: `${pct}%` }} />
                </div>
              ) : null}
              <div>
                已归档 {archives} 条里程碑 · 分层记忆 {memoryBytes > 0 ? `${Math.max(1, Math.round(memoryBytes / 1024))} KB` : '自动维护'}（手动压缩请点击对话区底部上下文环）
              </div>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  )
}
