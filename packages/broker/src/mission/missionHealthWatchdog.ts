import { isMissionStageSatisfied, type MissionLedger } from '@starhive/protocol'

import { readMissionLedger } from '../chat/storage/missionStore.js'
import { countActiveMissionStages } from './ledgerTransitions.js'
import {
  hasWaitingMissionStages,
  isStageWaitingInplaceLock,
  isStageWaitingTimeGate,
  isStageWaitingVerifyBaseline,
} from './missionWakeup.js'
import {
  hasActiveBackgroundWorkOrDecision,
  hasUnmergedOpenPr,
} from './prStageGuard.js'
import { buildStalledMissionPauseReason } from './reconcile.js'

/**
 * 轻量级 0-Token Mission 健康看门狗（合并 idle-no-PR 复检与 O(active) 周期自愈）：
 * - 仅在存在活跃阶段任务或活跃（`running`/`waiting_trigger`）Mission 时启动 60s 周期巡检（零空闲轮询风暴）；
 * - 统一管理 20s 首次防抖、30s 限流重试与 60s 周期兜底（超期 `waiting_trigger`、空转 `running && activeChildCount===0`、活跃 `pr_merged` idle-no-PR）；
 * - 支持单测注入时钟与显式触发 `runTick()`。
 */
export class IdlePrStageWatchdog {
  private readonly stageTimers = new Map<string, NodeJS.Timeout>()
  private readonly transientRetries = new Map<string, number>()
  private readonly firstIdleSeenAt = new Map<string, number>()
  private intervalTimer: NodeJS.Timeout | null = null
  private ticking = false

  constructor(
    private readonly opts: {
      now: () => Date
      intervalMs: number
      graceMs: number
      onPeriodicTick: () => Promise<void>
    },
  ) {}

  syncActiveState(hasActiveWork: boolean): void {
    if (hasActiveWork) {
      if (this.intervalTimer === null) {
        const timer = setInterval(() => {
          void this.runTick()
        }, Math.max(10, this.opts.intervalMs))
        if (typeof timer.unref === 'function') timer.unref()
        this.intervalTimer = timer
      }
    } else if (this.intervalTimer !== null) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
      this.firstIdleSeenAt.clear()
    }
  }

  async runTick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      await this.opts.onPeriodicTick()
    } finally {
      this.ticking = false
    }
  }

  recordIdleObservation(chatId: string, isIdleWithoutPr: boolean): boolean {
    if (!isIdleWithoutPr) {
      this.firstIdleSeenAt.delete(chatId)
      return false
    }
    const nowMs = this.opts.now().getTime()
    const first = this.firstIdleSeenAt.get(chatId)
    if (first === undefined) {
      this.firstIdleSeenAt.set(chatId, nowMs)
      return this.opts.graceMs <= 0
    }
    return nowMs - first >= this.opts.graceMs
  }

  nextTransientRetry(missionChatId: string, stageId: string): number {
    const key = `${missionChatId}\0${stageId}`
    const next = (this.transientRetries.get(key) ?? 0) + 1
    this.transientRetries.set(key, next)
    return next
  }

  armStageRecheck(
    missionChatId: string,
    stageId: string,
    delayMs: number,
    onFire: () => void,
  ): void {
    const key = `${missionChatId}\0${stageId}`
    if (this.stageTimers.has(key)) return
    const timer = setTimeout(() => {
      this.stageTimers.delete(key)
      onFire()
    }, Math.max(0, delayMs))
    if (typeof timer.unref === 'function') timer.unref()
    this.stageTimers.set(key, timer)
  }

  clearStage(missionChatId: string, stageId: string, chatId?: string): void {
    const key = `${missionChatId}\0${stageId}`
    const existing = this.stageTimers.get(key)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.stageTimers.delete(key)
    }
    this.transientRetries.delete(key)
    if (chatId !== undefined) this.firstIdleSeenAt.delete(chatId)
  }

  clearTask(chatId: string): void {
    this.firstIdleSeenAt.delete(chatId)
  }

  clearMission(missionChatId: string): void {
    const prefix = `${missionChatId}\0`
    for (const [key, timer] of this.stageTimers) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer)
        this.stageTimers.delete(key)
      }
    }
    for (const key of this.transientRetries.keys()) {
      if (key.startsWith(prefix)) this.transientRetries.delete(key)
    }
  }

  stop(): void {
    if (this.intervalTimer !== null) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
    for (const timer of this.stageTimers.values()) clearTimeout(timer)
    this.stageTimers.clear()
    this.transientRetries.clear()
    this.firstIdleSeenAt.clear()
  }
}

export { IdlePrStageWatchdog as MissionHealthWatchdog }

