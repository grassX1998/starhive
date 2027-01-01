import type { BrokerEvtBody, MissionLedger, MissionStage, MissionVerifyTier } from '@starhive/protocol'

import { listChatMetas, loadChatState, readChatMeta, type ChatMeta } from '../chat/log.js'
import { computeCopyWorkspaceDiff } from '../chat/storage/copyWorkspace.js'
import { readMissionLedger } from '../chat/storage/missionStore.js'
import { countRunningTasks } from '../chat/storage/state-reducer.js'
import { silentLogger, type Logger } from '../log.js'
import {
  evaluateMissionAutoRecycleEligibility,
  evaluateOwnerPlanAutoArchiveEligibility,
  hasChatRealUserMessageAfter,
  isInternalSystemUserMessage,
  type MissionAutoRecycleEligibilityReason,
} from './ownerPlanBinding.js'

/** 默认已完成 Mission 0-Token 自动安全回收静置宽限期：60 秒（与 `on_stage_done` 对齐）。 */
export const DEFAULT_MISSION_AUTO_RECYCLE_GRACE_MS = 60 * 1000
/** 默认周期 Reconciler 对账间隔：2 分钟（仅 O(active) 扫描活跃任务）。 */
export const DEFAULT_MISSION_RECONCILE_INTERVAL_MS = 2 * 60 * 1000
/** 方案 A 新近结案汇报窗口：30 分钟内完成触发唯一汇报事件，超窗重启补收静默留痕防刷屏。 */
export const RECENT_COMPLETION_NOTIFY_WINDOW_MS = 30 * 60 * 1000

/** 判定 Mission 账本是否满足 0-Token 自动安全回收资格（委托单一真相源）。 */
export function isAutoRecyclableMissionLedger(ledger: MissionLedger): boolean {
  return evaluateMissionAutoRecycleEligibility(ledger).eligible
}

export type MissionAutoRecycleSkipReason =
  | MissionAutoRecycleEligibilityReason
  | 'stopped'
  | 'in_flight'
  | 'user_retained'
  | 'unapplied_copy_changes'
  | 'active_children'
  | 'archive_blocked'

export interface MissionAutoRecycleOutcome {
  archived: boolean
  ownerPlanArchived?: boolean
  reason?: MissionAutoRecycleSkipReason | string
}

export interface MissionAutoArchivedPrSummary {
  stageId: string
  stageTitle: string
  prNumber?: number
  prUrl?: string
}

export interface MissionAutoArchivedInfo {
  chatId: string
  title: string
  projectPath: string
  at: string
  stageCount: number
  ownerBotId?: string
  mergedPrs: MissionAutoArchivedPrSummary[]
  verifyTier?: MissionVerifyTier
  verifySummary?: string
  ownerPlanChatId?: string
  ownerPlanArchived?: boolean
  ownerPlanTitle?: string
  /** 是否在方案 A 新近结案窗口内（true 推送唯一汇报事件，false 仅写留痕防重启刷屏）。 */
  shouldNotifyHost?: boolean
}

export interface OwnerPlanCascadeArchivedInfo {
  missionChatId: string
  missionTitle: string
  planChatId: string
  planTitle?: string
  projectPath: string
  ownerBotId?: string
  at: string
}

export interface MissionAutoRecycleFallbackInfo {
  missionChatId: string
  ledger: MissionLedger
  reason: string
  at: string
}

export interface MissionReconcileResult {
  scheduled: number
  recycledMissions: number
  cascadedOwnerPlans: number
}

export type MissionArchiveTaskFn = (
  chatId: string,
) => Promise<{ ok: boolean; reason?: string; projectPath?: string; archivedOwnerPlanChatId?: string }>

