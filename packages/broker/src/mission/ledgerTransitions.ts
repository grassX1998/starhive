import {
  buildMissionProgress,
  type MissionLedger,
  type MissionProgress,
  type MissionStage,
} from '@starhive/protocol'

import { buildMissionFinalSummary } from './contextBuilder.js'

export function countActiveMissionStages(ledger: MissionLedger): number {
  return (ledger.stages ?? []).filter(s => s.status === 'running' || s.status === 'pr_open').length
}

/** 统计实际活跃的子任务数（排除无 chatId 的 0-Token `time_gate` 等待阶段）。 */
export function countActiveMissionChildTasks(ledger: MissionLedger): number {
  return (ledger.stages ?? []).filter(
    s => (s.status === 'running' || s.status === 'pr_open') && !(s.kind === 'time_gate' && !s.chatId),
  ).length
}

export function computeMissionProgress(ledger: MissionLedger): MissionProgress {
  return buildMissionProgress(ledger, countActiveMissionChildTasks(ledger))
}

export function mapMissionStage(
  ledger: MissionLedger,
  stageId: string,
  updater: (stage: MissionStage) => MissionStage,
  nowIso: string,
): MissionLedger {
  return {
    ...ledger,
    stages: (ledger.stages ?? []).map(s => (s.id === stageId ? updater(s) : s)),
    updatedAt: nowIso,
  }
}

/** 将单个阶段推进为 `merged` 或 `completed` 终态并清除旧错误原因。 */
export function applyStageDone(
  prev: MissionLedger,
  stageId: string,
  finalStatus: 'merged' | 'completed',
  extracted: { artifacts?: MissionStage['artifacts']; summary?: string },
  nowIso: string,
): MissionLedger {
  return mapMissionStage(
    prev,
    stageId,
    s => {
      const next: MissionStage = {
        ...s,
        status: finalStatus,
        ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
        ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
        completedAt: nowIso,
        updatedAt: nowIso,
      }
      delete next.errorReason
      delete next.waitingUntil
      delete next.waitingHolderChatId
      delete next.waitingAttempt
      return next
    },
    nowIso,
  )
}

/** 增量刷新单个阶段的 artifacts / status / summary。 */
export function applyStageSnapshot(
  prev: MissionLedger,
  stageId: string,
  patch: {
    status?: MissionStage['status']
    artifacts?: MissionStage['artifacts']
    summary?: string
  },
  nowIso: string,
): MissionLedger {
  return mapMissionStage(
    prev,
    stageId,
    s => ({
      ...s,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.artifacts !== undefined ? { artifacts: patch.artifacts } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      updatedAt: nowIso,
    }),
    nowIso,
  )
}

export function applyMissionStart(prev: MissionLedger, nowIso: string): MissionLedger {
  const next: MissionLedger = { ...prev, phase: 'running', updatedAt: nowIso }
  delete next.pausedReason
  delete next.waitingReason
  return next
}

export function applyMissionPaused(
  prev: MissionLedger,
  reason: string,
  nowIso: string,
  stageUpdate?: {
    stageId: string
    status: 'paused' | 'failed'
    failureCount?: number
    artifacts?: MissionStage['artifacts']
    summary?: string
  },
): MissionLedger {
  const stages =
    prev.stages === undefined
      ? undefined
      : prev.stages.map(s => {
          if (stageUpdate !== undefined && s.id === stageUpdate.stageId) {
            const nextStage: MissionStage = {
              ...s,
              status: stageUpdate.status,
              ...(stageUpdate.failureCount !== undefined
                ? { failureCount: stageUpdate.failureCount }
                : {}),
              errorReason: reason.slice(0, 1000),
              ...(stageUpdate.artifacts !== undefined ? { artifacts: stageUpdate.artifacts } : {}),
              ...(stageUpdate.summary !== undefined ? { summary: stageUpdate.summary } : {}),
              updatedAt: nowIso,
            }
            delete nextStage.waitingUntil
            delete nextStage.waitingHolderChatId
            delete nextStage.waitingAttempt
            return nextStage
          }
          if (s.waitingAttempt !== undefined) {
            const cleaned: MissionStage = { ...s, updatedAt: nowIso }
            delete cleaned.waitingAttempt
            return cleaned
          }
          return s
        })
  return {
    ...prev,
    phase: 'paused',
    pausedReason: reason.slice(0, 1000),
    waitingReason: reason.slice(0, 300),
    ...(stages !== undefined ? { stages } : {}),
    updatedAt: nowIso,
  }
}

/** 将指定阶段彻底重置为待派发状态，同步清理旧子任务绑定与陈旧产出快照，防止状态与 artifacts 脱节。 */
export function resetStageToPending(stage: MissionStage, nowIso: string): MissionStage {
  const reset: MissionStage = { ...stage, status: 'pending', failureCount: 0, updatedAt: nowIso }
  delete reset.errorReason
  delete reset.chatId
  delete reset.waitingUntil
  delete reset.waitingHolderChatId
  delete reset.waitingAttempt
  delete reset.verdictRepairAttempts
  delete reset.startedAt
  delete reset.completedAt
  delete reset.artifacts
  delete reset.summary
  return reset
}

