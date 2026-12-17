import type { MemoryDreamTrack, MemoryDreamWatermark } from '@starhive/protocol'

export const DEFAULT_DREAM_IDLE_PERIODIC_MS = 10 * 60_000
export const DEFAULT_DREAM_IDLE_EXPLICIT_MS = 6 * 60_000
export const DEFAULT_DREAM_EXPLICIT_COOLDOWN_MS = 5 * 60_000
export const DEFAULT_DREAM_PERIODIC_INTERVAL_MS = 6 * 60 * 60_000
export const DEFAULT_DREAM_MAINTENANCE_INTERVAL_MS = 24 * 60 * 60_000
export const DEFAULT_DREAM_MIN_NEW_INTERACTIONS = 12
export const DEFAULT_DREAM_STARTUP_RECONCILE_DELAY_MS = 30_000
export const DEFAULT_DREAM_SILENT_EVENT_THRESHOLD = 3
export const DEFAULT_DREAM_SILENT_WINDOW_MS = 30 * 60_000

const BACKOFF_STEPS_MS = [30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000] as const

export interface DreamGateThresholds {
  idlePeriodicMs?: number
  idleExplicitMs?: number
  explicitCooldownMs?: number
  periodicIntervalMs?: number
  maintenanceIntervalMs?: number
  minNewInteractions?: number
}

export interface DreamGateInput {
  nowMs: number
  idleMs: number
  watermark: MemoryDreamWatermark
  hasUnprocessedExplicitInbox: boolean
  hasUnprocessedInbox: boolean
  newInteractionCount: number
  newTaskDigestCount: number
  needsBudgetMaintenance: boolean
  thresholds?: DreamGateThresholds
}

export interface DreamGateDecision {
  shouldRun: boolean
  track: MemoryDreamTrack | null
  reason: string
  nextEligibleAt?: string
}

/** 连续失败指数退避：第 1 次 30min，第 2 次 2h，第 3 次及以上 6h。 */
export function computeDreamBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0
  const idx = Math.min(consecutiveFailures - 1, BACKOFF_STEPS_MS.length - 1)
  return BACKOFF_STEPS_MS[idx]!
}

