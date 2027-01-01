import {
  isBotUiWorkspacePath,
  isDelegatedTaskForBot,
  isHiddenSystemWorkspacePath,
  type HostAgentAutoArchivedTask,
  type HostAgentPendingDecision,
  type HostAgentReplyContext,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
  type MissionGetResponse,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { basename, KIND_LABEL } from '../../copy'
import { FloatingMenu } from '../../layout/FloatingMenu'
import { CopyTaskIdButton } from '../CopyTaskIdButton'
import { formatMissionBadge } from '../chat/MissionBoard'
import { formatStallBadgeLabel, formatStallTooltip } from '../chat/stallFormat'
import type { BatchArchiveProgress } from './batchArchiveMerged'
import { decisionKeyOf } from './DecisionDeck'
import { buildTaskReplyContext } from './HostAgentConfirmationActions'
import { HostBatchPauseBar } from './HostBatchPauseBar'
import { HostMissionChildrenList } from './HostMissionChildrenList'
import { formatMissionStagesToggleLabel, hasMissionStagesExpandable } from './missionInlineStages'
import { HostTaskFilterBar } from './HostTaskFilterBar'
import styles from './HostWorkspace.module.css'
import { RecentAutoArchivedSection } from './RecentAutoArchivedSection'
import {
  compareTaskUrgency, countHostTasks, groupMissionTasks, hasActivePrCiFailure, hasOpenPr,
  isAwaitingReviewTask, isTaskCompletedForArchive, isTaskCopyApplied, isTaskDeliveryActive, isTaskMerged,
  isTaskPrClosedUnmerged, isTaskRecycleStalled, isTaskRunningStalled, matchesTaskFilter, partitionHostTasks,
  primaryBadgeLabel, secondaryCiBadgeOf, secondaryConfirmationBadgeOf, taskBackgroundCount,
  taskBackgroundDetail, taskPrimaryStatus, workspaceModeBadgeLabel, type HostTaskFilter, type HostTaskGroupKey,
  type HostTaskPrimaryStatus, type SecondaryCiTone,
} from './taskDigestStatus'

export interface HostControlPanelProps {
  title?: string
  viewerBotId?: string
  managedProjects?: readonly string[]
  focusedProjectPath?: string | null
  onFocusedProjectChange?: (projectPath: string | null) => void
  tasks: readonly HostAgentTaskDigest[]
  decisions: readonly HostAgentPendingDecision[]
  confirmations?: readonly HostAgentTaskConfirmation[]
  activeCanvasId: string
  disabled: boolean
  onOpenOverview?: () => void
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onPreviewTask: (chatId: string) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveMergedTasks?: (tasks: readonly HostAgentTaskDigest[], onProgress?: (progress: BatchArchiveProgress) => void) => void | Promise<void>
  onBatchPauseDelivery?: (tasks: readonly HostAgentTaskDigest[]) => void | Promise<void>
  recentAutoArchived?: readonly HostAgentAutoArchivedTask[]
  onInspectArchivedTask?: (item: HostAgentAutoArchivedTask) => void
  onReopenArchivedTask?: (item: HostAgentAutoArchivedTask) => void | Promise<void>
  reopeningArchivedChatId?: string | null
  emptyTasksText?: string
  footer?: ReactNode
  embedded?: boolean
  taskFilter?: HostTaskFilter
  onTaskFilterChange?: (next: HostTaskFilter) => void
  kpiTestIdPrefix?: string
  highlightedChatIds?: ReadonlySet<string>
  /** 同屏已有 DecisionDeck 承担高饱和橙色阻塞告警时，降噪为中性态。 */
  deemphasizeAlerts?: boolean
  loadMission?: (missionChatId: string, targetDeviceId?: string) => Promise<MissionGetResponse>
  initialMissionDataByChatId?: Readonly<Record<string, MissionGetResponse>>
}

function callTaskTarget(fn: ((chatId: string, projectPath: string, targetDeviceId?: string) => void) | undefined, t: Pick<HostAgentTaskDigest, 'chatId' | 'projectPath' | 'deviceId'>): void {
  if (t.deviceId !== undefined) fn?.(t.chatId, t.projectPath, t.deviceId)
  else fn?.(t.chatId, t.projectPath)
}

const normalizePath = (p: string): string => p.replace(/[\\/]+$/, '')

function primaryPillClass(t: HostAgentTaskDigest, status: HostTaskPrimaryStatus): string {
  if (status === 'blocked') return `${styles.pill} ${t.blockedKind === 'approval' ? styles.pillErr : styles.pillWarn}`
  if (status === 'idle') {
    if (t.turnState === 'offline') return `${styles.pill} ${styles.pillOffline}`
    if (hasOpenPr(t) && t.prDraft !== true) return `${styles.pill} ${styles.pillAutoMerge}`
    return styles.pill ?? ''
  }
  const map: Partial<Record<HostTaskPrimaryStatus, string | undefined>> = {
    running: styles.pillRun, subrunning: styles.pillSubRun, auto_merging: styles.pillAutoMerge, unconfirmed: styles.pillWarn, merged: styles.pillOk,
  }
  return map[status] ? `${styles.pill} ${map[status]}` : (styles.pill ?? '')
}

const GROUP_DOT_CLASS: Record<HostTaskGroupKey, string | undefined> = {
  attention: styles.taskGroupDotAttention, running: styles.taskGroupDotRunning,
  review: styles.taskGroupDotReview, idle: styles.taskGroupDotIdle, completed: styles.taskGroupDotCompleted,
}

function secondaryCiPillClass(tone: SecondaryCiTone): string {
  const map: Partial<Record<SecondaryCiTone, string | undefined>> = { err: styles.pillErr, run: styles.pillRun, ok: styles.pillOk }
  return map[tone] ? `${styles.pill} ${map[tone]}` : (styles.pill ?? '')
}

export function HostControlPanel(props: HostControlPanelProps): ReactNode {
  const [localFilter, setLocalFilter] = useState<HostTaskFilter>('all')
  const filter = props.taskFilter ?? localFilter
  const selectFilter = (id: HostTaskFilter): void => {
    const next: HostTaskFilter = id === 'all' ? 'all' : filter === id ? 'all' : id
    if (props.onTaskFilterChange !== undefined) props.onTaskFilterChange(next)
    else setLocalFilter(next)
  }
  const [openMenu, setOpenMenu] = useState<{
    chatId: string
    anchor: DOMRect
    anchorEl: HTMLButtonElement
  } | null>(null)
  const [expandedMissions, setExpandedMissions] = useState<Record<string, boolean>>({})
  const [archiveProgress, setArchiveProgress] = useState<{ completed: number; total: number } | null>(null)
  const archivingMergedRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])

  const normFocus = props.focusedProjectPath ? normalizePath(props.focusedProjectPath) : null

  const filteredTasks = useMemo(() => {
    if (normFocus === null) return props.tasks
    return props.tasks.filter(t => normalizePath(t.projectPath) === normFocus)
  }, [props.tasks, normFocus])

  const activeDeliveryTasks = useMemo(() => filteredTasks.filter(isTaskDeliveryActive), [filteredTasks])

  const confirmationByChat = useMemo(() => {
    const map = new Map<string, HostAgentTaskConfirmation>()
    for (const c of props.confirmations ?? []) {
      if (c.state !== 'resolved') map.set(c.taskRef.chatId, c)
    }
    return map
  }, [props.confirmations])

  const grouped = useMemo(
    () => groupMissionTasks(filteredTasks, chatId => confirmationByChat.get(chatId)?.state === 'pending'),
    [filteredTasks, confirmationByChat],
  )

  const resolveConfirmation = useCallback(
    (chatId: string): HostAgentTaskConfirmation | undefined => {
      const direct = confirmationByChat.get(chatId)
      const bound = grouped.boundMissionByPlanId.get(chatId)
      const boundConf = bound !== undefined ? confirmationByChat.get(bound.chatId) : undefined
      if (direct?.state === 'pending') return direct
      if (boundConf?.state === 'pending') return boundConf
      return direct ?? boundConf
    },
    [confirmationByChat, grouped.boundMissionByPlanId],
  )
  const hasPendingConfOf = useCallback(
    (chatId: string): boolean => resolveConfirmation(chatId)?.state === 'pending',
    [resolveConfirmation],
  )

  const sortedTasks = useMemo(
    () =>
      [...grouped.topLevelTasks].sort((a, b) =>
        compareTaskUrgency(a, hasPendingConfOf(a.chatId), b, hasPendingConfOf(b.chatId)),
      ),
    [grouped.topLevelTasks, hasPendingConfOf],
  )

  const counts = useMemo(
    () => countHostTasks(grouped.topLevelTasks, hasPendingConfOf),
    [grouped.topLevelTasks, hasPendingConfOf],
  )

  const shownTasks = useMemo(() => {
    if (filter === 'all') return sortedTasks
    return sortedTasks.filter(t => matchesTaskFilter(t, hasPendingConfOf(t.chatId), filter))
  }, [sortedTasks, filter, hasPendingConfOf])

  const taskGroups = useMemo(
    () =>
      filter === 'all'
        ? partitionHostTasks(shownTasks, hasPendingConfOf)
        : [{ key: (filter === 'merged' ? 'completed' : filter) as HostTaskGroupKey, label: '', tasks: shownTasks }],
    [filter, shownTasks, hasPendingConfOf],
  )
  const showGroupHeaders = filter === 'all' && (taskGroups.length > 1 || taskGroups[0]?.key === 'review')

  const decisionKeyByChat = useMemo(() => {
    const map = new Map<string, string>()
    for (const d of props.decisions) {
      if (!map.has(d.chatId)) map.set(d.chatId, decisionKeyOf(d))
    }
    return map
  }, [props.decisions])

  const filteredAutoArchived = useMemo(() => {
    const activeIds = new Set(props.tasks.map(t => t.chatId))
    const list = (props.recentAutoArchived ?? []).filter(item => !activeIds.has(item.chatId))
    return normFocus === null ? list : list.filter(item => normalizePath(item.projectPath) === normFocus)
  }, [props.recentAutoArchived, props.tasks, normFocus])

  const projectOptions = useMemo(() => {
    const set = new Set<string>()
    for (const p of [...(props.managedProjects ?? []), ...props.tasks.map(t => t.projectPath)]) {
      const norm = normalizePath(p)
      if (!isHiddenSystemWorkspacePath(norm)) set.add(norm)
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [props.managedProjects, props.tasks])

  const embedded = props.embedded === true
  const deemphasizeAlerts = props.deemphasizeAlerts === true
  const panelClassName = [embedded ? undefined : styles.sideScroll, deemphasizeAlerts ? styles.alertsMuted : undefined].filter(Boolean).join(' ') || undefined

  return (
    <>
      {!embedded ? (
        <div className={styles.sideHead}>
          <span>{props.title ?? '设备总控'}</span>
          {props.onOpenOverview !== undefined ? (
            <button type="button" className={`${styles.btn} ${styles.btnXs}`} onClick={props.onOpenOverview}>
              全景
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        className={panelClassName}
        style={embedded ? { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } : undefined}
        data-testid="host-control-panel"
        data-alerts-deemphasized={deemphasizeAlerts ? 'true' : 'false'}
      >
        {props.onFocusedProjectChange !== undefined && projectOptions.length > 0 ? (
          <div style={{ padding: '0 0 8px', minWidth: 0, maxWidth: '100%' }}>
            <select
              aria-label="按项目筛选"
              data-testid="host-project-filter"
              className={styles.selectSm}
              style={{ width: '100%' }}
              value={normFocus ?? ''}
              onChange={e => props.onFocusedProjectChange?.(e.target.value || null)}
            >
              <option value="">全部托管项目（{projectOptions.length}）</option>
              {projectOptions.map(proj => (
                <option key={proj} value={proj}>
                  {basename(proj)} · {proj}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <div className={styles.card}>
          <div className={styles.cardHead}>
            <span>活跃任务（{shownTasks.length}）</span>
            {(counts.merged > 0 || archiveProgress !== null) && props.onArchiveMergedTasks !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs} ${styles.btnOk}`}
                disabled={props.disabled || archiveProgress !== null}
                data-testid="host-archive-all-merged"
                onClick={() => {
                  if (archivingMergedRef.current) return
                  const mergedTasks = grouped.topLevelTasks
                    .filter(isTaskMerged)
                    .map(t => grouped.boundMissionByPlanId.get(t.chatId) ?? t)
                  if (mergedTasks.length === 0) return
                  archivingMergedRef.current = true
                  setArchiveProgress({ completed: 0, total: mergedTasks.length })
                  void Promise.resolve(
                    props.onArchiveMergedTasks?.(mergedTasks, p => {
                      if (mountedRef.current) setArchiveProgress({ completed: p.completed, total: p.total })
                    }),
                  ).finally(() => {
                    archivingMergedRef.current = false
                    if (mountedRef.current) setArchiveProgress(null)
                  })
                }}
              >
                {archiveProgress !== null
                  ? `归档中 (${archiveProgress.completed}/${archiveProgress.total})…`
                  : `一键归档已合并 (${counts.merged})`}
              </button>
            ) : (
              <span className={styles.cardHint}>按紧迫度</span>
            )}
          </div>
          <HostTaskFilterBar
            counts={counts}
            filter={filter}
            onSelect={selectFilter}
            {...(props.kpiTestIdPrefix !== undefined ? { testIdPrefix: props.kpiTestIdPrefix } : {})}
          />
          {props.onBatchPauseDelivery !== undefined ? (
            <HostBatchPauseBar
              activeDeliveryTasks={activeDeliveryTasks}
              scopeKey={normFocus}
              disabled={props.disabled}
              onBatchPauseDelivery={props.onBatchPauseDelivery}
            />
          ) : null}
          {shownTasks.length === 0 ? (
            <div className={styles.emptyCard}>
              {filteredTasks.length === 0
                ? (props.emptyTasksText ?? '暂无活跃子任务，可在左侧直接向 Host Agent 下达派发指令。')
                : '当前筛选条件下暂无任务。'}
            </div>
          ) : (
            <div>
              {taskGroups.map(group => (
                <div key={group.key} data-testid={`host-task-group-${group.key}`}>
                  {showGroupHeaders ? (
                    <div className={styles.taskGroupHead} data-testid={`host-task-group-head-${group.key}`}>
                      <span className={`${styles.taskGroupDot} ${GROUP_DOT_CLASS[group.key] ?? ''}`} aria-hidden="true" />
                      <span>{group.label}</span>
                      <span className={styles.taskGroupCount}>{group.tasks.length}</span>
                    </div>
                  ) : null}
                  {group.tasks.map(task => {
                const boundMission = grouped.boundMissionByPlanId.get(task.chatId)
                const conf = resolveConfirmation(task.chatId)
                const hasPendingConf = conf?.state === 'pending'
                const status = taskPrimaryStatus(task, hasPendingConf)
                const primaryLabel = primaryBadgeLabel(task, status, conf)
                const confBadgeLabel = secondaryConfirmationBadgeOf(status, conf)
                const bgCount = taskBackgroundCount(task)
                const bgDetail = taskBackgroundDetail(task)
                const ciBadge = secondaryCiBadgeOf(task)
                const prCiFailed = hasActivePrCiFailure(task)
                const missionRollup = grouped.childrenByMissionId.get(task.chatId)
                const decKey =
                  decisionKeyByChat.get(task.chatId) ??
                  (boundMission !== undefined ? decisionKeyByChat.get(boundMission.chatId) : undefined) ??
                  (missionRollup?.blockedChild !== undefined
                    ? decisionKeyByChat.get(missionRollup.blockedChild.chatId)
                    : undefined)
                const missionChildren = missionRollup?.children ?? []
                const hasStageToggle = hasMissionStagesExpandable(task.missionProgress, missionChildren.length)
                const missionExpanded = hasStageToggle && expandedMissions[task.chatId] === true
                const missionTargetId = boundMission?.chatId ?? task.chatId
                const missionDeviceId = boundMission?.deviceId ?? task.deviceId
                const compositeDefaultFace = boundMission !== undefined ? (grouped.defaultFaceByPlanId.get(task.chatId) ?? 'plan') : undefined
                const previewTargetId = compositeDefaultFace === 'mission' && boundMission !== undefined ? boundMission.chatId : task.chatId
                const selected = props.activeCanvasId === `task:${task.chatId}` || (boundMission !== undefined && props.activeCanvasId === `task:${boundMission.chatId}`)
                const isBotUiTask = isBotUiWorkspacePath(task.projectPath)
                const projName = isBotUiTask ? 'Bot UI' : basename(task.projectPath)
                const prClosedUnmerged = isTaskPrClosedUnmerged(task)
                const recycleStalled = isTaskRecycleStalled(task)
                const runningStalled = isTaskRunningStalled(task)
                const awaitingReview = isAwaitingReviewTask(task, hasPendingConf)
                const canArchive = isTaskCompletedForArchive(task, status) || prClosedUnmerged || recycleStalled || awaitingReview
                const isRowUrgent = status === 'blocked' || status === 'unconfirmed' || hasPendingConf || prClosedUnmerged || recycleStalled || runningStalled
                return (
                  <div key={task.chatId}>
                    <div
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    data-testid={`host-control-task-${task.chatId}`}
                    className={`${styles.taskRow} ${styles.taskRowInteractive} ${isRowUrgent ? styles.taskRowUrgent : status === 'idle' && prCiFailed ? styles.taskRowErr : awaitingReview ? styles.taskRowReview : ''} ${selected ? styles.taskRowSel : ''} ${props.highlightedChatIds?.has(task.chatId) ? styles.taskRowJustAdded : ''}`}
                    onClick={() => props.onPreviewTask(previewTargetId)}
                    onKeyDown={event => {
                      if (event.target !== event.currentTarget) return
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        props.onPreviewTask(previewTargetId)
                      }
                    }}
                  >
                    <div className={styles.rowTop}>
                      <span className={styles.rowTitle} title={`${projName} · ${task.title}`}>
                        {task.title}
                      </span>
                      <span
                        className={`${styles.rowBadges} ${confBadgeLabel !== null ? styles.rowBadgesDual : ''}`}
                      >
                        <span
                          data-testid={`host-control-task-primary-${task.chatId}`}
                          className={primaryPillClass(task, status)}
                          title={status === 'subrunning' ? bgDetail : undefined}
                        >
                          {primaryLabel}
                        </span>
                        {confBadgeLabel !== null ? (
                          <span
                            data-testid={`host-control-task-conf-${task.chatId}`}
                            className={`${styles.pill} ${styles.pillWarn}`}
                            title={conf?.summary}
                          >
                            {confBadgeLabel}
                          </span>
                        ) : null}
                      </span>
                    </div>

                    <div className={styles.rowMeta}>
                      {task.isRemote === true || task.deviceHostname !== undefined ? (
                        <span
                          data-testid={`host-control-task-remote-${task.chatId}`}
                          className={`${styles.remoteDevicePill} ${task.turnState === 'offline' ? styles.remoteDevicePillOffline : ''}`}
                          title={`远端设备：${task.deviceHostname ?? task.deviceId ?? ''}`}
                        >
                          <span
                            className={`${styles.remoteDot} ${task.turnState === 'offline' ? styles.remoteDotOffline : ''}`}
                            aria-hidden="true"
                          />
                          <span>[{task.deviceHostname ?? task.deviceId}]</span>
                        </span>
                      ) : null}
                      {props.viewerBotId !== undefined && isDelegatedTaskForBot(task.orchestrator, props.viewerBotId) ? (
                        <span
                          data-testid={`host-control-task-delegated-${task.chatId}`}
                          className={`${styles.pill} ${styles.pillRun}`}
                          title={`由当前 Bot 委托给「${task.orchestrator?.botName ?? task.orchestrator?.botId ?? '对方 Bot'}」执行`}
                        >
                          委托 · {task.orchestrator?.botName ?? task.orchestrator?.botId ?? '对方 Bot'}{task.deviceHostname ? ` / ${task.deviceHostname}` : ''}
                        </span>
                      ) : null}
                      {isBotUiTask ? (
                        <span data-testid={`host-control-task-bot-ui-${task.chatId}`} className={`${styles.pill} ${styles.pillRun}`} title="Bot 自定义 UI 工作区">
                          Bot UI
                        </span>
                      ) : (
                        <span className={styles.pill}>{projName}</span>
                      )}
                      {boundMission !== undefined || task.taskIntent === 'plan' || task.taskIntent === 'explore' ? (
                        <span className={styles.pill}>{boundMission !== undefined ? '方案+监护' : task.taskIntent === 'plan' ? '方案' : '调研'}</span>
                      ) : null}
                      {task.missionProgress !== undefined ? (
                        <span
                          data-testid={`host-control-mission-badge-${task.chatId}`}
                          className={`${styles.pill} ${
                            { err: styles.pillErr, warn: styles.pillWarn, ok: styles.pillOk, run: styles.pillRun, neutral: '' }[
                              formatMissionBadge(task.missionProgress).tone
                            ]
                          }`}
                        >
                          {formatMissionBadge(task.missionProgress).label}
                        </span>
                      ) : null}
                      <span>{KIND_LABEL[task.engine] ?? task.engine}</span>
                      <CopyTaskIdButton taskId={task.chatId} />
                      {workspaceModeBadgeLabel(task.workspaceMode) !== null ? (
                        <span data-testid={`host-control-task-ws-${task.chatId}`} className={styles.pill}>{workspaceModeBadgeLabel(task.workspaceMode)}</span>
                      ) : null}
                      {isTaskCopyApplied(task) && status !== 'merged' ? (
                        <span data-testid={`host-control-task-copy-applied-${task.chatId}`} className={`${styles.pill} ${styles.pillOk}`}>已回写</span>
                      ) : null}
                      {task.branch ? <span className={styles.branchTag} title={task.branch}>{task.branch}</span> : null}
                      {status === 'running' && bgCount > 0 ? <span className={`${styles.pill} ${styles.pillSubRun}`} title={bgDetail}>子任务 ({bgCount})</span> : null}
                      {task.prNumber !== undefined ? (
                        <span>
                          #{task.prNumber}
                          {task.prDraft === true && (task.prState === undefined || task.prState === 'open')
                            ? ' (draft)'
                            : task.prState
                              ? ` (${task.prState})`
                              : ''}
                        </span>
                      ) : null}
                      {ciBadge !== null ? (
                        <span data-testid={`host-control-task-ci-${task.chatId}`} className={secondaryCiPillClass(ciBadge.tone)}>{ciBadge.label}</span>
                      ) : null}
                      {prClosedUnmerged ? (
                        <span data-testid={`host-control-task-pr-closed-${task.chatId}`} className={`${styles.pill} ${styles.pillWarn}`}>PR已关闭 · 待确认回收</span>
                      ) : null}
                      {runningStalled ? (
                        <span data-testid={`host-control-task-running-stalled-${task.chatId}`} className={`${styles.pill} ${task.stallLevel === 'critical' ? styles.pillErr : styles.pillWarn}`} title={formatStallTooltip(task)}>{formatStallBadgeLabel(task)}</span>
                      ) : null}
                      {recycleStalled ? (
                        <span data-testid={`host-control-task-stalled-${task.chatId}`} className={`${styles.pill} ${styles.pillWarn}`} title={task.recycleBlockedReason ?? '因安全边界被熔断跳过回收超过 24 小时'}>已滞留 &gt;24h · 需手动处理/归档</span>
                      ) : null}
                    </div>

                    {task.blockedSummary ? (
                      <div className={styles.blockedBox}>{task.blockedSummary}</div>
                    ) : conf !== undefined && conf.state === 'pending' ? (
                      <div className={styles.blockedBox}>{conf.summary}</div>
                    ) : task.missionProgress?.waitingReason ? (
                      <div className={styles.waitingBox} data-testid={`host-control-waiting-reason-${task.chatId}`}>
                        ⏳ {task.missionProgress.waitingReason}
                      </div>
                    ) : null}

                    {(() => {
                      interface TaskAction { id: string; label: string; btnClass: string; disabled?: boolean; run: () => void }
                      const enterTask = (): void => callTaskTarget(props.onEnterTask, task)
                      const archiveTask = (): void => callTaskTarget(props.onArchiveTask, boundMission ?? task)
                      const quickReply = (): void => {
                        props.onQuickReplyTask?.(buildTaskReplyContext(task, conf))
                      }

                      const actions: TaskAction[] = []
                      if (decKey !== undefined) actions.push({ id: 'decision', label: '去拍板', btnClass: `${styles.btn} ${styles.btnXs} ${styles.btnWarn}`, run: () => props.onFocusDecision(decKey) })
                      if (conf?.state === 'pending' && props.onQuickReplyTask !== undefined) actions.push({ id: 'reply', label: '引用回复', btnClass: `${styles.btn} ${styles.btnXs} ${styles.btnSoftPri}`, run: quickReply })
                      if (canArchive && props.onArchiveTask !== undefined) actions.push({ id: 'archive', label: '归档', btnClass: `${styles.btn} ${styles.btnXs} ${awaitingReview ? '' : styles.btnOk}`, disabled: props.disabled, run: archiveTask })
                      if (boundMission !== undefined && compositeDefaultFace === 'mission') {
                        actions.push({ id: 'enter-mission', label: '查看推进图 ↗', btnClass: `${styles.btn} ${styles.btnXs} ${styles.btnGhost}`, run: () => callTaskTarget(props.onEnterTask, boundMission) })
                        actions.push({ id: 'enter', label: '进会话 ↗', btnClass: `${styles.btn} ${styles.btnXs} ${styles.btnGhost}`, run: enterTask })
                      } else {
                        actions.push({ id: 'enter', label: '进会话 ↗', btnClass: `${styles.btn} ${styles.btnXs} ${styles.btnGhost}`, run: enterTask })
                        if (boundMission !== undefined) actions.push({ id: 'enter-mission', label: '查看推进图 ↗', btnClass: `${styles.btn} ${styles.btnXs} ${styles.btnGhost}`, run: () => callTaskTarget(props.onEnterTask, boundMission) })
                      }
                      if (!canArchive && props.onArchiveTask !== undefined) actions.push({ id: 'archive', label: '归档', btnClass: `${styles.btn} ${styles.btnXs}`, disabled: props.disabled, run: archiveTask })
                      if (conf?.state !== 'pending' && props.onQuickReplyTask !== undefined) actions.push({ id: 'reply', label: '引用回复', btnClass: `${styles.btn} ${styles.btnXs}`, run: quickReply })
                      if (conf?.reportSeq !== undefined && props.onLocateReport !== undefined) actions.push({ id: 'locate', label: '定位汇报', btnClass: `${styles.btn} ${styles.btnXs}`, run: () => props.onLocateReport?.(conf.reportSeq!) })

                      const primary = actions[0]!
                      const secondary = actions.slice(1)
                      const isMenuOpen = openMenu?.chatId === task.chatId
                      return (
                        <div className={styles.rowActs} data-testid={`host-control-task-acts-${task.chatId}`}>
                          {hasStageToggle ? (
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                              aria-expanded={missionExpanded}
                              data-testid={`host-mission-toggle-${task.chatId}`}
                              title={missionExpanded ? '收起阶段进度' : '展开全部阶段'}
                              onClick={event => {
                                event.stopPropagation()
                                setExpandedMissions(prev => ({ ...prev, [task.chatId]: !missionExpanded }))
                              }}
                            >
                              {formatMissionStagesToggleLabel(missionExpanded, task.missionProgress, missionChildren.length)}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className={primary.btnClass}
                            disabled={primary.disabled}
                            onClick={event => {
                              event.stopPropagation()
                              setOpenMenu(null)
                              primary.run()
                            }}
                          >
                            {primary.label}
                          </button>
                          {secondary.length > 0 ? (
                            <div
                              className={styles.rowMenuWrap}
                              onClick={event => event.stopPropagation()}
                            >
                              <button
                                type="button"
                                className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost} ${styles.rowMoreBtn}`}
                                aria-label={`更多操作 ${task.title}`}
                                aria-haspopup="menu"
                                aria-expanded={isMenuOpen}
                                data-testid={`host-control-task-more-${task.chatId}`}
                                onClick={event => {
                                  event.stopPropagation()
                                  const el = event.currentTarget
                                  setOpenMenu(cur =>
                                    cur?.chatId === task.chatId
                                      ? null
                                      : { chatId: task.chatId, anchor: el.getBoundingClientRect(), anchorEl: el },
                                  )
                                }}
                              >
                                ···
                              </button>
                              {isMenuOpen && openMenu !== null ? (
                                <FloatingMenu
                                  open
                                  anchor={openMenu.anchor}
                                  anchorEl={openMenu.anchorEl}
                                  placement="bottom-end"
                                  estimatedWidth={128}
                                  estimatedHeight={secondary.length * 30 + 10}
                                  label={`更多操作 ${task.title}`}
                                  className={styles.rowMenuFloating ?? ''}
                                  testId={`host-control-task-menu-${task.chatId}`}
                                  onClose={() => setOpenMenu(null)}
                                >
                                  {secondary.map(act => (
                                    <button
                                      key={act.id}
                                      type="button"
                                      role="menuitem"
                                      className={styles.rowMenuItem}
                                      disabled={act.disabled}
                                      onClick={event => {
                                        event.stopPropagation()
                                        setOpenMenu(null)
                                        act.run()
                                      }}
                                    >
                                      {act.label}
                                    </button>
                                  ))}
                                </FloatingMenu>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      )
                    })()}
                    </div>
                    {missionExpanded ? (
                      <HostMissionChildrenList
                        missionChatId={task.chatId}
                        missionTargetChatId={missionTargetId}
                        childrenTasks={missionChildren}
                        activeCanvasId={props.activeCanvasId}
                        confirmationByChat={confirmationByChat}
                        decisionKeyByChat={decisionKeyByChat}
                        onPreviewTask={props.onPreviewTask}
                        onFocusDecision={props.onFocusDecision}
                        onEnterTask={props.onEnterTask}
                        {...(missionDeviceId !== undefined ? { missionDeviceId } : {})}
                        {...(task.missionProgress !== undefined ? { missionProgress: task.missionProgress } : {})}
                        {...(props.loadMission !== undefined ? { loadMission: props.loadMission } : {})}
                        {...(props.initialMissionDataByChatId?.[missionTargetId] !== undefined
                          ? { initialMissionData: props.initialMissionDataByChatId[missionTargetId]! }
                          : {})}
                      />
                    ) : null}
                  </div>
                )
                  })}
                </div>
              ))}
            </div>
          )}
        </div>

        {filteredAutoArchived.length > 0 ? (
          <RecentAutoArchivedSection
            items={filteredAutoArchived}
            disabled={props.disabled}
            {...(props.onReopenArchivedTask !== undefined ? { onReopen: props.onReopenArchivedTask } : {})}
            {...(props.reopeningArchivedChatId !== undefined ? { reopeningChatId: props.reopeningArchivedChatId } : {})}
            onInspect={item =>
              props.onInspectArchivedTask !== undefined
                ? props.onInspectArchivedTask(item)
                : props.onPreviewTask(item.chatId)
            }
          />
        ) : null}

        {props.footer ?? null}
      </div>
    </>
  )
}
