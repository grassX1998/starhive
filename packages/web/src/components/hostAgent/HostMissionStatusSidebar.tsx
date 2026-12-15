import type {
  HostAgentTaskDigest,
  MissionGetResponse,
  MissionPhase,
  MissionProgress,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { basename } from '../../copy'
import { missionPhaseLabel } from '../chat/MissionBoard'
import previewStyles from './HostTaskPreview.module.css'

export interface MissionStageTarget {
  chatId: string
  projectPath: string
  deviceId?: string
}

export interface HostMissionStatusSidebarProps {
  task: HostAgentTaskDigest
  missionData: MissionGetResponse | null
  effectiveProgress: MissionProgress | undefined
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

/**
 * Mission 预览按需展开的「编排概览」只读信息栏（默认收起，将右侧空间让渡给节点详情抽屉）：
 * - 仅展示阶段计数、预算、自动推进、归属 Bot 与关联触发器，不再重复渲染控制按钮与子任务列表。
 */
export function HostMissionStatusSidebar({
  task,
  missionData,
  effectiveProgress,
}: HostMissionStatusSidebarProps): ReactNode {
  const ledger = missionData?.ledger
  const stages = ledger?.stages ?? []
  const phase = ledger?.phase ?? effectiveProgress?.phase

  const totalStages = effectiveProgress?.totalStages ?? stages.length
  const doneStages = effectiveProgress?.doneStages ?? 0
  const runningStages = effectiveProgress?.runningStages ?? 0
  const failedStages = effectiveProgress?.failedStages ?? 0
  const pausedStages = effectiveProgress?.pausedStages ?? 0
  const pendingStages = Math.max(
    0,
    totalStages - doneStages - runningStages - failedStages - pausedStages,
  )
  const triggerCount = missionData?.triggers?.length ?? 0

  return (
    <div className={previewStyles.statusRailScroll} data-testid="host-mission-status-sidebar">
      <section className={previewStyles.railSection}>
        <div className="ai-card">
          <div className="ai-card-h">
            <span>Mission 概览</span>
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
    </div>
  )
}
