import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  DEFAULT_MISSION_MAX_STAGE_FAILURES, findReadyMissionStages, isMissionStageSatisfied, parseInplaceLockedError, validateMissionAcceptanceCriteria, validateMissionStagesDag,
  type BrokerEvtBody, type MissionAcceptanceCriterionInput, type MissionLedger, type MissionProgress, type MissionStage, type MissionStageInput, type TaskRemoteStatus,
} from '@starhive/protocol'

import { patchChatMeta, readChatMeta } from '../chat/log.js'
import type { TaskStalledNotice } from '../chat/managerParts/types.js'
import { patchMissionLedger, readMissionLedger } from '../chat/storage/missionStore.js'
import { silentLogger, type Logger } from '../log.js'
import { applyExpandedBudgetWithAudit, resolveMissionBudgetExpansion, type MissionBudgetExpansionPolicy } from './budgetExpansion.js'
import { areStageArtifactsEqual, extractDeliveryAlertFromDetail, extractStageArtifactsFromDetail } from './contextBuilder.js'
import { applyMissionCancelled, applyMissionCompleted, applyMissionPaused, applyMissionResumed, applyMissionStart, applyStageDispatched, applyStageDone, applyStageSkipped, applyStageSnapshot, computeMissionProgress, countActiveMissionStages, mapMissionStage } from './ledgerTransitions.js'
import { dispatchTimeGateStage, executeMissionStageWakeup, hasWaitingMissionStages, isStageWaitingInplaceLock, isStageWaitingVerifyBaseline, MissionWakeupTracker, reconcileMissionWaitingStages, scheduleInplaceLockedBackoff, type MissionWakeupRuntimeCtx } from './missionWakeup.js'
import { enforceRunningMissionInvariant, IdlePrStageWatchdog, scanActiveMissionsHealthWatchdog, scanIdlePrStagesWatchdog } from './missionHealthWatchdog.js'
import { downgradeCompletedInplaceStageIfNeeded, prepareNonGitMissionStages, resolveStageEffectiveAutoApplyCopy } from './nonGitHandoff.js'
import { applyStageNoOpSkipped, assertGitRemotePrStagesAdvanceOn, DEFAULT_IDLE_NO_PR_DEBOUNCE_MS, DEFAULT_IDLE_NO_PR_TRANSIENT_RETRY_MS, DEFAULT_IDLE_NO_PR_WATCHDOG_GRACE_MS, DEFAULT_IDLE_NO_PR_WATCHDOG_INTERVAL_MS } from './prStageGuard.js'
import { handleStageArchivedSignalLocked, handleStageCompletedSignalLocked, runPreVerifyBarrier, type IdlePrSignalRuntimeCtx } from './prStageRuntime.js'
import { buildStalledMissionPauseReason, extractReconcileSignal, extractSignalsFromRemoteStatus, hasActiveBackgroundWorkOrDecision, reconcileStagesForResume } from './reconcile.js'
import { releasePlanTaskMissionLock } from './ownerPlanBinding.js'
import { buildStageStalledNotification } from './ownerPlanNotify.js'
import { planMissionStageUpdates } from './stageUpdateGuard.js'
import { isTimeGateMissionStage } from './timeGate.js'
import type { MissionRunnerDeps, MissionRunnerNotification, MissionTaskSignal } from './types.js'
import { planRerunVerify, planVerifyAutoFix } from './verifyAutoFix.js'
import { prepareStageDispatchInput } from './verifyStageBuilder.js'

interface StageBinding { missionChatId: string; stageId: string }

/**
 * Broker 确定性 0-Token 多阶段 MissionRunner：
 * - 严守 Origin Gate，全程在 Broker 确定性状态机内运行，不唤醒后台 LLM 写权；
 * - 订阅任务事件自动推进 DAG 下一阶段、注入上游产出上下文、强制 fetchRemote 同步远端基线；
 * - 消费 PR #1 deliveryOverride 底座并内置重启恢复、熔断暂停与断点续跑护栏。
 */
export class MissionRunner {
  private readonly now: () => Date
  private readonly logger: Logger
  private readonly taskToStage = new Map<string, StageBinding>()
  private readonly activeMissionIds = new Set<string>()
  private readonly missionLocks = new Map<string, Promise<unknown>>()
  private readonly wakeups: MissionWakeupTracker
  private readonly idleWatchdog: IdlePrStageWatchdog
  private started = false
  private stopped = false

  constructor(private readonly deps: MissionRunnerDeps) {
    this.now = deps.now ?? (() => new Date())
    this.logger = deps.logger ?? silentLogger
    this.wakeups = new MissionWakeupTracker({
      now: this.now,
      ...(deps.scheduleMissionWakeup !== undefined ? { scheduleMissionWakeup: deps.scheduleMissionWakeup } : {}),
      ...(deps.cancelMissionWakeups !== undefined ? { cancelMissionWakeups: deps.cancelMissionWakeups } : {}),
    })
    this.idleWatchdog = new IdlePrStageWatchdog({
      now: this.now,
      intervalMs: deps.idleNoPrWatchdogIntervalMs ?? DEFAULT_IDLE_NO_PR_WATCHDOG_INTERVAL_MS,
      graceMs: deps.idleNoPrWatchdogGraceMs ?? DEFAULT_IDLE_NO_PR_WATCHDOG_GRACE_MS,
      onPeriodicTick: () => this.runIdleNoPrWatchdogTick(),
    })
  }

