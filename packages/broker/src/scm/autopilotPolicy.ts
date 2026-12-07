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
export const DEFAULT_CI_NONE_SETTLE_MS = 45_000 // 无 CI 结算静默期（45s）
export const DEFAULT_CI_NONE_MIN_POLLS = 2 // 至少连续 2 次干净轮询均为 ci=none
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

export function resolveConfiguredDeliveryPhase(
  action: 'configure' | 'resume',
  prev: TaskDeliveryState | null,
  active: boolean,
  merged: { autoFixCi: boolean; autoResolveConflict: boolean },
): { phase: TaskDeliveryState['phase']; preservePausedReason: boolean } {
  if (!active) return { phase: 'off', preservePausedReason: false }
  if (action === 'resume') return { phase: 'watching', preservePausedReason: false }
  if (prev?.phase === 'merged') return { phase: 'merged', preservePausedReason: false }
  if (prev?.phase === 'paused') return { phase: 'paused', preservePausedReason: true }
  if (prev?.phase === 'fixing_ci') {
    return { phase: merged.autoFixCi ? 'fixing_ci' : 'watching', preservePausedReason: false }
  }
  if (prev?.phase === 'resolving_conflict') {
    return {
      phase: merged.autoResolveConflict ? 'resolving_conflict' : 'watching',
      preservePausedReason: false,
    }
  }
  return { phase: 'watching', preservePausedReason: false }
}

export interface CiNoneSettleTracker {
  seedFromCached(chatId: string, cached: TaskRemoteStatus | null): void
  observe(chatId: string, incoming: TaskRemoteStatus, pr: TaskPrInfo, nowMs: number): boolean
  reset(chatId: string): void
}

/**
 * 追踪每个 Task/PR 的无 CI 结算窗口：
 * - 一旦该 PR 历史上观察到过任意检查（total > 0），后续新 SHA 短暂出现 ci=none 永不视为无 CI；
 * - 从未有过检查的 PR，须在无错误前提下对同一 (prNumber, headSha) 连续观察 >= minPolls 次且跨越 >= settleMs 才放行。
 */
export function createCiNoneSettleTracker(
  settleMs = DEFAULT_CI_NONE_SETTLE_MS,
  minPolls = DEFAULT_CI_NONE_MIN_POLLS,
): CiNoneSettleTracker {
  const effectiveSettleMs = Math.max(0, Math.trunc(settleMs))
  const effectiveMinPolls = Math.max(1, Math.trunc(minPolls))
  const observedChecksByChat = new Map<string, Set<number>>()
  const noneWindowByChat = new Map<string, { key: string; firstSeenMs: number; polls: number }>()

  const markHasChecks = (chatId: string, prNumber: number): void => {
    let prs = observedChecksByChat.get(chatId)
    if (prs === undefined) {
      prs = new Set<number>()
      observedChecksByChat.set(chatId, prs)
    }
    prs.add(prNumber)
    noneWindowByChat.delete(chatId)
  }

  return {
    seedFromCached(chatId, cached) {
      if (cached !== null && cached.pr !== undefined && cached.ci.total > 0) {
        markHasChecks(chatId, cached.pr.number)
      }
    },
    observe(chatId, incoming, pr, nowMs) {
      if (incoming.error !== undefined) return false
      if (incoming.ci.total > 0) {
        markHasChecks(chatId, pr.number)
        return false
      }
      if (incoming.ci.state !== 'none') return false
      if (observedChecksByChat.get(chatId)?.has(pr.number) === true) return false
      const key = `${pr.number}:${incoming.headSha ?? ''}`
      const existing = noneWindowByChat.get(chatId)
      if (existing !== undefined && existing.key === key) {
        existing.polls += 1
        return existing.polls >= effectiveMinPolls && nowMs - existing.firstSeenMs >= effectiveSettleMs
      }
      noneWindowByChat.set(chatId, { key, firstSeenMs: nowMs, polls: 1 })
      return effectiveMinPolls <= 1 && effectiveSettleMs === 0
    },
    reset(chatId) {
      noneWindowByChat.delete(chatId)
    },
  }
}

export function consumeTransientMergeRetry(
  retries: Map<string, { key: string; count: number }>,
  chatId: string,
  retryKey: string,
  maxRetries = DEFAULT_MAX_TRANSIENT_MERGE_RETRIES,
): { canRetry: boolean; count: number } {
  const prev = retries.get(chatId)
  const count = prev?.key === retryKey ? prev.count + 1 : 1
  if (count < maxRetries) {
    retries.set(chatId, { key: retryKey, count })
    return { canRetry: true, count }
  }
  retries.delete(chatId)
  return { canRetry: false, count }
}

export function isBrokerFallbackMergeReady(
  state: TaskDeliveryState,
  incoming: TaskRemoteStatus,
  pr: TaskPrInfo,
  ciNoneSettled = false,
): boolean {
  if (incoming.error !== undefined) return false
  const ciReady =
    incoming.ci.state === 'passed' ||
    (incoming.ci.state === 'none' && incoming.ci.total === 0 && ciNoneSettled)
  return (
    state.policy.autoMerge &&
    state.policy.autoMergeMode === 'broker_fallback' &&
    pr.state === 'open' &&
    !pr.draft &&
    pr.hasConflicts === false &&
    pr.mergeable === true &&
    pr.mergeState === 'clean' &&
    ciReady
  )
}
