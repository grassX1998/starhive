import {
  isMissionStageSatisfied,
  type MissionLedger,
  type MissionStage,
  type MissionStageArtifacts,
} from '@starhive/protocol'

import { readMissionLedger } from '../chat/storage/missionStore.js'
import { areStageArtifactsEqual, extractDeliveryAlertFromDetail, extractStageArtifactsFromDetail } from './contextBuilder.js'
import { applyStageSnapshot, mapMissionStage } from './ledgerTransitions.js'
import { evaluateCopyStageHandoff, type MissionProjectInspection } from './nonGitHandoff.js'
import {
  applyVerifyBaselineWaiting,
  evaluateIdlePrStageWithoutPr,
  evaluatePreVerifyGate,
  hasActiveBackgroundWorkOrDecision,
  hasUnmergedOpenPr,
  MAX_IDLE_NO_PR_TRANSIENT_RETRIES,
  VERIFY_BASELINE_BACKOFF_DELAYS_MS,
  type VerifyRemoteBaseAlignmentInput,
  type VerifyRemoteBaseAlignmentResult,
} from './prStageGuard.js'
import type { MissionBotUiReconcileResult } from './types.js'
import { isVerifyMissionStage } from './verifyStageBuilder.js'
import { resolveVerifyStageCompletion } from './verifyVerdict.js'