  async start(): Promise<void> { if (this.started) return; this.started = true; this.stopped = false; await this.recoverOnStart(); await this.deps.autoRecycler?.scanPendingOnStart().catch(() => undefined) }
  stop(): void { this.stopped = true; this.started = false; this.wakeups.stop(); this.idleWatchdog.stop(); this.deps.autoRecycler?.stop() }
  async validateProjectStages(stages: readonly MissionStageInput[]): Promise<void> { await assertGitRemotePrStagesAdvanceOn(stages, this.deps.inspectProject) }
  async runIdleNoPrWatchdogTick(): Promise<void> {
    if (this.stopped) return
    if (this.taskToStage.size > 0) {
      await scanIdlePrStagesWatchdog({ brokerRoot: this.deps.brokerRoot, stopped: () => this.stopped, bindings: [...this.taskToStage.entries()], watchdog: this.idleWatchdog, getTaskDetail: (id, devId) => this.safeGetTaskDetail(id, devId), triggerRecheck: async chatId => { await this.onTaskSignal({ chatId, event: 'completed', skipDebounce: true }) } })
    }
    if (this.activeMissionIds.size > 0) {
      await scanActiveMissionsHealthWatchdog({
        brokerRoot: this.deps.brokerRoot, nowMs: this.now().getTime(), stopped: () => this.stopped, missionIds: [...this.activeMissionIds],
        onMissionInactive: id => { this.activeMissionIds.delete(id); this.syncWatchdogActiveState() },
        onExpiredWaitingStage: async (id, stageId) => { await this.handleMissionWakeup(id, stageId, '健康看门狗检测到等待超期，自动唤醒恢复') },
        onStalledRunningMission: async id => { await this.withMissionLock(id, async () => { await reconcileMissionWaitingStages(this.wakeupCtx(), id); await this.dispatchReadyStagesLocked(id) }) },
      })
    }
  }

  /** 启动时扫描所有未完结的多阶段 Mission，重建事件绑定、对账停机期间状态并恢复就绪阶段。 */
  async recoverOnStart(): Promise<number> {
    let entries: string[]
    try { entries = await readdir(join(resolve(this.deps.brokerRoot), 'state', 'chats')) } catch { return 0 }
    let recovered = 0
    for (const missionChatId of entries) {
      if (this.stopped) break
      const ledger = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (ledger === null || ledger.stages === undefined || ledger.stages.length === 0) continue
      if (ledger.phase === 'completed' || ledger.phase === 'cancelled') continue
      this.reindexMissionStages(missionChatId, ledger); recovered += 1
      if (ledger.phase === 'running' || ledger.phase === 'waiting_trigger') {
        await this.withMissionLock(missionChatId, async () => {
          await this.reconcileRunningStagesLocked(missionChatId)
          await reconcileMissionWaitingStages(this.wakeupCtx(), missionChatId)
          const latest = await readMissionLedger(this.deps.brokerRoot, missionChatId)
          if (latest !== null) {
            const stamp = this.now().toISOString()
            for (const s of latest.stages ?? []) if (s.status === 'completed') await downgradeCompletedInplaceStageIfNeeded({ brokerRoot: this.deps.brokerRoot, ledger: latest, stage: s, nowIso: stamp })
          }
          await this.dispatchReadyStagesLocked(missionChatId)
        })
      }
    }
    return recovered
  }

