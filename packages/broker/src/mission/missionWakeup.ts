import {
  isMissionStageSatisfied,
  type MissionLedger,
  type MissionStage,
} from '@starhive/protocol'

import { readMissionLedger } from '../chat/storage/missionStore.js'
import { mapMissionStage } from './ledgerTransitions.js'
import { hasActiveBackgroundWorkOrDecision } from './reconcile.js'
import {
  computeInplaceBackoffMs,
  computeNextTimeGateDueAt,
  formatInplaceBackoffWaitingReason,
  formatTimeGateWaitingReason,
  isTimeGateMissionStage,
} from './timeGate.js'
import type { MissionWakeupScheduleInput } from './types.js'

const MAX_TIMEOUT_MS = 2_147_483_647

/** 判断阶段是否处于 `time_gate` 等待态（0-Token，无 chatId）。 */
export function isStageWaitingTimeGate(
  stage: Pick<MissionStage, 'kind' | 'status' | 'waitingUntil'>,
): boolean {
  return stage.kind === 'time_gate' && stage.status === 'running' && stage.waitingUntil !== undefined
}

/** 判断阶段是否处于 `INPLACE_LOCKED` 自动退避等待态（保持 pending、无 failureCount 自增）。 */
export function isStageWaitingInplaceLock(
  stage: Pick<MissionStage, 'status' | 'waitingHolderChatId'>,
): boolean {
  return stage.status === 'pending' && stage.waitingHolderChatId !== undefined
}

/** 判断阶段是否处于 Pre-Verify 远端基线同步 0-Token 退避等待态。 */
export function isStageWaitingVerifyBaseline(
  stage: Pick<MissionStage, 'status' | 'waitingUntil' | 'waitingHolderChatId'>,
): boolean {
  return stage.status === 'pending' && stage.waitingUntil !== undefined && stage.waitingHolderChatId === undefined
}

/** 判断账本中是否存在任何处于 0-Token 等待态的阶段（time_gate、INPLACE_LOCKED 或 Pre-Verify 基线退避）。 */
export function hasWaitingMissionStages(ledger: Pick<MissionLedger, 'stages'>): boolean {
  return (ledger.stages ?? []).some(
    s => isStageWaitingTimeGate(s) || isStageWaitingInplaceLock(s) || isStageWaitingVerifyBaseline(s),
  )
}

/** 将 `time_gate` 阶段置为 0-Token 等待态并切换 Mission 为 `waiting_trigger`。 */
export function applyTimeGateWaiting(
  prev: MissionLedger,
  stageId: string,
  dueAt: string,
  waitingReason: string,
  nowIso: string,
): MissionLedger {
  const next = mapMissionStage(
    prev,
    stageId,
    s => ({
      ...s,
      status: 'running' as const,
      waitingUntil: dueAt,
      startedAt: s.startedAt ?? nowIso,
      updatedAt: nowIso,
    }),
    nowIso,
  )
  return {
    ...next,
    phase: 'waiting_trigger',
    waitingReason: waitingReason.slice(0, 300),
    updatedAt: nowIso,
  }
}

/** 0-Token 完成 `time_gate` 阶段并恢复 Mission `running`（若之前在 `waiting_trigger`）。 */
export function applyTimeGateCompleted(
  prev: MissionLedger,
  stageId: string,
  nowIso: string,
  summary?: string,
): MissionLedger {
  const mapped = mapMissionStage(
    prev,
    stageId,
    s => {
      const done: MissionStage = {
        ...s,
        status: 'completed' as const,
        startedAt: s.startedAt ?? nowIso,
        completedAt: nowIso,
        summary: (summary ?? s.timeGate?.reason ?? '时间门禁条件已满足，已自动放行').slice(0, 2000),
        updatedAt: nowIso,
      }
      delete done.waitingUntil
      delete done.waitingHolderChatId
      delete done.errorReason
      return done
    },
    nowIso,
  )
  const next: MissionLedger = {
    ...mapped,
    phase: prev.phase === 'waiting_trigger' ? 'running' : prev.phase,
    updatedAt: nowIso,
  }
  if (!hasWaitingMissionStages(next)) {
    delete next.waitingReason
  }
  return next
}

/** 派发命中 `INPLACE_LOCKED` 时保持阶段 `pending`、不自增 `failureCount`，置 Mission 为 `waiting_trigger`。 */
export function applyInplaceLockedWaiting(
  prev: MissionLedger,
  stageId: string,
  holderChatId: string,
  retryAtIso: string,
  waitingReason: string,
  nowIso: string,
): MissionLedger {
  const next = mapMissionStage(
    prev,
    stageId,
    s => ({
      ...s,
      status: 'pending' as const,
      waitingHolderChatId: holderChatId,
      waitingUntil: retryAtIso,
      updatedAt: nowIso,
    }),
    nowIso,
  )
  return {
    ...next,
    phase: 'waiting_trigger',
    waitingReason: waitingReason.slice(0, 300),
    updatedAt: nowIso,
  }
}

