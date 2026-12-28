import type {
  MissionControlAction,
  MissionGetResponse,
  MissionStage,
  MissionStageWorkspaceTarget,
} from '@starhive/protocol'
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode,
} from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { buildTriggerTaskTitleMap } from '../hostAgent/taskTriggerFormat'
import styles from './MissionBoard.module.css'
import { useMissionLiveRefresh } from './useMissionLiveRefresh'
import {
  collectActiveChatIds, computeMissionStageLevels, extractStageObjective,
  formatMissionBadge, formatStageDuration, isCrossWorkspaceMission,
  measureVerticalDagEdges, missionPhaseLabel, missionPhaseTone,
  missionStageStatusLabel, pickFocusStageId, resolveStageWorkspaceTarget,
  type ComputedDagEdge, type DagEdgeTone, type SemanticTone,
} from './missionBoardHelpers'
import { MissionCompletionBanner } from './MissionCompletionBanner'
import { MissionStageDrawer } from './MissionStageDrawer'
import { MissionStageNode } from './MissionStageNode'

export {
  collectActiveChatIds, computeMissionStageLevels, extractStageObjective,
  formatMissionBadge, formatStageDuration, missionPhaseLabel, missionStageStatusLabel,
}

export interface MissionBoardProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceId: string
  chatId: string
  /** 嵌入外层预览容器时隐藏重复顶栏（由外层统一展示标题与操作按钮）。 */
  embedded?: boolean
  /** 隐藏右侧阶段详情抽屉（用于右侧 Inspector 紧凑同屏对照模式）。 */
  hideDrawer?: boolean
  /** 当前仍活跃（未归档）的会话 ID 集合；传入后对已归档子任务隐藏直达按钮避免落入草稿页。 */
  activeChatIds?: ReadonlySet<string>
  /** 允许在预览容器内下钻已归档子任务。 */
  allowArchivedStageOpen?: boolean
  /** 可选：测试或预加载数据注入。 */
  initialData?: MissionGetResponse | null
  /** 可选：当 Mission 数据拉取或控制操作更新时通知外部（如同步预览状态栏）。 */
  onDataChange?: (data: MissionGetResponse) => void
  onOpenStageTask?: (target: {
    chatId: string
    projectPath: string
    deviceId?: string
    workspaceTarget?: MissionStageWorkspaceTarget
  }) => void
  /** 当 Mission 由 Plan Task 托管时，一键跳回来源 Plan Task。 */
  onOpenOwnerPlan?: (target: { chatId: string; projectPath?: string }) => void
  /** 一键验收/归档当前 Mission 主控任务。 */
  onArchiveMission?: () => void
  onMissionChanged?: () => void
  onNotice?: (message: string) => void
}

const OVERLAY_DRAWER_WIDTH_THRESHOLD = 920

const BADGE_TONE_CLASS: Partial<Record<SemanticTone, string>> = {
  run: `${styles.badge} ${styles.badgeRun}`,
  ok: `${styles.badge} ${styles.badgeOk}`,
  warn: `${styles.badge} ${styles.badgeWarn}`,
  err: `${styles.badge} ${styles.badgeErr}`,
}
const badgeToneClass = (tone: SemanticTone): string => BADGE_TONE_CLASS[tone] ?? styles.badge ?? ''

const EDGE_TONE_CLASS: Record<DagEdgeTone, string | undefined> = {
  ok: styles.edgeOk, run: styles.edgeRun, warn: styles.edgeWarn, err: styles.edgeErr, idle: styles.edgeIdle,
}
const edgeToneClass = (tone: DagEdgeTone): string => EDGE_TONE_CLASS[tone] ?? styles.edgeIdle ?? ''

