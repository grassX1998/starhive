import type {
  ChatSummary,
  HostAgentTaskDigest,
  MissionControlAction,
  MissionGetResponse,
  MissionProgress,
} from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { formatMissionBadge, MissionBoard } from '../chat/MissionBoard'
import { formatStageWorkspaceLocation } from '../chat/missionBoardHelpers'
import { HostMissionStatusSidebar, type MissionStageTarget } from './HostMissionStatusSidebar'
import previewStyles from './HostTaskPreview.module.css'
import styles from './HostWorkspace.module.css'

export type { MissionStageTarget }

export interface HostCanvasTaskActionContext {
  /** 仅主 Turn 运行态（`turnState === 'running'`），用于决定「停止主 Turn」与「插话发送」。 */
  isRunning: boolean
  isTurnRunning: boolean
  hasRunningBgTasks: boolean
  runningBgCount: number
  disabled: boolean
}

export interface HostCanvasMissionPreviewProps {
  deviceId: string
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  task: HostAgentTaskDigest
  liveSummary?: ChatSummary
  disabled: boolean
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onPreviewStageTask?: (target: MissionStageTarget) => void
  /** 可选：在当前弹窗/画布内原地查看来源 Plan Task（不关闭弹窗跳离 Bot）。 */
  onPreviewOwnerPlan?: (target: { chatId: string; projectPath?: string; deviceId?: string }) => void
  /** 可选：Mission 账本加载完成后上报 ownerPlanChatId，供外层弹窗展示原地切换 Tab。 */
  onMissionOwnerPlanResolved?: (ownerPlanChatId: string | undefined) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onMissionChanged?: () => void
  onToast?: (message: string) => void
  extraHeaderActions?: (ctx: HostCanvasTaskActionContext) => ReactNode
}

/** 判断当前任务是否为 L2 编排型 Mission（不运行主对话 LLM，由 MissionRunner 确定性编排阶段子任务）。 */
export function isMissionTask(
  task: Pick<HostAgentTaskDigest, 'taskKind' | 'missionProgress'> | undefined,
  liveSummary?: Pick<ChatSummary, 'taskKind' | 'missionProgress'>,
): boolean {
  return (
    task?.taskKind === 'orchestrator' ||
    task?.missionProgress !== undefined ||
    liveSummary?.taskKind === 'orchestrator' ||
    liveSummary?.missionProgress !== undefined
  )
}

function pillClassForMissionTone(tone: ReturnType<typeof formatMissionBadge>['tone']): string {
  switch (tone) {
    case 'run':
      return `${styles.pill} ${styles.pillRun}`
    case 'ok':
      return `${styles.pill} ${styles.pillOk}`
    case 'warn':
      return `${styles.pill} ${styles.pillWarn}`
    case 'err':
      return `${styles.pill} ${styles.pillErr}`
    default:
      return styles.pill ?? ''
  }
}

function supportsMissionRpc(connection: UiConnection | null): connection is UiConnection {
  return (
    connection !== null &&
    connection.scm !== undefined &&
    typeof connection.scm.missionGet === 'function' &&
    typeof connection.scm.missionControl === 'function'
  )
}

function buildFallbackProgress(
  task: HostAgentTaskDigest,
  liveSummary?: ChatSummary,
): MissionProgress | undefined {
  return liveSummary?.missionProgress ?? task.missionProgress
}

/**
 * Mission 任务预览视图（复用于 BotSubtaskModal 弹窗与 HostCanvasView 右侧画布）：
 * - 收敛为单行顶栏 + 底部 2px 极细进度线，消除双顶栏与重复控制按钮；
 * - 主区域直接渲染嵌入式 MissionBoard（纵向依赖推进图 + 右侧按需节点详情抽屉），移除冗余底栏；
 * - 右侧编排概览栏默认收起，将空间让渡给节点详情抽屉。
 */
