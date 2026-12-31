import type { MissionGetResponse, MissionProgress, MissionStage } from '@starhive/protocol'
import { useEffect, useRef, useState } from 'react'

import {
  computeMissionStageLevels,
  formatInplaceBackoffHint,
  formatTimeGateWaitHint,
  missionStageStatusLabel,
  stageStatusTone,
  type SemanticTone,
} from '../chat/missionBoardHelpers'

export interface MissionStageCountSummary {
  done: number
  total: number
}

/** 提取 Mission 真实已完成/总阶段数（优先 stages 账本，兜底 milestones）。 */
export function getMissionStageCounts(progress?: MissionProgress): MissionStageCountSummary {
  if (progress === undefined) return { done: 0, total: 0 }
  const total = progress.totalStages ?? progress.totalMilestones ?? 0
  const done = progress.doneStages ?? progress.doneMilestones ?? 0
  return { done, total }
}

/** 判定 Mission / 复合卡片是否应展示内联阶段展开按钮（即使 time_gate 无活跃子任务也允许展开）。 */
export function hasMissionStagesExpandable(
  progress: MissionProgress | undefined,
  activeChildrenCount: number,
): boolean {
  return getMissionStageCounts(progress).total > 0 || activeChildrenCount > 0
}

/** 统一格式化移动端/桌面端卡片的阶段展开按钮文案，杜绝用活跃子任务数冒充总阶段数。 */
export function formatMissionStagesToggleLabel(
  expanded: boolean,
  progress: MissionProgress | undefined,
  activeChildrenCount: number,
): string {
  const arrow = expanded ? '▾' : '▸'
  const { done, total } = getMissionStageCounts(progress)
  if (total > 0) return `${arrow} 阶段 ${done}/${total}`
  return `${arrow} ${activeChildrenCount} 活跃子任务`
}

export interface InlineStageStatusInfo {
  label: string
  tone: SemanticTone
  hint: string | null
}

/** 统一提取单个阶段在内联列表中的状态徽标与等待提示（区分 time_gate 等待触发与写锁退避）。 */
export function getInlineStageStatusInfo(stage: MissionStage): InlineStageStatusInfo {
  if (stage.kind === 'time_gate' && stage.status === 'running') {
    return {
      label: '等待触发',
      tone: 'run',
      hint: formatTimeGateWaitHint(stage),
    }
  }
  const backoffHint = formatInplaceBackoffHint(stage)
  if (backoffHint !== null) {
    return {
      label: '等待写锁',
      tone: 'warn',
      hint: backoffHint,
    }
  }
  return {
    label: missionStageStatusLabel(stage.status),
    tone: stageStatusTone(stage.status),
    hint: stage.kind === 'time_gate' ? formatTimeGateWaitHint(stage) : null,
  }
}

/** 生成用于驱动已展开阶段列表自动刷新的轻量进度签名。 */
export function missionProgressRefreshKey(progress?: MissionProgress): string {
  if (progress === undefined) return ''
  return `${progress.phase}:${progress.doneStages ?? progress.doneMilestones}:${progress.totalStages ?? progress.totalMilestones}:${progress.runningStages ?? 0}:${progress.failedStages ?? 0}:${progress.pausedStages ?? 0}:${progress.waitingReason ?? ''}`
}

export interface UseInlineMissionStagesOptions {
  missionChatId: string | undefined
  deviceId: string | undefined
  progress?: MissionProgress
  initialData?: MissionGetResponse
  loadMission?: (missionChatId: string, deviceId?: string) => Promise<MissionGetResponse>
}

export interface UseInlineMissionStagesResult {
  data: MissionGetResponse | null
  orderedStages: MissionStage[]
  loading: boolean
  error: string | null
}

/** 卡片展开时按需调用 `scm.missionGet` 拉取全量阶段并按拓扑序输出（无 connection 或失败时平滑降级）。 */
export function useInlineMissionStages(
  opts: UseInlineMissionStagesOptions,
): UseInlineMissionStagesResult {
  const { missionChatId, deviceId, progress, initialData, loadMission } = opts
  const [data, setData] = useState<MissionGetResponse | null>(() => initialData ?? null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const genRef = useRef(0)
  const hasDataRef = useRef(data !== null)
  hasDataRef.current = data !== null
  const refreshKey = missionProgressRefreshKey(progress)

  useEffect(() => {
    if (initialData !== undefined) {
      setData(initialData)
      setLoading(false)
      setError(null)
      return
    }
    if (!missionChatId || loadMission === undefined) {
      setLoading(false)
      return
    }
    const gen = ++genRef.current
    if (!hasDataRef.current) setLoading(true)
    void loadMission(missionChatId, deviceId)
      .then(res => {
        if (genRef.current !== gen) return
        setData(res)
        setError(null)
      })
      .catch(err => {
        if (genRef.current !== gen) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (genRef.current === gen) setLoading(false)
      })
  }, [deviceId, initialData, loadMission, missionChatId, refreshKey])

  const stages = data?.ledger.stages ?? []
  const orderedStages = stages.length > 0 ? computeMissionStageLevels(stages).flat() : []
  return { data, orderedStages, loading, error }
}
