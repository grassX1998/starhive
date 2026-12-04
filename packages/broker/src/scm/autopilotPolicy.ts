import type {
  ProjectDeliveryDefaults,
  TaskConflictStrategy,
  TaskDeliveryPolicy,
  TaskDeliveryState,
  TaskMergeMethod,
  TaskPrInfo,
  TaskRemoteStatus,
} from '@starhive/protocol'

import { ScmError } from './errors.js'

export const DEFAULT_MERGE_METHOD: TaskMergeMethod = 'squash'
export const DEFAULT_CONFLICT_STRATEGY: TaskConflictStrategy = 'merge'
export const DEFAULT_MAX_CI_FIX_ROUNDS = 6
export const DEFAULT_MAX_CONFLICT_ROUNDS = 5
export const DEFAULT_MAX_TRANSIENT_MERGE_RETRIES = 3
export const DEFAULT_MAX_UNKNOWN_MERGE_STATE_RETRIES = 3
export const DEFAULT_MAX_UNKNOWN_MERGE_STATE_WAIT_MS = 60_000
export const DEFAULT_UNKNOWN_MERGE_BACKOFF_MS: readonly number[] = [3_000, 6_000, 12_000]
export const DEFAULT_STALE_WATCH_MS = 2 * 60 * 60 * 1000 // 2h 无进展自动熔断暂停
export const MAX_FAILED_CHECKS_TO_FETCH = 3

const NON_CONFLICT_MERGE_ERROR_RE =
  /required status check|status checks?|approving review|review is required|changes requested|approvals? required|requires? approval|protected branch|branch protection|repository rule|rule violation|not authorized|unauthorized|forbidden|permission|must have push access|resource not accessible|not allowed to merge|merges are not allowed|merge method|still a draft|\bdraft\b|\bwip\b|pipeline must succeed|unresolved (?:discussion|thread|comment)s?|already merged|pull request is closed|merge request is closed|not open/i

const EXPLICIT_MERGE_CONFLICT_ERROR_RE =
  /merge conflict|has conflicts|conflicting|branch cannot be merged|pull request is not mergeable|merge request is not mergeable|cannot be cleanly merged|not cleanly mergeable|cannot be merged/i

export interface DeliveryPolicyOverrides {
  autoMerge?: boolean
  mergeMethod?: TaskMergeMethod
  autoFixCi?: boolean
  autoResolveConflict?: boolean
  conflictStrategy?: TaskConflictStrategy
  maxCiFixRounds?: number
  maxConflictRounds?: number
}

export function isTransientMergeError(message: string): boolean {
  return /base branch was modified|head branch was modified|try the merge again|mergeability|sha does not match/i.test(
    message,
  )
}