/** 清理阶段的 `INPLACE_LOCKED` 退避状态并恢复 Mission `running` 准备重试派发。 */
export function clearInplaceLockedWaiting(
  prev: MissionLedger,
  stageId: string,
  nowIso: string,
): MissionLedger {
  const mapped = mapMissionStage(
    prev,
    stageId,
    s => {
      const cleared: MissionStage = { ...s, updatedAt: nowIso }
      delete cleared.waitingHolderChatId
      delete cleared.waitingUntil
      return cleared
    },
    nowIso,
  )
  const next: MissionLedger = {
    ...mapped,
    phase: prev.phase === 'waiting_trigger' ? 'running' : prev.phase,
    updatedAt: nowIso,
  }
  if (!hasWaitingMissionStages(next)) {
    delete next.waitingReason
  }
  return next
}

export interface MissionWakeupTrackerDeps {
  now: () => Date
  scheduleMissionWakeup?: (input: MissionWakeupScheduleInput) => void | Promise<void>
  cancelMissionWakeups?: (missionChatId: string, stageId?: string) => void | Promise<void>
}

function stageKey(missionChatId: string, stageId: string): string {
  return `${missionChatId}\0${stageId}`
}

function parseStageKey(key: string): { missionChatId: string; stageId: string } | null {
  const idx = key.indexOf('\0')
  if (idx <= 0) return null
  return { missionChatId: key.slice(0, idx), stageId: key.slice(idx + 1) }
}

/**
 * 集中管理 MissionRunner 的 0-Token 唤醒状态：
 * - 维护 `holderLockWaiters`（`holderChatId -> waiting stages`）实现持锁释放零延迟唤醒；
 * - 复用 `scheduleMissionWakeup` 挂载持久化 `TaskTriggerEngine` timer / task_event，无外部引擎时提供内存定时器兜底；
 * - 维护单阶段 `INPLACE_LOCKED` 退避次数并在成功/暂停/取消/跳过时统一清理。
 */
export class MissionWakeupTracker {
  private readonly holderLockWaiters = new Map<string, Set<string>>()
  private readonly fallbackTimers = new Map<string, NodeJS.Timeout>()
  private readonly backoffAttempts = new Map<string, number>()

  constructor(private readonly deps: MissionWakeupTrackerDeps) {}

  nextBackoffAttempt(missionChatId: string, stageId: string): number {
    const key = stageKey(missionChatId, stageId)
    const next = (this.backoffAttempts.get(key) ?? 0) + 1
    this.backoffAttempts.set(key, next)
    return next
  }

  resetBackoffAttempt(missionChatId: string, stageId: string): void {
    this.backoffAttempts.delete(stageKey(missionChatId, stageId))
  }

  async armTimeGate(
    missionChatId: string,
    stageId: string,
    dueAt: string,
    reason: string,
    onFallbackFire: () => void,
  ): Promise<void> {
    const key = stageKey(missionChatId, stageId)
    this.clearFallbackTimer(key)
    if (this.deps.scheduleMissionWakeup !== undefined) {
      await Promise.resolve(
        this.deps.scheduleMissionWakeup({
          missionChatId,
          stageId,
          kind: 'timer',
          fireAt: dueAt,
          reason,
          idempotencyKey: `mission-tg:${missionChatId}:${stageId}:${dueAt}`,
        }),
      ).catch(() => undefined)
      return
    }
    this.setFallbackTimer(key, dueAt, onFallbackFire)
  }

  async armVerifyBaselineBackoff(
    missionChatId: string,
    stageId: string,
    retryAtIso: string,
    reason: string,
    onFallbackFire: () => void,
  ): Promise<void> {
    const key = stageKey(missionChatId, stageId)
    this.clearFallbackTimer(key)
    if (this.deps.scheduleMissionWakeup !== undefined) {
      await Promise.resolve(
        this.deps.scheduleMissionWakeup({
          missionChatId,
          stageId,
          kind: 'timer',
          fireAt: retryAtIso,
          reason,
          idempotencyKey: `mission-vbase:${missionChatId}:${stageId}:${retryAtIso}`,
        }),
      ).catch(() => undefined)
      return
    }
    this.setFallbackTimer(key, retryAtIso, onFallbackFire)
  }