export function MissionBoard({
  connection, connectionOpen, deviceOnline, deviceId, chatId,
  embedded = false, hideDrawer = false, activeChatIds, allowArchivedStageOpen = false,
  initialData, onDataChange, onOpenStageTask, onOpenOwnerPlan, onArchiveMission, onMissionChanged, onNotice,
}: MissionBoardProps): ReactNode {
  const [data, setData] = useState<MissionGetResponse | null>(initialData ?? null)
  const [loading, setLoading] = useState(initialData === undefined)
  const [error, setError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [selectedStageId, setSelectedStageId] = useState<string | null>(() => pickFocusStageId(initialData?.ledger.stages ?? []))
  const [drawerOpen, setDrawerOpen] = useState<boolean>(() => (initialData?.ledger.stages?.length ?? 0) > 0)
  const [overlayDrawer, setOverlayDrawer] = useState<boolean>(false)
  const [svgSize, setSvgSize] = useState<{ width: number; height: number }>({ width: 1, height: 1 })
  const [edges, setEdges] = useState<ComputedDagEdge[]>([])

  const boardRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const initializedSelectionRef = useRef<boolean>(
    (initialData?.ledger.stages?.length ?? 0) > 0,
  )

  const hasDataRef = useRef(data !== null)
  hasDataRef.current = data !== null
  const onDataChangeRef = useRef(onDataChange)
  onDataChangeRef.current = onDataChange
  const fetchGenRef = useRef(0)

  const ready = connection !== null && connectionOpen && deviceOnline

  const fetchMission = useCallback(async (): Promise<void> => {
    if (!ready) return
    const gen = ++fetchGenRef.current
    if (!hasDataRef.current) setLoading(true)
    try {
      const res = await connection.scm.missionGet(deviceId, chatId)
      if (fetchGenRef.current !== gen) return
      setData(res)
      onDataChangeRef.current?.(res)
      setError(null)
    } catch (err) {
      if (fetchGenRef.current !== gen) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (fetchGenRef.current === gen) setLoading(false)
    }
  }, [ready, connection, deviceId, chatId])

  useEffect(() => {
    if (initialData !== undefined) {
      setData(initialData)
      setLoading(false)
      return
    }
    if (!ready) return
    void fetchMission()
  }, [initialData, ready, fetchMission])

  const stages = data?.ledger.stages ?? []
  const stageChatIds = useMemo(() => stages.map(s => s.chatId), [stages])
  useMissionLiveRefresh({
    connection,
    ready,
    deviceId,
    chatId,
    stageChatIds,
    onRefresh: fetchMission,
  })
  const layers = useMemo(() => computeMissionStageLevels(stages), [stages])
  const crossWorkspace = useMemo(() => isCrossWorkspaceMission(stages), [stages])
  const stageTaskTitles = useMemo(() => buildTriggerTaskTitleMap(stages), [stages])
  const triggers = data?.triggers ?? []

  const handleOpenTriggerTask = useCallback(
    (targetChatId: string, targetDeviceId?: string): void => {
      const stage = stages.find(s => s.chatId === targetChatId)
      const isArchived = activeChatIds !== undefined && !activeChatIds.has(targetChatId)
      if (isArchived && !allowArchivedStageOpen) {
        if (stage !== undefined) {
          setSelectedStageId(stage.id)
          setDrawerOpen(true)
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
          workspaceTarget: resolveStageWorkspaceTarget(stage),
        })
        return
      }
      onNotice?.('未找到该触发器关联的活跃任务')
    },
    [activeChatIds, allowArchivedStageOpen, onNotice, onOpenStageTask, stages],
  )

  useEffect(() => {
    if (stages.length === 0) {
      setSelectedStageId(null)
      setDrawerOpen(false)
      return
    }
    if (!initializedSelectionRef.current) {
      initializedSelectionRef.current = true
      const focus = pickFocusStageId(stages)
      setSelectedStageId(focus)
      const boardWidth = boardRef.current?.getBoundingClientRect().width ?? 1200
      setDrawerOpen(boardWidth === 0 || boardWidth > OVERLAY_DRAWER_WIDTH_THRESHOLD)
      return
    }
    if (selectedStageId !== null && !stages.some(s => s.id === selectedStageId)) {
      setSelectedStageId(pickFocusStageId(stages))
    }
  }, [stages, selectedStageId])

  const selectedStage: MissionStage | null = useMemo(
    () => stages.find(s => s.id === selectedStageId) ?? null,
    [stages, selectedStageId],
  )

  const selectStage = useCallback((stageId: string, scrollIntoView: boolean): void => {
    setSelectedStageId(stageId)
    setDrawerOpen(true)
    if (scrollIntoView) {
      const canvas = canvasRef.current
      if (canvas !== null) {
        const target = canvas.querySelector<HTMLElement>(`[data-stage-id="${stageId}"]`)
        target?.scrollIntoView?.({ behavior: 'smooth', block: 'center', inline: 'center' })
      }
    }
  }, [])

  const recomputeEdges = useCallback((): void => {
    const canvas = canvasRef.current
    if (canvas === null || stages.length === 0) {
      setEdges([])
      return
    }
    const { width, height, edges: computed } = measureVerticalDagEdges(
      canvas,
      stages,
      drawerOpen ? selectedStageId : null,
    )
    setSvgSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }))
    setEdges(computed)
  }, [stages, drawerOpen, selectedStageId])

  useLayoutEffect(() => {
    const raf = requestAnimationFrame(recomputeEdges)
    const timer = window.setTimeout(recomputeEdges, 220)
    return () => {
      cancelAnimationFrame(raf)
      window.clearTimeout(timer)
    }
  }, [recomputeEdges, layers])

  useEffect(() => {
    const board = boardRef.current
    const canvas = canvasRef.current
    const viewport = viewportRef.current
    const updateOverlay = (): void => {
      const w = board?.getBoundingClientRect().width ?? 0
      if (w > 0) setOverlayDrawer(w <= OVERLAY_DRAWER_WIDTH_THRESHOLD)
    }
    updateOverlay()

    const onResize = (): void => {
      updateOverlay()
      requestAnimationFrame(recomputeEdges)
    }
    window.addEventListener('resize', onResize)

    if (typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', onResize)
    }
    const ro = new ResizeObserver(() => {
      updateOverlay()
      requestAnimationFrame(recomputeEdges)
    })
    if (board) ro.observe(board)
    if (canvas) ro.observe(canvas)
    if (viewport) ro.observe(viewport)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [recomputeEdges])

  const runControl = useCallback(
    async (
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
          rerun_verify: '已触发重跑终态验收',
        }
        onNotice?.(toastMap[action])
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setError(msg)
        onNotice?.(`操作失败：${msg}`)
      } finally {
        setBusyAction(null)
      }
    },
    [busyAction, chatId, connection, deviceId, onDataChange, onMissionChanged, onNotice, ready],
  )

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
  const progressPct =
    totalStages > 0 ? Math.min(100, Math.round((doneStages / totalStages) * 100)) : 0
  const hasFailedStages = (progress.failedStages ?? 0) > 0
  const hasPausedStages = (progress.pausedStages ?? 0) > 0
  const isTerminal = ledger.phase === 'completed' || ledger.phase === 'cancelled'
  const isPaused = ledger.phase === 'paused'
  const isPlanning = ledger.phase === 'planning'
  const isActive = !isTerminal && !isPaused && !isPlanning
  const progressFillClass =
    ledger.phase === 'completed'
      ? `${styles.progressFill} ${styles.progressFillOk}`
      : hasFailedStages
        ? `${styles.progressFill} ${styles.progressFillErr}`
        : isPaused || hasPausedStages
          ? `${styles.progressFill} ${styles.progressFillWarn}`
          : styles.progressFill ?? ''

  const focusBlockerStage = (): void => {
    const target = stages.find(s => s.status === 'paused' || s.status === 'failed')
    if (target) selectStage(target.id, true)
  }

  return (
    <div
      ref={boardRef}
      className={styles.board}
      data-testid="mission-board"
      data-embedded={embedded ? 'true' : 'false'}
      data-overlay-drawer={overlayDrawer ? 'true' : 'false'}
    >
      {!embedded ? (
        <header className={styles.header}>
          <div className={styles.headerRow}>
            <div className={styles.titleCol}>
              <div className={styles.titleLine}>
                <h3 className={styles.title}>{data.title ?? ledger.goal.slice(0, 80)}</h3>
                <span
                  className={badgeToneClass(missionPhaseTone(ledger.phase))}
                  data-testid="mission-phase-badge"
                >
                  {missionPhaseLabel(ledger.phase)}
                </span>
                {crossWorkspace ? (
                  <span
                    className={`${styles.badge} ${styles.badgeCrossWs}`}
                    data-testid="mission-cross-workspace-badge"
                  >
                    跨工作区
                  </span>
                ) : null}
                {totalStages > 0 ? (
                  <span className={styles.statText} data-testid="mission-stage-progress">
                    {doneStages}/{totalStages} 阶段
                  </span>
                ) : null}
              </div>
              <p className={styles.goalLine} title={ledger.goal}>
                {ledger.goal}
              </p>
            </div>
            <div className={styles.actions}>
              {ledger.ownerPlanChatId !== undefined && onOpenOwnerPlan !== undefined ? (
                <button
                  type="button"
                  className={styles.btn}
                  data-testid="mission-open-owner-plan-btn"
                  title="返回并查看该 Mission 的来源 Plan Task"
                  onClick={() =>
                    onOpenOwnerPlan({
                      chatId: ledger.ownerPlanChatId!,
                      ...(data.projectPath !== undefined ? { projectPath: data.projectPath } : {}),
                    })
                  }
                >
                  查看来源 Plan
                </button>
              ) : null}
              {isPlanning ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPri}`}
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
                  className={styles.btn}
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
                  className={`${styles.btn} ${styles.btnRun}`}
                  data-testid="mission-btn-resume"
                  disabled={!ready || busyAction !== null}
                  onClick={() => void runControl('resume', { retryFailedStages: true })}
                >
                  {busyAction === 'resume'
                    ? '续跑中…'
                    : hasFailedStages
                      ? '从失败阶段续跑'
                      : '恢复续跑'}
                </button>
              ) : null}
              {!isTerminal ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnDangerGhost}`}
                  data-testid="mission-btn-cancel"
                  disabled={!ready || busyAction !== null}
                  onClick={() => void runControl('cancel', { reason: '用户取消 Mission' })}
                >
                  {busyAction === 'cancel' ? '取消中…' : '取消'}
                </button>
              ) : null}
              {ledger.phase === 'completed' && onArchiveMission !== undefined ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnOk}`}
                  data-testid="mission-header-btn-accept-archive"
                  disabled={!ready || busyAction !== null}
                  onClick={onArchiveMission}
                >
                  验收并归档
                </button>
              ) : null}
              <button
                type="button"
                className={`${styles.btn} ${styles.btnGhost}`}
                data-testid="mission-btn-refresh"
                disabled={!ready || busyAction !== null}
                onClick={() => void fetchMission()}
              >
                刷新
              </button>
            </div>
          </div>

          {ledger.phase === 'completed' ? (
            <MissionCompletionBanner stages={stages} disabled={!ready || busyAction !== null} {...(ledger.verificationPolicy !== undefined ? { verificationPolicy: ledger.verificationPolicy } : {})} {...(ledger.acceptanceCriteria !== undefined ? { acceptanceCriteria: ledger.acceptanceCriteria } : {})} {...(onArchiveMission !== undefined ? { onAcceptArchive: onArchiveMission } : {})} />
          ) : null}
          {ledger.pausedReason ? (
            <div className={styles.pausedStrip} data-testid="mission-paused-reason">
              <span>{ledger.pausedReason}</span>
              <button
                type="button"
                className={styles.pausedFocusBtn}
                onClick={focusBlockerStage}
              >
                查看卡点
              </button>
            </div>
          ) : null}
          {error ? <div className={styles.errorBanner}>{error}</div> : null}

          {totalStages > 0 ? (
            <div
              className={styles.progressHairline}
              data-testid="mission-progress-bar"
              role="progressbar"
              aria-label="Mission 阶段完成进度"
              aria-valuemin={0}
              aria-valuemax={totalStages}
              aria-valuenow={doneStages}
            >
              <div className={progressFillClass} style={{ width: `${progressPct}%` }} />
            </div>
          ) : null}
        </header>
      ) : ledger.phase === 'completed' || ledger.pausedReason || error ? (
        <div className={styles.embeddedNoticeBar}>
          {ledger.phase === 'completed' ? (
            <MissionCompletionBanner stages={stages} disabled={!ready || busyAction !== null} {...(ledger.verificationPolicy !== undefined ? { verificationPolicy: ledger.verificationPolicy } : {})} {...(ledger.acceptanceCriteria !== undefined ? { acceptanceCriteria: ledger.acceptanceCriteria } : {})} {...(onArchiveMission !== undefined ? { onAcceptArchive: onArchiveMission } : {})} />
          ) : null}
          {ledger.pausedReason ? (
            <div className={styles.pausedStrip} data-testid="mission-paused-reason">
              <span>{ledger.pausedReason}</span>
              <button
                type="button"
                className={styles.pausedFocusBtn}
                onClick={focusBlockerStage}
              >
                查看卡点
              </button>
            </div>
          ) : null}
          {error ? <div className={styles.errorBanner}>{error}</div> : null}
        </div>
      ) : null}

      <div className={styles.body}>
        <div
          ref={viewportRef}
          className={styles.dagViewport}
          aria-label="纵向依赖推进图"
          data-testid="mission-dag-viewport"
        >
          {layers.length === 0 ? (
            <div className={styles.empty}>当前 Mission 尚未定义多阶段 DAG。</div>
          ) : (
            <div ref={canvasRef} className={styles.dagCanvas} data-testid="mission-dag-canvas">
              <svg
                className={styles.dagSvgLayer}
                viewBox={`0 0 ${svgSize.width} ${svgSize.height}`}
                aria-hidden="true"
                data-testid="mission-dag-svg"
              >
                {edges.map(edge => (
                  <g key={edge.key}>
                    <path
                      className={`${styles.dagEdgePath} ${edgeToneClass(edge.tone)}${edge.dim ? ` ${styles.edgeDim}` : ''}${edge.related ? ` ${styles.edgeHighlight}` : ''}`}
                      d={edge.d}
                    />
                    {edge.flowing ? (
                      <path
                        className={`${styles.dagEdgeFlow}${edge.dim ? ` ${styles.edgeDim}` : ''}`}
                        d={edge.d}
                      />
                    ) : null}
                    <path
                      className={`${styles.dagEdgeArrow} ${edgeToneClass(edge.tone)}${edge.dim ? ` ${styles.edgeDim}` : ''}`}
                      d={`M ${edge.x2 - 3.5} ${edge.y2 - 4} L ${edge.x2} ${edge.y2 + 1} L ${edge.x2 + 3.5} ${edge.y2 - 4}`}
                    />
                  </g>
                ))}
              </svg>

              <div className={styles.dagLevels} data-testid="mission-dag-layers">
                {layers.map((layerStages, levelIdx) => {
                  const isParallel = layerStages.length > 1
                  const rowStyle = isParallel
                    ? ({ '--cols': layerStages.length } as CSSProperties)
                    : undefined
                  return (
                    <div
                      key={levelIdx}
                      className={`${styles.dagRow} ${isParallel ? styles.dagRowParallel : styles.dagRowSerial}`}
                      style={rowStyle}
                      data-testid={`mission-dag-layer-${levelIdx}`}
                    >
                      {layerStages.map(stage => {
                        const taskArchived =
                          stage.chatId !== undefined &&
                          activeChatIds !== undefined &&
                          !allowArchivedStageOpen &&
                          !activeChatIds.has(stage.chatId)
                        return (
                          <MissionStageNode
                            key={stage.id}
                            stage={stage}
                            selected={drawerOpen && selectedStageId === stage.id}
                            isCrossWorkspace={crossWorkspace}
                            taskArchived={taskArchived}
                            onSelect={id => selectStage(id, false)}
                            {...(onOpenStageTask !== undefined ? { onOpenStageTask } : {})}
                          />
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {!hideDrawer && overlayDrawer && drawerOpen && selectedStage !== null ? (
          <div className={styles.drawerScrim} data-testid="mission-drawer-scrim" aria-hidden="true" onClick={() => setDrawerOpen(false)} />
        ) : null}

        {!hideDrawer ? (
        <MissionStageDrawer
          open={drawerOpen}
          stage={selectedStage}
          allStages={stages}
          isCrossWorkspace={crossWorkspace}
          triggers={triggers}
          stageTaskTitles={stageTaskTitles}
          isTerminal={isTerminal}
          ready={ready}
          busyAction={busyAction}
          taskArchived={
            selectedStage?.chatId !== undefined &&
            activeChatIds !== undefined &&
            !allowArchivedStageOpen &&
            !activeChatIds.has(selectedStage.chatId)
          }
          onClose={() => setDrawerOpen(false)}
          onSelectStage={selectStage}
          onRunControl={runControl}
          onOpenTriggerTask={handleOpenTriggerTask}
          {...(ledger.acceptanceCriteria !== undefined ? { acceptanceCriteria: ledger.acceptanceCriteria } : {})}
          {...(onOpenStageTask !== undefined ? { onOpenStageTask } : {})}
        />
        ) : null}
      </div>
    </div>
  )
}
