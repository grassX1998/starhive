import {
  isMissionStageSatisfied,
  type MissionControlAction,
  type MissionGetResponse,
  type MissionPhase,
  type MissionProgress,
  type MissionStage,
  type MissionStageStatus,
  type TaskTriggerRecord,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { basename } from '../../copy'
import styles from './MissionBoard.module.css'

export interface MissionBoardProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceId: string
  chatId: string
  /** 可选：测试或预加载数据注入。 */
  initialData?: MissionGetResponse | null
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

/** 按依赖关系对阶段做拓扑分层（Level 0 = 入口阶段，Level k = max(上游层级) + 1）。 */
export function computeMissionStageLevels(stages: readonly MissionStage[]): MissionStage[][] {
  if (stages.length === 0) return []
  const byId = new Map<string, MissionStage>()
  for (const s of stages) byId.set(s.id, s)
  const memo = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (id: string): number => {
    const cached = memo.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    const stage = byId.get(id)
    let depth = 0
    if (stage !== undefined) {
      for (const depId of stage.dependsOn) {
        if (byId.has(depId)) {
          depth = Math.max(depth, depthOf(depId) + 1)
        }
      }
    }
    visiting.delete(id)
    memo.set(id, depth)
    return depth
  }
  const layers = new Map<number, MissionStage[]>()
  for (const stage of stages) {
    const level = depthOf(stage.id)
    const bucket = layers.get(level) ?? []
    bucket.push(stage)
    layers.set(level, bucket)
  }
  return [...layers.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list)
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

function stageCardClass(status: MissionStageStatus): string {
  switch (status) {
    case 'running':
    case 'pr_open':
      return `${styles.stageCard} ${styles.stageCardRunning}`
    case 'merged':
    case 'completed':
      return `${styles.stageCard} ${styles.stageCardDone}`
    case 'failed':
      return `${styles.stageCard} ${styles.stageCardFailed}`
    case 'paused':
      return `${styles.stageCard} ${styles.stageCardPaused}`
    default:
      return styles.stageCard ?? ''
  }
}

function describeTrigger(t: TaskTriggerRecord): string {
  if (t.when.kind === 'timer') {
    return `定时触发 · 动作 ${t.then.kind}`
  }
  if (t.when.kind === 'task_event') {
    return `监听 ${t.when.target.chatId} (${t.when.on.join('/')}) → ${t.then.kind}`
  }
  if (t.when.kind === 'task_barrier') {
    return `汇聚 ${t.when.targets.length} 个任务 (${t.when.mode}) → ${t.then.kind}`
  }
  return `版本监听 (${t.when.kind}) → ${t.then.kind}`
}

export function MissionBoard({
  connection,
  connectionOpen,
  deviceOnline,
  deviceId,
  chatId,
  initialData,
  onDataChange,
  onOpenStageTask,
  onMissionChanged,
  onNotice,
}: MissionBoardProps): ReactNode {
  const [data, setData] = useState<MissionGetResponse | null>(initialData ?? null)
  const [loading, setLoading] = useState(initialData === undefined)
  const [error, setError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)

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
      setData(prev => {
        const next: MissionGetResponse = prev
          ? { ...prev, ledger: res.ledger, progress: res.progress }
          : { chatId, ledger: res.ledger, progress: res.progress }
        onDataChange?.(next)
        return next
      })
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
  const layers = useMemo(() => computeMissionStageLevels(stages), [stages])
  const linkedStageTasks = useMemo(
    () => stages.filter(s => s.chatId !== undefined),
    [stages],
  )
  const triggers = data?.triggers ?? []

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
  const doneStages = progress.doneStages ?? 0
  const progressPct = totalStages > 0 ? Math.min(100, Math.round((doneStages / totalStages) * 100)) : 0
  const hasFailedStages = (progress.failedStages ?? 0) > 0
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
          : styles.progressFill ?? ''

  return (
    <div className={styles.board} data-testid="mission-board">
      <div className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.titleBlock}>
            <div className={styles.titleRow}>
              <h3 className={styles.title}>{data.title ?? ledger.goal.slice(0, 80)}</h3>
              <span className={phasePillClass(ledger.phase)} data-testid="mission-phase-badge">
                {missionPhaseLabel(ledger.phase)}
              </span>
              {progress.totalStages !== undefined ? (
                <span className={styles.pill} data-testid="mission-stage-progress">
                  阶段 {progress.doneStages ?? 0}/{progress.totalStages}
                </span>
              ) : null}
            </div>
            <p className={styles.goal}>{ledger.goal}</p>
          </div>
          <div className={styles.actions}>
            {isPlanning ? (
              <button
                type="button"
                className="btn sm primary"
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
                className="btn sm primary"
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
        </div>

        {totalStages > 0 ? (
          <div className={styles.progressRow} data-testid="mission-progress-bar">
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
            <span className={styles.progressText}>
              {doneStages}/{totalStages}（{progressPct}%）
            </span>
          </div>
        ) : null}

        <div className={styles.metaRow}>
          <span>
            子任务预算：{ledger.budget.childTasksCreated}/{ledger.budget.maxChildTasks}
          </span>
          <span>自动推进：{ledger.budget.autoAdvanceEnabled ? '开启' : '关闭'}</span>
          {ledger.ownerBotId ? <span>归属 Bot：{ledger.ownerBotId}</span> : null}
        </div>

        {ledger.pausedReason ? (
          <div className={styles.pausedBanner} data-testid="mission-paused-reason">
            暂停原因：{ledger.pausedReason}
          </div>
        ) : null}
        {error ? <div className={styles.stageErr}>{error}</div> : null}
      </div>

      <section className={styles.section} aria-label="阶段 DAG 拓扑">
        <h4 className={styles.sectionTitle}>
          <span>阶段拓扑 DAG（共 {stages.length} 个阶段）</span>
        </h4>
        {layers.length === 0 ? (
          <div className={styles.empty}>当前 Mission 尚未定义多阶段 DAG。</div>
        ) : (
          <div className={styles.dagLayers} data-testid="mission-dag-layers">
            {layers.map((layerStages, levelIdx) => (
              <div key={levelIdx} className={styles.dagLayer} data-testid={`mission-dag-layer-${levelIdx}`}>
                <div className={styles.dagLayerHead}>
                  <span>第 {levelIdx + 1} 层</span>
                  {layerStages.length > 1 ? <span>· 并行 {layerStages.length} 阶段</span> : null}
                </div>
                <div className={styles.dagGrid}>
                  {layerStages.map(stage => {
                    const canSkip =
                      !isTerminal &&
                      !isMissionStageSatisfied(stage) &&
                      (stage.status === 'failed' ||
                        stage.status === 'paused' ||
                        stage.status === 'pending')
                    return (
                      <div
                        key={stage.id}
                        className={stageCardClass(stage.status)}
                        data-testid={`mission-stage-${stage.id}`}
                      >
                        <div className={styles.stageHead}>
                          <span className={styles.stageTitle} title={stage.title}>
                            {stage.title}
                          </span>
                          <span className={stageStatusPillClass(stage.status)}>
                            {missionStageStatusLabel(stage.status)}
                          </span>
                        </div>
                        <div className={styles.stageMeta}>
                          <code className={styles.stageCode}>{stage.id}</code>
                          <span>{basename(stage.projectPath)}</span>
                          <span>{stage.advanceOn === 'pr_merged' ? 'PR 合并推进' : '完成推进'}</span>
                          {stage.dependsOn.length > 0 ? (
                            <span>依赖：{stage.dependsOn.join(', ')}</span>
                          ) : null}
                        </div>
                        {stage.summary ? <div className={styles.stageSummary}>{stage.summary}</div> : null}
                        {stage.errorReason ? (
                          <div className={styles.stageErr}>
                            {stage.errorReason}
                            {stage.failureCount > 0 ? `（失败 ${stage.failureCount} 次）` : ''}
                          </div>
                        ) : null}
                        <div className={styles.stageFooter}>
                          <div className={styles.stageMeta}>
                            {stage.chatId ? (
                              <button
                                type="button"
                                className={styles.linkBtn}
                                data-testid={`mission-stage-open-task-${stage.id}`}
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
                                任务 {stage.chatId} ↗
                              </button>
                            ) : (
                              <span>尚未派发任务</span>
                            )}
                            {stage.artifacts?.branch ? (
                              <code className={styles.stageCode}>{stage.artifacts.branch}</code>
                            ) : null}
                            {stage.artifacts?.prNumber !== undefined ? (
                              stage.artifacts.prUrl ? (
                                <a
                                  className={styles.linkBtn}
                                  href={stage.artifacts.prUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  PR #{stage.artifacts.prNumber}
                                  {stage.artifacts.prState ? ` · ${stage.artifacts.prState}` : ''}
                                </a>
                              ) : (
                                <span className={styles.pill}>
                                  PR #{stage.artifacts.prNumber}
                                  {stage.artifacts.prState ? ` · ${stage.artifacts.prState}` : ''}
                                </span>
                              )
                            ) : null}
                          </div>
                          {canSkip ? (
                            <button
                              type="button"
                              className="btn sm"
                              data-testid={`mission-stage-skip-${stage.id}`}
                              disabled={!ready || busyAction !== null}
                              onClick={() =>
                                void runControl('skip_stage', {
                                  stageId: stage.id,
                                  reason: '用户在 Mission 面板跳过阶段',
                                })
                              }
                            >
                              {busyAction === `skip_stage:${stage.id}` ? '跳过中…' : '跳过阶段'}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className={styles.section} aria-label="关联 Task 与 Trigger">
        <h4 className={styles.sectionTitle}>
          <span>关联执行任务（{linkedStageTasks.length}）</span>
        </h4>
        {linkedStageTasks.length === 0 ? (
          <div className={styles.empty}>暂无已派发的阶段执行任务。</div>
        ) : (
          <div className={styles.list} data-testid="mission-linked-tasks">
            {linkedStageTasks.map(stage => (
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
                </div>
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() =>
                    onOpenStageTask?.({
                      chatId: stage.chatId!,
                      projectPath: stage.projectPath,
                      ...(stage.deviceId !== undefined ? { deviceId: stage.deviceId } : {}),
                    })
                  }
                >
                  打开任务 {stage.chatId} ↗
                </button>
              </div>
            ))}
          </div>
        )}

        <h4 className={styles.sectionTitle}>
          <span>关联触发器（{triggers.length}）</span>
        </h4>
        {triggers.length === 0 ? (
          <div className={styles.empty}>暂无额外挂载的 TaskTrigger（由 MissionRunner 自动确定性推进）。</div>
        ) : (
          <div className={styles.list} data-testid="mission-linked-triggers">
            {triggers.map(trigger => (
              <div key={trigger.id} className={styles.listRow}>
                <div className={styles.listMain}>
                  <strong>{trigger.name}</strong>
                  <span className={styles.pill}>{trigger.status}</span>
                  <span>{describeTrigger(trigger)}</span>
                </div>
                <span className={styles.pill}>
                  {trigger.firedAt ? '已触发' : trigger.status}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