function parseIsoMs(iso?: string): number | null {
  if (iso === undefined || iso.length === 0) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

/**
 * 0-Token 确定性双轨 + 纯维护轨门控判定：
 * 1. 快速轨（explicit）：存在未处理 `explicit: true` inbox 条目 + idle >= 6min + 距上次 Dream >= 5min；
 * 2. 常规轨（periodic）：idle >= 10min + 距上次 Dream >= 6h + 有增量交互/归档/inbox/预算维护需求；
 * 3. 纯维护轨（maintenance）：即便不触发 LLM，每天最多 1 次清理超期 inbox / .trash 与超预算 topic。
 */
export function evaluateDreamGate(input: DreamGateInput): DreamGateDecision {
  const idleExplicitMs = input.thresholds?.idleExplicitMs ?? DEFAULT_DREAM_IDLE_EXPLICIT_MS
  const idlePeriodicMs = input.thresholds?.idlePeriodicMs ?? DEFAULT_DREAM_IDLE_PERIODIC_MS
  const explicitCooldownMs =
    input.thresholds?.explicitCooldownMs ?? DEFAULT_DREAM_EXPLICIT_COOLDOWN_MS
  const periodicIntervalMs =
    input.thresholds?.periodicIntervalMs ?? DEFAULT_DREAM_PERIODIC_INTERVAL_MS
  const maintenanceIntervalMs =
    input.thresholds?.maintenanceIntervalMs ?? DEFAULT_DREAM_MAINTENANCE_INTERVAL_MS
  const minNewInteractions =
    input.thresholds?.minNewInteractions ?? DEFAULT_DREAM_MIN_NEW_INTERACTIONS

  const retryAfterMs = parseIsoMs(input.watermark.nextRetryAfter)
  const inBackoff = retryAfterMs !== null && input.nowMs < retryAfterMs
  const lastDreamMs = parseIsoMs(input.watermark.lastDreamAt)
  const sinceLastDreamMs = lastDreamMs === null ? Number.POSITIVE_INFINITY : input.nowMs - lastDreamMs
  const hasPeriodicSignals =
    input.newInteractionCount >= minNewInteractions ||
    input.newTaskDigestCount >= 1 ||
    input.hasUnprocessedInbox ||
    input.needsBudgetMaintenance

  if (!inBackoff) {
    if (
      input.hasUnprocessedExplicitInbox &&
      input.idleMs >= idleExplicitMs &&
      sinceLastDreamMs >= explicitCooldownMs
    ) {
      return { shouldRun: true, track: 'explicit', reason: 'explicit_inbox_fast_track' }
    }

    if (
      hasPeriodicSignals &&
      input.idleMs >= idlePeriodicMs &&
      sinceLastDreamMs >= periodicIntervalMs
    ) {
      return { shouldRun: true, track: 'periodic', reason: 'periodic_consolidation' }
    }
  }

  const lastMaintMs = parseIsoMs(input.watermark.lastMaintenanceAt)
  const sinceLastMaintMs =
    lastMaintMs === null ? Number.POSITIVE_INFINITY : input.nowMs - lastMaintMs
  if (input.idleMs >= idleExplicitMs && sinceLastMaintMs >= maintenanceIntervalMs) {
    return {
      shouldRun: true,
      track: 'maintenance',
      reason: inBackoff ? 'zero_token_maintenance_during_backoff' : 'daily_zero_token_maintenance',
    }
  }

  if (inBackoff && retryAfterMs !== null) {
    return {
      shouldRun: false,
      track: null,
      reason: 'backoff_active',
      nextEligibleAt: new Date(retryAfterMs).toISOString(),
    }
  }

  const explicitIdleShort =
    input.hasUnprocessedExplicitInbox &&
    sinceLastDreamMs >= explicitCooldownMs &&
    input.idleMs < idleExplicitMs
  if (explicitIdleShort) {
    return {
      shouldRun: false,
      track: null,
      reason: 'idle_too_short',
      nextEligibleAt: new Date(input.nowMs + Math.max(0, idleExplicitMs - input.idleMs)).toISOString(),
    }
  }

  const periodicIdleShort =
    hasPeriodicSignals &&
    sinceLastDreamMs >= periodicIntervalMs &&
    input.idleMs < idlePeriodicMs
  if (periodicIdleShort) {
    return {
      shouldRun: false,
      track: null,
      reason: 'idle_too_short',
      nextEligibleAt: new Date(input.nowMs + Math.max(0, idlePeriodicMs - input.idleMs)).toISOString(),
    }
  }

  if (input.hasUnprocessedExplicitInbox || hasPeriodicSignals) {
    const candidates: number[] = []
    if (input.hasUnprocessedExplicitInbox && lastDreamMs !== null) {
      candidates.push(
        Math.max(lastDreamMs + explicitCooldownMs, input.nowMs + Math.max(0, idleExplicitMs - input.idleMs)),
      )
    }
    if (hasPeriodicSignals && lastDreamMs !== null) {
      candidates.push(
        Math.max(lastDreamMs + periodicIntervalMs, input.nowMs + Math.max(0, idlePeriodicMs - input.idleMs)),
      )
    }
    const nextMs = candidates.length > 0 ? Math.min(...candidates) : undefined
    return {
      shouldRun: false,
      track: null,
      reason: 'interval_not_elapsed',
      ...(nextMs !== undefined ? { nextEligibleAt: new Date(nextMs).toISOString() } : {}),
    }
  }

  const maintReadyMs =
    lastMaintMs !== null
      ? Math.max(lastMaintMs + maintenanceIntervalMs, input.nowMs + Math.max(0, idleExplicitMs - input.idleMs))
      : input.nowMs + Math.max(0, idleExplicitMs - input.idleMs)
  return {
    shouldRun: false,
    track: null,
    reason: 'no_new_signals',
    nextEligibleAt: new Date(maintReadyMs).toISOString(),
  }
}