/**
 * 轻量级 0-Token idle-no-PR 防抖定时器与周期看门狗：
 * - 仅在 `activeCount > 0` 时启动周期巡检（零空闲轮询风暴）；
 * - 统一管理 20s 首次防抖、30s 限流重试与 60s 周期兜底，支持单测注入时钟与显式触发 `runTick()`。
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

  syncActiveState(hasActiveTasks: boolean): void {
    if (hasActiveTasks) {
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

export interface IdlePrSignalRuntimeCtx {
  now: () => Date
  debounceMs: number
  retryDelayMs: number
  watchdog: IdlePrStageWatchdog
  refreshAndGetDetail: (chatId: string, deviceId?: string) => Promise<Record<string, unknown> | null>
  updateLedger: (
    missionChatId: string,
    updater: (prev: MissionLedger) => MissionLedger,
  ) => Promise<MissionLedger>
  completeStageAndAdvance: (
    missionChatId: string,
    stageId: string,
    finalStatus: 'merged' | 'completed',
    extracted: { artifacts?: MissionStage['artifacts']; summary?: string },
    nowIso: string,
  ) => Promise<void>
  skipNoOpStageAndAdvance: (
    missionChatId: string,
    stageId: string,
    summary: string,
    artifacts: MissionStageArtifacts,
    nowIso: string,
  ) => Promise<void>
  pauseMission: (
    missionChatId: string,
    reason: string,
    stageUpdate: {
      stageId: string
      status: 'paused' | 'failed'
      failureCount?: number
      artifacts?: MissionStage['artifacts']
      summary?: string
    },
    nowIso: string,
  ) => Promise<MissionLedger>
  handleVerifyFailed: (
    missionChatId: string,
    ledger: MissionLedger,
    stage: MissionStage,
    verdict: { reason?: string; extracted: { artifacts?: MissionStage['artifacts']; summary: string } },
    nowIso: string,
  ) => Promise<void>
  inspectProject?: (projectPath: string) => Promise<MissionProjectInspection | null>
  applyCopyStage?: (
    chatId: string,
    options?: { autoApply?: boolean; deviceId?: string },
  ) => Promise<import('@starhive/protocol').TaskApplyCopyResponse>
  reconcileBotUiWorkspace?: (input: {
    botId: string
    stageId: string
    chatId: string
  }) => Promise<MissionBotUiReconcileResult>
  recheckIdlePrStage: (chatId: string) => void
}

/** 统一路由阶段 `completed`（idle）信号：open PR 兜底拦截 → `pr_merged` 无 PR 状态机 → `completed` 终态门禁（verify/bot_ui/copy）。 */
export async function handleStageCompletedSignalLocked(args: {
  ctx: IdlePrSignalRuntimeCtx
  missionChatId: string
  ledger: MissionLedger
  stage: MissionStage
  chatId: string
  mergedDetail: Record<string, unknown> | null
  extracted: { artifacts?: MissionStage['artifacts']; summary?: string }
  skipDebounce: boolean
  nowIso: string
}): Promise<boolean> {
  const { ctx, missionChatId, ledger, stage, chatId, mergedDetail, extracted, skipDebounce, nowIso } = args
  if (hasUnmergedOpenPr(mergedDetail, stage)) {
    ctx.watchdog.clearStage(missionChatId, stage.id, chatId)
    if (stage.status === 'running' || !areStageArtifactsEqual(stage.artifacts, extracted.artifacts)) {
      await ctx.updateLedger(missionChatId, prev =>
        applyStageSnapshot(prev, stage.id, { status: 'pr_open', ...extracted }, nowIso),
      )
    }
    return true
  }
  if (stage.advanceOn === 'pr_merged') {
    return await handleIdlePrStageSignalLocked({
      ctx,
      missionChatId,
      stage,
      mergedDetail,
      skipDebounce,
      nowIso,
    })
  }
  if (stage.advanceOn !== 'completed' || hasActiveBackgroundWorkOrDecision(mergedDetail)) {
    return false
  }
  if (stage.kind === 'verify') {
    const verdict = resolveVerifyStageCompletion({
      stageTitle: stage.title,
      detail: mergedDetail,
      existingArtifacts: extracted.artifacts,
      ...(ledger.acceptanceCriteria !== undefined ? { acceptanceCriteria: ledger.acceptanceCriteria } : {}),
    })
    if (verdict.passed) {
      await ctx.completeStageAndAdvance(missionChatId, stage.id, 'completed', verdict.extracted, nowIso)
    } else {
      await ctx.handleVerifyFailed(missionChatId, ledger, stage, verdict, nowIso)
    }
    return true
  }
  if (stage.workspaceTarget === 'bot_ui' && ledger.ownerBotId !== undefined && ctx.reconcileBotUiWorkspace !== undefined) {
    const uiCheck = await ctx
      .reconcileBotUiWorkspace({ botId: ledger.ownerBotId, stageId: stage.id, chatId })
      .catch(err => ({
        uiValid: false,
        uiInvalidReason: err instanceof Error ? err.message : String(err),
        pagesBroadcast: false,
        dataBroadcast: false,
      }))
    if (!uiCheck.uiValid) {
      const failReason = `Bot UI 校验失败：${uiCheck.uiInvalidReason ?? 'ui/pages.json 非法或入口文件缺失'}`
      await ctx.pauseMission(
        missionChatId,
        failReason,
        { stageId: stage.id, status: 'failed', failureCount: stage.failureCount + 1, ...extracted },
        nowIso,
      )
      return true
    }
  }
  const decision = await evaluateCopyStageHandoff({
    ledger,
    stage,
    detail: mergedDetail,
    ...(ctx.inspectProject !== undefined ? { inspectProject: ctx.inspectProject } : {}),
    ...(ctx.applyCopyStage !== undefined ? { applyCopyStage: ctx.applyCopyStage } : {}),
  })
  if (decision.action === 'pause') {
    await ctx.pauseMission(missionChatId, decision.reason, { stageId: stage.id, status: 'paused', ...extracted }, nowIso)
    return true
  }
  if (decision.action === 'wait_user') {
    await ctx.updateLedger(missionChatId, prev => ({
      ...applyStageSnapshot(prev, stage.id, extracted, nowIso),
      waitingReason: decision.waitingReason.slice(0, 300),
    }))
    return true
  }
  await ctx.completeStageAndAdvance(missionChatId, stage.id, 'completed', extracted, nowIso)
  return true
}

/**
 * 统一处理 `advanceOn === 'pr_merged'` 阶段收到 `completed`（idle）信号：
 * 先主动刷新一次远端 SCM 消除竞态 → 命中 open/merged/paused/closed 立即迁移 →
 * 无 PR 时执行 20s 防抖或直接进入 B1/B2/B3 三分叉收口/暂停。
 */