  async armInplaceBackoff(
    missionChatId: string,
    stageId: string,
    holderChatId: string,
    retryAtIso: string,
    reason: string,
    onFallbackFire: () => void,
  ): Promise<void> {
    const key = stageKey(missionChatId, stageId)
    this.registerHolderWaiter(holderChatId, key)
    this.clearFallbackTimer(key)
    if (this.deps.scheduleMissionWakeup !== undefined) {
      await Promise.resolve(
        this.deps.scheduleMissionWakeup({
          missionChatId,
          stageId,
          kind: 'task_event',
          targetChatId: holderChatId,
          reason,
          idempotencyKey: `mission-lock-evt:${missionChatId}:${stageId}:${holderChatId}`,
        }),
      ).catch(() => undefined)
      await Promise.resolve(
        this.deps.scheduleMissionWakeup({
          missionChatId,
          stageId,
          kind: 'timer',
          fireAt: retryAtIso,
          reason,
          idempotencyKey: `mission-lock-timer:${missionChatId}:${stageId}:${retryAtIso}`,
        }),
      ).catch(() => undefined)
      return
    }
    this.setFallbackTimer(key, retryAtIso, onFallbackFire)
  }

  registerHolderWaiter(holderChatId: string, key: string): void {
    let set = this.holderLockWaiters.get(holderChatId)
    if (set === undefined) {
      set = new Set<string>()
      this.holderLockWaiters.set(holderChatId, set)
    }
    set.add(key)
  }

  reindexFromLedger(missionChatId: string, ledger: MissionLedger): void {
    this.removeHolderWaitersForMission(missionChatId)
    for (const s of ledger.stages ?? []) {
      if (isStageWaitingInplaceLock(s) && s.waitingHolderChatId !== undefined) {
        this.registerHolderWaiter(s.waitingHolderChatId, stageKey(missionChatId, s.id))
      }
    }
  }

  getWaitersForHolder(holderChatId: string): Array<{ missionChatId: string; stageId: string }> {
    const set = this.holderLockWaiters.get(holderChatId)
    if (set === undefined || set.size === 0) return []
    const out: Array<{ missionChatId: string; stageId: string }> = []
    for (const key of set) {
      const parsed = parseStageKey(key)
      if (parsed !== null) out.push(parsed)
    }
    return out
  }

  clearStage(missionChatId: string, stageId: string, resetBackoff = false): void {
    const key = stageKey(missionChatId, stageId)
    this.clearFallbackTimer(key)
    if (resetBackoff) this.backoffAttempts.delete(key)
    for (const [holderId, set] of this.holderLockWaiters) {
      set.delete(key)
      if (set.size === 0) this.holderLockWaiters.delete(holderId)
    }
    void Promise.resolve(this.deps.cancelMissionWakeups?.(missionChatId, stageId)).catch(
      () => undefined,
    )
  }

  clearMission(missionChatId: string): void {
    const prefix = `${missionChatId}\0`
    for (const [key, timer] of this.fallbackTimers) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer)
        this.fallbackTimers.delete(key)
      }
    }
    for (const key of this.backoffAttempts.keys()) {
      if (key.startsWith(prefix)) this.backoffAttempts.delete(key)
    }
    this.removeHolderWaitersForMission(missionChatId)
    void Promise.resolve(this.deps.cancelMissionWakeups?.(missionChatId)).catch(() => undefined)
  }

  stop(): void {
    for (const timer of this.fallbackTimers.values()) clearTimeout(timer)
    this.fallbackTimers.clear()
    this.holderLockWaiters.clear()
    this.backoffAttempts.clear()
  }

  private removeHolderWaitersForMission(missionChatId: string): void {
    const prefix = `${missionChatId}\0`
    for (const [holderId, set] of this.holderLockWaiters) {
      for (const key of set) {
        if (key.startsWith(prefix)) set.delete(key)
      }
      if (set.size === 0) this.holderLockWaiters.delete(holderId)
    }
  }

  private clearFallbackTimer(key: string): void {
    const existing = this.fallbackTimers.get(key)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.fallbackTimers.delete(key)
    }
  }

  private setFallbackTimer(key: string, fireAtIso: string, onFire: () => void): void {
    const delayMs = Math.max(0, Date.parse(fireAtIso) - this.deps.now().getTime())
    const boundedMs = Math.min(MAX_TIMEOUT_MS, Number.isFinite(delayMs) ? delayMs : 30_000)
    const timer = setTimeout(() => {
      this.fallbackTimers.delete(key)
      onFire()
    }, boundedMs)
    if (typeof timer.unref === 'function') timer.unref()
    this.fallbackTimers.set(key, timer)
  }
}

