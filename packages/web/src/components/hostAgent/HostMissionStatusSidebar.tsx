import type {
  HostAgentTaskDigest,
  MissionControlAction,
  MissionGetResponse,
  MissionPhase,
  MissionProgress,
  MissionStageStatus,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { basename } from '../../copy'
import { missionPhaseLabel, missionStageStatusLabel } from '../chat/MissionBoard'
import previewStyles from './HostTaskPreview.module.css'
import styles from './HostWorkspace.module.css'

export interface MissionStageTarget {
  chatId: string
  projectPath: string
  deviceId?: string
}

export interface HostMissionStatusSidebarProps {
  task: HostAgentTaskDigest
  missionData: MissionGetResponse | null
  effectiveProgress: MissionProgress | undefined
  rpcReady: boolean
  disabled: boolean
  busyAction: MissionControlAction | null
  onRunControl: (
    action: MissionControlAction,
    extra?: { retryFailedStages?: boolean; reason?: string },
  ) => Promise<void>
  onOpenStageTask: (target: MissionStageTarget) => void
  onInspectStage?: (stageId: string) => void
}

function stateClassForPhase(phase: MissionPhase | undefined): string {
  switch (phase) {
    case 'running':
    case 'waiting_trigger':
      return 'running'
    case 'completed':
      return 'done'
    case 'paused':
    case 'waiting_decision':
      return 'waiting'
    default:
      return ''
  }
}

function stateClassForStage(status: MissionStageStatus): string {
  switch (status) {
    case 'running':
    case 'pr_open':
      return 'running'
    case 'merged':
    case 'completed':
      return 'done'
    case 'failed':
    case 'paused':
      return 'waiting'
    default:
      return ''
  }
}

/**
 * Mission 预览右侧「运行态与编排控制」状态栏：
 * - 替代普通 Task 的空 AgentInspectorPanel，展示 Mission Phase、阶段统计、暂停原因与快捷控制按钮；
 * - 展示子任务预算、自动推进开关、归属 Bot 与已派发阶段子任务速览入口。
 */
export function HostMissionStatusSidebar({
  task,
  missionData,
  effectiveProgress,
  rpcReady,
  disabled,
  busyAction,
  onRunControl,
  onOpenStageTask,
  onInspectStage,
}: HostMissionStatusSidebarProps): ReactNode {
  const ledger = missionData?.ledger
  const stages = ledger?.stages ?? []
  const phase = ledger?.phase ?? effectiveProgress?.phase
  const isTerminal = phase === 'completed' || phase === 'cancelled'
  const isPaused = phase === 'paused'
  const isPlanning = phase === 'planning'
  const isActive = phase !== undefined && !isTerminal && !isPaused && !isPlanning

  const totalStages = effectiveProgress?.totalStages ?? stages.length
  const doneStages = effectiveProgress?.doneStages ?? 0
  const runningStages = effectiveProgress?.runningStages ?? 0
  const failedStages = effectiveProgress?.failedStages ?? 0
  const pausedStages = effectiveProgress?.pausedStages ?? 0
  const pendingStages = Math.max(
    0,
    totalStages - doneStages - runningStages - failedStages - pausedStages,
  )
  const linkedStages = stages.filter(s => s.chatId !== undefined)
  const triggerCount = missionData?.triggers?.length ?? 0

  return (
    <div className={previewStyles.statusRailScroll} data-testid="host-mission-status-sidebar">
      <section className={previewStyles.railSection}>
        <div className="ai-card">
          <div className="ai-card-h">
            <span>Mission 运行态</span>
            {phase !== undefined ? (
              <span className={`ai-state ${stateClassForPhase(phase)}`}>
                {missionPhaseLabel(phase)}
              </span>
            ) : null}
          </div>
          <div className="ai-kv">
            <span>阶段进度</span>
            <b>
              {doneStages}/{totalStages} 已完成
            </b>
          </div>
          {runningStages > 0 ? (
            <div className="ai-kv">
              <span>进行中阶段</span>
              <b>{runningStages} 个</b>
            </div>
          ) : null}
          {failedStages > 0 ? (
            <div className="ai-kv">
              <span>失败阶段</span>
              <b>{failedStages} 个</b>
            </div>
          ) : null}
          {pausedStages > 0 ? (
            <div className="ai-kv">
              <span>暂停阶段</span>
              <b>{pausedStages} 个</b>
            </div>
          ) : null}
          {pendingStages > 0 ? (
            <div className="ai-kv">
              <span>待派发阶段</span>
              <b>{pendingStages} 个</b>
            </div>
          ) : null}
          {ledger?.pausedReason ? (
            <div className={previewStyles.railWarnNote}>暂停原因：{ledger.pausedReason}</div>
          ) : null}
          {rpcReady && phase !== undefined && !isTerminal ? (
            <div
              style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}
              data-testid="host-mission-rail-controls"
            >
              {isPlanning ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
                  disabled={disabled || busyAction !== null}
                  onClick={() => void onRunControl('start')}
                >
                  {busyAction === 'start' ? '启动中…' : '启动'}
                </button>
              ) : null}
              {isActive ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnXs}`}
                  disabled={disabled || busyAction !== null}
                  onClick={() => void onRunControl('pause', { reason: '用户手动暂停 Mission' })}
                >
                  {busyAction === 'pause' ? '暂停中…' : '暂停'}
                </button>
              ) : null}
              {isPaused ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
                  disabled={disabled || busyAction !== null}
                  onClick={() => void onRunControl('resume', { retryFailedStages: true })}
                >
                  {busyAction === 'resume'
                    ? '续跑中…'
                    : failedStages > 0
                      ? '从失败阶段续跑'
                      : '一键续跑'}
                </button>
              ) : null}
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs} ${styles.btnDanger}`}
                disabled={disabled || busyAction !== null}
                onClick={() => void onRunControl('cancel', { reason: '用户取消 Mission' })}
              >
                {busyAction === 'cancel' ? '取消中…' : '取消'}
              </button>
            </div>
          ) : null}
        </div>
      </section>

      <section className={previewStyles.railSection}>
        <div className="ai-card">
          <div className="ai-card-h">
            <span>编排与预算</span>
          </div>
          <div className="ai-kv">
            <span>项目</span>
            <b title={task.projectPath}>{basename(task.projectPath)}</b>
          </div>
          {ledger !== undefined ? (
            <>
              <div className="ai-kv">
                <span>子任务预算</span>
                <b>
                  {ledger.budget.childTasksCreated}/{ledger.budget.maxChildTasks}
                </b>
              </div>
              <div className="ai-kv">
                <span>自动推进</span>
                <b>{ledger.budget.autoAdvanceEnabled ? '开启' : '关闭'}</b>
              </div>
              {ledger.ownerBotId ? (
                <div className="ai-kv">
                  <span>归属 Bot</span>
                  <b className="mono">{ledger.ownerBotId}</b>
                </div>
              ) : null}
              <div className="ai-kv">
                <span>关联触发器</span>
                <b>{triggerCount} 条</b>
              </div>
            </>
          ) : null}
        </div>
      </section>

      <section className={previewStyles.railSection}>
        <div className="ai-card">
          <div className="ai-card-h">
            <span>已派发阶段子任务</span>
            <span className="muted small">{linkedStages.length} 个</span>
          </div>
          {linkedStages.length === 0 ? (
            <div className="muted small">暂未派发阶段子任务</div>
          ) : (
            <div className="ai-list">
              {linkedStages.map(stage => (
                <button
                  key={`${stage.id}:${stage.chatId}`}
                  type="button"
                  className={previewStyles.activeToolBtn}
                  data-testid={`host-mission-rail-stage-${stage.id}`}
                  onClick={() => {
                    if (onInspectStage !== undefined) {
                      onInspectStage(stage.id)
                    } else {
                      onOpenStageTask({
                        chatId: stage.chatId!,
                        projectPath: stage.projectPath,
                        ...(stage.deviceId !== undefined ? { deviceId: stage.deviceId } : {}),
                      })
                    }
                  }}
                >
                  <span className={previewStyles.activeToolBody}>
                    <span className={previewStyles.activeToolName}>{stage.title}</span>
                    <span className={previewStyles.activeToolSummary}>
                      {stage.chatId}
                      {stage.artifacts?.prNumber !== undefined
                        ? ` · PR #${stage.artifacts.prNumber}`
                        : ''}
                    </span>
                  </span>
                  <span className={`ai-state ${stateClassForStage(stage.status)}`}>
                    {missionStageStatusLabel(stage.status)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