export function isMergeConflictError(error: unknown): boolean {
  if (error instanceof ScmError) {
    if (
      error.code === 'UNAUTHORIZED' ||
      error.code === 'NOT_FOUND' ||
      error.code === 'SERVICE_UNAVAILABLE'
    ) {
      return false
    }
    if (
      error.httpStatus !== undefined &&
      (error.httpStatus === 401 ||
        error.httpStatus === 403 ||
        error.httpStatus === 404 ||
        error.httpStatus === 429 ||
        error.httpStatus >= 500)
    ) {
      return false
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  if (isTransientMergeError(message)) return false
  if (NON_CONFLICT_MERGE_ERROR_RE.test(message)) return false
  if (EXPLICIT_MERGE_CONFLICT_ERROR_RE.test(message)) return true
  if (
    error instanceof ScmError &&
    (error.httpStatus === 405 || error.httpStatus === 406 || error.httpStatus === 409)
  ) {
    return /\b(405|406|409|conflict|conflicts|unmergeable)\b/i.test(message)
  }
  return false
}

export function computeUnknownMergeBackoffMs(
  attempt: number,
  schedule: readonly number[] = DEFAULT_UNKNOWN_MERGE_BACKOFF_MS,
): number {
  if (schedule.length === 0) return 3_000
  const idx = Math.max(0, Math.min(Math.trunc(attempt) - 1, schedule.length - 1))
  return Math.max(50, Math.trunc(schedule[idx]!))
}

export function resolveDefaultPolicy(defaults?: ProjectDeliveryDefaults): TaskDeliveryPolicy {
  return {
    autoMerge: false,
    mergeMethod: defaults?.defaultMergeMethod ?? DEFAULT_MERGE_METHOD,
    autoFixCi: false,
    autoResolveConflict: false,
    conflictStrategy: defaults?.conflictStrategy ?? DEFAULT_CONFLICT_STRATEGY,
    maxCiFixRounds: defaults?.maxCiFixRounds ?? DEFAULT_MAX_CI_FIX_ROUNDS,
    maxConflictRounds: defaults?.maxConflictRounds ?? DEFAULT_MAX_CONFLICT_ROUNDS,
  }
}

export function resolveMergedPolicyInputs(
  overrides: DeliveryPolicyOverrides,
  prev: TaskDeliveryState | null,
  basePolicy: TaskDeliveryPolicy,
): {
  mergeMethod: TaskMergeMethod
  wantAutoMerge: boolean
  autoFixCi: boolean
  autoResolveConflict: boolean
  conflictStrategy: TaskConflictStrategy
  maxCiFixRounds: number
  maxConflictRounds: number
} {
  return {
    mergeMethod: overrides.mergeMethod ?? prev?.policy.mergeMethod ?? basePolicy.mergeMethod,
    wantAutoMerge: overrides.autoMerge ?? prev?.policy.autoMerge ?? false,
    autoFixCi: overrides.autoFixCi ?? prev?.policy.autoFixCi ?? false,
    autoResolveConflict: overrides.autoResolveConflict ?? prev?.policy.autoResolveConflict ?? false,
    conflictStrategy:
      overrides.conflictStrategy ?? prev?.policy.conflictStrategy ?? basePolicy.conflictStrategy,
    maxCiFixRounds:
      overrides.maxCiFixRounds ?? prev?.policy.maxCiFixRounds ?? basePolicy.maxCiFixRounds,
    maxConflictRounds:
      overrides.maxConflictRounds ?? prev?.policy.maxConflictRounds ?? basePolicy.maxConflictRounds,
  }
}

export function buildPausedDeliveryState(
  prev: TaskDeliveryState | null,
  basePolicy: TaskDeliveryPolicy,
  reason: string,
  stamp: string,
): TaskDeliveryState {
  return {
    phase: 'paused',
    policy: prev?.policy ?? basePolicy,
    ciFixRounds: prev?.ciFixRounds ?? 0,
    conflictRounds: prev?.conflictRounds ?? 0,
    ...(prev?.lastHandledCiSha !== undefined ? { lastHandledCiSha: prev.lastHandledCiSha } : {}),
    ...(prev?.lastHandledConflictKey !== undefined
      ? { lastHandledConflictKey: prev.lastHandledConflictKey }
      : {}),
    ...(prev?.lastFailureFingerprint !== undefined
      ? { lastFailureFingerprint: prev.lastFailureFingerprint }
      : {}),
    pausedReason: reason,
    ...(prev?.startedAt !== undefined ? { startedAt: prev.startedAt } : {}),
    updatedAt: stamp,
  }
}

export function buildDisabledDeliveryState(
  prev: TaskDeliveryState | null,
  basePolicy: TaskDeliveryPolicy,
  stamp: string,
): TaskDeliveryState {
  return {
    phase: 'off',
    policy: {
      ...(prev?.policy ?? basePolicy),
      autoMerge: false,
      autoFixCi: false,
      autoResolveConflict: false,
    },
    ciFixRounds: prev?.ciFixRounds ?? 0,
    conflictRounds: prev?.conflictRounds ?? 0,
    updatedAt: stamp,
  }
}

export function isPrClosedOrDraftPauseReason(pr: TaskPrInfo | undefined): string | null {
  if (pr === undefined) return '未找到关联 PR/MR，已暂停自动托管'
  if (pr.state === 'closed') return 'PR/MR 已关闭，已暂停自动托管'
  if (pr.draft) return 'PR/MR 处于 Draft 状态，已暂停自动托管'
  return null
}

export function shouldResetFixPhaseToWatching(
  state: TaskDeliveryState,
  headSha: string | undefined,
): boolean {
  if (headSha === undefined) return false
  if (state.phase === 'fixing_ci') {
    return headSha !== state.lastHandledCiSha
  }
  if (state.phase === 'resolving_conflict') {
    return (
      state.lastHandledConflictKey === undefined ||
      !state.lastHandledConflictKey.startsWith(`${headSha}:`)
    )
  }
  return false
}

export function isPrMergeabilityUnknown(pr: TaskPrInfo): boolean {
  return (
    pr.mergeState === 'unknown' ||
    (pr.mergeState === undefined && pr.mergeable === undefined && pr.hasConflicts === undefined)
  )
}

export function isBrokerFallbackMergeEligible(
  state: TaskDeliveryState,
  incoming: TaskRemoteStatus,
  pr: TaskPrInfo,
): boolean {
  const ciReady =
    incoming.ci.state === 'passed' || (incoming.ci.state === 'none' && incoming.ci.total === 0)
  return (
    state.policy.autoMerge &&
    state.policy.autoMergeMode === 'broker_fallback' &&
    pr.state === 'open' &&
    !pr.draft &&
    pr.hasConflicts !== true &&
    pr.mergeable !== false &&
    ciReady
  )
}

export function isBrokerFallbackMergeReady(
  state: TaskDeliveryState,
  incoming: TaskRemoteStatus,
  pr: TaskPrInfo,
): boolean {
  return isBrokerFallbackMergeEligible(state, incoming, pr) && !isPrMergeabilityUnknown(pr)
}
