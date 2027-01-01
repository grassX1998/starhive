import { randomUUID } from 'node:crypto'

import {
  areProjectPathsEqual,
  isMissionStageSatisfied,
  type MissionLedger,
  type MissionStage,
  type MissionStageArtifacts,
  type TaskRemoteStatus,
} from '@starhive/protocol'

import { areStageArtifactsEqual, extractDeliveryAlertFromDetail, extractStageArtifactsFromDetail } from './contextBuilder.js'
import { applyStageSnapshot, mapMissionStage } from './ledgerTransitions.js'
import type { IdlePrStageWatchdog } from './missionHealthWatchdog.js'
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
import type { MissionBotUiReconcileResult, MissionRunnerDeps } from './types.js'
import { buildVerifyVerdictRepairPrompt, isVerifyMissionStage } from './verifyStageBuilder.js'
import { MAX_VERIFY_VERDICT_REPAIR_ATTEMPTS, resolveVerifyStageCompletion } from './verifyVerdict.js'

export { IdlePrStageWatchdog, scanIdlePrStagesWatchdog } from './missionHealthWatchdog.js'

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
  unbindStageTask: (chatId: string) => void
  sendToStageTask?: MissionRunnerDeps['sendToStageTask']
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
  allowVerdictRepair?: boolean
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
    } else if (
      args.allowVerdictRepair !== false &&
      verdict.failureKind === 'format_error' &&
      (stage.verdictRepairAttempts ?? 0) < MAX_VERIFY_VERDICT_REPAIR_ATTEMPTS &&
      mergedDetail?.archived !== true &&
      ctx.sendToStageTask !== undefined
    ) {
      const nextAttempt = (stage.verdictRepairAttempts ?? 0) + 1
      const updatedLedger = await ctx.updateLedger(missionChatId, prev =>
        mapMissionStage(prev, stage.id, s => ({ ...s, status: 'running', verdictRepairAttempts: nextAttempt, updatedAt: nowIso }), nowIso),
      )
      const updatedStage = (updatedLedger.stages ?? []).find(s => s.id === stage.id) ?? { ...stage, verdictRepairAttempts: nextAttempt }
      const repairPrompt = buildVerifyVerdictRepairPrompt({
        stageTitle: stage.title,
        formatErrorDetail: verdict.formatErrorDetail ?? verdict.reason ?? 'starhive-verify-verdict 格式校验失败',
        ...(ledger.acceptanceCriteria !== undefined ? { acceptanceCriteria: ledger.acceptanceCriteria } : {}),
      })
      try {
        await ctx.sendToStageTask({
          chatId,
          ...(stage.deviceId !== undefined ? { deviceId: stage.deviceId } : {}),
          text: repairPrompt,
          clientMessageId: `mission-verdict-repair-${stage.id}-${nextAttempt}-${randomUUID().slice(0, 8)}`,
        })
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        const fallbackReason = `${verdict.reason ?? 'Verdict 格式校验失败'}（同子任务轻量纠偏发送失败：${errMsg.slice(0, 200)}）`.slice(0, 1000)
        await ctx.handleVerifyFailed(missionChatId, updatedLedger, updatedStage, { ...verdict, reason: fallbackReason }, nowIso)
      }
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

/**
 * 统一收敛活跃阶段收到 `archived`（或重启对账 `detail === null`）信号，彻底封堵子任务归档后阶段僵死 `running`：
 * 1. 先主动刷新远端状态探测是否已合并；
 * 2. 若仍有未合并 `open` PR 则同步至 `pr_open`（不再僵死 `running`）；
 * 3. 若 `advanceOn === 'completed'` 且原任务已空闲完成，复用 completed 终态门禁尝试正常收口；
 * 4. 若 `advanceOn === 'pr_merged'` 且命中 B1 no-op 自动跳过，否则 Fail-Closed 暂停并解绑 `taskToStage`。
 */
export async function handleStageArchivedSignalLocked(args: {
  ctx: IdlePrSignalRuntimeCtx
  missionChatId: string
  ledger: MissionLedger
  stage: MissionStage
  chatId: string
  mergedDetail: Record<string, unknown> | null
  reason?: string
  nowIso: string
}): Promise<boolean> {
  const { ctx, missionChatId, ledger, stage, chatId, mergedDetail, reason, nowIso } = args
  if (stage.chatId !== chatId || isMissionStageSatisfied(stage)) return false

  ctx.watchdog.clearStage(missionChatId, stage.id, chatId)
  const refreshed = (await ctx.refreshAndGetDetail(chatId, stage.deviceId)) ?? mergedDetail
  const extracted = extractStageArtifactsFromDetail(refreshed, stage.artifacts)
  const alert = extractDeliveryAlertFromDetail(refreshed)

  if (extracted.artifacts?.prState === 'merged') {
    await ctx.completeStageAndAdvance(missionChatId, stage.id, 'merged', extracted, nowIso)
    return true
  }
  if (alert.downgradedToDraft) {
    const pauseReason = alert.downgradeReason ?? '命中高危路径降级为 Draft PR，Mission 已熔断暂停'
    ctx.unbindStageTask(chatId)
    await ctx.pauseMission(missionChatId, pauseReason, { stageId: stage.id, status: 'paused', ...extracted }, nowIso)
    return true
  }
  if (alert.paused || extracted.artifacts?.prState === 'closed') {
    const pauseReason =
      extracted.artifacts?.prState === 'closed'
        ? `阶段「${stage.title}」关联 PR 已关闭且未合并`
        : alert.pausedReason ?? 'PR 交付托管已暂停'
    ctx.unbindStageTask(chatId)
    await ctx.pauseMission(missionChatId, pauseReason, { stageId: stage.id, status: 'paused', ...extracted }, nowIso)
    return true
  }
  if (hasUnmergedOpenPr(refreshed, stage)) {
    if (stage.status === 'running' || !areStageArtifactsEqual(stage.artifacts, extracted.artifacts)) {
      await ctx.updateLedger(missionChatId, prev =>
        applyStageSnapshot(prev, stage.id, { status: 'pr_open', ...extracted }, nowIso),
      )
    }
    return true
  }
  if (
    stage.advanceOn === 'completed' &&
    refreshed !== null &&
    refreshed.turnState === 'idle' &&
    !hasActiveBackgroundWorkOrDecision(refreshed)
  ) {
    const completed = await handleStageCompletedSignalLocked({
      ctx,
      missionChatId,
      ledger,
      stage,
      chatId,
      mergedDetail: refreshed,
      extracted,
      skipDebounce: true,
      allowVerdictRepair: false,
      nowIso,
    })
    if (completed) {
      ctx.unbindStageTask(chatId)
      return true
    }
  }
  if (stage.advanceOn === 'pr_merged' && refreshed !== null) {
    const normalized = refreshed.turnState === undefined ? { ...refreshed, turnState: 'idle' } : refreshed
    const decision = evaluateIdlePrStageWithoutPr(stage, normalized, ctx.now().getTime())
    if (decision.action === 'skip_noop') {
      await ctx.skipNoOpStageAndAdvance(missionChatId, stage.id, decision.summary, decision.artifacts, nowIso)
      return true
    }
  }

  ctx.unbindStageTask(chatId)
  const pauseReason =
    reason ??
    (refreshed === null
      ? `阶段「${stage.title}」(${stage.id}) 关联子任务不存在或已被清理，Mission 已自动暂停`
      : `阶段「${stage.title}」(${stage.id}) 关联子任务已归档且未完成交付，Mission 已自动暂停`)
  await ctx.pauseMission(missionChatId, pauseReason, { stageId: stage.id, status: 'paused', ...extracted }, nowIso)
  return true
}

export type PreVerifyBarrierOutcome =
  | { status: 'proceed'; expectedBaseRef?: string }
  | { status: 'defer' }
  | { status: 'wait'; ledger: MissionLedger }
  | { status: 'paused'; ledger: MissionLedger }

function formatAlignmentFailureDetail(
  alignment: VerifyRemoteBaseAlignmentResult,
  baseRef: string,
): string {
  const headHint =
    alignment.resolvedHeadSha !== undefined
      ? `（HEAD=${alignment.resolvedHeadSha.slice(0, 8)}）`
      : ''
  if (alignment.transientError !== undefined && alignment.transientError.length > 0) {
    if (
      alignment.resolvedHeadSha !== undefined &&
      !alignment.transientError.includes(alignment.resolvedHeadSha.slice(0, 8))
    ) {
      return `${alignment.transientError}${headHint}`
    }
    return alignment.transientError
  }
  const missing = (alignment.missingShas ?? []).map(s => s.slice(0, 8)).join(', ')
  return `远端 origin/${baseRef}${headHint} 尚未包含上游合并提交（缺失 ${missing || 'unknown'}）`
}

/**
 * 在途脏账本 SCM 自愈：
 * 当首次 `isAncestor` 命中未对齐或本地缺失对象（如历史账本残留 GitHub open 态测试合并 SHA）时，
 * 0-Token 刷新对应上游 `merged` 阶段的权威远端状态，若远端权威 `mergeCommitSha` 与账本不一致（或为 undefined），
 * 原子修正账本并返回修正后的新账本供立即重验。
 */
async function tryRepairStaleUpstreamMergeShas(args: {
  ledger: MissionLedger
  verifyStage: MissionStage
  suspectShas: ReadonlySet<string>
  refreshTaskRemoteStatus: (chatId: string, deviceId?: string) => Promise<TaskRemoteStatus | null>
  updateLedger: (updater: (prev: MissionLedger) => MissionLedger) => Promise<MissionLedger>
  nowIso: string
}): Promise<MissionLedger | null> {
  const { ledger, verifyStage, suspectShas, refreshTaskRemoteStatus, updateLedger, nowIso } = args
  if (suspectShas.size === 0) return null
  const targets = (ledger.stages ?? []).filter(
    s =>
      s.id !== verifyStage.id &&
      !isVerifyMissionStage(s) &&
      s.status === 'merged' &&
      s.chatId !== undefined &&
      areProjectPathsEqual(s.projectPath, verifyStage.projectPath) &&
      s.artifacts?.mergeCommitSha !== undefined &&
      suspectShas.has(s.artifacts.mergeCommitSha.trim()),
  )
  if (targets.length === 0) return null

  const repairs = new Map<string, string | undefined>()
  for (const upstream of targets) {
    const refreshed = await refreshTaskRemoteStatus(upstream.chatId!, upstream.deviceId).catch(
      () => null,
    )
    if (refreshed === null || refreshed.error !== undefined) continue
    if (!refreshed.mergedIntoBase && refreshed.pr?.state !== 'merged') continue
    const authShaRaw =
      refreshed.pr?.state === 'merged' && typeof refreshed.pr.mergeCommitSha === 'string'
        ? refreshed.pr.mergeCommitSha.trim()
        : ''
    const authSha = authShaRaw.length > 0 ? authShaRaw.slice(0, 64) : undefined
    const recordedSha = upstream.artifacts?.mergeCommitSha?.trim()
    if (authSha !== recordedSha) {
      repairs.set(upstream.id, authSha)
    }
  }
  if (repairs.size === 0) return null

  return updateLedger(prev => ({
    ...prev,
    stages: (prev.stages ?? []).map(s => {
      if (!repairs.has(s.id)) return s
      const nextSha = repairs.get(s.id)
      const nextArtifacts: MissionStageArtifacts = { ...(s.artifacts ?? {}) }
      if (nextSha !== undefined) nextArtifacts.mergeCommitSha = nextSha
      else delete nextArtifacts.mergeCommitSha
      return {
        ...s,
        artifacts: nextArtifacts,
        updatedAt: nowIso,
      }
    }),
    updatedAt: nowIso,
  }))
}

/**
 * 在创建 `__verify__` 子任务与扣减 `childTasksCreated` 之前执行 Pre-Verify 合并态 + 远端基线祖先校验：
 * - 前置 PR 未合并 → Fail-Closed 立即暂停；
 * - 首次发现未对齐/缺失对象时，0-Token 刷新上游已合并阶段权威 `mergeCommitSha` 自愈脏账本并立即重验；
 * - 仍未对齐或瞬态 `fetch` 失败 → 在校验结束后重采样时钟，按持久化 `waitingAttempt` 执行 0-Token 退避（10s -> 20s -> 40s，最多 3 次，不扣预算）；
 * - 退避超限 → Fail-Closed 暂停并唤醒 Owner Plan / Bot。
 */
export async function runPreVerifyBarrier(args: {
  missionChatId: string
  ledger: MissionLedger
  stage: MissionStage
  selfDeviceId?: string
  inspection?: MissionProjectInspection | null
  verifyRemoteBaseAlignment?: (
    input: VerifyRemoteBaseAlignmentInput,
  ) => Promise<VerifyRemoteBaseAlignmentResult>
  refreshTaskRemoteStatus?: (chatId: string, deviceId?: string) => Promise<TaskRemoteStatus | null>
  now: () => Date
  armBaselineBackoff: (retryAtIso: string, reason: string) => Promise<void>
  updateLedger: (updater: (prev: MissionLedger) => MissionLedger) => Promise<MissionLedger>
  pauseMission: (reason: string, nowIso: string) => Promise<MissionLedger>
}): Promise<PreVerifyBarrierOutcome> {
  const { stage, inspection, verifyRemoteBaseAlignment, refreshTaskRemoteStatus, selfDeviceId } = args
  let workingLedger = args.ledger
  const initialNowIso = args.now().toISOString()

  let gate = evaluatePreVerifyGate(workingLedger, stage, inspection?.defaultBranch)
  if (!gate.ok) {
    if (gate.defer) return { status: 'defer' }
    const paused = await args.pauseMission(gate.reason, initialNowIso)
    return { status: 'paused', ledger: paused }
  }

  const executeStages = (workingLedger.stages ?? []).filter(
    s => !isVerifyMissionStage(s) && s.kind !== 'time_gate',
  )
  const isPureNonProject =
    executeStages.length > 0 && !executeStages.some(s => (s.workspaceTarget ?? 'project') === 'project')
  const isRemoteDeviceStage =
    stage.deviceId !== undefined &&
    stage.deviceId.trim().length > 0 &&
    stage.deviceId !== selfDeviceId
  const shouldCheckRemote =
    !isPureNonProject &&
    !isRemoteDeviceStage &&
    inspection?.vcsKind !== 'non-git' &&
    inspection?.vcsKind !== 'git-local' &&
    verifyRemoteBaseAlignment !== undefined &&
    gate.expectedBaseRef !== undefined &&
    (gate.requiredMergeCommits.length > 0 || inspection?.vcsKind === 'git-remote')

  if (!shouldCheckRemote) {
    return {
      status: 'proceed',
      ...(gate.expectedBaseRef !== undefined ? { expectedBaseRef: gate.expectedBaseRef } : {}),
    }
  }

  const expectedBaseRef = gate.expectedBaseRef!
  let alignment: VerifyRemoteBaseAlignmentResult = await verifyRemoteBaseAlignment({
    projectPath: stage.projectPath,
    baseRef: expectedBaseRef,
    requiredShas: gate.requiredMergeCommits,
  }).catch((err): VerifyRemoteBaseAlignmentResult => ({
    aligned: false,
    transientError: err instanceof Error ? err.message : String(err),
  }))

  // 首次校验发现未命中祖先或对象缺失时，触发 0-Token 上游 SCM 核实并原子修正脏账本后立即重验
  if (!alignment.aligned && refreshTaskRemoteStatus !== undefined) {
    const suspectShas = new Set<string>([
      ...(alignment.missingShas ?? []),
      ...(alignment.errorShas ?? []),
    ])
    if (suspectShas.size > 0) {
      const repairedLedger = await tryRepairStaleUpstreamMergeShas({
        ledger: workingLedger,
        verifyStage: stage,
        suspectShas,
        refreshTaskRemoteStatus,
        updateLedger: args.updateLedger,
        nowIso: args.now().toISOString(),
      })
      if (repairedLedger !== null) {
        workingLedger = repairedLedger
        const refreshedGate = evaluatePreVerifyGate(
          workingLedger,
          stage,
          inspection?.defaultBranch,
        )
        if (refreshedGate.ok) {
          gate = refreshedGate
          if (gate.requiredMergeCommits.length === 0) {
            return { status: 'proceed', expectedBaseRef }
          }
          alignment = await verifyRemoteBaseAlignment({
            projectPath: stage.projectPath,
            baseRef: expectedBaseRef,
            requiredShas: gate.requiredMergeCommits,
          }).catch((err): VerifyRemoteBaseAlignmentResult => ({
            aligned: false,
            transientError: err instanceof Error ? err.message : String(err),
          }))
        }
      }
    }
  }

  if (alignment.aligned) {
    return { status: 'proceed', expectedBaseRef }
  }

  // 在远程校验完成后重新采样时钟，彻底消除 IO 耗时导致的定时触发边界拒单
  const afterCheckNow = args.now()
  const afterCheckIso = afterCheckNow.toISOString()
  const latestVerifyStage =
    (workingLedger.stages ?? []).find(s => s.id === stage.id) ?? stage
  const attempt = (latestVerifyStage.waitingAttempt ?? 0) + 1
  const detailText = formatAlignmentFailureDetail(alignment, expectedBaseRef)

  if (attempt <= VERIFY_BASELINE_BACKOFF_DELAYS_MS.length) {
    const delayMs = VERIFY_BASELINE_BACKOFF_DELAYS_MS[attempt - 1]!
    const retryAtIso = new Date(afterCheckNow.getTime() + delayMs).toISOString()
    const waitReason = `等待远端基线同步（第 ${attempt}/${VERIFY_BASELINE_BACKOFF_DELAYS_MS.length} 次退避重试）：${detailText}`
    const waitingLedger = await args.updateLedger(prev =>
      applyVerifyBaselineWaiting(prev, stage.id, retryAtIso, waitReason, afterCheckIso, attempt),
    )
    await args.armBaselineBackoff(retryAtIso, waitReason)
    return { status: 'wait', ledger: waitingLedger }
  }

  const pauseReason = `终态验收基线一致性校验连续 ${VERIFY_BASELINE_BACKOFF_DELAYS_MS.length} 次重试后仍未对齐（${detailText}），Mission 已自动暂停`
  const paused = await args.pauseMission(pauseReason, afterCheckIso)
  return { status: 'paused', ledger: paused }
}