export interface MissionWakeupRuntimeCtx {
  brokerRoot: string
  now: () => Date
  wakeups: MissionWakeupTracker
  getTaskDetail: (chatId: string, deviceId?: string) => Promise<Record<string, unknown> | null>
  updateLedger: (
    missionChatId: string,
    updater: (prev: MissionLedger) => MissionLedger,
  ) => Promise<MissionLedger>
  onWakeup: (missionChatId: string, stageId: string, reason?: string) => void
}

/** 0-Token 处理单次 `time_gate` 或 `INPLACE_LOCKED` 唤醒，返回是否需要继续推进就绪阶段。 */
export async function executeMissionStageWakeup(
  ctx: MissionWakeupRuntimeCtx,
  missionChatId: string,
  stageId: string,
  reason?: string,
): Promise<{ ledger: MissionLedger | null; shouldDispatch: boolean }> {
  const current = await readMissionLedger(ctx.brokerRoot, missionChatId)
  if (current === null || (current.phase !== 'running' && current.phase !== 'waiting_trigger')) {
    return { ledger: current, shouldDispatch: false }
  }
  const stage = (current.stages ?? []).find(s => s.id === stageId)
  if (stage === undefined || isMissionStageSatisfied(stage)) {
    return { ledger: current, shouldDispatch: false }
  }
  const nowDate = ctx.now()
  const nowIso = nowDate.toISOString()
  if (isTimeGateMissionStage(stage)) {
    const dueAt = stage.timeGate !== undefined ? computeNextTimeGateDueAt(stage.timeGate, nowDate) : null
    if (dueAt !== null) {
      const waitReason = formatTimeGateWaitingReason(stage, dueAt)
      const updated = await ctx.updateLedger(missionChatId, prev =>
        applyTimeGateWaiting(prev, stageId, dueAt, waitReason, nowIso),
      )
      await ctx.wakeups.armTimeGate(missionChatId, stageId, dueAt, waitReason, () => {
        ctx.onWakeup(missionChatId, stageId)
      })
      return { ledger: updated, shouldDispatch: false }
    }
    ctx.wakeups.clearStage(missionChatId, stageId, true)
    const updated = await ctx.updateLedger(missionChatId, prev =>
      applyTimeGateCompleted(prev, stageId, nowIso, reason),
    )
    return { ledger: updated, shouldDispatch: true }
  }
  if (isStageWaitingInplaceLock(stage) || isStageWaitingVerifyBaseline(stage)) {
    ctx.wakeups.clearStage(missionChatId, stageId)
    const updated = await ctx.updateLedger(missionChatId, prev =>
      clearInplaceLockedWaiting(prev, stageId, nowIso),
    )
    return { ledger: updated, shouldDispatch: true }
  }
  return { ledger: current, shouldDispatch: false }
}