export async function handleIdlePrStageSignalLocked(args: {
  ctx: IdlePrSignalRuntimeCtx
  missionChatId: string
  stage: MissionStage
  mergedDetail: Record<string, unknown> | null
  skipDebounce: boolean
  nowIso: string
}): Promise<boolean> {
  const { ctx, missionChatId, stage, mergedDetail, skipDebounce, nowIso } = args
  if (stage.chatId === undefined || isMissionStageSatisfied(stage)) return false
  if (hasActiveBackgroundWorkOrDecision(mergedDetail)) return false

  const rawRefreshed = (await ctx.refreshAndGetDetail(stage.chatId, stage.deviceId)) ?? mergedDetail
  const refreshed =
    rawRefreshed !== null && rawRefreshed.turnState === undefined
      ? { ...rawRefreshed, turnState: 'idle' }
      : rawRefreshed
  const extracted = extractStageArtifactsFromDetail(refreshed, stage.artifacts)
  const alert = extractDeliveryAlertFromDetail(refreshed)

  if (extracted.artifacts?.prState === 'merged') {
    ctx.watchdog.clearStage(missionChatId, stage.id, stage.chatId)
    await ctx.completeStageAndAdvance(missionChatId, stage.id, 'merged', extracted, nowIso)
    return true
  }
  if (alert.downgradedToDraft) {
    ctx.watchdog.clearStage(missionChatId, stage.id, stage.chatId)
    const reason = alert.downgradeReason ?? '命中高危路径降级为 Draft PR，Mission 已熔断暂停'
    await ctx.pauseMission(missionChatId, reason, { stageId: stage.id, status: 'paused', ...extracted }, nowIso)
    return true
  }
  if (alert.paused || extracted.artifacts?.prState === 'closed') {
    ctx.watchdog.clearStage(missionChatId, stage.id, stage.chatId)
    const reason =
      extracted.artifacts?.prState === 'closed'
        ? `阶段「${stage.title}」关联 PR 已关闭且未合并`
        : alert.pausedReason ?? 'PR 交付托管已暂停'
    await ctx.pauseMission(missionChatId, reason, { stageId: stage.id, status: 'paused', ...extracted }, nowIso)
    return true
  }
  if (hasUnmergedOpenPr(refreshed, stage)) {
    ctx.watchdog.clearStage(missionChatId, stage.id, stage.chatId)
    await ctx.updateLedger(missionChatId, prev =>
      mapMissionStage(
        prev,
        stage.id,
        s => ({
          ...s,
          status: 'pr_open',
          ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
          ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
          updatedAt: nowIso,
        }),
        nowIso,
      ),
    )
    return true
  }

  const decision = evaluateIdlePrStageWithoutPr(stage, refreshed, ctx.now().getTime())
  if (decision.action === 'none') return false

  if (decision.action === 'retry_later') {
    const attempt = ctx.watchdog.nextTransientRetry(missionChatId, stage.id)
    if (attempt <= MAX_IDLE_NO_PR_TRANSIENT_RETRIES) {
      const targetChatId = stage.chatId
      ctx.watchdog.armStageRecheck(missionChatId, stage.id, ctx.retryDelayMs, () => {
        ctx.recheckIdlePrStage(targetChatId)
      })
      return true
    }
    ctx.watchdog.clearStage(missionChatId, stage.id, stage.chatId)
    const reason = `阶段「${stage.title}」(${stage.id}) 已空闲但远端 PR 状态连续 ${MAX_IDLE_NO_PR_TRANSIENT_RETRIES} 次查询受阻（${decision.reason}），Mission 已自动暂停`
    await ctx.pauseMission(missionChatId, reason, { stageId: stage.id, status: 'paused', ...extracted }, nowIso)
    return true
  }

  if (!skipDebounce && ctx.debounceMs > 0) {
    const targetChatId = stage.chatId
    ctx.watchdog.armStageRecheck(missionChatId, stage.id, ctx.debounceMs, () => {
      ctx.recheckIdlePrStage(targetChatId)
    })
    return true
  }

  ctx.watchdog.clearStage(missionChatId, stage.id, stage.chatId)
  if (decision.action === 'skip_noop') {
    await ctx.skipNoOpStageAndAdvance(missionChatId, stage.id, decision.summary, decision.artifacts, nowIso)
    return true
  }
  await ctx.pauseMission(missionChatId, decision.reason, { stageId: stage.id, status: 'paused', ...extracted }, nowIso)
  return true
}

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
    if (stage === undefined || stage.chatId !== chatId || stage.status !== 'running' || stage.advanceOn !== 'pr_merged') {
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

export type PreVerifyBarrierOutcome =
  | { status: 'proceed'; expectedBaseRef?: string }
  | { status: 'defer' }
  | { status: 'wait'; ledger: MissionLedger }
  | { status: 'paused'; ledger: MissionLedger }

/**
 * 在创建 `__verify__` 子任务与扣减 `childTasksCreated` 之前执行 Pre-Verify 合并态 + 远端基线祖先校验：
 * - 前置 PR 未合并 → Fail-Closed 立即暂停；
 * - 远端 `origin/<baseRef>` 尚未包含全部上游 `mergeCommitSha` 或瞬态 `fetch` 失败 → 0-Token 退避（5s -> 15s -> 30s，最多 3 次，不扣预算）；
 * - 退避超限 → Fail-Closed 暂停并唤醒 Owner Plan / Bot。
 */
export async function runPreVerifyBarrier(args: {
  missionChatId: string
  ledger: MissionLedger
  stage: MissionStage
  inspection?: MissionProjectInspection | null
  verifyRemoteBaseAlignment?: (
    input: VerifyRemoteBaseAlignmentInput,
  ) => Promise<VerifyRemoteBaseAlignmentResult>
  now: () => Date
  nextBackoffAttempt: () => number
  resetBackoffAttempt: () => void
  armBaselineBackoff: (retryAtIso: string, reason: string) => Promise<void>
  updateLedger: (updater: (prev: MissionLedger) => MissionLedger) => Promise<MissionLedger>
  pauseMission: (reason: string, nowIso: string) => Promise<MissionLedger>
}): Promise<PreVerifyBarrierOutcome> {
  const { ledger, stage, inspection, verifyRemoteBaseAlignment } = args
  const nowDate = args.now()
  const nowIso = nowDate.toISOString()

  const gate = evaluatePreVerifyGate(ledger, stage, inspection?.defaultBranch)
  if (!gate.ok) {
    if (gate.defer) return { status: 'defer' }
    args.resetBackoffAttempt()
    const paused = await args.pauseMission(gate.reason, nowIso)
    return { status: 'paused', ledger: paused }
  }

  const executeStages = (ledger.stages ?? []).filter(
    s => !isVerifyMissionStage(s) && s.kind !== 'time_gate',
  )
  const isPureNonProject =
    executeStages.length > 0 && !executeStages.some(s => (s.workspaceTarget ?? 'project') === 'project')
  const shouldCheckRemote =
    !isPureNonProject &&
    inspection?.vcsKind !== 'non-git' &&
    inspection?.vcsKind !== 'git-local' &&
    verifyRemoteBaseAlignment !== undefined &&
    gate.expectedBaseRef !== undefined &&
    (gate.requiredMergeCommits.length > 0 || inspection?.vcsKind === 'git-remote')

  if (!shouldCheckRemote) {
    args.resetBackoffAttempt()
    return {
      status: 'proceed',
      ...(gate.expectedBaseRef !== undefined ? { expectedBaseRef: gate.expectedBaseRef } : {}),
    }
  }

  const alignment: VerifyRemoteBaseAlignmentResult = await verifyRemoteBaseAlignment({
    projectPath: stage.projectPath,
    baseRef: gate.expectedBaseRef!,
    requiredShas: gate.requiredMergeCommits,
  }).catch((err): VerifyRemoteBaseAlignmentResult => ({
    aligned: false,
    transientError: err instanceof Error ? err.message : String(err),
  }))

  if (alignment.aligned) {
    args.resetBackoffAttempt()
    return { status: 'proceed', expectedBaseRef: gate.expectedBaseRef! }
  }

  const attempt = args.nextBackoffAttempt()
  const detailText =
    alignment.transientError ??
    `远端 origin/${gate.expectedBaseRef} 尚未包含上游合并提交（缺失 ${(alignment.missingShas ?? []).map(s => s.slice(0, 8)).join(', ')}）`

  if (attempt <= VERIFY_BASELINE_BACKOFF_DELAYS_MS.length) {
    const delayMs = VERIFY_BASELINE_BACKOFF_DELAYS_MS[attempt - 1]!
    const retryAtIso = new Date(nowDate.getTime() + delayMs).toISOString()
    const waitReason = `等待远端基线同步（第 ${attempt}/${VERIFY_BASELINE_BACKOFF_DELAYS_MS.length} 次退避重试）：${detailText}`
    const waitingLedger = await args.updateLedger(prev =>
      applyVerifyBaselineWaiting(prev, stage.id, retryAtIso, waitReason, nowIso),
    )
    await args.armBaselineBackoff(retryAtIso, waitReason)
    return { status: 'wait', ledger: waitingLedger }
  }

  args.resetBackoffAttempt()
  const pauseReason = `终态验收基线一致性校验连续 ${VERIFY_BASELINE_BACKOFF_DELAYS_MS.length} 次重试后仍未对齐（${detailText}），Mission 已自动暂停`
  const paused = await args.pauseMission(pauseReason, nowIso)
  return { status: 'paused', ledger: paused }
}