/** 扫描当前绑定的活跃 `pr_merged` 阶段任务，命中长期 `idle` 且无 PR 时触发 0-Token 兜底复检。 */
export async function scanIdlePrStagesWatchdog(args: {
  brokerRoot: string
  stopped: () => boolean
  bindings: ReadonlyArray<[string, { missionChatId: string; stageId: string }]>
  watchdog: IdlePrStageWatchdog
  getTaskDetail: (chatId: string, deviceId?: string) => Promise<Record<string, unknown> | null>
  triggerRecheck: (chatId: string) => Promise<void>
}): Promise<void> {
  for (const [chatId, binding] of args.bindings) {
    if (args.stopped()) break
    const ledger = await readMissionLedger(args.brokerRoot, binding.missionChatId).catch(() => null)
    if (ledger === null || (ledger.phase !== 'running' && ledger.phase !== 'waiting_trigger')) continue
    const stage = (ledger.stages ?? []).find(s => s.id === binding.stageId)
    if (
      stage === undefined ||
      stage.chatId !== chatId ||
      stage.status !== 'running' ||
      stage.advanceOn !== 'pr_merged'
    ) {
      args.watchdog.clearTask(chatId)
      continue
    }
    const detail = await args.getTaskDetail(chatId, stage.deviceId)
    const isIdleNoPr =
      detail !== null &&
      detail.turnState === 'idle' &&
      !hasActiveBackgroundWorkOrDecision(detail) &&
      !hasUnmergedOpenPr(detail, stage)
    if (args.watchdog.recordIdleObservation(chatId, isIdleNoPr)) {
      await args.triggerRecheck(chatId).catch(() => undefined)
    }
  }
}

/**
 * O(active) 0-Token 健康巡检：
 * 1. 超期 `waiting_trigger`（`waitingUntil <= now` 的 time_gate / INPLACE_LOCKED / Pre-Verify 基线退避）→ 触发唤醒自愈；
 * 2. 空转 `running && activeStages === 0`（无活跃子任务且存在未满足阶段）→ 触发不变量对账与派发自愈；
 * 3. 已进入终态/暂停的 Mission 自动移出活跃监控集。
 */
export async function scanActiveMissionsHealthWatchdog(args: {
  brokerRoot: string
  nowMs: number
  stopped: () => boolean
  missionIds: readonly string[]
  onMissionInactive: (missionChatId: string) => void
  onExpiredWaitingStage: (missionChatId: string, stageId: string) => Promise<void>
  onStalledRunningMission: (missionChatId: string) => Promise<void>
}): Promise<void> {
  for (const missionChatId of args.missionIds) {
    if (args.stopped()) break
    const ledger = await readMissionLedger(args.brokerRoot, missionChatId).catch(() => null)
    if (
      ledger === null ||
      ledger.stages === undefined ||
      ledger.stages.length === 0 ||
      (ledger.phase !== 'running' && ledger.phase !== 'waiting_trigger')
    ) {
      args.onMissionInactive(missionChatId)
      continue
    }

    let triggeredWakeup = false
    for (const stage of ledger.stages) {
      if (args.stopped()) break
      const isWaiting =
        isStageWaitingTimeGate(stage) ||
        isStageWaitingInplaceLock(stage) ||
        isStageWaitingVerifyBaseline(stage)
      if (!isWaiting) continue
      const dueMs = stage.waitingUntil !== undefined ? Date.parse(stage.waitingUntil) : Number.NaN
      if (!Number.isFinite(dueMs) || dueMs <= args.nowMs) {
        triggeredWakeup = true
        await args.onExpiredWaitingStage(missionChatId, stage.id).catch(() => undefined)
      }
    }

    if (triggeredWakeup || args.stopped()) continue

    if (
      ledger.phase === 'running' &&
      !ledger.stages.every(isMissionStageSatisfied) &&
      countActiveMissionStages(ledger) === 0
    ) {
      await args.onStalledRunningMission(missionChatId).catch(() => undefined)
    }
  }
}

/**
 * 强化 `phase === 'running' && activeStages === 0` 不变量：
 * - 无任何等待阶段 → Fail-Closed 暂停；
 * - 存在已超期等待阶段 → 清理/对账等待态并重跑一轮派发；
 * - 仅存在未超期未来等待阶段 → 回切 `waiting_trigger` 并补挂唤醒触发器/兜底定时器；
 * - 其余异常畸形态 → Fail-Closed 暂停。
 */
export async function enforceRunningMissionInvariant(args: {
  ledger: MissionLedger
  nowMs: number
  nowIso: string
  allowExpiredWaitingRecovery: boolean
  reconcileWaitingStages: () => Promise<void>
  retryDispatch: () => Promise<MissionLedger>
  restoreWaitingTrigger: (nowIso: string) => Promise<MissionLedger>
  pauseMission: (reason: string) => Promise<MissionLedger>
}): Promise<MissionLedger> {
  const { ledger, nowMs, nowIso, allowExpiredWaitingRecovery } = args
  const finalStages = ledger.stages ?? []
  if (
    ledger.phase !== 'running' ||
    finalStages.length === 0 ||
    finalStages.every(isMissionStageSatisfied) ||
    countActiveMissionStages(ledger) > 0
  ) {
    return ledger
  }
  if (!hasWaitingMissionStages(ledger)) {
    return await args.pauseMission(buildStalledMissionPauseReason(ledger))
  }
  const waitingStages = finalStages.filter(
    s =>
      isStageWaitingTimeGate(s) ||
      isStageWaitingInplaceLock(s) ||
      isStageWaitingVerifyBaseline(s),
  )
  const hasExpired = waitingStages.some(
    s => s.waitingUntil === undefined || Date.parse(s.waitingUntil) <= nowMs,
  )
  if (hasExpired && allowExpiredWaitingRecovery) {
    await args.reconcileWaitingStages()
    return await args.retryDispatch()
  }
  const hasFuture = waitingStages.some(
    s => s.waitingUntil !== undefined && Date.parse(s.waitingUntil) > nowMs,
  )
  if (hasFuture) {
    const restored = await args.restoreWaitingTrigger(nowIso)
    await args.reconcileWaitingStages()
    return restored
  }
  return await args.pauseMission(buildStalledMissionPauseReason(ledger))
}
