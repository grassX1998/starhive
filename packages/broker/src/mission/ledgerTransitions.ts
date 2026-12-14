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

export function computeMissionProgress(ledger: MissionLedger): MissionProgress {
  return buildMissionProgress(ledger, countActiveMissionStages(ledger))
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
    stageUpdate === undefined
      ? prev.stages
      : (prev.stages ?? []).map(s =>
          s.id === stageUpdate.stageId
            ? {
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
            : s,
        )
  return {
    ...prev,
    phase: 'paused',
    pausedReason: reason.slice(0, 1000),
    waitingReason: reason.slice(0, 300),
    ...(stages !== undefined ? { stages } : {}),
    updatedAt: nowIso,
  }
}

export function applyMissionResumed(
  prev: MissionLedger,
  retryFailed: boolean,
  nowIso: string,
): MissionLedger {
  const nextStages = (prev.stages ?? []).map(s => {
    if (s.status === 'paused' || (retryFailed && s.status === 'failed')) {
      const reset: MissionStage = { ...s, status: 'pending', failureCount: 0, updatedAt: nowIso }
      delete reset.errorReason
      delete reset.chatId
      return reset
    }
    return s
  })
  const next: MissionLedger = { ...prev, phase: 'running', stages: nextStages, updatedAt: nowIso }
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
  const nextStages = (prev.stages ?? []).map(s =>
    s.status === 'running' || s.status === 'pr_open' || s.status === 'paused'
      ? { ...s, status: 'skipped' as const, errorReason: reason.slice(0, 1000), updatedAt: nowIso }
      : s,
  )
  const draft: MissionLedger = { ...prev, phase: 'cancelled', stages: nextStages, updatedAt: nowIso }
  delete draft.waitingReason
  draft.finalSummary = buildMissionFinalSummary(draft, 'cancelled', nowIso, reason)
  return draft
}