  /** 启动一个处于 planning/paused 状态的多阶段 Mission，校验 DAG 并派发所有入口就绪阶段。 */
  async startMission(missionChatId: string): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      const stages = current.stages ?? []
      if (stages.length === 0) throw new Error(`Mission ${missionChatId} 未定义多阶段 DAG`)
      const dag = validateMissionStagesDag(stages, current.deliveryOverride !== undefined ? { missionDeliveryOverride: current.deliveryOverride } : undefined)
      if (!dag.ok) throw new Error(dag.error)
      const rtm = validateMissionAcceptanceCriteria(current.acceptanceCriteria, stages)
      if (!rtm.ok) throw new Error(rtm.error)
      if (current.phase === 'completed' || current.phase === 'cancelled') throw new Error(`Mission ${missionChatId} 已处于终态 (${current.phase})，无法启动`)
      await assertGitRemotePrStagesAdvanceOn(stages, this.deps.inspectProject)
      const nowIso = this.now().toISOString()
      const prepared = await prepareNonGitMissionStages(stages, this.deps.inspectProject, nowIso)
      const updated = await this.updateLedger(missionChatId, prev => applyMissionStart(prepared.changed ? { ...prev, stages: prepared.stages } : prev, nowIso))
      this.reindexMissionStages(missionChatId, updated)
      return await this.dispatchReadyStagesLocked(missionChatId)
    })
  }

  isStageTask(chatId: string): boolean { return this.taskToStage.has(chatId) }
  onUserChatSend(chatId: string): void { if (!this.stopped) this.deps.autoRecycler?.onUserMessage?.(chatId) }
  async onTaskSignal(signal: MissionTaskSignal): Promise<boolean> {
    if (this.stopped) return false
    const binding = this.taskToStage.get(signal.chatId)
    return binding === undefined ? false : this.withMissionLock(binding.missionChatId, () => this.handleStageSignalLocked(binding.missionChatId, binding.stageId, signal))
  }

  /** 适配器：从 Broker `chat.event` 提取任务完成/错误信号，并透传给自动回收器与 INPLACE_LOCKED 持锁释放监听。 */
  async onChatEvent(body: BrokerEvtBody<'chat.event'>): Promise<void> {
    if (this.stopped || body.subscriptionId !== undefined) return
    this.deps.autoRecycler?.onChatEvent?.(body)
    const ev = body.event
    const isTerminalToolCall = ev.type === 'tool_call' && (ev.status === 'succeeded' || ev.status === 'failed' || ev.status === 'cancelled')
    const isIdleOrToolDone = (ev.type === 'turn_state' && ev.state === 'idle') || isTerminalToolCall
    const isHardTerminal = (ev.type === 'turn_state' && ev.state === 'interrupted') || ev.type === 'error'
    const waiters = this.wakeups.getWaitersForHolder(body.chatId)
    let cachedDetail: Record<string, unknown> | null | undefined
    const getDetailOnce = async (): Promise<Record<string, unknown> | null> => (cachedDetail === undefined ? (cachedDetail = await this.safeGetTaskDetail(body.chatId)) : cachedDetail)
    if (waiters.length > 0 && (isHardTerminal || isIdleOrToolDone)) {
      const canRelease = isHardTerminal || await getDetailOnce().then(d => d === null || (d.turnState === 'idle' && !hasActiveBackgroundWorkOrDecision(d)))
      if (canRelease) for (const waiter of waiters) await this.handleMissionWakeup(waiter.missionChatId, waiter.stageId, '持锁任务已结束')
    }
    if (!this.taskToStage.has(body.chatId)) return
    if (ev.type === 'turn_state' && ev.state === 'idle') {
      if (!hasActiveBackgroundWorkOrDecision(await getDetailOnce())) await this.onTaskSignal({ chatId: body.chatId, event: 'completed' })
    } else if (isTerminalToolCall) {
      const detail = await getDetailOnce()
      if (detail !== null && detail.turnState === 'idle' && !hasActiveBackgroundWorkOrDecision(detail)) await this.onTaskSignal({ chatId: body.chatId, event: 'completed' })
    } else if (ev.type === 'turn_state' && ev.state === 'interrupted') {
      await this.onTaskSignal({ chatId: body.chatId, event: 'error', reason: typeof ev.reason === 'string' && ev.reason.length > 0 ? `阶段子任务已中断（${ev.reason}）` : '阶段子任务已中断（interrupted）', terminal: true })
    } else if (ev.type === 'error') {
      await this.onTaskSignal({ chatId: body.chatId, event: 'error', reason: typeof ev.message === 'string' ? ev.message : '任务执行出错' })
    }
  }

  /** 旁路接收 StallWatchdog critical 停滞告警并透出告警通知（不强杀任务，坚持 Fail-Closed）。 */
  async onTaskStalled(notice: TaskStalledNotice): Promise<void> {
    if (this.stopped) return
    const binding = this.taskToStage.get(notice.chatId)
    if (binding === undefined) return
    await this.withMissionLock(binding.missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, binding.missionChatId)
      if (current === null || (current.phase !== 'running' && current.phase !== 'waiting_trigger')) return
      const stage = (current.stages ?? []).find(s => s.id === binding.stageId)
      if (stage === undefined || stage.chatId !== notice.chatId || isMissionStageSatisfied(stage)) return
      this.emitNotification(buildStageStalledNotification({ missionChatId: binding.missionChatId, ledger: current, stage, notice, progress: computeMissionProgress(current) }))
    })
  }

  async onTaskRemoteStatus(chatId: string, status: TaskRemoteStatus): Promise<void> {
    if (this.stopped || !this.taskToStage.has(chatId)) return
    for (const signal of extractSignalsFromRemoteStatus(chatId, status)) await this.onTaskSignal(signal)
  }

  async onTaskArchived(chatId: string): Promise<void> {
    if (this.stopped) return
    void this.deps.autoRecycler?.onTaskArchived(chatId).catch(() => undefined)
    for (const waiter of this.wakeups.getWaitersForHolder(chatId)) await this.handleMissionWakeup(waiter.missionChatId, waiter.stageId, '持锁任务已归档')
    if (this.taskToStage.has(chatId)) await this.onTaskSignal({ chatId, event: 'archived' })
  }

  async handleMissionWakeup(missionChatId: string, stageId: string, reason?: string): Promise<MissionLedger | null> {
    if (this.stopped) return null
    return this.withMissionLock(missionChatId, async () => {
      const res = await executeMissionStageWakeup(this.wakeupCtx(), missionChatId, stageId, reason)
      return res.shouldDispatch ? await this.dispatchReadyStagesLocked(missionChatId) : res.ledger
    })
  }

  async onTaskCopyApplied(chatId: string): Promise<void> { if (!this.stopped && this.taskToStage.has(chatId)) await this.onTaskSignal({ chatId, event: 'copy_applied' }) }
  async pauseMission(missionChatId: string, reason = '用户手动暂停 Mission'): Promise<MissionLedger> { return this.withMissionLock(missionChatId, () => this.pauseMissionLocked(missionChatId, reason)) }

  /** 断点续跑：先对账已有子任务远端状态再决策恢复或重试，严防重复建 PR 与空转（支持受控原子扩容 maxChildTasks）。 */
  async resumeMission(
    missionChatId: string,
    options?: { retryFailedStages?: boolean; stageId?: string; maxChildTasks?: number; reason?: string; budgetExpansionPolicy?: MissionBudgetExpansionPolicy },
  ): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      if (current.phase === 'completed' || current.phase === 'cancelled') throw new Error(`Mission ${missionChatId} 已处于终态 (${current.phase})，无法续跑`)
      const expansion = resolveMissionBudgetExpansion({ ledger: current, ...(options?.maxChildTasks !== undefined ? { requestedMaxChildTasks: options.maxChildTasks } : {}), ...(options?.budgetExpansionPolicy !== undefined ? { policy: options.budgetExpansionPolicy } : {}), ...(options?.reason !== undefined ? { reason: options.reason } : {}) })
      const retryFailed = options?.retryFailedStages ?? true
      const targetStageId = options?.stageId?.trim() || undefined
      const nowIso = this.now().toISOString()
      const applyBudget = (base: MissionLedger): MissionLedger => applyExpandedBudgetWithAudit({ ledger: base, expansion, missionChatId, action: 'resume', ...(options?.budgetExpansionPolicy !== undefined ? { policy: options.budgetExpansionPolicy } : {}), ...(options?.reason !== undefined ? { reason: options.reason } : {}), nowIso, logger: this.logger })
      this.wakeups.clearMission(missionChatId); this.idleWatchdog.clearMission(missionChatId)
      const { nextStages, blockingReasons, unbindChatIds, recycleNoOpChatIds } = await reconcileStagesForResume({ stages: current.stages ?? [], retryFailed, ...(targetStageId !== undefined ? { targetStageId } : {}), ...(current.acceptanceCriteria !== undefined ? { acceptanceCriteria: current.acceptanceCriteria } : {}), nowIso, fetchDetail: (id, devId) => this.safeRefreshAndGetDetail(id, devId) })
      const allDone = nextStages.length > 0 && nextStages.every(isMissionStageSatisfied)
      const hasActiveOrReady = nextStages.some(s => s.status === 'running' || s.status === 'pr_open') || (current.budget.autoAdvanceEnabled && findReadyMissionStages(nextStages).length > 0)
      if (!allDone && blockingReasons.length > 0 && !hasActiveOrReady) {
        const paused = await this.updateLedger(missionChatId, prev => applyBudget(applyMissionPaused({ ...prev, stages: nextStages }, blockingReasons[0]!, nowIso)))
        for (const id of unbindChatIds) this.unbindStageTask(id)
        this.reindexMissionStages(missionChatId, paused); return paused
      }
      const updated = await this.updateLedger(missionChatId, prev => applyBudget(applyMissionResumed({ ...prev, stages: nextStages }, nowIso)))
      for (const id of unbindChatIds) this.unbindStageTask(id)
      this.reindexMissionStages(missionChatId, updated)
      for (const chatId of recycleNoOpChatIds) { const s = (updated.stages ?? []).find(st => st.chatId === chatId); await this.markNonPrStageForRecycleLocked(chatId, s?.deviceId, updated.ownerBotId, nowIso) }
      for (const s of updated.stages ?? []) if (s.status === 'completed') await downgradeCompletedInplaceStageIfNeeded({ brokerRoot: this.deps.brokerRoot, ledger: updated, stage: s, nowIso })
      return await this.dispatchReadyStagesLocked(missionChatId)
    })
  }

  /** 取消 Mission，可选停止仍在运行的子阶段任务。 */
  async cancelMission(missionChatId: string, reason = '用户取消 Mission'): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      await this.stopStageTasks((current.stages ?? []).filter(s => (s.status === 'running' || s.status === 'pr_open') && s.chatId !== undefined), 'cancel')
      const nowIso = this.now().toISOString()
      const updated = await this.updateLedger(missionChatId, prev => applyMissionCancelled(prev, reason, nowIso))
      this.clearMissionBindings(missionChatId); this.wakeups.clearMission(missionChatId)
      this.emitNotification({ kind: 'mission_cancelled', missionChatId, reason, progress: computeMissionProgress(updated), ledger: updated, at: nowIso, summary: `Mission「${updated.goal.slice(0, 80)}」已取消：${reason}`, ...(updated.ownerBotId !== undefined ? { ownerBotId: updated.ownerBotId } : {}), ...(updated.ownerPlanChatId !== undefined ? { ownerPlanChatId: updated.ownerPlanChatId } : {}) })
      return updated
    })
  }

  /** 跳过指定阶段；先停止活跃子任务释放锁，若 Mission 正在运行则评估并推进后续就绪阶段。 */
  async skipStage(missionChatId: string, stageId: string, reason = '手动跳过阶段'): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      const target = (current.stages ?? []).find(s => s.id === stageId)
      if (target === undefined) throw new Error(`未找到阶段：${stageId}`)
      if (isMissionStageSatisfied(target)) return current
      const nowIso = this.now().toISOString()
      const latestDetail = target.chatId !== undefined ? await this.safeGetTaskDetail(target.chatId, target.deviceId) : null
      const latestExtracted = extractStageArtifactsFromDetail(latestDetail, target.artifacts)
      if (target.chatId !== undefined) await this.stopStageTasks([target], 'skipStage')
      this.wakeups.clearStage(missionChatId, stageId); this.idleWatchdog.clearStage(missionChatId, stageId, target.chatId)
      const updated = await this.updateLedger(missionChatId, prev => applyStageSkipped(prev, stageId, reason, latestExtracted.artifacts, nowIso, hasWaitingMissionStages))
      if (target.chatId !== undefined) this.unbindStageTask(target.chatId)
      return updated.phase === 'running' ? await this.dispatchReadyStagesLocked(missionChatId) : updated
    })
  }

  /** 原子重跑终态验收：停并跳过未完成 `verify-fix-*`、重置 `__verify__` 依赖并恢复立即派发（支持受控原子扩容 maxChildTasks）。 */
  async rerunVerify(missionChatId: string, reason?: string, options?: { maxChildTasks?: number; budgetExpansionPolicy?: MissionBudgetExpansionPolicy }): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      const nowIso = this.now().toISOString()
      const plan = planRerunVerify({ ledger: current, nowIso, ...(reason !== undefined ? { reason } : {}) })
      const expansion = resolveMissionBudgetExpansion({ ledger: current, ...(options?.maxChildTasks !== undefined ? { requestedMaxChildTasks: options.maxChildTasks } : {}), ...(options?.budgetExpansionPolicy !== undefined ? { policy: options.budgetExpansionPolicy } : {}), ...(reason !== undefined ? { reason } : {}) })
      await this.stopStageTasks(plan.stagesToStop, 'rerunVerify')
      this.wakeups.clearMission(missionChatId); this.idleWatchdog.clearMission(missionChatId)
      const nextLedger = applyExpandedBudgetWithAudit({ ledger: plan.nextLedger, expansion, missionChatId, action: 'rerun_verify', ...(options?.budgetExpansionPolicy !== undefined ? { policy: options.budgetExpansionPolicy } : {}), ...(reason !== undefined ? { reason } : {}), nowIso, logger: this.logger })
      const updated = await this.updateLedger(missionChatId, () => nextLedger)
      for (const id of plan.unbindChatIds) this.unbindStageTask(id)
      this.reindexMissionStages(missionChatId, updated)
      return await this.dispatchReadyStagesLocked(missionChatId)
    })
  }

  async getMissionProgress(missionChatId: string): Promise<MissionProgress | null> { const ledger = await readMissionLedger(this.deps.brokerRoot, missionChatId); return ledger !== null ? computeMissionProgress(ledger) : null }

  /** 动态改图：仅允许在 planning / paused 态修改 pending / failed 阶段，严禁篡改已运行/已合并阶段。 */
  async updateMissionStages(
    missionChatId: string,
    incomingStages: readonly MissionStageInput[],
    options?: { acceptanceCriteria?: readonly MissionAcceptanceCriterionInput[]; validateChangedStages?: (changed: readonly MissionStageInput[], ledger: MissionLedger) => void },
  ): Promise<{ ledger: MissionLedger; updatedStageIds: string[]; addedStageIds: string[]; removedStageIds: string[]; warnings?: string[] }> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      const nowIso = this.now().toISOString()
      const planned = planMissionStageUpdates(current, incomingStages, nowIso, options?.acceptanceCriteria)
      options?.validateChangedStages?.(planned.changedStagesForAuth, current)
      const updated = await this.updateLedger(missionChatId, prev => {
        const next: MissionLedger = { ...prev, stages: planned.nextStages, updatedAt: nowIso }
        if (planned.nextAcceptanceCriteria !== undefined) next.acceptanceCriteria = planned.nextAcceptanceCriteria
        else delete next.acceptanceCriteria
        return next
      })
      for (const id of planned.unbindChatIds) this.unbindStageTask(id)
      this.reindexMissionStages(missionChatId, updated)
      return { ledger: updated, updatedStageIds: planned.updatedStageIds, addedStageIds: planned.addedStageIds, removedStageIds: planned.removedStageIds, ...(planned.dagWarnings !== undefined ? { warnings: planned.dagWarnings } : {}) }
    })
  }

  private async handleStageSignalLocked(missionChatId: string, stageId: string, signal: MissionTaskSignal): Promise<boolean> {
    const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
    if (current === null || current.stages === undefined || current.phase === 'completed' || current.phase === 'cancelled') return false
    const stage = current.stages.find(s => s.id === stageId)
    if (stage === undefined || stage.chatId !== signal.chatId || isMissionStageSatisfied(stage)) return false

    const detail = await this.safeGetTaskDetail(signal.chatId, stage.deviceId)
    const nowIso = signal.at ?? this.now().toISOString()
    const mergedDetail = detail !== null ? { ...detail, ...(signal.remoteStatus !== undefined ? { remoteStatus: signal.remoteStatus } : {}) } : signal.remoteStatus !== undefined ? { remoteStatus: signal.remoteStatus } : null
    const extracted = extractStageArtifactsFromDetail(mergedDetail, stage.artifacts)
    const deliveryAlert = extractDeliveryAlertFromDetail(mergedDetail)
    const isMerged = signal.event === 'pr_merged' || extracted.artifacts?.prState === 'merged'

    if (current.phase === 'paused') {
      if (isMerged || signal.event === 'copy_applied') {
        await this.updateLedger(missionChatId, prev => applyStageDone(prev, stageId, isMerged ? 'merged' : 'completed', extracted, nowIso))
        this.taskToStage.delete(signal.chatId)
        return true
      }
      if (!areStageArtifactsEqual(stage.artifacts, extracted.artifacts)) {
        await this.updateLedger(missionChatId, prev => applyStageSnapshot(prev, stageId, { artifacts: extracted.artifacts }, nowIso))
        return true
      }
      return false
    }

    if (isMerged) { this.idleWatchdog.clearStage(missionChatId, stageId, signal.chatId); await this.completeStageAndAdvanceLocked(missionChatId, stageId, 'merged', extracted, nowIso); return true }
    if (signal.event === 'copy_applied') { await this.completeStageAndAdvanceLocked(missionChatId, stageId, 'completed', extracted, nowIso); return true }

    if (signal.event === 'draft_downgraded' || deliveryAlert.downgradedToDraft) {
      const reason = signal.reason ?? deliveryAlert.downgradeReason ?? '命中高危路径降级为 Draft PR，Mission 已熔断暂停'
      await this.pauseMissionLocked(missionChatId, reason, { stageId, status: 'paused', ...extracted }, nowIso)
      return true
    }
    if (signal.event === 'delivery_paused' || signal.event === 'pr_closed') {
      const reason = signal.reason ?? (signal.event === 'pr_closed' ? `阶段「${stage.title}」关联 PR 已关闭且未合并` : deliveryAlert.pausedReason ?? 'PR 交付托管已暂停')
      await this.pauseMissionLocked(missionChatId, reason, { stageId, status: 'paused', ...extracted }, nowIso)
      return true
    }
    if (signal.event === 'pr_open') {
      this.idleWatchdog.clearStage(missionChatId, stageId, signal.chatId)
      if (stage.status === 'running' || (stage.status === 'pr_open' && !areStageArtifactsEqual(stage.artifacts, extracted.artifacts))) {
        await this.updateLedger(missionChatId, prev => applyStageSnapshot(prev, stageId, { status: 'pr_open', ...extracted }, nowIso))
      }
      return true
    }

    if (signal.event === 'archived') {
      return await handleStageArchivedSignalLocked({ ctx: this.idlePrCtx(), missionChatId, ledger: current, stage, chatId: signal.chatId, mergedDetail, ...(signal.reason !== undefined ? { reason: signal.reason } : {}), nowIso })
    }
    if (signal.event === 'completed') {
      const handled = await handleStageCompletedSignalLocked({ ctx: this.idlePrCtx(), missionChatId, ledger: current, stage, chatId: signal.chatId, mergedDetail, extracted, skipDebounce: signal.skipDebounce === true, nowIso })
      if (handled) return true
      if (!areStageArtifactsEqual(stage.artifacts, extracted.artifacts)) {
        await this.updateLedger(missionChatId, prev => applyStageSnapshot(prev, stageId, { artifacts: extracted.artifacts }, nowIso))
      }
      return false
    }

    if (signal.event === 'ci_failed' && deliveryAlert.autoFixingCi) return true

    if (signal.event === 'ci_failed' || signal.event === 'error') {
      const maxFailures = current.maxStageFailures ?? DEFAULT_MISSION_MAX_STAGE_FAILURES
      const nextCount = stage.failureCount + 1
      const baseReason = signal.reason ?? (signal.event === 'ci_failed' ? 'CI 检查失败' : '任务执行异常')
      const immediatePause = signal.event === 'error' && signal.terminal === true && extracted.artifacts?.prState !== 'open'
      if (immediatePause || nextCount >= maxFailures) {
        const pauseReason = immediatePause ? `阶段「${stage.title}」执行中断（${baseReason}），Mission 已自动暂停` : `阶段「${stage.title}」连续失败 ${nextCount} 次（${baseReason}），已触发熔断暂停`
        await this.pauseMissionLocked(missionChatId, pauseReason, { stageId, status: 'failed', failureCount: nextCount, ...extracted }, nowIso)
      } else {
        await this.updateLedger(missionChatId, prev => mapMissionStage(prev, stageId, s => ({ ...s, failureCount: nextCount, errorReason: baseReason.slice(0, 1000), ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}), updatedAt: nowIso }), nowIso))
      }
      return true
    }
    return false
  }

  private async completeStageAndAdvanceLocked(missionChatId: string, stageId: string, finalStatus: 'merged' | 'completed', extracted: { artifacts?: MissionStage['artifacts']; summary?: string }, nowIso: string): Promise<void> {
    const updated = await this.updateLedger(missionChatId, prev => { const done = applyStageDone(prev, stageId, finalStatus, extracted, nowIso); delete done.waitingReason; return done })
    const doneStage = (updated.stages ?? []).find(s => s.id === stageId)
    if (doneStage?.chatId !== undefined) {
      this.unbindStageTask(doneStage.chatId)
      if (finalStatus === 'completed') await downgradeCompletedInplaceStageIfNeeded({ brokerRoot: this.deps.brokerRoot, ledger: updated, stage: doneStage, nowIso })
      if (finalStatus === 'completed' && doneStage.advanceOn === 'completed' && doneStage.artifacts?.prNumber === undefined) {
        await this.markNonPrStageForRecycleLocked(doneStage.chatId, doneStage.deviceId, updated.ownerBotId, nowIso)
      }
    }
    await this.dispatchReadyStagesLocked(missionChatId)
  }

  private async skipNoOpStageAndAdvanceLocked(missionChatId: string, stageId: string, summary: string, artifacts: NonNullable<MissionStage['artifacts']>, nowIso: string): Promise<void> {
    const updated = await this.updateLedger(missionChatId, prev => applyStageNoOpSkipped(prev, stageId, summary, artifacts, nowIso, hasWaitingMissionStages))
    const skipped = (updated.stages ?? []).find(s => s.id === stageId)
    if (skipped?.chatId !== undefined) {
      this.unbindStageTask(skipped.chatId)
      await this.markNonPrStageForRecycleLocked(skipped.chatId, skipped.deviceId, updated.ownerBotId, nowIso)
    }
    await this.dispatchReadyStagesLocked(missionChatId)
  }

  private async handleVerifyFailedLocked(missionChatId: string, ledger: MissionLedger, stage: MissionStage, verdict: { reason?: string; extracted: { artifacts?: MissionStage['artifacts']; summary: string } }, nowIso: string): Promise<void> {
    const info = ledger.verificationPolicy?.onFail === 'auto_fix' ? await this.deps.inspectProject?.(stage.projectPath).catch(() => null) : null
    const plan = planVerifyAutoFix({ ledger, verifyStage: stage, failReason: verdict.reason!, nowIso, ...(verdict.extracted.artifacts?.verifyResult !== undefined ? { verifyResult: verdict.extracted.artifacts.verifyResult } : {}), ...(info?.vcsKind !== undefined ? { vcsKind: info.vcsKind } : {}) })
    if (plan.action === 'auto_fix') {
      if (stage.chatId !== undefined) {
        this.unbindStageTask(stage.chatId)
        await this.markNonPrStageForRecycleLocked(stage.chatId, stage.deviceId, ledger.ownerBotId, nowIso)
      }
      await this.updateLedger(missionChatId, () => plan.nextLedger)
      await this.dispatchReadyStagesLocked(missionChatId)
      return
    }
    await this.pauseMissionLocked(missionChatId, plan.reason, { stageId: stage.id, status: 'failed', failureCount: stage.failureCount + 1, ...verdict.extracted }, nowIso)
  }

  private async markNonPrStageForRecycleLocked(chatId: string, deviceId: string | undefined, ownerBotId: string | undefined, nowIso: string): Promise<void> {
    if (deviceId === undefined) {
      const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
      if (meta !== null && meta.archived !== true && meta.closedAt === undefined && meta.recyclePolicy !== 'manual') {
        await patchChatMeta(this.deps.brokerRoot, chatId, { recyclePolicy: 'on_stage_done', updatedAt: nowIso }).catch(() => undefined)
      }
    }
    await Promise.resolve(this.deps.scheduleStageTaskRecycle?.({ chatId, ...(deviceId !== undefined ? { deviceId } : {}), ...(ownerBotId !== undefined ? { ownerBotId } : {}) })).catch(() => undefined)
  }

  private async pauseMissionLocked(
    missionChatId: string,
    reason: string,
    stageUpdate?: { stageId: string; status: 'paused' | 'failed'; failureCount?: number; artifacts?: MissionStage['artifacts']; summary?: string },
    nowIso = this.now().toISOString(),
  ): Promise<MissionLedger> {
    this.wakeups.clearMission(missionChatId)
    this.idleWatchdog.clearMission(missionChatId)
    const updated = await this.updateLedger(missionChatId, prev => applyMissionPaused(prev, reason, nowIso, stageUpdate))
    const pausedStageChatId = stageUpdate !== undefined ? (updated.stages ?? []).find(s => s.id === stageUpdate.stageId)?.chatId : undefined
    this.emitNotification({
      kind: 'mission_paused', missionChatId, reason, progress: computeMissionProgress(updated), ledger: updated, at: nowIso,
      summary: `Mission「${updated.goal.slice(0, 80)}」已暂停：${reason}`,
      ...(updated.ownerBotId !== undefined ? { ownerBotId: updated.ownerBotId } : {}),
      ...(updated.ownerPlanChatId !== undefined ? { ownerPlanChatId: updated.ownerPlanChatId } : {}),
      ...(stageUpdate !== undefined ? { stageId: stageUpdate.stageId } : {}),
      ...(pausedStageChatId !== undefined ? { stageChatId: pausedStageChatId } : {}),
    })
    return updated
  }

  private async reconcileRunningStagesLocked(missionChatId: string): Promise<void> {
    const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
    if (current === null || current.stages === undefined) return
    const active = current.stages.filter(s => (s.status === 'running' || s.status === 'pr_open') && s.chatId !== undefined)
    for (const stage of active) {
      const detail = await this.safeRefreshAndGetDetail(stage.chatId!, stage.deviceId)
      const signal = detail !== null ? extractReconcileSignal(stage, detail) : null
      if (signal !== null) await this.handleStageSignalLocked(missionChatId, stage.id, signal)
    }
  }

  private async dispatchReadyStagesLocked(missionChatId: string, allowExpiredWaitingRecovery = true): Promise<MissionLedger> {
    let ledger = await readMissionLedger(this.deps.brokerRoot, missionChatId)
    if (ledger === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
    const stages = ledger.stages ?? []
    if (ledger.phase !== 'running' || stages.length === 0) return ledger

    if (stages.every(isMissionStageSatisfied)) return await this.finishMissionCompletedLocked(missionChatId)

    if (!ledger.budget.autoAdvanceEnabled) {
      if (countActiveMissionStages(ledger) === 0) {
        return await this.pauseMissionLocked(missionChatId, buildStalledMissionPauseReason(ledger))
      }
      return ledger
    }
    let progressMade = true
    while (progressMade) {
      progressMade = false
      ledger = (await readMissionLedger(this.deps.brokerRoot, missionChatId)) ?? ledger
      if (ledger.phase !== 'running' && ledger.phase !== 'waiting_trigger') break
      const currentStages = ledger.stages ?? []
      if (currentStages.every(isMissionStageSatisfied)) return await this.finishMissionCompletedLocked(missionChatId)
      for (const stage of findReadyMissionStages(currentStages)) {
        ledger = (await readMissionLedger(this.deps.brokerRoot, missionChatId)) ?? ledger
        if (ledger.phase !== 'running' && ledger.phase !== 'waiting_trigger') break
        if (isTimeGateMissionStage(stage)) {
          const out = await dispatchTimeGateStage(this.wakeupCtx(), missionChatId, stage)
          ledger = out.ledger
          if (out.status === 'completed') { progressMade = true; break }
          continue
        }
        if (isStageWaitingInplaceLock(stage) || isStageWaitingVerifyBaseline(stage)) continue
        const nowIso = this.now().toISOString()
        try {
          const info = await this.deps.inspectProject?.(stage.projectPath).catch(() => null)
          let inheritedBaseRef: string | undefined
          if (stage.kind === 'verify') {
            const preVerify = await runPreVerifyBarrier({
              missionChatId, ledger, stage, inspection: info, now: this.now,
              ...(this.deps.selfDeviceId !== undefined ? { selfDeviceId: this.deps.selfDeviceId } : {}),
              ...(this.deps.verifyRemoteBaseAlignment !== undefined ? { verifyRemoteBaseAlignment: this.deps.verifyRemoteBaseAlignment } : {}),
              ...(this.deps.refreshTaskRemoteStatus !== undefined ? { refreshTaskRemoteStatus: this.deps.refreshTaskRemoteStatus } : {}),
              armBaselineBackoff: (retryAtIso, waitReason) => this.wakeups.armVerifyBaselineBackoff(missionChatId, stage.id, retryAtIso, waitReason, () => { void this.handleMissionWakeup(missionChatId, stage.id, '远端基线同步退避重试').catch(() => undefined) }),
              updateLedger: updater => this.updateLedger(missionChatId, updater),
              pauseMission: (reason, stamp) => this.pauseMissionLocked(missionChatId, reason, { stageId: stage.id, status: 'paused' }, stamp),
            })
            if (preVerify.status === 'defer') continue
            if (preVerify.status === 'wait') { ledger = preVerify.ledger; continue }
            if (preVerify.status === 'paused') { ledger = preVerify.ledger; break }
            inheritedBaseRef = preVerify.expectedBaseRef
          }
          if (ledger.budget.childTasksCreated >= ledger.budget.maxChildTasks) {
            return await this.pauseMissionLocked(missionChatId, `已达子任务数量上限 (${ledger.budget.maxChildTasks})，Mission 已自动暂停`)
          }
          const fetchRemote = info?.vcsKind !== 'non-git'
          const autoApplyCopy = resolveStageEffectiveAutoApplyCopy(stage, ledger, info)
          const dispatchInput = await prepareStageDispatchInput({
            brokerRoot: this.deps.brokerRoot, missionChatId, ledger, stage, fetchRemote, autoApplyCopy,
            ...(inheritedBaseRef !== undefined ? { baseRef: inheritedBaseRef } : {}),
            ...(info?.vcsKind !== undefined ? { vcsKind: info.vcsKind } : {}),
          })
          const created = await this.deps.createStageTask(dispatchInput)
          ledger = await this.updateLedger(missionChatId, prev => applyStageDispatched(prev, stage.id, created, nowIso))
          this.bindStageTask(created.chatId, { missionChatId, stageId: stage.id })
          this.emitNotification({
            kind: 'stage_dispatched', missionChatId, stageId: stage.id, stageChatId: created.chatId, progress: computeMissionProgress(ledger), at: nowIso,
            summary: `已自动派发阶段「${stage.title}」(${stage.id}) -> 任务 ${created.chatId}`,
            ...(ledger.ownerBotId !== undefined ? { ownerBotId: ledger.ownerBotId } : {}),
            ...(ledger.ownerPlanChatId !== undefined ? { ownerPlanChatId: ledger.ownerPlanChatId } : {}),
          })
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err)
          const locked = parseInplaceLockedError(errMsg)
          if (locked !== null) {
            ledger = await scheduleInplaceLockedBackoff(this.wakeupCtx(), missionChatId, stage, locked.holderChatId, locked.holderTitle)
            continue
          }
          await this.pauseMissionLocked(missionChatId, `派发阶段「${stage.title}」失败：${errMsg.slice(0, 400)}`, { stageId: stage.id, status: 'failed', failureCount: stage.failureCount + 1 }, nowIso)
          break
        }
      }
    }
    const finalLedger = (await readMissionLedger(this.deps.brokerRoot, missionChatId)) ?? ledger
    const nowDate = this.now()
    return await enforceRunningMissionInvariant({
      ledger: finalLedger, nowMs: nowDate.getTime(), nowIso: nowDate.toISOString(), allowExpiredWaitingRecovery,
      reconcileWaitingStages: () => reconcileMissionWaitingStages(this.wakeupCtx(), missionChatId),
      retryDispatch: () => this.dispatchReadyStagesLocked(missionChatId, false),
      restoreWaitingTrigger: stamp => this.updateLedger(missionChatId, prev => ({ ...prev, phase: 'waiting_trigger', waitingReason: prev.waitingReason ?? '等待触发器条件或退避到点后自动继续', updatedAt: stamp })),
      pauseMission: reason => this.pauseMissionLocked(missionChatId, reason),
    })
  }

  private async finishMissionCompletedLocked(missionChatId: string): Promise<MissionLedger> {
    const nowIso = this.now().toISOString()
    const completed = await this.updateLedger(missionChatId, prev => applyMissionCompleted(prev, nowIso))
    this.clearMissionBindings(missionChatId); this.wakeups.clearMission(missionChatId)
    this.emitNotification({
      kind: 'mission_completed', missionChatId, progress: computeMissionProgress(completed), ledger: completed, at: nowIso,
      summary: completed.finalSummary?.summary ?? `Mission「${completed.goal.slice(0, 80)}」已完成`,
      ...(completed.ownerBotId !== undefined ? { ownerBotId: completed.ownerBotId } : {}),
      ...(completed.ownerPlanChatId !== undefined ? { ownerPlanChatId: completed.ownerPlanChatId } : {}),
    })
    return completed
  }

  private wakeupCtx(): MissionWakeupRuntimeCtx {
    return { brokerRoot: this.deps.brokerRoot, now: this.now, wakeups: this.wakeups, getTaskDetail: (chatId, deviceId) => this.safeGetTaskDetail(chatId, deviceId), updateLedger: (id, updater) => this.updateLedger(id, updater), onWakeup: (id, sid, reason) => { void this.handleMissionWakeup(id, sid, reason).catch(() => undefined) } }
  }

  private async updateLedger(missionChatId: string, updater: (current: MissionLedger) => MissionLedger): Promise<MissionLedger> {
    const updated = await patchMissionLedger(this.deps.brokerRoot, missionChatId, updater)
    if (updated === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
    if (updated.ownerPlanChatId !== undefined && (updated.phase === 'completed' || updated.phase === 'cancelled')) {
      await releasePlanTaskMissionLock({ brokerRoot: this.deps.brokerRoot, planChatId: updated.ownerPlanChatId, missionChatId, nowIso: updated.updatedAt, ...(this.deps.onOwnerPlanRecycleReleased !== undefined ? { onRecyclePolicyChanged: this.deps.onOwnerPlanRecycleReleased } : {}) }).catch(() => undefined)
    }
    if (updated.phase === 'running' || updated.phase === 'waiting_trigger') this.activeMissionIds.add(missionChatId)
    else this.activeMissionIds.delete(missionChatId)
    this.syncWatchdogActiveState()
    this.deps.onMissionUpdated?.(missionChatId, updated); this.deps.autoRecycler?.onMissionUpdated(missionChatId, updated)
    return updated
  }

  private idlePrCtx(): IdlePrSignalRuntimeCtx {
    return {
      now: this.now, watchdog: this.idleWatchdog,
      debounceMs: this.deps.idleNoPrDebounceMs ?? DEFAULT_IDLE_NO_PR_DEBOUNCE_MS, retryDelayMs: this.deps.idleNoPrRetryDelayMs ?? DEFAULT_IDLE_NO_PR_TRANSIENT_RETRY_MS,
      refreshAndGetDetail: (id, devId) => this.safeRefreshAndGetDetail(id, devId), updateLedger: (id, updater) => this.updateLedger(id, updater),
      completeStageAndAdvance: (m, s, st, ex, iso) => this.completeStageAndAdvanceLocked(m, s, st, ex, iso), skipNoOpStageAndAdvance: (m, s, sum, art, iso) => this.skipNoOpStageAndAdvanceLocked(m, s, sum, art, iso),
      pauseMission: (m, r, su, iso) => this.pauseMissionLocked(m, r, su, iso), handleVerifyFailed: (m, l, st, v, iso) => this.handleVerifyFailedLocked(m, l, st, v, iso),
      ...(this.deps.inspectProject !== undefined ? { inspectProject: this.deps.inspectProject } : {}), ...(this.deps.applyCopyStage !== undefined ? { applyCopyStage: this.deps.applyCopyStage } : {}),
      ...(this.deps.reconcileBotUiWorkspace !== undefined ? { reconcileBotUiWorkspace: this.deps.reconcileBotUiWorkspace } : {}), ...(this.deps.sendToStageTask !== undefined ? { sendToStageTask: this.deps.sendToStageTask } : {}),
      recheckIdlePrStage: chatId => { void this.onTaskSignal({ chatId, event: 'completed', skipDebounce: true }).catch(() => undefined) }, unbindStageTask: chatId => { this.unbindStageTask(chatId) },
    }
  }

  private syncWatchdogActiveState(): void { this.idleWatchdog.syncActiveState(this.taskToStage.size > 0 || this.activeMissionIds.size > 0) }
  private bindStageTask(chatId: string, binding: StageBinding): void { this.taskToStage.set(chatId, binding); this.syncWatchdogActiveState() }
  private unbindStageTask(chatId: string): void { this.taskToStage.delete(chatId); this.idleWatchdog.clearTask(chatId); this.syncWatchdogActiveState() }
  private reindexMissionStages(missionChatId: string, ledger: MissionLedger): void {
    this.clearMissionBindings(missionChatId)
    if (ledger.phase === 'running' || ledger.phase === 'waiting_trigger') this.activeMissionIds.add(missionChatId)
    else this.activeMissionIds.delete(missionChatId)
    for (const s of ledger.stages ?? []) if (s.chatId !== undefined && !isMissionStageSatisfied(s)) this.taskToStage.set(s.chatId, { missionChatId, stageId: s.id })
    this.syncWatchdogActiveState(); this.wakeups.reindexFromLedger(missionChatId, ledger)
  }
  private clearMissionBindings(missionChatId: string): void {
    this.activeMissionIds.delete(missionChatId)
    for (const [chatId, binding] of this.taskToStage) if (binding.missionChatId === missionChatId) { this.taskToStage.delete(chatId); this.idleWatchdog.clearTask(chatId) }
    this.idleWatchdog.clearMission(missionChatId); this.syncWatchdogActiveState()
  }
  private emitNotification(notification: MissionRunnerNotification): void { try { this.deps.notifyMissionEvent?.(notification) } catch (err) { this.logger.warn(`missionRunner notifyMissionEvent failed: ${String(err)}`) } }
  private async stopStageTasks(stages: readonly MissionStage[], action: string): Promise<void> {
    if (this.deps.stopTask === undefined) return
    for (const s of stages) if (s.chatId !== undefined) await this.deps.stopTask(s.chatId, s.deviceId).catch(err => this.logger.warn(`mission ${action} stopTask failed (${s.chatId}): ${String(err)}`))
  }
  private async safeGetTaskDetail(chatId: string, deviceId?: string): Promise<Record<string, unknown> | null> { try { return await this.deps.getTaskDetail(chatId, deviceId) } catch { return null } }
  private async safeRefreshAndGetDetail(chatId: string, deviceId?: string): Promise<Record<string, unknown> | null> {
    const refreshed = this.deps.refreshTaskRemoteStatus !== undefined ? await this.deps.refreshTaskRemoteStatus(chatId, deviceId).catch(() => null) : null
    const detail = await this.safeGetTaskDetail(chatId, deviceId)
    return refreshed === null ? detail : detail !== null ? { ...detail, remoteStatus: refreshed } : { remoteStatus: refreshed }
  }
  private async withMissionLock<T>(missionChatId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.missionLocks.get(missionChatId) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    const tracked = next.catch(() => undefined).finally(() => { if (this.missionLocks.get(missionChatId) === tracked) this.missionLocks.delete(missionChatId) })
    this.missionLocks.set(missionChatId, tracked); return next
  }
}
