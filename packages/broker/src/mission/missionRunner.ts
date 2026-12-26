import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  DEFAULT_MISSION_MAX_STAGE_FAILURES, findReadyMissionStages, isMissionStageSatisfied, validateMissionAcceptanceCriteria, validateMissionStagesDag,
  type BrokerEvtBody, type MissionAcceptanceCriterionInput, type MissionLedger, type MissionProgress, type MissionStage, type MissionStageInput, type TaskRemoteStatus,
} from '@starhive/protocol'

import { patchChatMeta, readChatMeta } from '../chat/log.js'
import { patchMissionLedger, readMissionLedger } from '../chat/storage/missionStore.js'
import { silentLogger, type Logger } from '../log.js'
import { areStageArtifactsEqual, extractDeliveryAlertFromDetail, extractStageArtifactsFromDetail } from './contextBuilder.js'
import { applyMissionCancelled, applyMissionCompleted, applyMissionPaused, applyMissionResumed, applyMissionStart, applyStageDispatched, applyStageDone, applyStageSnapshot, computeMissionProgress, countActiveMissionStages, mapMissionStage } from './ledgerTransitions.js'
import { downgradeCompletedInplaceStageIfNeeded, evaluateCopyStageHandoff, prepareNonGitMissionStages, resolveStageEffectiveAutoApplyCopy } from './nonGitHandoff.js'
import { buildStalledMissionPauseReason, decideStageAfterReconcile, extractReconcileSignal, extractSignalsFromRemoteStatus } from './reconcile.js'
import { releasePlanTaskMissionLock } from './ownerPlanBinding.js'
import { planMissionStageUpdates } from './stageUpdateGuard.js'
import type { MissionRunnerDeps, MissionRunnerNotification, MissionTaskSignal } from './types.js'
import { planRerunVerify, planVerifyAutoFix } from './verifyAutoFix.js'
import { prepareStageDispatchInput } from './verifyStageBuilder.js'
import { resolveVerifyStageCompletion } from './verifyVerdict.js'

