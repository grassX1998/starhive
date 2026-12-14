import type {
  ChatSummary,
  HostAgentTaskDigest,
  MissionControlAction,
  MissionGetResponse,
  MissionProgress,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { basename } from '../../copy'
import { formatMissionBadge, MissionBoard, missionPhaseLabel } from '../chat/MissionBoard'
import { ReadOnlyChatFooter } from '../chatSurface'
import { HostMissionStatusSidebar, type MissionStageTarget } from './HostMissionStatusSidebar'
import previewStyles from './HostTaskPreview.module.css'
import styles from './HostWorkspace.module.css'

const COMPACT_CANVAS_WIDTH = 700

export type { MissionStageTarget }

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
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onMissionChanged?: () => void
  onToast?: (message: string) => void
  extraHeaderActions?: (ctx: { isRunning: boolean; disabled: boolean }) => ReactNode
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
 * - 主区域直接渲染 MissionBoard（总体目标、进度条、DAG 阶段拓扑、子任务跳转与控制操作），不落回空白会话；
 * - 右侧状态栏展示 Mission 真实运行态、阶段计数、预算与已派发子任务速览，并提供快捷控制入口。
 */
export function HostCanvasMissionPreview(props: HostCanvasMissionPreviewProps): ReactNode {
  const { task, liveSummary, disabled, connection, connectionOpen } = props
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [compact, setCompact] = useState(false)
  const [narrowTab, setNarrowTab] = useState<'topology' | 'status'>('topology')
  const [statusRailOpen, setStatusRailOpen] = useState(true)
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null)

  useEffect(() => {
    setSelectedStageId(null)
  }, [task.chatId])

  const effectiveDeviceId = task.deviceId ?? props.deviceId
  const effectiveOnline = task.isRemote === true ? task.turnState !== 'offline' : props.deviceOnline
  const canRpc = supportsMissionRpc(connection)
  const rpcReady = canRpc && connectionOpen && effectiveOnline

  const [missionData, setMissionData] = useState<MissionGetResponse | null>(null)
  const [loading, setLoading] = useState<boolean>(canRpc)
  const [error, setError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<MissionControlAction | null>(null)

  useEffect(() => {
    const el = rootRef.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    const update = (width: number): void => {
      if (width > 0) setCompact(width < COMPACT_CANVAS_WIDTH)
    }
    update(el.getBoundingClientRect().width)
    const ro = new ResizeObserver(entries => {
      const entry = entries[0]
      if (entry !== undefined) update(entry.contentRect.width)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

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
  const linkedCount = stages.filter(s => s.chatId !== undefined).length

  const showMainPane = !compact || narrowTab === 'topology'
  const drawerActive = selectedStageId !== null
  const showStatusPane = compact ? narrowTab === 'status' : statusRailOpen && !drawerActive

  const footerStatusText = ledger?.pausedReason
    ? `Mission 已暂停 · ${ledger.pausedReason}`
    : phase !== undefined
      ? `0-Token 确定性编排 · ${missionPhaseLabel(phase)}${totalStages > 0 ? ` · 阶段 ${doneStages}/${totalStages}` : ''}`
      : '0-Token 确定性编排 Mission'

  return (
    <div
      ref={rootRef}
      className={previewStyles.previewRoot}
      data-testid={`host-canvas-task-${task.chatId}`}
      data-mission-preview="true"
    >
      <header className={previewStyles.previewHeader}>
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
          </div>
          <div className={previewStyles.headerBadges}>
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
            <span className={styles.pill}>{basename(task.projectPath)}</span>
            <span className={styles.pill}>Mission 编排</span>
            {phase !== undefined ? (
              <span className={styles.pill}>{missionPhaseLabel(phase)}</span>
            ) : null}
            {totalStages > 0 ? (
              <span className={styles.pill}>
                阶段 {doneStages}/{totalStages}
              </span>
            ) : null}
          </div>
        </div>

        <div className={previewStyles.headerActions}>
          {!compact ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${showStatusPane ? '' : styles.btnGhost}`}
              aria-pressed={showStatusPane}
              data-testid="host-task-toggle-status-rail"
              onClick={() => {
                if (drawerActive) {
                  setSelectedStageId(null)
                  setStatusRailOpen(true)
                } else {
                  setStatusRailOpen(v => !v)
                }
              }}
            >
              {showStatusPane ? '隐藏状态栏' : '显示状态栏'}
            </button>
          ) : null}
          {isTerminal && props.onArchiveTask !== undefined ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnOk}`}
              disabled={disabled}
              onClick={() =>
                task.deviceId !== undefined
                  ? props.onArchiveTask?.(task.chatId, task.projectPath, task.deviceId)
                  : props.onArchiveTask?.(task.chatId, task.projectPath)
              }
            >
              归档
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
            进入任务会话 ↗
          </button>
          {props.extraHeaderActions?.({ isRunning: isActive, disabled })}
        </div>
      </header>

      {compact ? (
        <div
          className={previewStyles.narrowTabs}
          role="tablist"
          aria-label="Mission 预览视图切换"
          data-testid="host-task-narrow-tabs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={narrowTab === 'topology'}
            className={`${previewStyles.narrowTabBtn} ${narrowTab === 'topology' ? previewStyles.narrowTabBtnOn : ''}`}
            onClick={() => setNarrowTab('topology')}
          >
            <span>阶段拓扑</span>
            {totalStages > 0 ? (
              <span className={previewStyles.tabCounter}>
                {doneStages}/{totalStages}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={narrowTab === 'status'}
            className={`${previewStyles.narrowTabBtn} ${narrowTab === 'status' ? previewStyles.narrowTabBtnOn : ''}`}
            onClick={() => setNarrowTab('status')}
          >
            <span>状态与控制</span>
            {linkedCount > 0 ? (
              <span className={previewStyles.tabCounter}>{linkedCount} 子任务</span>
            ) : null}
          </button>
        </div>
      ) : null}

      <div className={previewStyles.splitBody}>
        {showMainPane ? (
          <div className={previewStyles.streamPane} data-testid="host-mission-topology-pane">
            {missionData !== null ? (
              <MissionBoard
                key={`preview-mission:${task.chatId}`}
                connection={connection}
                connectionOpen={connectionOpen}
                deviceOnline={effectiveOnline}
                deviceId={effectiveDeviceId}
                chatId={task.chatId}
                initialData={missionData}
                allowArchivedStageOpen={props.onPreviewStageTask !== undefined}
                selectedStageId={selectedStageId}
                onSelectedStageIdChange={next => {
                  setSelectedStageId(next)
                  if (next !== null && compact) setNarrowTab('topology')
                }}
                onDataChange={next => setMissionData(next)}
                onOpenStageTask={handleOpenStageTask}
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
                  当前连接未开启 Mission 详情查询，可点击右上角「进入任务会话 ↗」查看完整拓扑。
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

            <ReadOnlyChatFooter
              className={previewStyles.streamFooter}
              running={isActive}
              statusText={footerStatusText}
              actions={
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                  onClick={() =>
                    task.deviceId !== undefined
                      ? props.onEnterTask(task.chatId, task.projectPath, task.deviceId)
                      : props.onEnterTask(task.chatId, task.projectPath)
                  }
                >
                  打开完整面板 ↗
                </button>
              }
            />
          </div>
        ) : null}

        {showStatusPane ? (
          <aside
            className={`${previewStyles.statusRail} ${compact ? previewStyles.statusRailFull : ''}`}
            aria-label="Mission 运行态与编排控制"
          >
            <HostMissionStatusSidebar
              task={task}
              missionData={missionData}
              effectiveProgress={effectiveProgress}
              rpcReady={rpcReady}
              disabled={disabled}
              busyAction={busyAction}
              onRunControl={runControl}
              onOpenStageTask={handleOpenStageTask}
              onInspectStage={stageId => {
                setSelectedStageId(stageId)
                if (compact) setNarrowTab('topology')
              }}
            />
          </aside>
        ) : null}
      </div>
    </div>
  )
}