export interface MissionAutoRecycleDeps {
  brokerRoot: string
  archiveMissionTask: MissionArchiveTaskFn
  /** 可选：联动归档监护 Plan Task 的实现（默认复用 `archiveMissionTask`）。 */
  archiveOwnerPlanTask?: MissionArchiveTaskFn
  /** 可选：协同安全归档已完成只读/非 PR 终态阶段子任务（默认复用 `archiveMissionTask`）。 */
  archiveStageChildTask?: MissionArchiveTaskFn
  isTaskActivelyRunning?: (chatId: string) => Promise<boolean>
  hasActiveTriggers?: (chatId: string) => boolean | Promise<boolean>
  onAutoArchived?: (info: MissionAutoArchivedInfo) => void | Promise<void>
  /** 可选：手动/工具归档或 Reconciler 补收联动归档 `ownerPlanChatId` 后的回调。 */
  onOwnerPlanCascadeArchived?: (info: OwnerPlanCascadeArchivedInfo) => void | Promise<void>
  /** 可选：宽限期内用户插话或遇非瞬态阻断时回落补发完成通知，确保绝不漏报。 */
  onAutoRecycleFallbackNotify?: (info: MissionAutoRecycleFallbackInfo) => void | Promise<void>
  /** 可选：周期对账间隔（默认 2 分钟；`<= 0` 关闭周期定时器）。 */
  reconcileIntervalMs?: number
  now?: () => Date
  logger?: Logger
}

function isTerminalNonPrStageChild(stage: MissionStage | undefined, child: ChatMeta): boolean {
  return (
    stage !== undefined &&
    (stage.status === 'completed' || stage.status === 'merged') &&
    stage.deviceId === undefined &&
    stage.advanceOn === 'completed' &&
    stage.artifacts?.prNumber === undefined &&
    child.worktree === undefined &&
    child.recyclePolicy !== 'manual' &&
    (stage.kind === 'verify' || child.recyclePolicy === 'on_stage_done')
  )
}

function collectMergedPrSummaries(stages: readonly MissionStage[]): MissionAutoArchivedPrSummary[] {
  const mergedPrs: MissionAutoArchivedPrSummary[] = []
  for (const stage of stages) {
    if (stage.status !== 'merged') continue
    if (stage.artifacts?.prNumber !== undefined || stage.artifacts?.prUrl !== undefined) {
      mergedPrs.push({
        stageId: stage.id,
        stageTitle: stage.title,
        ...(stage.artifacts.prNumber !== undefined ? { prNumber: stage.artifacts.prNumber } : {}),
        ...(stage.artifacts.prUrl !== undefined ? { prUrl: stage.artifacts.prUrl } : {}),
      })
    }
  }
  return mergedPrs
}

function resolveCompletedAtIso(ledger: MissionLedger, fallback?: string): string {
  return ledger.finalSummary?.completedAt ?? ledger.updatedAt ?? fallback ?? ''
}

/**
 * 已完成 Mission 0-Token 自动安全回收器与 O(active) 周期对账器：
 * - 单一资格真相源（放行含 `skipped` 但经 `__verify__ PASS` 兜底的完结 Mission，守住全硬红线）；
 * - 方案 A 宽限期满协同收口终态只读阶段子任务 → Mission 主卡 → `ownerPlanChatId` 并输出唯一汇报；
 * - 统一 `tryCascadeArchiveOwnerPlan` 同时承接 0-Token 回收、手动/工具归档回调与周期自愈；
 * - 持久化结案后真实用户消息守卫 + 过滤内部系统消息，防止重启失忆或系统通知误标保留。
 */
export class MissionAutoRecycler {
  private readonly graceMs: number
  private readonly reconcileIntervalMs: number
  private readonly now: () => Date
  private readonly logger: Logger
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly missionOwnerPlans = new Map<string, string>()
  private readonly userRetained = new Set<string>()
  private readonly fallbackNotified = new Set<string>()
  private readonly generations = new Map<string, number>()
  private readonly inFlight = new Set<string>()
  private readonly ownerPlanInFlight = new Set<string>()
  private reconcileTimer: NodeJS.Timeout | null = null
  private reconciling = false
  private stopped = false