interface StageBinding {
  missionChatId: string
  stageId: string
}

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
  private readonly missionLocks = new Map<string, Promise<unknown>>()
  private started = false
  private stopped = false

  constructor(private readonly deps: MissionRunnerDeps) {
    this.now = deps.now ?? (() => new Date())
    this.logger = deps.logger ?? silentLogger
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true; this.stopped = false
    await this.recoverOnStart()
    await this.deps.autoRecycler?.scanPendingOnStart().catch(() => undefined)
  }

  stop(): void {
    this.stopped = true; this.started = false
    this.deps.autoRecycler?.stop()
  }

  /** 启动时扫描所有未完结的多阶段 Mission，重建事件绑定、对账停机期间状态并恢复就绪阶段。 */
  async recoverOnStart(): Promise<number> {
    const chatsDir = join(resolve(this.deps.brokerRoot), 'state', 'chats')
    let entries: string[]
    try {
      entries = await readdir(chatsDir)
    } catch {
      return 0
    }
    let recovered = 0
    for (const missionChatId of entries) {
      if (this.stopped) break
      const ledger = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (ledger === null || ledger.stages === undefined || ledger.stages.length === 0) continue
      if (ledger.phase === 'completed' || ledger.phase === 'cancelled') continue
      this.reindexMissionStages(missionChatId, ledger)
      recovered += 1
      if (ledger.phase === 'running' || ledger.phase === 'waiting_trigger') {
        await this.withMissionLock(missionChatId, async () => {
          await this.reconcileRunningStagesLocked(missionChatId)
          const latest = await readMissionLedger(this.deps.brokerRoot, missionChatId)
          if (latest !== null) {
            const stamp = this.now().toISOString()
            for (const s of latest.stages ?? []) {
              if (s.status === 'completed') await downgradeCompletedInplaceStageIfNeeded({ brokerRoot: this.deps.brokerRoot, ledger: latest, stage: s, nowIso: stamp })
            }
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
      const dag = validateMissionStagesDag(stages)
      if (!dag.ok) throw new Error(dag.error)
      const rtm = validateMissionAcceptanceCriteria(current.acceptanceCriteria, stages)
      if (!rtm.ok) throw new Error(rtm.error)
      if (current.phase === 'completed' || current.phase === 'cancelled') {
        throw new Error(`Mission ${missionChatId} 已处于终态 (${current.phase})，无法启动`)
      }
      const nowIso = this.now().toISOString()
      const prepared = await prepareNonGitMissionStages(stages, this.deps.inspectProject, nowIso)
      const updated = await this.updateLedger(missionChatId, prev =>
        applyMissionStart(prepared.changed ? { ...prev, stages: prepared.stages } : prev, nowIso),
      )
      this.reindexMissionStages(missionChatId, updated)
      return await this.dispatchReadyStagesLocked(missionChatId)
    })
  }

  isStageTask(chatId: string): boolean { return this.taskToStage.has(chatId) }
  async onTaskSignal(signal: MissionTaskSignal): Promise<boolean> {
    if (this.stopped) return false
    const binding = this.taskToStage.get(signal.chatId)
    if (binding === undefined) return false
    return this.withMissionLock(binding.missionChatId, async () =>
      this.handleStageSignalLocked(binding.missionChatId, binding.stageId, signal),
    )
  }

  /** 适配器：从 Broker `chat.event` 提取任务完成/错误信号，并透传给自动回收器监听用户新消息打断。 */
  async onChatEvent(body: BrokerEvtBody<'chat.event'>): Promise<void> {
    if (this.stopped || body.subscriptionId !== undefined) return
    this.deps.autoRecycler?.onChatEvent?.(body)
    if (!this.taskToStage.has(body.chatId)) return
    const ev = body.event
    if (ev.type === 'turn_state' && ev.state === 'idle') {
      await this.onTaskSignal({ chatId: body.chatId, event: 'completed' })
    } else if (ev.type === 'error') {
      const msg = typeof ev.message === 'string' ? ev.message : '任务执行出错'
      await this.onTaskSignal({ chatId: body.chatId, event: 'error', reason: msg })
    }
  }

  /** 适配器：从 Broker `task.remoteStatus` 提取 PR 合并/打开/关闭/高危 Draft 降级/托管暂停/CI 失败信号。 */
  async onTaskRemoteStatus(chatId: string, status: TaskRemoteStatus): Promise<void> {
    if (this.stopped || !this.taskToStage.has(chatId)) return
    for (const signal of extractSignalsFromRemoteStatus(chatId, status)) {
      await this.onTaskSignal(signal)
    }
  }

  /** 适配器：任务归档通知（用于对账兜底与自动回收反熵补挂）。 */
  async onTaskArchived(chatId: string): Promise<void> {
    if (this.stopped) return
    void this.deps.autoRecycler?.onTaskArchived(chatId).catch(() => undefined)
    if (!this.taskToStage.has(chatId)) return
    await this.onTaskSignal({ chatId, event: 'archived' })
  }

  /** 适配器：非 Git `copy` 任务回写主目录完成通知（决策 5A）。 */
  async onTaskCopyApplied(chatId: string): Promise<void> {
    if (this.stopped || !this.taskToStage.has(chatId)) return
    await this.onTaskSignal({ chatId, event: 'copy_applied' })
  }

  /** 人工或控制面暂停 Mission。 */
  async pauseMission(missionChatId: string, reason = '用户手动暂停 Mission'): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, () => this.pauseMissionLocked(missionChatId, reason))
  }

  /** 断点续跑：先对账已有子任务远端状态再决策恢复或重试，严防重复建 PR 与空转。 */
  async resumeMission(
    missionChatId: string,
    options?: { retryFailedStages?: boolean; stageId?: string },
  ): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      if (current.phase === 'completed' || current.phase === 'cancelled') {
        throw new Error(`Mission ${missionChatId} 已处于终态 (${current.phase})，无法续跑`)
      }
      const retryFailed = options?.retryFailedStages ?? true
      const targetStageId = options?.stageId?.trim() || undefined
      const nowIso = this.now().toISOString()

      const nextStages: MissionStage[] = []
      const blockingReasons: string[] = []
      const unbindChatIds: string[] = []
      for (const stage of current.stages ?? []) {
        if (isMissionStageSatisfied(stage)) { nextStages.push(stage); continue }
        const detail = stage.chatId !== undefined ? await this.safeRefreshAndGetDetail(stage.chatId, stage.deviceId) : null
        const outcome = decideStageAfterReconcile({ stage, detail, retryFailed, ...(targetStageId !== undefined ? { targetStageId } : {}), nowIso })
        nextStages.push(outcome.stage)
        if (outcome.blockingPauseReason !== undefined) blockingReasons.push(outcome.blockingPauseReason)
        if (outcome.unbindChatId !== undefined) unbindChatIds.push(outcome.unbindChatId)
      }

      const allDone = nextStages.length > 0 && nextStages.every(isMissionStageSatisfied)
      const hasActiveOrReady =
        nextStages.some(s => s.status === 'running' || s.status === 'pr_open') ||
        (current.budget.autoAdvanceEnabled && findReadyMissionStages(nextStages).length > 0)

      if (!allDone && blockingReasons.length > 0 && !hasActiveOrReady) {
        const paused = await this.updateLedger(missionChatId, prev =>
          applyMissionPaused({ ...prev, stages: nextStages }, blockingReasons[0]!, nowIso),
        )
        for (const id of unbindChatIds) this.taskToStage.delete(id)
        this.reindexMissionStages(missionChatId, paused)
        return paused
      }

      const updated = await this.updateLedger(missionChatId, prev =>
        applyMissionResumed({ ...prev, stages: nextStages }, nowIso),
      )
      for (const id of unbindChatIds) this.taskToStage.delete(id)
      this.reindexMissionStages(missionChatId, updated)
      for (const s of updated.stages ?? []) {
        if (s.status === 'completed') await downgradeCompletedInplaceStageIfNeeded({ brokerRoot: this.deps.brokerRoot, ledger: updated, stage: s, nowIso })
      }
      return await this.dispatchReadyStagesLocked(missionChatId)
    })
  }

  /** 取消 Mission，可选停止仍在运行的子阶段任务。 */
  async cancelMission(missionChatId: string, reason = '用户取消 Mission'): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      const activeStages = (current.stages ?? []).filter(
        s => (s.status === 'running' || s.status === 'pr_open') && s.chatId !== undefined,
      )
      await this.stopStageTasks(activeStages, 'cancel')
      const nowIso = this.now().toISOString()
      const updated = await this.updateLedger(missionChatId, prev => applyMissionCancelled(prev, reason, nowIso))
      this.clearMissionBindings(missionChatId)
      this.emitNotification({
        kind: 'mission_cancelled', missionChatId, reason, progress: computeMissionProgress(updated), ledger: updated, at: nowIso,
        summary: `Mission「${updated.goal.slice(0, 80)}」已取消：${reason}`,
        ...(updated.ownerBotId !== undefined ? { ownerBotId: updated.ownerBotId } : {}),
        ...(updated.ownerPlanChatId !== undefined ? { ownerPlanChatId: updated.ownerPlanChatId } : {}),
      })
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
      const updated = await this.updateLedger(missionChatId, prev =>
        mapMissionStage(prev, stageId, s => ({
          ...s, status: 'skipped' as const, ...(latestExtracted.artifacts !== undefined ? { artifacts: latestExtracted.artifacts } : {}),
          summary: reason.slice(0, 2000), errorReason: reason.slice(0, 1000), completedAt: nowIso, updatedAt: nowIso,
        }), nowIso),
      )
      if (target.chatId !== undefined) this.taskToStage.delete(target.chatId)
      return updated.phase === 'running' ? await this.dispatchReadyStagesLocked(missionChatId) : updated
    })
  }

  /** 原子重跑终态验收：停并跳过未完成 `verify-fix-*`、重置 `__verify__` 依赖并恢复立即派发。 */
  async rerunVerify(missionChatId: string, reason?: string): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      const plan = planRerunVerify({ ledger: current, nowIso: this.now().toISOString(), ...(reason !== undefined ? { reason } : {}) })
      await this.stopStageTasks(plan.stagesToStop, 'rerunVerify')
      const updated = await this.updateLedger(missionChatId, () => plan.nextLedger)
      for (const id of plan.unbindChatIds) this.taskToStage.delete(id)
      this.reindexMissionStages(missionChatId, updated)
      return await this.dispatchReadyStagesLocked(missionChatId)
    })
  }

  async getMissionProgress(missionChatId: string): Promise<MissionProgress | null> {
    const ledger = await readMissionLedger(this.deps.brokerRoot, missionChatId)
    return ledger !== null ? computeMissionProgress(ledger) : null
  }

  /** 动态改图：仅允许在 planning / paused 态修改 pending / failed 阶段，严禁篡改已运行/已合并阶段。 */
  async updateMissionStages(
    missionChatId: string,
    incomingStages: readonly MissionStageInput[],
    options?: {
      acceptanceCriteria?: readonly MissionAcceptanceCriterionInput[]
      validateChangedStages?: (changed: readonly MissionStageInput[], ledger: MissionLedger) => void
    },
  ): Promise<{ ledger: MissionLedger; updatedStageIds: string[]; addedStageIds: string[]; removedStageIds: string[] }> {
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
      for (const id of planned.unbindChatIds) this.taskToStage.delete(id)
      this.reindexMissionStages(missionChatId, updated)
      return { ledger: updated, updatedStageIds: planned.updatedStageIds, addedStageIds: planned.addedStageIds, removedStageIds: planned.removedStageIds }
    })
  }

  private async handleStageSignalLocked(
    missionChatId: string,
    stageId: string,
    signal: MissionTaskSignal,
  ): Promise<boolean> {
    const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
    if (current === null || current.stages === undefined) return false
    if (current.phase === 'completed' || current.phase === 'cancelled') {
      return false
    }
    const stage = current.stages.find(s => s.id === stageId)
    if (stage === undefined || stage.chatId !== signal.chatId || isMissionStageSatisfied(stage)) {
      return false
    }

    const detail = await this.safeGetTaskDetail(signal.chatId, stage.deviceId)
    const nowIso = signal.at ?? this.now().toISOString()
    const mergedDetail =
      detail !== null
        ? { ...detail, ...(signal.remoteStatus !== undefined ? { remoteStatus: signal.remoteStatus } : {}) }
        : signal.remoteStatus !== undefined
          ? { remoteStatus: signal.remoteStatus }
          : null
    const extracted = extractStageArtifactsFromDetail(mergedDetail, stage.artifacts)
    const deliveryAlert = extractDeliveryAlertFromDetail(mergedDetail)
    const isMerged = signal.event === 'pr_merged' || extracted.artifacts?.prState === 'merged'

    // Paused 期间持续观测并同步子任务 PR 合并 / 副本回写与 artifacts，但不自动派发下游阶段
    if (current.phase === 'paused') {
      if (isMerged || signal.event === 'copy_applied') {
        await this.updateLedger(missionChatId, prev =>
          applyStageDone(prev, stageId, isMerged ? 'merged' : 'completed', extracted, nowIso),
        )
        this.taskToStage.delete(signal.chatId)
        return true
      }
      if (!areStageArtifactsEqual(stage.artifacts, extracted.artifacts)) {
        await this.updateLedger(missionChatId, prev =>
          applyStageSnapshot(prev, stageId, { artifacts: extracted.artifacts }, nowIso),
        )
        return true
      }
      return false
    }

    // pr_merged / copy_applied 优先级高于降级/暂停残留标记
    if (isMerged) {
      await this.completeStageAndAdvanceLocked(missionChatId, stageId, 'merged', extracted, nowIso)
      return true
    }
    if (signal.event === 'copy_applied') {
      await this.completeStageAndAdvanceLocked(missionChatId, stageId, 'completed', extracted, nowIso)
      return true
    }

    if (signal.event === 'draft_downgraded' || deliveryAlert.downgradedToDraft) {
      const reason =
        signal.reason ?? deliveryAlert.downgradeReason ?? '命中高危路径降级为 Draft PR，Mission 已熔断暂停'
      await this.pauseMissionLocked(missionChatId, reason, { stageId, status: 'paused', ...extracted }, nowIso)
      return true
    }

    if (signal.event === 'delivery_paused' || signal.event === 'pr_closed') {
      const reason =
        signal.reason ??
        (signal.event === 'pr_closed'
          ? `阶段「${stage.title}」关联 PR 已关闭且未合并`
          : deliveryAlert.pausedReason ?? 'PR 交付托管已暂停')
      await this.pauseMissionLocked(missionChatId, reason, { stageId, status: 'paused', ...extracted }, nowIso)
      return true
    }

    if (signal.event === 'pr_open') {
      const artifactsChanged = !areStageArtifactsEqual(stage.artifacts, extracted.artifacts)
      if (stage.status === 'running' || (stage.status === 'pr_open' && artifactsChanged)) {
        await this.updateLedger(missionChatId, prev =>
          applyStageSnapshot(prev, stageId, { status: 'pr_open', ...extracted }, nowIso),
        )
      }
      return true
    }

    if (signal.event === 'completed' || signal.event === 'archived') {
      if (signal.event === 'completed' && stage.advanceOn === 'completed') {
        if (stage.kind === 'verify') {
          const verdict = resolveVerifyStageCompletion({ stageTitle: stage.title, detail: mergedDetail, existingArtifacts: extracted.artifacts, ...(current.acceptanceCriteria !== undefined ? { acceptanceCriteria: current.acceptanceCriteria } : {}) })
          if (verdict.passed) await this.completeStageAndAdvanceLocked(missionChatId, stageId, 'completed', verdict.extracted, nowIso)
          else await this.handleVerifyFailedLocked(missionChatId, current, stage, verdict, nowIso)
          return true
        }
        const decision = await evaluateCopyStageHandoff({
          ledger: current, stage, detail: mergedDetail,
          ...(this.deps.inspectProject !== undefined ? { inspectProject: this.deps.inspectProject } : {}),
          ...(this.deps.applyCopyStage !== undefined ? { applyCopyStage: this.deps.applyCopyStage } : {}),
        })
        if (decision.action === 'pause') {
          await this.pauseMissionLocked(missionChatId, decision.reason, { stageId, status: 'paused', ...extracted }, nowIso)
          return true
        }
        if (decision.action === 'wait_user') {
          await this.updateLedger(missionChatId, prev => ({
            ...applyStageSnapshot(prev, stageId, extracted, nowIso),
            waitingReason: decision.waitingReason.slice(0, 300),
          }))
          return true
        }
        await this.completeStageAndAdvanceLocked(missionChatId, stageId, 'completed', extracted, nowIso)
        return true
      }
      if (!areStageArtifactsEqual(stage.artifacts, extracted.artifacts)) {
        await this.updateLedger(missionChatId, prev =>
          applyStageSnapshot(prev, stageId, { artifacts: extracted.artifacts }, nowIso),
        )
      }
      return false
    }

    if (signal.event === 'ci_failed' && deliveryAlert.autoFixingCi) return true

    if (signal.event === 'ci_failed' || signal.event === 'error') {
      const maxFailures = current.maxStageFailures ?? DEFAULT_MISSION_MAX_STAGE_FAILURES
      const nextCount = stage.failureCount + 1
      const baseReason = signal.reason ?? (signal.event === 'ci_failed' ? 'CI 检查失败' : '任务执行异常')
      if (nextCount >= maxFailures) {
        const pauseReason = `阶段「${stage.title}」连续失败 ${nextCount} 次（${baseReason}），已触发熔断暂停`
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
      this.taskToStage.delete(doneStage.chatId)
      if (finalStatus === 'completed') await downgradeCompletedInplaceStageIfNeeded({ brokerRoot: this.deps.brokerRoot, ledger: updated, stage: doneStage, nowIso })
      if (finalStatus === 'completed' && doneStage.advanceOn === 'completed' && doneStage.artifacts?.prNumber === undefined) {
        await this.markNonPrStageForRecycleLocked(doneStage.chatId, doneStage.deviceId, updated.ownerBotId, nowIso)
      }
    }
    await this.dispatchReadyStagesLocked(missionChatId)
  }

  private async handleVerifyFailedLocked(missionChatId: string, ledger: MissionLedger, stage: MissionStage, verdict: { reason?: string; extracted: { artifacts?: MissionStage['artifacts']; summary: string } }, nowIso: string): Promise<void> {
    const info = ledger.verificationPolicy?.onFail === 'auto_fix' ? await this.deps.inspectProject?.(stage.projectPath).catch(() => null) : null
    const plan = planVerifyAutoFix({ ledger, verifyStage: stage, failReason: verdict.reason!, nowIso, ...(verdict.extracted.artifacts?.verifyResult !== undefined ? { verifyResult: verdict.extracted.artifacts.verifyResult } : {}), ...(info?.vcsKind !== undefined ? { vcsKind: info.vcsKind } : {}) })
    if (plan.action === 'auto_fix') {
      if (stage.chatId !== undefined) {
        this.taskToStage.delete(stage.chatId)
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

  private async dispatchReadyStagesLocked(missionChatId: string): Promise<MissionLedger> {
    let ledger = await readMissionLedger(this.deps.brokerRoot, missionChatId)
    if (ledger === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
    const stages = ledger.stages ?? []
    if (ledger.phase !== 'running' || stages.length === 0) return ledger

    if (stages.every(isMissionStageSatisfied)) {
      const nowIso = this.now().toISOString()
      const completed = await this.updateLedger(missionChatId, prev => applyMissionCompleted(prev, nowIso))
      this.clearMissionBindings(missionChatId)
      this.emitNotification({
        kind: 'mission_completed', missionChatId, progress: computeMissionProgress(completed), ledger: completed, at: nowIso,
        summary: completed.finalSummary?.summary ?? `Mission「${completed.goal.slice(0, 80)}」已完成`,
        ...(completed.ownerBotId !== undefined ? { ownerBotId: completed.ownerBotId } : {}),
        ...(completed.ownerPlanChatId !== undefined ? { ownerPlanChatId: completed.ownerPlanChatId } : {}),
      })
      return completed
    }

    if (!ledger.budget.autoAdvanceEnabled) {
      if (countActiveMissionStages(ledger) === 0) {
        return await this.pauseMissionLocked(missionChatId, buildStalledMissionPauseReason(ledger))
      }
      return ledger
    }
    for (const stage of findReadyMissionStages(stages)) {
      ledger = (await readMissionLedger(this.deps.brokerRoot, missionChatId)) ?? ledger
      if (ledger.phase !== 'running') break
      if (ledger.budget.childTasksCreated >= ledger.budget.maxChildTasks) {
        return await this.pauseMissionLocked(missionChatId, `已达子任务数量上限 (${ledger.budget.maxChildTasks})，Mission 已自动暂停`)
      }
      const nowIso = this.now().toISOString()
      try {
        const info = await this.deps.inspectProject?.(stage.projectPath).catch(() => null)
        const fetchRemote = info?.vcsKind !== 'non-git'
        const autoApplyCopy = resolveStageEffectiveAutoApplyCopy(stage, ledger, info)
        const dispatchInput = await prepareStageDispatchInput({
          brokerRoot: this.deps.brokerRoot, missionChatId, ledger, stage, fetchRemote, autoApplyCopy,
          ...(info?.vcsKind !== undefined ? { vcsKind: info.vcsKind } : {}),
        })
        const created = await this.deps.createStageTask(dispatchInput)
        ledger = await this.updateLedger(missionChatId, prev => applyStageDispatched(prev, stage.id, created, nowIso))
        this.taskToStage.set(created.chatId, { missionChatId, stageId: stage.id })
        this.emitNotification({
          kind: 'stage_dispatched', missionChatId, stageId: stage.id, stageChatId: created.chatId, progress: computeMissionProgress(ledger), at: nowIso,
          summary: `已自动派发阶段「${stage.title}」(${stage.id}) -> 任务 ${created.chatId}`,
          ...(ledger.ownerBotId !== undefined ? { ownerBotId: ledger.ownerBotId } : {}),
          ...(ledger.ownerPlanChatId !== undefined ? { ownerPlanChatId: ledger.ownerPlanChatId } : {}),
        })
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        await this.pauseMissionLocked(missionChatId, `派发阶段「${stage.title}」失败：${errMsg.slice(0, 400)}`, { stageId: stage.id, status: 'failed', failureCount: stage.failureCount + 1 }, nowIso)
        break
      }
    }
    const finalLedger = (await readMissionLedger(this.deps.brokerRoot, missionChatId)) ?? ledger
    const finalStages = finalLedger.stages ?? []
    if (
      finalLedger.phase === 'running' &&
      finalStages.length > 0 &&
      !finalStages.every(isMissionStageSatisfied) &&
      countActiveMissionStages(finalLedger) === 0
    ) {
      return await this.pauseMissionLocked(missionChatId, buildStalledMissionPauseReason(finalLedger))
    }
    return finalLedger
  }

  private async updateLedger(
    missionChatId: string,
    updater: (current: MissionLedger) => MissionLedger,
  ): Promise<MissionLedger> {
    const updated = await patchMissionLedger(this.deps.brokerRoot, missionChatId, updater)
    if (updated === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
    if (updated.ownerPlanChatId !== undefined && (updated.phase === 'completed' || updated.phase === 'cancelled')) {
      await releasePlanTaskMissionLock({ brokerRoot: this.deps.brokerRoot, planChatId: updated.ownerPlanChatId, missionChatId, nowIso: updated.updatedAt, ...(this.deps.onOwnerPlanRecycleReleased !== undefined ? { onRecyclePolicyChanged: this.deps.onOwnerPlanRecycleReleased } : {}) }).catch(() => undefined)
    }
    this.deps.onMissionUpdated?.(missionChatId, updated); this.deps.autoRecycler?.onMissionUpdated(missionChatId, updated)
    return updated
  }

  private reindexMissionStages(missionChatId: string, ledger: MissionLedger): void {
    this.clearMissionBindings(missionChatId)
    for (const s of ledger.stages ?? []) {
      if (s.chatId !== undefined && !isMissionStageSatisfied(s)) {
        this.taskToStage.set(s.chatId, { missionChatId, stageId: s.id })
      }
    }
  }

  private clearMissionBindings(missionChatId: string): void {
    for (const [chatId, binding] of this.taskToStage) {
      if (binding.missionChatId === missionChatId) this.taskToStage.delete(chatId)
    }
  }

  private emitNotification(notification: MissionRunnerNotification): void {
    try { this.deps.notifyMissionEvent?.(notification) } catch (err) { this.logger.warn(`missionRunner notifyMissionEvent failed: ${String(err)}`) }
  }

  private async stopStageTasks(stages: readonly MissionStage[], action: string): Promise<void> {
    if (this.deps.stopTask === undefined) return
    for (const s of stages) {
      if (s.chatId === undefined) continue
      await this.deps.stopTask(s.chatId, s.deviceId).catch(err => {
        this.logger.warn(`mission ${action} stopTask failed (${s.chatId}): ${String(err)}`)
      })
    }
  }

  private async safeGetTaskDetail(chatId: string, deviceId?: string): Promise<Record<string, unknown> | null> {
    try { return await this.deps.getTaskDetail(chatId, deviceId) } catch { return null }
  }

  private async safeRefreshAndGetDetail(chatId: string, deviceId?: string): Promise<Record<string, unknown> | null> {
    let refreshed: TaskRemoteStatus | null = null
    if (this.deps.refreshTaskRemoteStatus !== undefined) {
      try { refreshed = await this.deps.refreshTaskRemoteStatus(chatId, deviceId) } catch { refreshed = null }
    }
    const detail = await this.safeGetTaskDetail(chatId, deviceId)
    if (refreshed === null) return detail
    return detail !== null ? { ...detail, remoteStatus: refreshed } : { remoteStatus: refreshed }
  }

  private async withMissionLock<T>(missionChatId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.missionLocks.get(missionChatId) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    const tracked = next.catch(() => undefined).finally(() => { if (this.missionLocks.get(missionChatId) === tracked) this.missionLocks.delete(missionChatId) })
    this.missionLocks.set(missionChatId, tracked)
    return next
  }
}