/** 启动反熵恢复：重检并重挂所有等待中的 `time_gate` 与 `INPLACE_LOCKED` 退避阶段。 */
export async function reconcileMissionWaitingStages(
  ctx: MissionWakeupRuntimeCtx,
  missionChatId: string,
): Promise<void> {
  const current = await readMissionLedger(ctx.brokerRoot, missionChatId)
  if (current === null || current.stages === undefined) return
  const nowDate = ctx.now()
  const nowIso = nowDate.toISOString()
  for (const stage of current.stages) {
    if (isStageWaitingTimeGate(stage)) {
      const dueAt = stage.timeGate !== undefined ? computeNextTimeGateDueAt(stage.timeGate, nowDate) : null
      if (dueAt === null) {
        ctx.wakeups.clearStage(missionChatId, stage.id, true)
        await ctx.updateLedger(missionChatId, prev => applyTimeGateCompleted(prev, stage.id, nowIso))
      } else {
        const waitReason = formatTimeGateWaitingReason(stage, dueAt)
        if (stage.waitingUntil !== dueAt) {
          await ctx.updateLedger(missionChatId, prev =>
            applyTimeGateWaiting(prev, stage.id, dueAt, waitReason, nowIso),
          )
        }
        await ctx.wakeups.armTimeGate(missionChatId, stage.id, dueAt, waitReason, () => {
          ctx.onWakeup(missionChatId, stage.id)
        })
      }
    } else if (isStageWaitingInplaceLock(stage) && stage.waitingHolderChatId !== undefined) {
      const holderDetail = await ctx.getTaskDetail(stage.waitingHolderChatId).catch(() => null)
      const holderReleased =
        holderDetail === null ||
        holderDetail.archived === true ||
        (holderDetail.turnState === 'idle' && !hasActiveBackgroundWorkOrDecision(holderDetail))
      if (holderReleased) {
        ctx.wakeups.clearStage(missionChatId, stage.id)
        await ctx.updateLedger(missionChatId, prev =>
          clearInplaceLockedWaiting(prev, stage.id, nowIso),
        )
      } else {
        const retryAtIso =
          stage.waitingUntil !== undefined && Date.parse(stage.waitingUntil) > nowDate.getTime()
            ? stage.waitingUntil
            : new Date(nowDate.getTime() + computeInplaceBackoffMs(1)).toISOString()
        const holderTitle =
          typeof holderDetail.title === 'string' && holderDetail.title.length > 0
            ? holderDetail.title
            : stage.waitingHolderChatId
        const waitReason = formatInplaceBackoffWaitingReason(
          stage.title,
          stage.waitingHolderChatId,
          holderTitle,
          retryAtIso,
        )
        await ctx.wakeups.armInplaceBackoff(
          missionChatId,
          stage.id,
          stage.waitingHolderChatId,
          retryAtIso,
          waitReason,
          () => {
            ctx.onWakeup(missionChatId, stage.id, '退避定时兜底重试')
          },
        )
      }
    } else if (isStageWaitingVerifyBaseline(stage) && stage.waitingUntil !== undefined) {
      if (Date.parse(stage.waitingUntil) <= nowDate.getTime()) {
        ctx.wakeups.clearStage(missionChatId, stage.id)
        await ctx.updateLedger(missionChatId, prev =>
          clearInplaceLockedWaiting(prev, stage.id, nowIso),
        )
      } else {
        const waitReason = current.waitingReason ?? '等待远端基线同步后重试验收'
        await ctx.wakeups.armVerifyBaselineBackoff(
          missionChatId,
          stage.id,
          stage.waitingUntil,
          waitReason,
          () => {
            ctx.onWakeup(missionChatId, stage.id, '远端基线同步退避重试')
          },
        )
      }
    }
  }
}

/** 0-Token 调度单个 `time_gate` 阶段，返回 `'completed'`（已放行）或 `'waiting'`（已挂起）。 */
export async function dispatchTimeGateStage(
  ctx: MissionWakeupRuntimeCtx,
  missionChatId: string,
  stage: MissionStage,
): Promise<{ ledger: MissionLedger; status: 'completed' | 'waiting' }> {
  const nowDate = ctx.now()
  const nowIso = nowDate.toISOString()
  const dueAt = stage.timeGate !== undefined ? computeNextTimeGateDueAt(stage.timeGate, nowDate) : null
  if (dueAt === null) {
    const ledger = await ctx.updateLedger(missionChatId, prev =>
      applyTimeGateCompleted(prev, stage.id, nowIso),
    )
    return { ledger, status: 'completed' }
  }
  const waitReason = formatTimeGateWaitingReason(stage, dueAt)
  const ledger = await ctx.updateLedger(missionChatId, prev =>
    applyTimeGateWaiting(prev, stage.id, dueAt, waitReason, nowIso),
  )
  await ctx.wakeups.armTimeGate(missionChatId, stage.id, dueAt, waitReason, () => {
    ctx.onWakeup(missionChatId, stage.id)
  })
  return { ledger, status: 'waiting' }
}

/** 处理 `INPLACE_LOCKED` 派发冲突：不判失败、不增 failureCount，挂起 `waiting_trigger` 与双重 0-Token 唤醒。 */
export async function scheduleInplaceLockedBackoff(
  ctx: MissionWakeupRuntimeCtx,
  missionChatId: string,
  stage: MissionStage,
  holderChatId: string,
  holderTitle: string,
): Promise<MissionLedger> {
  const nowDate = ctx.now()
  const nowIso = nowDate.toISOString()
  const attempt = ctx.wakeups.nextBackoffAttempt(missionChatId, stage.id)
  const retryAtIso = new Date(nowDate.getTime() + computeInplaceBackoffMs(attempt)).toISOString()
  const waitReason = formatInplaceBackoffWaitingReason(
    stage.title,
    holderChatId,
    holderTitle,
    retryAtIso,
  )
  const ledger = await ctx.updateLedger(missionChatId, prev =>
    applyInplaceLockedWaiting(prev, stage.id, holderChatId, retryAtIso, waitReason, nowIso),
  )
  await ctx.wakeups.armInplaceBackoff(
    missionChatId,
    stage.id,
    holderChatId,
    retryAtIso,
    waitReason,
    () => {
      ctx.onWakeup(missionChatId, stage.id, '退避定时兜底重试')
    },
  )
  return ledger
}
