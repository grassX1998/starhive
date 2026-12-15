import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  DEFAULT_MISSION_MAX_STAGE_FAILURES,
  findReadyMissionStages,
  isMissionStageSatisfied,
  validateMissionStagesDag,
  type BrokerEvtBody,
  type MissionLedger,
  type MissionProgress,
  type MissionStage,
  type TaskRemoteStatus,
} from '@starhive/protocol'

import { patchMissionLedger, readMissionLedger } from '../chat/storage/missionStore.js'
import { silentLogger, type Logger } from '../log.js'
import {
  buildStagePromptWithUpstreamContext,
  extractDeliveryAlertFromDetail,
  extractStageArtifactsFromDetail,
  mergeDeliveryOverrides,
} from './contextBuilder.js'
import {
  applyMissionCancelled,
  applyMissionCompleted,
  applyMissionPaused,
  applyMissionResumed,
  applyMissionStart,
  computeMissionProgress,
  mapMissionStage,
} from './ledgerTransitions.js'
import type { MissionRunnerDeps, MissionRunnerNotification, MissionTaskSignal } from './types.js'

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
    this.started = true
    this.stopped = false
    await this.recoverOnStart()
  }

  stop(): void {
    this.stopped = true
    this.started = false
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
      if (current.phase === 'completed' || current.phase === 'cancelled') {
        throw new Error(`Mission ${missionChatId} 已处于终态 (${current.phase})，无法启动`)
      }
      const updated = await this.updateLedger(missionChatId, prev =>
        applyMissionStart(prev, this.now().toISOString()),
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

  /** 适配器：从 Broker `chat.event` 提取任务完成/错误信号。 */
  async onChatEvent(body: BrokerEvtBody<'chat.event'>): Promise<void> {
    if (this.stopped || body.subscriptionId !== undefined || !this.taskToStage.has(body.chatId)) {
      return
    }
    const ev = body.event
    if (ev.type === 'turn_state' && ev.state === 'idle') {
      await this.onTaskSignal({ chatId: body.chatId, event: 'completed' })
    } else if (ev.type === 'error') {
      const msg = typeof ev.message === 'string' ? ev.message : '任务执行出错'
      await this.onTaskSignal({ chatId: body.chatId, event: 'error', reason: msg })
    }
  }

  /** 适配器：从 Broker `task.remoteStatus` 提取 PR 合并/打开/高危 Draft 降级/托管暂停/CI 失败信号。 */
  async onTaskRemoteStatus(chatId: string, status: TaskRemoteStatus): Promise<void> {
    if (this.stopped || !this.taskToStage.has(chatId)) return
    if (status.pr?.state === 'merged') {
      await this.onTaskSignal({ chatId, event: 'pr_merged', remoteStatus: status })
      return
    }
    const downgradeReason = status.delivery?.downgradeReason
    const highRiskPaths = status.delivery?.highRiskMatchedPaths
    if (downgradeReason !== undefined || (highRiskPaths !== undefined && highRiskPaths.length > 0)) {
      await this.onTaskSignal({
        chatId,
        event: 'draft_downgraded',
        reason:
          downgradeReason ??
          `命中高危路径（${highRiskPaths!.slice(0, 5).join('、')}），已降级为 Draft PR`,
        remoteStatus: status,
      })
      return
    }
    if (status.delivery?.phase === 'paused') {
      await this.onTaskSignal({
        chatId,
        event: 'delivery_paused',
        reason: status.delivery.pausedReason ?? 'PR 交付托管已暂停',
        remoteStatus: status,
      })
      return
    }
    if (status.pr?.state === 'open') {
      await this.onTaskSignal({ chatId, event: 'pr_open', remoteStatus: status })
      if (status.ci.state === 'failed') {
        await this.onTaskSignal({
          chatId,
          event: 'ci_failed',
          reason: 'PR CI 检查失败',
          remoteStatus: status,
        })
      }
    }
  }

  /** 适配器：任务归档通知（用于对账兜底）。 */
  async onTaskArchived(chatId: string): Promise<void> {
    if (this.stopped || !this.taskToStage.has(chatId)) return
    await this.onTaskSignal({ chatId, event: 'archived' })
  }

  /** 人工或控制面暂停 Mission。 */
  async pauseMission(missionChatId: string, reason = '用户手动暂停 Mission'): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () =>
      this.pauseMissionLocked(missionChatId, reason),
    )
  }

  /** 断点续跑：恢复暂停的 Mission，重置暂停/（可选）失败阶段并自动派发就绪阶段。 */
  async resumeMission(
    missionChatId: string,
    options?: { retryFailedStages?: boolean },
  ): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      if (current.phase === 'completed' || current.phase === 'cancelled') {
        throw new Error(`Mission ${missionChatId} 已处于终态 (${current.phase})，无法续跑`)
      }
      const retryFailed = options?.retryFailedStages ?? true
      const updated = await this.updateLedger(missionChatId, prev =>
        applyMissionResumed(prev, retryFailed, this.now().toISOString()),
      )
      this.reindexMissionStages(missionChatId, updated)
      await this.reconcileRunningStagesLocked(missionChatId)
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
      if (this.deps.stopTask !== undefined) {
        for (const s of activeStages) {
          await this.deps.stopTask(s.chatId!, s.deviceId).catch(err => {
            this.logger.warn(`mission cancel stopTask failed (${s.chatId}): ${String(err)}`)
          })
        }
      }
      const nowIso = this.now().toISOString()
      const updated = await this.updateLedger(missionChatId, prev =>
        applyMissionCancelled(prev, reason, nowIso),
      )
      this.clearMissionBindings(missionChatId)
      this.emitNotification({
        kind: 'mission_cancelled',
        missionChatId,
        ...(updated.ownerBotId !== undefined ? { ownerBotId: updated.ownerBotId } : {}),
        reason,
        summary: `Mission「${updated.goal.slice(0, 80)}」已取消：${reason}`,
        progress: computeMissionProgress(updated),
        at: nowIso,
      })
      return updated
    })
  }

  /** 跳过指定阶段；若 Mission 正在运行，立即评估并推进后续就绪阶段或收口 Mission。 */
  async skipStage(
    missionChatId: string,
    stageId: string,
    reason = '手动跳过阶段',
  ): Promise<MissionLedger> {
    return this.withMissionLock(missionChatId, async () => {
      const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
      if (current === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
      const target = (current.stages ?? []).find(s => s.id === stageId)
      if (target === undefined) throw new Error(`未找到阶段：${stageId}`)
      if (isMissionStageSatisfied(target)) return current
      const nowIso = this.now().toISOString()
      const updated = await this.updateLedger(missionChatId, prev =>
        mapMissionStage(
          prev,
          stageId,
          s => ({
            ...s,
            status: 'skipped' as const,
            summary: reason.slice(0, 2000),
            errorReason: reason.slice(0, 1000),
            completedAt: nowIso,
            updatedAt: nowIso,
          }),
          nowIso,
        ),
      )
      if (target.chatId !== undefined) this.taskToStage.delete(target.chatId)
      return updated.phase === 'running' ? await this.dispatchReadyStagesLocked(missionChatId) : updated
    })
  }

  async getMissionProgress(missionChatId: string): Promise<MissionProgress | null> {
    const ledger = await readMissionLedger(this.deps.brokerRoot, missionChatId)
    return ledger !== null ? computeMissionProgress(ledger) : null
  }

  private async handleStageSignalLocked(
    missionChatId: string,
    stageId: string,
    signal: MissionTaskSignal,
  ): Promise<boolean> {
    const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
    if (current === null || current.stages === undefined) return false
    if (current.phase === 'completed' || current.phase === 'cancelled' || current.phase === 'paused') {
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

    if (signal.event === 'draft_downgraded' || deliveryAlert.downgradedToDraft) {
      const reason =
        signal.reason ?? deliveryAlert.downgradeReason ?? '命中高危路径降级为 Draft PR，Mission 已熔断暂停'
      await this.pauseMissionLocked(missionChatId, reason, {
        stageId,
        status: 'paused',
        ...extracted,
      }, nowIso)
      return true
    }

    if (signal.event === 'delivery_paused') {
      const reason = signal.reason ?? deliveryAlert.pausedReason ?? 'PR 交付托管已暂停'
      await this.pauseMissionLocked(missionChatId, reason, {
        stageId,
        status: 'paused',
        ...extracted,
      }, nowIso)
      return true
    }

    if (signal.event === 'pr_merged') {
      await this.completeStageAndAdvanceLocked(missionChatId, stageId, 'merged', extracted, nowIso)
      return true
    }

    if (signal.event === 'pr_open') {
      if (stage.status === 'running') {
        await this.updateLedger(missionChatId, prev =>
          mapMissionStage(
            prev,
            stageId,
            s => ({
              ...s,
              status: 'pr_open' as const,
              ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
              ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
              updatedAt: nowIso,
            }),
            nowIso,
          ),
        )
      }
      return true
    }

    if (signal.event === 'completed' || signal.event === 'archived') {
      if (extracted.artifacts?.prState === 'merged') {
        await this.completeStageAndAdvanceLocked(missionChatId, stageId, 'merged', extracted, nowIso)
        return true
      }
      if (signal.event === 'completed' && stage.advanceOn === 'completed') {
        await this.completeStageAndAdvanceLocked(missionChatId, stageId, 'completed', extracted, nowIso)
        return true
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
        await this.pauseMissionLocked(missionChatId, pauseReason, {
          stageId,
          status: 'failed',
          failureCount: nextCount,
          ...extracted,
        }, nowIso)
      } else {
        await this.updateLedger(missionChatId, prev =>
          mapMissionStage(
            prev,
            stageId,
            s => ({
              ...s,
              failureCount: nextCount,
              errorReason: baseReason.slice(0, 1000),
              ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
              updatedAt: nowIso,
            }),
            nowIso,
          ),
        )
      }
      return true
    }
    return false
  }

  private async completeStageAndAdvanceLocked(
    missionChatId: string,
    stageId: string,
    finalStatus: 'merged' | 'completed',
    extracted: { artifacts?: MissionStage['artifacts']; summary?: string },
    nowIso: string,
  ): Promise<void> {
    const updated = await this.updateLedger(missionChatId, prev =>
      mapMissionStage(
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
          return next
        },
        nowIso,
      ),
    )
    const doneStage = (updated.stages ?? []).find(s => s.id === stageId)
    if (doneStage?.chatId !== undefined) this.taskToStage.delete(doneStage.chatId)
    await this.dispatchReadyStagesLocked(missionChatId)
  }

  private async pauseMissionLocked(
    missionChatId: string,
    reason: string,
    stageUpdate?: {
      stageId: string
      status: 'paused' | 'failed'
      failureCount?: number
      artifacts?: MissionStage['artifacts']
      summary?: string
    },
    nowIso = this.now().toISOString(),
  ): Promise<MissionLedger> {
    const updated = await this.updateLedger(missionChatId, prev =>
      applyMissionPaused(prev, reason, nowIso, stageUpdate),
    )
    this.emitNotification({
      kind: 'mission_paused',
      missionChatId,
      ...(updated.ownerBotId !== undefined ? { ownerBotId: updated.ownerBotId } : {}),
      ...(stageUpdate !== undefined ? { stageId: stageUpdate.stageId } : {}),
      reason,
      summary: `Mission「${updated.goal.slice(0, 80)}」已暂停：${reason}`,
      progress: computeMissionProgress(updated),
      at: nowIso,
    })
    return updated
  }

  private async reconcileRunningStagesLocked(missionChatId: string): Promise<void> {
    const current = await readMissionLedger(this.deps.brokerRoot, missionChatId)
    if (current === null || current.stages === undefined) return
    const active = current.stages.filter(
      s => (s.status === 'running' || s.status === 'pr_open') && s.chatId !== undefined,
    )
    for (const stage of active) {
      const detail = await this.safeGetTaskDetail(stage.chatId!, stage.deviceId)
      if (detail === null) continue
      const alert = extractDeliveryAlertFromDetail(detail)
      const extracted = extractStageArtifactsFromDetail(detail, stage.artifacts)
      if (extracted.artifacts?.prState === 'merged') {
        await this.handleStageSignalLocked(missionChatId, stage.id, { chatId: stage.chatId!, event: 'pr_merged' })
      } else if (alert.downgradedToDraft) {
        await this.handleStageSignalLocked(missionChatId, stage.id, {
          chatId: stage.chatId!,
          event: 'draft_downgraded',
          ...(alert.downgradeReason !== undefined ? { reason: alert.downgradeReason } : {}),
        })
      } else if (alert.paused) {
        await this.handleStageSignalLocked(missionChatId, stage.id, {
          chatId: stage.chatId!,
          event: 'delivery_paused',
          ...(alert.pausedReason !== undefined ? { reason: alert.pausedReason } : {}),
        })
      } else if (stage.advanceOn === 'completed' && detail.turnState === 'idle') {
        await this.handleStageSignalLocked(missionChatId, stage.id, { chatId: stage.chatId!, event: 'completed' })
      } else if (extracted.artifacts?.prState === 'open' && stage.status === 'running') {
        await this.handleStageSignalLocked(missionChatId, stage.id, { chatId: stage.chatId!, event: 'pr_open' })
      }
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
        kind: 'mission_completed',
        missionChatId,
        ...(completed.ownerBotId !== undefined ? { ownerBotId: completed.ownerBotId } : {}),
        summary: completed.finalSummary?.summary ?? `Mission「${completed.goal.slice(0, 80)}」已完成`,
        progress: computeMissionProgress(completed),
        at: nowIso,
      })
      return completed
    }

    if (!ledger.budget.autoAdvanceEnabled) return ledger
    for (const stage of findReadyMissionStages(stages)) {
      ledger = (await readMissionLedger(this.deps.brokerRoot, missionChatId)) ?? ledger
      if (ledger.phase !== 'running') break
      if (ledger.budget.childTasksCreated >= ledger.budget.maxChildTasks) {
        return await this.pauseMissionLocked(
          missionChatId,
          `已达子任务数量上限 (${ledger.budget.maxChildTasks})，Mission 已自动暂停`,
        )
      }
      const promptWithCtx = buildStagePromptWithUpstreamContext(ledger, stage)
      const deliveryOverride = mergeDeliveryOverrides(ledger.deliveryOverride, stage.deliveryOverride)
      const nowIso = this.now().toISOString()
      try {
        const created = await this.deps.createStageTask({
          missionChatId,
          stageId: stage.id,
          projectPath: stage.projectPath,
          title: stage.title,
          prompt: promptWithCtx,
          fetchRemote: true,
          ...(deliveryOverride !== undefined ? { deliveryOverride } : {}),
          ...(stage.baseRef !== undefined ? { baseRef: stage.baseRef } : {}),
          ...(stage.branch !== undefined ? { branch: stage.branch } : {}),
          ...(stage.engine !== undefined ? { engine: stage.engine } : {}),
          ...(stage.model !== undefined ? { model: stage.model } : {}),
          ...(stage.workspaceMode !== undefined ? { workspaceMode: stage.workspaceMode } : {}),
          ...(stage.deviceId !== undefined ? { deviceId: stage.deviceId } : {}),
          ...(ledger.ownerBotId !== undefined ? { ownerBotId: ledger.ownerBotId } : {}),
        })
        ledger = await this.updateLedger(missionChatId, prev => ({
          ...mapMissionStage(
            prev,
            stage.id,
            s => ({
              ...s,
              status: 'running' as const,
              chatId: created.chatId,
              ...(created.deviceId !== undefined ? { deviceId: created.deviceId } : {}),
              ...(created.branch !== undefined
                ? { artifacts: { ...s.artifacts, branch: created.branch } }
                : {}),
              startedAt: nowIso,
              updatedAt: nowIso,
            }),
            nowIso,
          ),
          budget: { ...prev.budget, childTasksCreated: prev.budget.childTasksCreated + 1 },
        }))
        this.taskToStage.set(created.chatId, { missionChatId, stageId: stage.id })
        this.emitNotification({
          kind: 'stage_dispatched',
          missionChatId,
          ...(ledger.ownerBotId !== undefined ? { ownerBotId: ledger.ownerBotId } : {}),
          stageId: stage.id,
          stageChatId: created.chatId,
          summary: `已自动派发阶段「${stage.title}」(${stage.id}) -> 任务 ${created.chatId}`,
          progress: computeMissionProgress(ledger),
          at: nowIso,
        })
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        await this.pauseMissionLocked(
          missionChatId,
          `派发阶段「${stage.title}」失败：${errMsg.slice(0, 400)}`,
          { stageId: stage.id, status: 'failed', failureCount: stage.failureCount + 1 },
          nowIso,
        )
        break
      }
    }
    return (await readMissionLedger(this.deps.brokerRoot, missionChatId)) ?? ledger
  }

  private async updateLedger(
    missionChatId: string,
    updater: (current: MissionLedger) => MissionLedger,
  ): Promise<MissionLedger> {
    const updated = await patchMissionLedger(this.deps.brokerRoot, missionChatId, updater)
    if (updated === null) throw new Error(`Mission 账本不存在：${missionChatId}`)
    this.deps.onMissionUpdated?.(missionChatId, updated)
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
    try {
      this.deps.notifyMissionEvent?.(notification)
    } catch (err) {
      this.logger.warn(`missionRunner notifyMissionEvent failed: ${String(err)}`)
    }
  }

  private async safeGetTaskDetail(
    chatId: string,
    deviceId?: string,
  ): Promise<Record<string, unknown> | null> {
    try {
      return await this.deps.getTaskDetail(chatId, deviceId)
    } catch {
      return null
    }
  }

  private async withMissionLock<T>(missionChatId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.missionLocks.get(missionChatId) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    const tracked = next.finally(() => {
      if (this.missionLocks.get(missionChatId) === tracked) {
        this.missionLocks.delete(missionChatId)
      }
    })
    this.missionLocks.set(missionChatId, tracked)
    return next
  }
}