/** 原子单调扩容 `budget.maxChildTasks`（严格保持 `childTasksCreated` 单调审计计数不变）。 */
export function applyMissionBudgetExpanded(
  prev: MissionLedger,
  nextMaxChildTasks: number,
  nowIso: string,
): MissionLedger {
  return {
    ...prev,
    budget: {
      ...prev.budget,
      maxChildTasks: nextMaxChildTasks,
    },
    updatedAt: nowIso,
  }
}

export function applyMissionResumed(prev: MissionLedger, nowIso: string): MissionLedger {
  const next: MissionLedger = { ...prev, phase: 'running', updatedAt: nowIso }
  delete next.pausedReason
  delete next.waitingReason
  return next
}

export function applyMissionCompleted(prev: MissionLedger, nowIso: string): MissionLedger {
  const next: MissionLedger = {
    ...prev,
    phase: 'completed',
    updatedAt: nowIso,
    finalSummary: buildMissionFinalSummary(prev, 'succeeded', nowIso),
  }
  delete next.waitingReason
  delete next.pausedReason
  return next
}

export function applyMissionCancelled(
  prev: MissionLedger,
  reason: string,
  nowIso: string,
): MissionLedger {
  const nextStages = (prev.stages ?? []).map(s => {
    if (s.status === 'running' || s.status === 'pr_open' || s.status === 'paused') {
      const skipped: MissionStage = {
        ...s,
        status: 'skipped' as const,
        errorReason: reason.slice(0, 1000),
        updatedAt: nowIso,
      }
      delete skipped.waitingUntil
      delete skipped.waitingHolderChatId
      delete skipped.waitingAttempt
      return skipped
    }
    if (
      s.waitingUntil !== undefined ||
      s.waitingHolderChatId !== undefined ||
      s.waitingAttempt !== undefined
    ) {
      const cleaned: MissionStage = { ...s, updatedAt: nowIso }
      delete cleaned.waitingUntil
      delete cleaned.waitingHolderChatId
      delete cleaned.waitingAttempt
      return cleaned
    }
    return s
  })
  const draft: MissionLedger = { ...prev, phase: 'cancelled', stages: nextStages, updatedAt: nowIso }
  delete draft.waitingReason
  draft.finalSummary = buildMissionFinalSummary(draft, 'cancelled', nowIso, reason)
  return draft
}

/** 跳过指定阶段并清理等待态；若原为 waiting_trigger 且已无其他等待阶段则恢复 running。 */
export function applyStageSkipped(
  prev: MissionLedger,
  stageId: string,
  reason: string,
  artifacts: MissionStage['artifacts'] | undefined,
  nowIso: string,
  stillWaiting: (ledger: MissionLedger) => boolean,
): MissionLedger {
  const mapped = mapMissionStage(
    prev,
    stageId,
    s => {
      const nextStage: MissionStage = {
        ...s,
        status: 'skipped' as const,
        ...(artifacts !== undefined ? { artifacts } : {}),
        summary: reason.slice(0, 2000),
        errorReason: reason.slice(0, 1000),
        completedAt: nowIso,
        updatedAt: nowIso,
      }
      delete nextStage.waitingUntil
      delete nextStage.waitingHolderChatId
      delete nextStage.waitingAttempt
      return nextStage
    },
    nowIso,
  )
  if (mapped.phase === 'waiting_trigger' && !stillWaiting(mapped)) {
    const resumed: MissionLedger = { ...mapped, phase: 'running', updatedAt: nowIso }
    delete resumed.waitingReason
    return resumed
  }
  return mapped
}

/** 阶段任务创建成功后更新账本阶段绑定与子任务计数。 */
export function applyStageDispatched(
  prev: MissionLedger,
  stageId: string,
  created: { chatId: string; deviceId?: string; branch?: string },
  nowIso: string,
): MissionLedger {
  return {
    ...mapMissionStage(
      prev,
      stageId,
      s => {
        const dispatched: MissionStage = {
          ...s,
          status: 'running' as const,
          chatId: created.chatId,
          ...(created.deviceId !== undefined ? { deviceId: created.deviceId } : {}),
          ...(created.branch !== undefined
            ? { artifacts: { ...s.artifacts, branch: created.branch } }
            : {}),
          startedAt: nowIso,
          updatedAt: nowIso,
        }
        delete dispatched.waitingUntil
        delete dispatched.waitingHolderChatId
        delete dispatched.waitingAttempt
        return dispatched
      },
      nowIso,
    ),
    budget: { ...prev.budget, childTasksCreated: prev.budget.childTasksCreated + 1 },
  }
}