export function HostCanvasMissionPreview(props: HostCanvasMissionPreviewProps): ReactNode {
  const { task, liveSummary, disabled, connection, connectionOpen } = props
  const [overviewOpen, setOverviewOpen] = useState(false)

  const effectiveDeviceId = task.deviceId ?? props.deviceId
  const effectiveOnline = task.isRemote === true ? task.turnState !== 'offline' : props.deviceOnline
  const canRpc = supportsMissionRpc(connection)
  const rpcReady = canRpc && connectionOpen && effectiveOnline

  const [missionData, setMissionData] = useState<MissionGetResponse | null>(null)
  const [loading, setLoading] = useState<boolean>(canRpc)
  const [error, setError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<MissionControlAction | null>(null)

  const fetchMission = useCallback(async (): Promise<void> => {
    if (!rpcReady) {
      setLoading(false)
      return
    }
    setLoading(prev => (missionData === null ? true : prev))
    try {
      const res = await connection.scm.missionGet(effectiveDeviceId, task.chatId)
      setMissionData(res)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [connection, effectiveDeviceId, missionData, rpcReady, task.chatId])

  useEffect(() => {
    if (!rpcReady) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void connection.scm
      .missionGet(effectiveDeviceId, task.chatId)
      .then(res => {
        if (cancelled) return
        setMissionData(res)
        props.onMissionOwnerPlanResolved?.(res.ledger.ownerPlanChatId)
        setError(null)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [connection, effectiveDeviceId, rpcReady, task.chatId])

  const runControl = useCallback(
    async (
      action: MissionControlAction,
      extra?: { retryFailedStages?: boolean; reason?: string },
    ): Promise<void> => {
      if (!rpcReady || disabled || busyAction !== null) return
      setBusyAction(action)
      try {
        const res = await connection.scm.missionControl(effectiveDeviceId, {
          chatId: task.chatId,
          action,
          ...(extra?.retryFailedStages !== undefined
            ? { retryFailedStages: extra.retryFailedStages }
            : {}),
          ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
        })
        setMissionData(prev =>
          prev
            ? { ...prev, ledger: res.ledger, progress: res.progress }
            : { chatId: task.chatId, ledger: res.ledger, progress: res.progress },
        )
        setError(null)
        props.onMissionChanged?.()
        const toastMap: Record<MissionControlAction, string> = {
          start: '已启动 Mission',
          pause: '已暂停 Mission',
          resume: '已恢复并继续推进 Mission',
          cancel: '已取消 Mission',
          skip_stage: '已跳过阶段',
          rerun_verify: '已触发重跑终态验收',
        }
        props.onToast?.(toastMap[action])
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setError(msg)
        props.onToast?.(`操作失败：${msg}`)
      } finally {
        setBusyAction(null)
      }
    },
    [busyAction, connection, disabled, effectiveDeviceId, props, rpcReady, task.chatId],
  )

  const handleOpenStageTask = useCallback(
    (target: MissionStageTarget): void => {
      if (props.onPreviewStageTask !== undefined) {
        props.onPreviewStageTask(target)
        return
      }
      if (target.deviceId !== undefined) {
        props.onEnterTask(target.chatId, target.projectPath, target.deviceId)
      } else {
        props.onEnterTask(target.chatId, target.projectPath, effectiveDeviceId)
      }
    },
    [effectiveDeviceId, props],
  )

  const effectiveProgress = missionData?.progress ?? buildFallbackProgress(task, liveSummary)
  const badge =
    effectiveProgress !== undefined
      ? formatMissionBadge(effectiveProgress)
      : { label: 'Mission', tone: 'neutral' as const }
  const ledger = missionData?.ledger
  const stages = ledger?.stages ?? []
  const phase = ledger?.phase ?? effectiveProgress?.phase
  const isTerminal = phase === 'completed' || phase === 'cancelled'
  const isPaused = phase === 'paused'
  const isPlanning = phase === 'planning'
  const isActive = phase !== undefined && !isTerminal && !isPaused && !isPlanning
  const totalStages = effectiveProgress?.totalStages ?? stages.length
  const doneStages = effectiveProgress?.doneStages ?? 0
  const hasFailedStages = (effectiveProgress?.failedStages ?? 0) > 0
  const hasPausedStages = (effectiveProgress?.pausedStages ?? 0) > 0
  const progressPct =
    totalStages > 0 ? Math.min(100, Math.round((doneStages / totalStages) * 100)) : 0
  const progressFillClass =
    phase === 'completed'
      ? `${previewStyles.missionProgressFill} ${previewStyles.missionProgressFillOk}`
      : hasFailedStages
        ? `${previewStyles.missionProgressFill} ${previewStyles.missionProgressFillErr}`
        : isPaused || hasPausedStages
          ? `${previewStyles.missionProgressFill} ${previewStyles.missionProgressFillWarn}`
          : previewStyles.missionProgressFill ?? ''

  return (
    <div
      className={previewStyles.previewRoot}
      data-testid={`host-canvas-task-${task.chatId}`}
      data-mission-preview="true"
    >
      <header className={`${previewStyles.previewHeader} ${previewStyles.missionPreviewHeader}`}>
        <div className={previewStyles.headerMain}>
          <div className={previewStyles.headerTitleRow}>
            <h2 className={previewStyles.headerTitle} title={task.title}>
              {task.title}
            </h2>
            <span
              className={pillClassForMissionTone(badge.tone)}
              data-testid={`host-canvas-mission-badge-${task.chatId}`}
            >
              {badge.label}
            </span>
            {totalStages > 0 ? (
              <span className={previewStyles.missionStageStat} data-testid="mission-stage-progress">
                {doneStages}/{totalStages} 阶段
              </span>
            ) : null}
            {task.isRemote === true || task.deviceHostname !== undefined ? (
              <span
                data-testid={`host-canvas-task-remote-${task.chatId}`}
                className={`${styles.remoteDevicePill} ${task.turnState === 'offline' ? styles.remoteDevicePillOffline : ''}`}
              >
                <span
                  className={`${styles.remoteDot} ${task.turnState === 'offline' ? styles.remoteDotOffline : ''}`}
                  aria-hidden="true"
                />
                <span>[{task.deviceHostname ?? task.deviceId}]</span>
              </span>
            ) : null}
          </div>
          <p
            className={previewStyles.missionGoalLine}
            title={ledger?.goal ?? formatStageWorkspaceLocation({ projectPath: task.projectPath })}
          >
            {ledger?.goal ?? formatStageWorkspaceLocation({ projectPath: task.projectPath })}
          </p>
        </div>

        <div className={previewStyles.headerActions}>
          {ledger?.ownerPlanChatId !== undefined ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs}`}
              data-testid="host-mission-open-owner-plan-btn"
              title="查看该 Mission 的来源 Plan Task"
              onClick={() => {
                if (props.onPreviewOwnerPlan !== undefined) {
                  props.onPreviewOwnerPlan({
                    chatId: ledger.ownerPlanChatId!,
                    projectPath: missionData?.projectPath ?? task.projectPath,
                    deviceId: effectiveDeviceId,
                  })
                  return
                }
                props.onEnterTask(
                  ledger.ownerPlanChatId!,
                  missionData?.projectPath ?? task.projectPath,
                  effectiveDeviceId,
                )
              }}
            >
              查看来源 Plan
            </button>
          ) : null}
          {rpcReady && isPlanning ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
              data-testid="mission-btn-start"
              disabled={disabled || busyAction !== null}
              onClick={() => void runControl('start')}
            >
              {busyAction === 'start' ? '启动中…' : '启动 Mission'}
            </button>
          ) : null}
          {rpcReady && isActive ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs}`}
              data-testid="mission-btn-pause"
              disabled={disabled || busyAction !== null}
              onClick={() => void runControl('pause', { reason: '用户手动暂停 Mission' })}
            >
              {busyAction === 'pause' ? '暂停中…' : '暂停'}
            </button>
          ) : null}
          {rpcReady && isPaused ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
              data-testid="mission-btn-resume"
              disabled={disabled || busyAction !== null}
              onClick={() => void runControl('resume', { retryFailedStages: true })}
            >
              {busyAction === 'resume'
                ? '续跑中…'
                : hasFailedStages
                  ? '从失败阶段续跑'
                  : '恢复续跑'}
            </button>
          ) : null}
          {rpcReady && phase !== undefined && !isTerminal ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
              data-testid="mission-btn-cancel"
              disabled={disabled || busyAction !== null}
              onClick={() => void runControl('cancel', { reason: '用户取消 Mission' })}
            >
              {busyAction === 'cancel' ? '取消中…' : '取消'}
            </button>
          ) : null}
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${overviewOpen ? '' : styles.btnGhost}`}
            aria-pressed={overviewOpen}
            data-testid="host-task-toggle-status-rail"
            onClick={() => setOverviewOpen(v => !v)}
          >
            {overviewOpen ? '收起概览' : '概览'}
          </button>
          {isTerminal && props.onArchiveTask !== undefined ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnOk}`}
              data-testid={
                phase === 'completed' ? 'host-mission-btn-accept-archive' : 'host-mission-btn-archive'
              }
              disabled={disabled}
              onClick={() =>
                task.deviceId !== undefined
                  ? props.onArchiveTask?.(task.chatId, task.projectPath, task.deviceId)
                  : props.onArchiveTask?.(task.chatId, task.projectPath)
              }
            >
              {phase === 'completed' ? '验收并归档' : '归档'}
            </button>
          ) : null}
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
            data-testid="host-mission-enter-page-btn"
            onClick={() =>
              task.deviceId !== undefined
                ? props.onEnterTask(task.chatId, task.projectPath, task.deviceId)
                : props.onEnterTask(task.chatId, task.projectPath)
            }
          >
            进入主会话 ↗
          </button>
          {props.extraHeaderActions?.({
            isRunning: isActive,
            isTurnRunning: isActive,
            hasRunningBgTasks: false,
            runningBgCount: 0,
            disabled,
          })}
        </div>

        {totalStages > 0 ? (
          <div
            className={previewStyles.missionProgressHairline}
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

      <div className={previewStyles.splitBody}>
        <div className={previewStyles.streamPane} data-testid="host-mission-topology-pane">
          {missionData !== null ? (
            <MissionBoard
              key={`preview-mission:${task.chatId}`}
              embedded
              allowArchivedStageOpen={props.onPreviewStageTask !== undefined}
              connection={connection}
              connectionOpen={connectionOpen}
              deviceOnline={effectiveOnline}
              deviceId={effectiveDeviceId}
              chatId={task.chatId}
              initialData={missionData}
              onDataChange={next => setMissionData(next)}
              onOpenStageTask={handleOpenStageTask}
              {...(props.onArchiveTask !== undefined
                ? {
                    onArchiveMission: () =>
                      task.deviceId !== undefined
                        ? props.onArchiveTask?.(task.chatId, task.projectPath, task.deviceId)
                        : props.onArchiveTask?.(task.chatId, task.projectPath),
                  }
                : {})}
              {...(props.onMissionChanged !== undefined
                ? { onMissionChanged: props.onMissionChanged }
                : {})}
              {...(props.onToast !== undefined ? { onNotice: props.onToast } : {})}
            />
          ) : loading ? (
            <div className={styles.docShell} data-testid="mission-board">
              <div className={styles.emptyCard}>正在加载 Mission 阶段拓扑与账本…</div>
            </div>
          ) : !effectiveOnline ? (
            <div className={styles.docShell} data-testid="mission-board">
              <div className={styles.emptyCard}>
                设备当前离线，恢复连接后将自动同步 Mission 阶段拓扑。
              </div>
            </div>
          ) : !canRpc ? (
            <div className={styles.docShell} data-testid="mission-board">
              <div className={styles.emptyCard}>
                当前连接未开启 Mission 详情查询，可点击右上角「进入主会话 ↗」查看完整拓扑。
              </div>
            </div>
          ) : (
            <div className={styles.docShell} data-testid="mission-board">
              <div className={styles.emptyCard}>
                {error ?? '无法读取 Mission 账本'}
                <div style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnXs}`}
                    onClick={() => void fetchMission()}
                  >
                    重试加载
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {overviewOpen ? (
          <aside className={previewStyles.statusRail} aria-label="Mission 编排概览">
            <HostMissionStatusSidebar
              task={task}
              missionData={missionData}
              effectiveProgress={effectiveProgress}
              disabled={disabled}
              {...(props.onArchiveTask !== undefined
                ? {
                    onAcceptArchive: () =>
                      task.deviceId !== undefined
                        ? props.onArchiveTask?.(task.chatId, task.projectPath, task.deviceId)
                        : props.onArchiveTask?.(task.chatId, task.projectPath),
                  }
                : {})}
            />
          </aside>
        ) : null}
      </div>
    </div>
  )
}
