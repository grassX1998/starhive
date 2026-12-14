import {
  isMissionStageSatisfied,
  type MissionControlAction,
  type MissionGetResponse,
  type MissionPhase,
  type MissionProgress,
  type MissionStageStatus,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { TaskTriggerCard } from '../hostAgent/TaskTriggerCard'
import { buildTriggerTaskTitleMap } from '../hostAgent/taskTriggerFormat'
import styles from './MissionBoard.module.css'
import { MissionDagGraph } from './MissionDagGraph'
import { computeMissionStageLevels } from './missionDagLayout'
import { MissionStageDrawer } from './MissionStageDrawer'
import { MissionStatusIcon } from './MissionStatusIcon'

export { computeMissionStageLevels }

export interface MissionBoardProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceId: string
  chatId: string
  /** 可选：测试或预加载数据注入。 */
  initialData?: MissionGetResponse | null
  /** 可选：当前活跃会话 ID 集合，用于精准识别已归档子任务防止落回草稿页。 */
  activeChatIds?: ReadonlySet<string>
  /** 可选：外层是否支持原地预览已归档子任务会话流（如 BotSubtaskModal）。 */
  allowArchivedStageOpen?: boolean
  /** 可选：受控选中阶段 ID（用于宿主预览状态侧栏互斥协调）。 */
  selectedStageId?: string | null
  onSelectedStageIdChange?: (stageId: string | null) => void
  /** 可选：当 Mission 数据拉取或控制操作更新时通知外部（如同步预览状态栏）。 */
  onDataChange?: (data: MissionGetResponse) => void
  onOpenStageTask?: (target: { chatId: string; projectPath: string; deviceId?: string }) => void
  onMissionChanged?: () => void
  onNotice?: (message: string) => void
}

export function missionPhaseLabel(phase: MissionPhase): string {
  switch (phase) {
    case 'planning':
      return '规划中'
    case 'running':
      return '执行中'
    case 'waiting_trigger':
      return '等待推进'
    case 'waiting_decision':
      return '待决策'
    case 'paused':
      return '已暂停'
    case 'completed':
      return '已完成'
    case 'cancelled':
      return '已取消'
  }
}

export function missionStageStatusLabel(status: MissionStageStatus): string {
  switch (status) {
    case 'pending':
      return '待派发'
    case 'running':
      return '执行中'
    case 'pr_open':
      return 'PR 已开'
    case 'merged':
      return '已合并'
    case 'completed':
      return '已完成'
    case 'paused':
      return '已暂停'
    case 'failed':
      return '失败'
    case 'skipped':
      return '已跳过'
  }
}

/** 格式化侧栏/列表用的 Mission 轻量进度徽标。 */
export function formatMissionBadge(progress: MissionProgress): {
  label: string
  tone: 'run' | 'ok' | 'warn' | 'err' | 'neutral'
} {
  const done = progress.doneStages ?? progress.doneMilestones
  const total = progress.totalStages ?? progress.totalMilestones
  const ratio = total > 0 ? `${done}/${total}` : ''
  if (progress.phase === 'completed') {
    return { label: ratio ? `Mission 完成 ${ratio}` : 'Mission 完成', tone: 'ok' }
  }
  if (progress.phase === 'cancelled') {
    return { label: 'Mission 已取消', tone: 'neutral' }
  }
  if ((progress.failedStages ?? 0) > 0) {
    return { label: ratio ? `Mission 失败 ${ratio}` : 'Mission 失败', tone: 'err' }
  }
  if (progress.phase === 'paused' || (progress.pausedStages ?? 0) > 0) {
    return { label: ratio ? `Mission 暂停 ${ratio}` : 'Mission 暂停', tone: 'warn' }
  }
  if (progress.phase === 'running' || progress.phase === 'waiting_trigger') {
    return { label: ratio ? `Mission ${ratio}` : 'Mission 执行中', tone: 'run' }
  }
  return { label: ratio ? `Mission ${ratio}` : 'Mission', tone: 'neutral' }
}

function phasePillClass(phase: MissionPhase): string {
  switch (phase) {
    case 'running':
    case 'waiting_trigger':
      return `${styles.pill} ${styles.pillRun}`
    case 'completed':
      return `${styles.pill} ${styles.pillOk}`
    case 'paused':
    case 'waiting_decision':
      return `${styles.pill} ${styles.pillWarn}`
    default:
      return styles.pill ?? ''
  }
}

function stageStatusPillClass(status: MissionStageStatus): string {
  switch (status) {
    case 'running':
    case 'pr_open':
      return `${styles.pill} ${styles.pillRun}`
    case 'merged':
    case 'completed':
      return `${styles.pill} ${styles.pillOk}`
    case 'failed':
      return `${styles.pill} ${styles.pillErr}`
    case 'paused':
      return `${styles.pill} ${styles.pillWarn}`
    default:
      return styles.pill ?? ''
  }
}

