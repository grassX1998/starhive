import type {
  ProjectDeliveryDefaults,
  TaskConflictStrategy,
  TaskDeliveryPolicy,
  TaskDeliveryState,
  TaskMergeMethod,
  TaskPrInfo,
  TaskRemoteStatus,
} from '@starhive/protocol'

export const DEFAULT_MERGE_METHOD: TaskMergeMethod = 'squash'
export const DEFAULT_CONFLICT_STRATEGY: TaskConflictStrategy = 'merge'
export const DEFAULT_MAX_CI_FIX_ROUNDS = 6
export const DEFAULT_MAX_CONFLICT_ROUNDS = 5
export const DEFAULT_MAX_TRANSIENT_MERGE_RETRIES = 3
export const DEFAULT_STALE_WATCH_MS = 2 * 60 * 60 * 1000 // 2h 无进展自动熔断暂停
export const MAX_FAILED_CHECKS_TO_FETCH = 3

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
  return /base branch was modified|head branch was modified|try the merge again|mergeability/i.test(
    message,
  )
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
  return (
    (state.phase === 'fixing_ci' || state.phase === 'resolving_conflict') &&
    headSha !== undefined &&
    headSha !== state.lastHandledCiSha &&
    (state.lastHandledConflictKey === undefined ||
      !state.lastHandledConflictKey.startsWith(`${headSha}:`))
  )
}

export function isBrokerFallbackMergeReady(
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