  constructor(private readonly deps: MissionAutoRecycleDeps, graceMs?: number) {
    this.graceMs = Math.max(0, Math.trunc(graceMs ?? DEFAULT_MISSION_AUTO_RECYCLE_GRACE_MS))
    this.reconcileIntervalMs = Math.trunc(deps.reconcileIntervalMs ?? DEFAULT_MISSION_RECONCILE_INTERVAL_MS)
    this.now = deps.now ?? (() => new Date())
    this.logger = deps.logger ?? silentLogger
  }

  pendingCount(): number { return this.timers.size }
  hasPending(chatId: string): boolean { return this.timers.has(chatId) }

  cancel(chatId: string): void {
    this.bumpGeneration(chatId)
    this.missionOwnerPlans.delete(chatId)
    const timer = this.timers.get(chatId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.timers.delete(chatId)
    }
  }

  startReconciler(): void {
    if (this.stopped || this.reconcileIntervalMs <= 0 || this.reconcileTimer !== null) return
    this.reconcileTimer = setInterval(() => {
      if (this.stopped) return
      void this.reconcileOnce().catch(err => {
        this.logger.warn(`mission auto-recycle reconcile failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, this.reconcileIntervalMs)
    this.reconcileTimer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.reconcileTimer !== null) {
      clearInterval(this.reconcileTimer)
      this.reconcileTimer = null
    }
    for (const [chatId, timer] of this.timers.entries()) {
      this.bumpGeneration(chatId)
      clearTimeout(timer)
      this.timers.delete(chatId)
    }
    this.missionOwnerPlans.clear()
  }

  /** 若宽限期内 Mission 或其绑定监护 Plan Task 收到真实用户新消息，取消自动回收并回落补发通知。 */
  onUserMessage(chatId: string): boolean {
    if (this.stopped) return false
    const retainedMissions: string[] = []
    if (this.timers.has(chatId) || this.inFlight.has(chatId)) {
      this.userRetained.add(chatId)
      this.cancel(chatId)
      retainedMissions.push(chatId)
    }
    for (const [missionChatId, ownerPlanChatId] of [...this.missionOwnerPlans.entries()]) {
      if (ownerPlanChatId !== chatId) continue
      this.userRetained.add(missionChatId)
      this.cancel(missionChatId)
      if (!retainedMissions.includes(missionChatId)) retainedMissions.push(missionChatId)
    }
    for (const missionChatId of retainedMissions) {
      void this.emitFallbackNotifyById(missionChatId, '宽限期内收到用户新消息，已取消自动归档并保留人工处理')
    }
    return retainedMissions.length > 0
  }

  /** 监听 Broker `chat.event`：仅捕获真实用户新消息（过滤内部系统通知）以打断宽限期自动回收。 */
  onChatEvent(body: BrokerEvtBody<'chat.event'>): void {
    if (this.stopped || body.subscriptionId !== undefined) return
    if (body.event.type === 'message' && body.event.message.role === 'user') {
      if (isInternalSystemUserMessage(body.event.message)) return
      this.onUserMessage(body.chatId)
    }
  }

  /** Mission 账本更新通知：若满足自动回收资格则按宽限期挂起回收定时器，否则取消已有定时器。 */
  onMissionUpdated(chatId: string, ledger: MissionLedger): void {
    if (this.stopped) return
    if (!evaluateMissionAutoRecycleEligibility(ledger).eligible) {
      this.userRetained.delete(chatId)
      this.fallbackNotified.delete(chatId)
      this.cancel(chatId)
      return
    }
    if (this.userRetained.has(chatId)) return
    this.scheduleTimer(chatId, this.computeRemainingDelayMs(resolveCompletedAtIso(ledger)), ledger.ownerPlanChatId)
  }

  /**
   * 任务归档通知：
   * - 若归档的是 Mission 主卡且非本回收器 inFlight（如 Bot/人工抢先归档）：取消定时器并立即触发统一 `ownerPlanChatId` 联动收口；
   * - 若归档的是阶段子任务：为关联的已完成合格 Mission 补挂剩余宽限期定时器。
   */
  async onTaskArchived(archivedChatId: string): Promise<void> {
    if (this.stopped) return
    if (this.inFlight.has(archivedChatId)) {
      this.cancel(archivedChatId)
      return
    }
    const wasUserRetained = this.userRetained.has(archivedChatId)
    this.userRetained.delete(archivedChatId)
    this.cancel(archivedChatId)

    const archivedMeta = await readChatMeta(this.deps.brokerRoot, archivedChatId).catch(() => null)
    if (archivedMeta?.kind === 'task' && archivedMeta.taskKind === 'orchestrator') {
      if (!wasUserRetained && archivedMeta.archiveReason !== 'abandoned') {
        const ledger = await readMissionLedger(this.deps.brokerRoot, archivedChatId).catch(() => null)
        if (ledger !== null && ledger.ownerPlanChatId !== undefined && evaluateMissionAutoRecycleEligibility(ledger).eligible) {
          await this.tryCascadeArchiveOwnerPlan(archivedChatId, ledger, { missionMeta: archivedMeta, notifyCascade: true })
        }
      }
      return
    }

    const metas = await listChatMetas(this.deps.brokerRoot).catch(() => [])
    for (const meta of metas) {
      if (this.stopped) break
      if (meta.archived === true || meta.closedAt !== undefined) continue
      if (meta.kind !== 'task' || meta.taskKind !== 'orchestrator') continue
      if (this.userRetained.has(meta.chatId) || this.timers.has(meta.chatId) || this.inFlight.has(meta.chatId)) continue
      const ledger = await readMissionLedger(this.deps.brokerRoot, meta.chatId).catch(() => null)
      if (ledger === null || !evaluateMissionAutoRecycleEligibility(ledger).eligible) continue
      if (!(ledger.stages ?? []).some(stage => stage.chatId === archivedChatId)) continue
      this.scheduleTimer(meta.chatId, this.computeRemainingDelayMs(resolveCompletedAtIso(ledger, meta.updatedAt)), ledger.ownerPlanChatId)
    }
  }

  /** Broker 启动反熵扫描并拉起周期 Reconciler（覆盖未归档合格 Mission 与存量已归档 Mission 的孤儿 Plan 卡）。 */
  async scanPendingOnStart(): Promise<number> {
    this.stopped = false
    this.startReconciler()
    const res = await this.reconcileOnce()
    return res.scheduled + res.recycledMissions
  }

  /**
   * O(active) 幂等周期对账（双 Pass）：
   * - Pass 1：扫描未归档合格 Mission（宽限期满即刻回收，未满补挂剩余定时器，校验持久化用户活动）；
   * - Pass 2：仅针对当前活跃 Plan 卡指向的已归档合格 Mission 自愈联动归档孤儿 `ownerPlanChatId`。
   */
  async reconcileOnce(): Promise<MissionReconcileResult> {
    if (this.stopped || this.reconciling) return { scheduled: 0, recycledMissions: 0, cascadedOwnerPlans: 0 }
    this.reconciling = true
    let scheduled = 0
    let recycledMissions = 0
    let cascadedOwnerPlans = 0
    try {
      const metas = await listChatMetas(this.deps.brokerRoot).catch(() => [])
      for (const meta of metas) {
        if (this.stopped) break
        if (meta.archived === true || meta.closedAt !== undefined) continue
        if (meta.kind !== 'task' || meta.taskKind !== 'orchestrator') continue
        if (this.userRetained.has(meta.chatId) || this.timers.has(meta.chatId) || this.inFlight.has(meta.chatId)) continue
        const ledger = await readMissionLedger(this.deps.brokerRoot, meta.chatId).catch(() => null)
        if (ledger === null || !evaluateMissionAutoRecycleEligibility(ledger).eligible) continue
        const completedAtIso = resolveCompletedAtIso(ledger, meta.updatedAt)
        if (await hasChatRealUserMessageAfter(this.deps.brokerRoot, meta.chatId, completedAtIso)) {
          this.userRetained.add(meta.chatId)
          continue
        }
        const delayMs = this.computeRemainingDelayMs(completedAtIso)
        if (delayMs === 0) {
          const out = await this.tryRecycle(meta.chatId)
          if (out.archived) {
            recycledMissions += 1
            if (out.ownerPlanArchived === true) cascadedOwnerPlans += 1
          }
        } else {
          this.scheduleTimer(meta.chatId, delayMs, ledger.ownerPlanChatId)
          scheduled += 1
        }
      }

      const activePlanMissionIds = new Set<string>()
      for (const meta of metas) {
        const missionId = meta.managedMissionId?.trim()
        if (
          meta.archived !== true &&
          meta.closedAt === undefined &&
          meta.kind === 'task' &&
          meta.taskKind !== 'orchestrator' &&
          meta.taskIntent === 'plan' &&
          missionId !== undefined &&
          missionId.length > 0
        ) {
          activePlanMissionIds.add(missionId)
        }
      }
      if (activePlanMissionIds.size > 0) {
        const metaById = new Map(metas.map(m => [m.chatId, m]))
        for (const missionId of activePlanMissionIds) {
          if (this.stopped) break
          const missionMeta = metaById.get(missionId)
          if (missionMeta === undefined || (missionMeta.archived !== true && missionMeta.closedAt === undefined)) continue
          if (missionMeta.archiveReason === 'abandoned') continue
          const ledger = await readMissionLedger(this.deps.brokerRoot, missionId).catch(() => null)
          if (ledger === null || ledger.ownerPlanChatId === undefined || !evaluateMissionAutoRecycleEligibility(ledger).eligible) continue
          if (this.computeRemainingDelayMs(resolveCompletedAtIso(ledger, missionMeta.updatedAt)) > 0) continue
          const cascaded = await this.tryCascadeArchiveOwnerPlan(missionId, ledger, { missionMeta, allMetas: metas, notifyCascade: true })
          if (cascaded.archived) cascadedOwnerPlans += 1
        }
      }
      return { scheduled, recycledMissions, cascadedOwnerPlans }
    } finally {
      this.reconciling = false
    }
  }

  /** 统一幂等联动归档 `ownerPlanChatId`（带 `ownerPlanInFlight` 互斥，供三路共用）。 */
  async tryCascadeArchiveOwnerPlan(
    missionChatId: string,
    ledger: MissionLedger,
    options?: { missionMeta?: ChatMeta | null; allMetas?: readonly ChatMeta[]; notifyCascade?: boolean },
  ): Promise<{ archived: boolean; planChatId?: string; planTitle?: string; reason?: string }> {
    const ownerPlanChatId = ledger.ownerPlanChatId
    if (ownerPlanChatId === undefined) return { archived: false, reason: 'no_owner_plan' }
    if (this.stopped) return { archived: false, planChatId: ownerPlanChatId, reason: 'stopped' }
    if (this.ownerPlanInFlight.has(ownerPlanChatId)) return { archived: false, planChatId: ownerPlanChatId, reason: 'in_flight' }
    this.ownerPlanInFlight.add(ownerPlanChatId)
    try {
      const eligibility = evaluateMissionAutoRecycleEligibility(ledger)
      if (!eligibility.eligible) return { archived: false, planChatId: ownerPlanChatId, reason: eligibility.reason ?? 'not_eligible' }
      const missionMeta = options?.missionMeta !== undefined ? options.missionMeta : await readChatMeta(this.deps.brokerRoot, missionChatId).catch(() => null)
      if (missionMeta?.archiveReason === 'abandoned') return { archived: false, planChatId: ownerPlanChatId, reason: 'mission_abandoned' }
      const planCheck = await evaluateOwnerPlanAutoArchiveEligibility({
        brokerRoot: this.deps.brokerRoot,
        planChatId: ownerPlanChatId,
        missionChatId,
        missionCompletedAt: resolveCompletedAtIso(ledger),
        ...(this.deps.isTaskActivelyRunning !== undefined ? { isTaskActivelyRunning: this.deps.isTaskActivelyRunning } : {}),
        ...(this.deps.hasActiveTriggers !== undefined ? { hasActiveTriggers: this.deps.hasActiveTriggers } : {}),
        ...(options?.allMetas !== undefined ? { allMetas: options.allMetas } : {}),
      }).catch(() => ({ eligible: false as const, reason: 'not_eligible' as const }))
      if (!planCheck.eligible) {
        this.logger.info(`mission auto-recycle kept owner plan ${ownerPlanChatId}: ${planCheck.reason ?? 'not_eligible'}`)
        return { archived: false, planChatId: ownerPlanChatId, reason: planCheck.reason ?? 'not_eligible' }
      }
      const archivePlan = this.deps.archiveOwnerPlanTask ?? this.deps.archiveMissionTask
      const planRes: Awaited<ReturnType<MissionArchiveTaskFn>> = await archivePlan(ownerPlanChatId).catch(err => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }))
      if (!planRes.ok) {
        this.logger.info(`mission auto-recycle skipped owner plan ${ownerPlanChatId}: ${planRes.reason ?? 'archive_blocked'}`)
        return { archived: false, planChatId: ownerPlanChatId, reason: planRes.reason ?? 'archive_blocked' }
      }
      const planTitle = planCheck.meta?.title
      if (options?.notifyCascade === true) {
        const projectPath = planRes.projectPath ?? planCheck.meta?.projectPath ?? planCheck.meta?.cwd ?? missionMeta?.projectPath ?? missionMeta?.cwd ?? ''
        const ownerBotId = ledger.ownerBotId ?? missionMeta?.orchestrator?.botId
        await Promise.resolve(this.deps.onOwnerPlanCascadeArchived?.({
          missionChatId,
          missionTitle: missionMeta?.title ?? ledger.goal.slice(0, 80),
          planChatId: ownerPlanChatId,
          ...(planTitle !== undefined ? { planTitle } : {}),
          projectPath,
          ...(ownerBotId !== undefined ? { ownerBotId } : {}),
          at: this.now().toISOString(),
        })).catch(err => {
          this.logger.warn(`mission auto-recycle onOwnerPlanCascadeArchived failed for ${ownerPlanChatId}: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
      return { archived: true, planChatId: ownerPlanChatId, ...(planTitle !== undefined ? { planTitle } : {}) }
    } finally {
      this.ownerPlanInFlight.delete(ownerPlanChatId)
    }
  }

  /** 实时复核保护边界，协同收口终态只读子任务、安全归档 Mission 主卡并联动归档 `ownerPlanChatId`。 */
  async tryRecycle(chatId: string): Promise<MissionAutoRecycleOutcome> {
    if (this.stopped) return { archived: false, reason: 'stopped' }
    if (this.userRetained.has(chatId)) return { archived: false, reason: 'user_retained' }
    if (this.inFlight.has(chatId)) return { archived: false, reason: 'in_flight' }
    this.inFlight.add(chatId)
    try {
      const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
      if (meta === null || meta.archived === true || meta.closedAt !== undefined || meta.kind !== 'task' || meta.taskKind !== 'orchestrator') {
        return { archived: false, reason: 'not_eligible' }
      }
      const ledger = await readMissionLedger(this.deps.brokerRoot, chatId).catch(() => null)
      const eligibility = evaluateMissionAutoRecycleEligibility(ledger)
      if (!eligibility.eligible || ledger === null) return { archived: false, reason: eligibility.reason ?? 'not_eligible' }

      if (await hasChatRealUserMessageAfter(this.deps.brokerRoot, chatId, resolveCompletedAtIso(ledger))) {
        this.userRetained.add(chatId)
        await this.emitFallbackNotify(chatId, ledger, '结案后收到用户新消息，已取消自动归档并保留人工处理')
        return { archived: false, reason: 'user_retained' }
      }

      const stages = ledger.stages ?? []
      const allMetas = await listChatMetas(this.deps.brokerRoot).catch(() => [])
      const metaById = new Map(allMetas.map(m => [m.chatId, m]))
      for (const stage of stages) {
        if (stage.chatId === undefined) continue
        const stageMeta = metaById.get(stage.chatId)
        if (stageMeta?.workspace?.mode === 'copy' && stageMeta.workspace.cleanedAt === undefined) {
          const copyDiff = await computeCopyWorkspaceDiff(this.deps.brokerRoot, stageMeta.chatId, stageMeta.workspace.rootPath, { maxFiles: 1 }).catch(() => null)
          if (copyDiff !== null && copyDiff.files.length > 0) {
            this.logger.info(`mission auto-recycle skipped for ${chatId}: unapplied_copy_changes (${stageMeta.chatId})`)
            await this.emitFallbackNotify(chatId, ledger, `阶段子任务 ${stageMeta.chatId} 副本工作区存在未回写改动`)
            return { archived: false, reason: 'unapplied_copy_changes' }
          }
        }
      }

      const stageChatIds = new Set(stages.flatMap(s => (s.chatId !== undefined ? [s.chatId] : [])))
      const activeChildren = allMetas.filter(
        other => other.chatId !== chatId && other.archived !== true && (other.orchestrator?.parentTaskId === chatId || stageChatIds.has(other.chatId)),
      )
      const remainingActiveChildren: string[] = []
      const archiveChild = this.deps.archiveStageChildTask ?? this.deps.archiveMissionTask
      for (const child of activeChildren) {
        const stage = stages.find(s => s.chatId === child.chatId)
        if (isTerminalNonPrStageChild(stage, child) && (await this.canSafelyArchiveTerminalChild(child))) {
          const childRes = await archiveChild(child.chatId).catch(err => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }))
          if (childRes.ok) continue
        }
        remainingActiveChildren.push(child.chatId)
      }
      if (remainingActiveChildren.length > 0) {
        this.logger.info(`mission auto-recycle skipped for ${chatId}: active_children`)
        return { archived: false, reason: 'active_children' }
      }
      if (this.userRetained.has(chatId)) return { archived: false, reason: 'user_retained' }

      const res = await this.deps.archiveMissionTask(chatId)
      if (!res.ok) {
        const reason = res.reason ?? 'archive_blocked'
        this.logger.info(`mission auto-recycle skipped for ${chatId}: ${reason}`)
        await this.emitFallbackNotify(chatId, ledger, reason)
        return { archived: false, reason }
      }
      this.missionOwnerPlans.delete(chatId)

      const ownerPlanChatId = ledger.ownerPlanChatId
      let ownerPlanArchived = false
      let ownerPlanTitle: string | undefined
      if (ownerPlanChatId !== undefined) {
        if (res.archivedOwnerPlanChatId === ownerPlanChatId) {
          ownerPlanArchived = true
          ownerPlanTitle = metaById.get(ownerPlanChatId)?.title
        } else {
          const cascaded = await this.tryCascadeArchiveOwnerPlan(chatId, ledger, {
            missionMeta: { ...meta, archived: true },
            allMetas,
            notifyCascade: false,
          })
          ownerPlanArchived = cascaded.archived
          ownerPlanTitle = cascaded.planTitle
        }
      }

      const verifyResult = stages.find(s => s.kind === 'verify' && s.artifacts?.verifyResult !== undefined)?.artifacts?.verifyResult
      const ownerBotId = ledger.ownerBotId ?? meta.orchestrator?.botId
      await Promise.resolve(this.deps.onAutoArchived?.({
        chatId,
        title: meta.title ?? ledger.goal.slice(0, 80),
        projectPath: res.projectPath ?? meta.projectPath ?? meta.cwd,
        at: this.now().toISOString(),
        stageCount: stages.length,
        ...(ownerBotId !== undefined ? { ownerBotId } : {}),
        mergedPrs: collectMergedPrSummaries(stages),
        ...(verifyResult !== undefined ? { verifyTier: verifyResult.tier, verifySummary: verifyResult.summary } : {}),
        ...(ownerPlanChatId !== undefined ? { ownerPlanChatId, ownerPlanArchived } : {}),
        ...(ownerPlanTitle !== undefined ? { ownerPlanTitle } : {}),
        shouldNotifyHost: this.isRecentCompletion(ledger),
      })).catch(err => {
        this.logger.warn(`mission auto-recycle onAutoArchived hook failed for ${chatId}: ${err instanceof Error ? err.message : String(err)}`)
      })
      return { archived: true, ...(ownerPlanChatId !== undefined ? { ownerPlanArchived } : {}) }
    } finally {
      this.inFlight.delete(chatId)
    }
  }

  private async canSafelyArchiveTerminalChild(child: ChatMeta): Promise<boolean> {
    if (this.deps.isTaskActivelyRunning !== undefined && (await this.deps.isTaskActivelyRunning(child.chatId))) return false
    if (this.deps.hasActiveTriggers !== undefined && (await this.deps.hasActiveTriggers(child.chatId))) return false
    const loaded = await loadChatState(this.deps.brokerRoot, child).catch(() => null)
    if (loaded === null || loaded.state.turnState !== 'idle') return false
    const bg = countRunningTasks(loaded.state.runningTools, loaded.state.turnState)
    if (bg.runningSubagents > 0 || bg.runningBgTasks > 0) return false
    return loaded.state.questions.size === 0 && loaded.state.pending.size === 0
  }

  private isRecentCompletion(ledger: MissionLedger): boolean {
    const completedAtMs = Date.parse(resolveCompletedAtIso(ledger))
    return !Number.isFinite(completedAtMs) || this.now().getTime() - completedAtMs <= RECENT_COMPLETION_NOTIFY_WINDOW_MS
  }

  private async emitFallbackNotifyById(missionChatId: string, reason: string): Promise<void> {
    if (this.stopped || this.deps.onAutoRecycleFallbackNotify === undefined || this.fallbackNotified.has(missionChatId)) return
    const ledger = await readMissionLedger(this.deps.brokerRoot, missionChatId).catch(() => null)
    if (ledger === null || !evaluateMissionAutoRecycleEligibility(ledger).eligible) return
    await this.emitFallbackNotify(missionChatId, ledger, reason)
  }

  private async emitFallbackNotify(missionChatId: string, ledger: MissionLedger, reason: string): Promise<void> {
    if (this.stopped || this.deps.onAutoRecycleFallbackNotify === undefined) return
    if (this.fallbackNotified.has(missionChatId) || !this.isRecentCompletion(ledger)) return
    this.fallbackNotified.add(missionChatId)
    await Promise.resolve(this.deps.onAutoRecycleFallbackNotify({
      missionChatId,
      ledger,
      reason,
      at: this.now().toISOString(),
    })).catch(err => {
      this.logger.warn(`mission auto-recycle fallback notify failed for ${missionChatId}: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  private computeRemainingDelayMs(baseIso: string): number {
    const parsed = Date.parse(baseIso)
    const elapsedMs = Number.isFinite(parsed) ? Math.max(0, this.now().getTime() - parsed) : 0
    return Math.max(0, this.graceMs - elapsedMs)
  }

  private bumpGeneration(chatId: string): number {
    const next = (this.generations.get(chatId) ?? 0) + 1
    this.generations.set(chatId, next)
    return next
  }

  private scheduleTimer(chatId: string, delayMs: number, ownerPlanChatId?: string): void {
    const gen = this.bumpGeneration(chatId)
    const existing = this.timers.get(chatId)
    if (existing !== undefined) clearTimeout(existing)
    if (ownerPlanChatId !== undefined) this.missionOwnerPlans.set(chatId, ownerPlanChatId)
    else this.missionOwnerPlans.delete(chatId)

    const timer = setTimeout(() => {
      if (this.timers.get(chatId) === timer) this.timers.delete(chatId)
      if (this.stopped || this.generations.get(chatId) !== gen) return
      void this.tryRecycle(chatId).catch(error => {
        this.logger.warn(`mission auto-recycle failed for ${chatId}: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, delayMs)
    timer.unref?.()
    this.timers.set(chatId, timer)
  }
}