export function MissionBoard({
  connection,
  connectionOpen,
  deviceOnline,
  deviceId,
  chatId,
  initialData,
  activeChatIds,
  allowArchivedStageOpen = false,
  selectedStageId: controlledStageId,
  onSelectedStageIdChange,
  onDataChange,
  onOpenStageTask,
  onMissionChanged,
  onNotice,
}: MissionBoardProps): ReactNode {
  const [data, setData] = useState<MissionGetResponse | null>(initialData ?? null)
  const [loading, setLoading] = useState(initialData === undefined)
  const [error, setError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [internalStageId, setInternalStageId] = useState<string | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)

  const selectedStageId = controlledStageId !== undefined ? controlledStageId : internalStageId
  const setSelectedStageId = useCallback(
    (next: string | null) => {
      if (controlledStageId === undefined) setInternalStageId(next)
      onSelectedStageIdChange?.(next)
    },
    [controlledStageId, onSelectedStageIdChange],
  )

  const ready = connection !== null && connectionOpen && deviceOnline

  const fetchMission = useCallback(async (): Promise<void> => {
    if (!ready) return
    setLoading(prev => (data === null ? true : prev))
    try {
      const res = await connection.scm.missionGet(deviceId, chatId)
      setData(res)
      onDataChange?.(res)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [ready, connection, deviceId, chatId, data, onDataChange])

  useEffect(() => {
    if (initialData !== undefined) {
      setData(initialData)
      setLoading(false)
      return
    }
    if (!ready) return
    void fetchMission()
  }, [initialData, ready, deviceId, chatId])

  const runControl = async (
    action: MissionControlAction,
    extra?: { stageId?: string; retryFailedStages?: boolean; reason?: string },
  ): Promise<void> => {
    if (!ready || busyAction !== null) return
    const key = extra?.stageId ? `${action}:${extra.stageId}` : action
    setBusyAction(key)
    try {
      const res = await connection.scm.missionControl(deviceId, {
        chatId,
        action,
        ...(extra?.stageId !== undefined ? { stageId: extra.stageId } : {}),
        ...(extra?.retryFailedStages !== undefined
          ? { retryFailedStages: extra.retryFailedStages }
          : {}),
        ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
      })
      const nextData: MissionGetResponse = data
        ? { ...data, ledger: res.ledger, progress: res.progress }
        : { chatId, ledger: res.ledger, progress: res.progress }
      setData(nextData)
      onDataChange?.(nextData)
      setError(null)
      onMissionChanged?.()
      const toastMap: Record<MissionControlAction, string> = {
        start: '已启动 Mission',
        pause: '已暂停 Mission',
        resume: '已恢复并继续推进 Mission',
        cancel: '已取消 Mission',
        skip_stage: `已跳过阶段 ${extra?.stageId ?? ''}`,
      }
      onNotice?.(toastMap[action])
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      onNotice?.(`操作失败：${msg}`)
    } finally {
      setBusyAction(null)
    }
  }

  const stages = data?.ledger.stages ?? []
  const selectedStage = useMemo(
    () => (selectedStageId !== null ? (stages.find(s => s.id === selectedStageId) ?? null) : null),
    [stages, selectedStageId],
  )
  const linkedStageTasks = useMemo(() => stages.filter(s => s.chatId !== undefined), [stages])
  const stageTaskTitles = useMemo(() => buildTriggerTaskTitleMap(stages), [stages])
  const triggers = data?.triggers ?? []

  const handleOpenTriggerTask = (targetChatId: string, targetDeviceId?: string): void => {
    const stage = stages.find(s => s.chatId === targetChatId)
    const isArchived = activeChatIds !== undefined && !activeChatIds.has(targetChatId)
    if (isArchived && !allowArchivedStageOpen) {
      if (stage !== undefined) {
        setSelectedStageId(stage.id)
        onNotice?.('该子任务已归档，已在右侧展开阶段详情')
      } else {
        onNotice?.('该目标任务已归档，无法直接进入活跃会话')
      }
      return
    }
    if (stage !== undefined && onOpenStageTask !== undefined) {
      const resolvedDeviceId = targetDeviceId ?? stage.deviceId
      onOpenStageTask({
        chatId: targetChatId,
        projectPath: stage.projectPath,
        ...(resolvedDeviceId !== undefined ? { deviceId: resolvedDeviceId } : {}),
      })
      return
    }
    onNotice?.('未找到该触发器关联的活跃任务')
  }

  if (loading && data === null) {
    return (
      <div className={styles.board} data-testid="mission-board">
        <div className={styles.empty}>正在加载 Mission 阶段拓扑…</div>
      </div>
    )
  }

  if (data === null) {
    return (
      <div className={styles.board} data-testid="mission-board">
        <div className={styles.empty}>{error ?? '无法读取 Mission 账本'}</div>
      </div>
    )
  }

  const { ledger, progress } = data
  const totalStages = progress.totalStages ?? stages.length
  const doneStages = progress.doneStages ?? stages.filter(isMissionStageSatisfied).length
  const runningStages =
    progress.runningStages ??
    stages.filter(s => s.status === 'running' || s.status === 'pr_open').length
  const failedStages = progress.failedStages ?? stages.filter(s => s.status === 'failed').length
  const progressPct =
    totalStages > 0 ? Math.min(100, Math.round((doneStages / totalStages) * 100)) : 0
  const hasFailedStages = failedStages > 0
  const isTerminal = ledger.phase === 'completed' || ledger.phase === 'cancelled'
  const isPaused = ledger.phase === 'paused'
  const isPlanning = ledger.phase === 'planning'
  const isActive = !isTerminal && !isPaused && !isPlanning
  const progressFillClass =
    ledger.phase === 'completed'
      ? `${styles.progressFill} ${styles.progressFillOk}`
      : hasFailedStages
        ? `${styles.progressFill} ${styles.progressFillErr}`
        : isPaused
          ? `${styles.progressFill} ${styles.progressFillWarn}`
          : (styles.progressFill ?? '')

  const displayTitle = data.title ?? ledger.goal.slice(0, 80)

  return (
    <div className={styles.board} data-testid="mission-board">
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <div className={styles.titleWrap}>
            <h3 className={styles.title} title={displayTitle}>
              {displayTitle}
            </h3>
            <span className={phasePillClass(ledger.phase)} data-testid="mission-phase-badge">
              {missionPhaseLabel(ledger.phase)}
            </span>
          </div>
          {totalStages > 0 ? (
            <div className={styles.progressInline} data-testid="mission-progress-bar">
              <div
                className={styles.progressTrack}
                role="progressbar"
                aria-label="Mission 阶段完成进度"
                aria-valuemin={0}
                aria-valuemax={totalStages}
                aria-valuenow={doneStages}
              >
                <div className={progressFillClass} style={{ width: `${progressPct}%` }} />
              </div>
              <span className={styles.progressLabel} data-testid="mission-stage-progress">
                <b>
                  {doneStages}/{totalStages}
                </b>{' '}
                已完成
              </span>
              {runningStages > 0 ? (
                <span className={`${styles.pill} ${styles.pillRun}`}>{runningStages} 进行中</span>
              ) : null}
              {failedStages > 0 ? (
                <span className={`${styles.pill} ${styles.pillErr}`}>{failedStages} 失败</span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className={styles.actions}>
          {isPlanning ? (
            <button
              type="button"
              className="btn sm pri"
              data-testid="mission-btn-start"
              disabled={!ready || busyAction !== null}
              onClick={() => void runControl('start')}
            >
              {busyAction === 'start' ? '启动中…' : '启动 Mission'}
            </button>
          ) : null}
          {isActive ? (
            <button
              type="button"
              className="btn sm"
              data-testid="mission-btn-pause"
              disabled={!ready || busyAction !== null}
              onClick={() => void runControl('pause', { reason: '用户手动暂停 Mission' })}
            >
              {busyAction === 'pause' ? '暂停中…' : '暂停'}
            </button>
          ) : null}
          {isPaused ? (
            <button
              type="button"
              className="btn sm pri"
              data-testid="mission-btn-resume"
              disabled={!ready || busyAction !== null}
              onClick={() => void runControl('resume', { retryFailedStages: true })}
            >
              {busyAction === 'resume'
                ? '续跑中…'
                : hasFailedStages
                  ? '从失败阶段续跑'
                  : '一键续跑'}
            </button>
          ) : null}
          {!isTerminal ? (
            <button
              type="button"
              className="btn sm"
              data-testid="mission-btn-cancel"
              disabled={!ready || busyAction !== null}
              onClick={() => void runControl('cancel', { reason: '用户取消 Mission' })}
            >
              {busyAction === 'cancel' ? '取消中…' : '取消'}
            </button>
          ) : null}
          <button
            type="button"
            className="btn sm"
            data-testid="mission-btn-refresh"
            disabled={!ready || busyAction !== null}
            onClick={() => void fetchMission()}
          >
            刷新
          </button>
        </div>
      </header>

      {ledger.pausedReason ? (
        <div
          className={`${styles.alertStrip} ${hasFailedStages ? styles.alertStripErr : ''}`}
          data-testid="mission-paused-reason"
        >
          <div className={styles.alertStripText}>
            <MissionStatusIcon status={hasFailedStages ? 'failed' : 'paused'} size={15} />
            <span>{ledger.pausedReason}</span>
          </div>
          <span className={styles.alertStripHint}>点击任意节点查看详情与局部操作</span>
        </div>
      ) : null}
      {error ? (
        <div className={`${styles.alertStrip} ${styles.alertStripErr}`}>{error}</div>
      ) : null}

      <div className={styles.workspace}>
        <MissionDagGraph
          stages={stages}
          selectedStageId={selectedStageId}
          onSelectStage={id => setSelectedStageId(id)}
          onClearSelection={() => {
            if (selectedStageId !== null) setSelectedStageId(null)
          }}
        />
        {selectedStage !== null ? (
          <MissionStageDrawer
            stage={selectedStage}
            allStages={stages}
            isTerminalMission={isTerminal}
            ready={ready}
            busyAction={busyAction}
            {...(activeChatIds !== undefined ? { activeChatIds } : {})}
            allowArchivedStageOpen={allowArchivedStageOpen}
            onClose={() => setSelectedStageId(null)}
            onSelectStage={id => setSelectedStageId(id)}
            {...(onOpenStageTask !== undefined ? { onOpenStageTask } : {})}
            onSkipStage={stageId =>
              void runControl('skip_stage', {
                stageId,
                reason: '用户在 Mission 面板跳过阶段',
              })
            }
            onRetryStage={stageId =>
              void runControl('resume', {
                stageId,
                retryFailedStages: true,
              })
            }
            {...(onNotice !== undefined ? { onNotice } : {})}
          />
        ) : null}
      </div>

      <div className={styles.footerBar}>
        <button
          type="button"
          className={styles.footerToggle}
          data-testid="mission-details-toggle"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen(v => !v)}
        >
          <span className={styles.footerSummary}>
            <span>{detailsOpen ? '▾' : '▸'} 编排详情</span>
            <span>
              子任务预算 {ledger.budget.childTasksCreated}/{ledger.budget.maxChildTasks}
            </span>
            <span>关联任务 {linkedStageTasks.length}</span>
            <span>触发器 {triggers.length}</span>
          </span>
          <span>{detailsOpen ? '收起' : '展开'}</span>
        </button>

        {detailsOpen ? (
          <div className={styles.footerBody} data-testid="mission-details-panel">
            <p className={styles.goalText}>{ledger.goal}</p>
            <div className={styles.metaRow}>
              <span>自动推进：{ledger.budget.autoAdvanceEnabled ? '开启' : '关闭'}</span>
              {ledger.ownerBotId ? <span>归属 Bot：{ledger.ownerBotId}</span> : null}
            </div>

            <div className={styles.subSection}>
              <h4 className={styles.subSectionTitle}>关联执行任务（{linkedStageTasks.length}）</h4>
              {linkedStageTasks.length === 0 ? (
                <div className={styles.emptyInline}>暂无已派发的阶段执行任务。</div>
              ) : (
                <div className={styles.list} data-testid="mission-linked-tasks">
                  {linkedStageTasks.map(stage => {
                    const isArchived =
                      activeChatIds !== undefined &&
                      stage.chatId !== undefined &&
                      !activeChatIds.has(stage.chatId)
                    return (
                      <div key={`${stage.id}:${stage.chatId}`} className={styles.listRow}>
                        <div className={styles.listMain}>
                          <code className={styles.stageCode}>{stage.id}</code>
                          <span>{stage.title}</span>
                          {stage.artifacts?.branch ? (
                            <code className={styles.stageCode}>{stage.artifacts.branch}</code>
                          ) : null}
                          <span className={stageStatusPillClass(stage.status)}>
                            {missionStageStatusLabel(stage.status)}
                          </span>
                          {isArchived ? <span className={styles.pill}>已归档</span> : null}
                        </div>
                        {isArchived && !allowArchivedStageOpen ? (
                          <button
                            type="button"
                            className={styles.linkBtn}
                            onClick={() => setSelectedStageId(stage.id)}
                          >
                            查看阶段详情
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={styles.linkBtn}
                            onClick={() =>
                              onOpenStageTask?.({
                                chatId: stage.chatId!,
                                projectPath: stage.projectPath,
                                ...(stage.deviceId !== undefined
                                  ? { deviceId: stage.deviceId }
                                  : {}),
                              })
                            }
                          >
                            打开任务 {stage.chatId} ↗
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className={styles.subSection}>
              <h4 className={styles.subSectionTitle}>关联触发器（{triggers.length}）</h4>
              {triggers.length === 0 ? (
                <div className={styles.emptyInline}>
                  暂无额外挂载的 TaskTrigger（由 MissionRunner 自动确定性推进）。
                </div>
              ) : (
                <div className={styles.list} data-testid="mission-linked-triggers">
                  {triggers.map(trigger => (
                    <TaskTriggerCard
                      key={trigger.id}
                      trigger={trigger}
                      variant="inline"
                      taskTitles={stageTaskTitles}
                      onOpenTask={handleOpenTriggerTask}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
