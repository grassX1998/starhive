import {
  isMissionStageSatisfied,
  type MissionAcceptanceCriterion,
  type MissionLedger,
  type MissionStage,
  type TaskRemoteStatus,
} from '@starhive/protocol'

import { extractDeliveryAlertFromDetail, extractStageArtifactsFromDetail } from './contextBuilder.js'
import { resetStageToPending } from './ledgerTransitions.js'
import { isDetailCopyApplied, isDetailCopyWorkspace } from './nonGitHandoff.js'
import {
  evaluateIdlePrStageWithoutPr,
  hasActiveBackgroundWorkOrDecision,
  hasUnmergedOpenPr,
} from './prStageGuard.js'
import type { MissionTaskSignal } from './types.js'
import { evaluateVerifyStageOutcome, mergeVerifyOutcomeIntoArtifacts } from './verifyVerdict.js'

export { hasActiveBackgroundWorkOrDecision }

/** 将 `task.remoteStatus` 确定性映射为有序 MissionTaskSignal 列表（merged 优先于降级/暂停）。 */
export function extractSignalsFromRemoteStatus(
  chatId: string,
  status: TaskRemoteStatus,
): MissionTaskSignal[] {
  if (status.pr?.state === 'merged' || status.mergedIntoBase) {
    return [{ chatId, event: 'pr_merged', remoteStatus: status }]
  }
  const downgradeReason = status.delivery?.downgradeReason
  const highRiskPaths = status.delivery?.highRiskMatchedPaths
  if (downgradeReason !== undefined || (highRiskPaths !== undefined && highRiskPaths.length > 0)) {
    return [
      {
        chatId,
        event: 'draft_downgraded',
        reason:
          downgradeReason ??
          `命中高危路径（${highRiskPaths!.slice(0, 5).join('、')}），已降级为 Draft PR`,
        remoteStatus: status,
      },
    ]
  }
  if (status.delivery?.phase === 'paused') {
    return [
      {
        chatId,
        event: 'delivery_paused',
        reason: status.delivery.pausedReason ?? 'PR 交付托管已暂停',
        remoteStatus: status,
      },
    ]
  }
  if (status.pr?.state === 'closed') {
    return [
      {
        chatId,
        event: 'pr_closed',
        reason: `PR #${status.pr.number} 已关闭且未合并`,
        remoteStatus: status,
      },
    ]
  }
  if (status.pr?.state === 'open') {
    const signals: MissionTaskSignal[] = [{ chatId, event: 'pr_open', remoteStatus: status }]
    if (status.ci.state === 'failed') {
      signals.push({ chatId, event: 'ci_failed', reason: 'PR CI 检查失败', remoteStatus: status })
    }
    return signals
  }
  return []
}

export interface StageReconcileOutcome {
  stage: MissionStage
  /** 若该阶段因原 PR 仍为 Draft 或托管仍处于 paused 而无法自动续跑，返回明确阻断原因。 */
  blockingPauseReason?: string
  /** 是否需要解绑原 chatId 的事件监听（例如已合并或已重置）。 */
  unbindChatId?: string
  /** 若该阶段被判定为 B1 no-op 自动跳过，返回需降级 `on_stage_done` 回收的空 worktree chatId。 */
  recycleNoOpChatId?: string
}

/**
 * 确定性单阶段对账决策（用于 `resumeMission` 先对账再决策）：
 * - 远端已合并 -> 直接落账 `merged`，绝不重复派发；
 * - 存在活跃 open PR 且已解除 Draft/托管暂停 -> 恢复为 `pr_open` 并保留原 `chatId` 继续监听；
 * - 存在活跃 open PR 但仍处于 Draft 或托管暂停 -> 保持 `paused` 并阻断重派，严防重复建 PR；
 * - 无活跃 PR 且允许重试（`paused` 或 `retryFailed` 命中）-> 彻底重置为 `pending`（同步清空 `chatId` 与旧 `artifacts`）。
 */
export function decideStageAfterReconcile(args: {
  stage: MissionStage
  detail: Record<string, unknown> | null
  retryFailed: boolean
  targetStageId?: string
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
  nowIso: string
}): StageReconcileOutcome {
  const { stage, detail, retryFailed, targetStageId, nowIso } = args
  if (isMissionStageSatisfied(stage)) return { stage }

  const canResetFailed =
    retryFailed && (targetStageId === undefined || targetStageId === stage.id)

  // 无关联子任务：直接决定是否重置为待派发（含 time_gate、INPLACE_LOCKED 与 Pre-Verify 基线退避等待态）
  if (stage.chatId === undefined) {
    if (
      stage.status === 'paused' ||
      (stage.status === 'failed' && canResetFailed) ||
      (stage.kind === 'time_gate' && stage.status === 'running') ||
      stage.waitingHolderChatId !== undefined ||
      stage.waitingUntil !== undefined
    ) {
      return { stage: resetStageToPending(stage, nowIso) }
    }
    return { stage }
  }

  const extracted = extractStageArtifactsFromDetail(detail, stage.artifacts)
  const alert = extractDeliveryAlertFromDetail(detail)
  const prState = extracted.artifacts?.prState
  const prDraft = extracted.artifacts?.prDraft === true
  const prNumber = extracted.artifacts?.prNumber
  const isArchived = detail?.archived === true
  const hasBgOrDecision = hasActiveBackgroundWorkOrDecision(detail)
  const isTaskActive =
    detail !== null && !isArchived && (detail.turnState === 'running' || hasBgOrDecision)

  // 1) 远端已合并 -> 直接收口 merged，解绑监听，严禁重派
  if (prState === 'merged') {
    const merged: MissionStage = {
      ...stage,
      status: 'merged',
      ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
      ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
      completedAt: stage.completedAt ?? nowIso,
      updatedAt: nowIso,
    }
    delete merged.errorReason
    return { stage: merged, unbindChatId: stage.chatId }
  }

  const openPr = hasUnmergedOpenPr(detail, stage)

  // 2) 存在活跃未合并 PR（open PR 或活跃 delivery.phase）优先于 advanceOn=completed，严禁提前放行或重复派发
  if (openPr) {
    const stillBlocked = alert.downgradedToDraft || alert.paused || prDraft
    if (stillBlocked) {
      const prLabel = prNumber !== undefined ? `PR #${prNumber}` : '关联 PR'
      const reason =
        alert.downgradeReason ??
        alert.pausedReason ??
        `阶段「${stage.title}」的 ${prLabel} 仍为 Draft 或交付托管暂停状态，请先解除降级/恢复托管后再续跑`
      const keptPaused: MissionStage = {
        ...stage,
        status: 'paused',
        errorReason: reason.slice(0, 1000),
        ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
        ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
        updatedAt: nowIso,
      }
      return { stage: keptPaused, blockingPauseReason: reason }
    }
    const resumedPr: MissionStage = {
      ...stage,
      status: 'pr_open',
      ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
      ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
      updatedAt: nowIso,
    }
    delete resumedPr.errorReason
    return { stage: resumedPr }
  }

  // 3) advanceOn=completed 且无未合并 PR、原任务已空闲完成、无暂停/失败阻断（copy 模式须已完成回写）-> 收口 completed
  const isCopyStage = isDetailCopyWorkspace(detail, stage)
  const copySatisfied = !isCopyStage || isDetailCopyApplied(detail)
  if (
    stage.advanceOn === 'completed' &&
    detail !== null &&
    detail.turnState === 'idle' &&
    !hasBgOrDecision &&
    copySatisfied &&
    stage.status !== 'failed' &&
    !alert.paused &&
    !alert.downgradedToDraft
  ) {
    if (stage.kind === 'verify') {
      const assistantText = typeof detail.lastAssistantText === 'string' ? detail.lastAssistantText : ''
      const evaluation = evaluateVerifyStageOutcome({
        text: assistantText,
        stageTitle: stage.title,
        ...(args.acceptanceCriteria !== undefined
          ? { acceptanceCriteria: args.acceptanceCriteria }
          : {}),
      })
      const mergedVerify = mergeVerifyOutcomeIntoArtifacts(extracted.artifacts, evaluation)
      if (!evaluation.passed) {
        const failedVerify: MissionStage = {
          ...stage,
          status: 'failed',
          failureCount: stage.failureCount + 1,
          errorReason: evaluation.reason.slice(0, 1000),
          ...(mergedVerify.artifacts !== undefined ? { artifacts: mergedVerify.artifacts } : {}),
          summary: mergedVerify.summary,
          updatedAt: nowIso,
        }
        return {
          stage: failedVerify,
          blockingPauseReason: evaluation.reason,
          unbindChatId: stage.chatId,
        }
      }
      const doneVerify: MissionStage = {
        ...stage,
        status: 'completed',
        ...(mergedVerify.artifacts !== undefined ? { artifacts: mergedVerify.artifacts } : {}),
        summary: mergedVerify.summary,
        completedAt: stage.completedAt ?? nowIso,
        updatedAt: nowIso,
      }
      delete doneVerify.errorReason
      return { stage: doneVerify, unbindChatId: stage.chatId }
    }
    const done: MissionStage = {
      ...stage,
      status: 'completed',
      ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
      ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
      completedAt: stage.completedAt ?? nowIso,
      updatedAt: nowIso,
    }
    delete done.errorReason
    return { stage: done, unbindChatId: stage.chatId }
  }

  // 3b) 非 Git copy 阶段尚未回写且副本会话仍存活（未归档/非失败）-> 保留原 chatId 与副本成果，绝不重置解绑丢弃副本
  if (isCopyStage && !copySatisfied && detail !== null && !isArchived && stage.status !== 'failed') {
    const reason =
      stage.errorReason ??
      `阶段「${stage.title}」的副本改动尚未回写主目录，请先确认回写后再继续推进`
    const keptCopy: MissionStage = {
      ...stage,
      status: 'paused',
      errorReason: reason.slice(0, 1000),
      ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
      ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
      updatedAt: nowIso,
    }
    return { stage: keptCopy, blockingPauseReason: reason }
  }

  // 3c) advanceOn='pr_merged' 且处于 running 但子任务已 idle 且无 PR -> 走 B1/B2/B3 统一决策器解除死锁
  if (stage.status === 'running' && stage.advanceOn === 'pr_merged' && !isTaskActive && detail !== null && detail.turnState === 'idle') {
    const idleDecision = evaluateIdlePrStageWithoutPr(stage, detail, Date.parse(nowIso))
    if (idleDecision.action === 'skip_noop') {
      const skipped: MissionStage = {
        ...stage,
        status: 'skipped',
        artifacts: idleDecision.artifacts,
        summary: idleDecision.summary,
        completedAt: nowIso,
        updatedAt: nowIso,
      }
      delete skipped.errorReason
      return { stage: skipped, unbindChatId: stage.chatId, recycleNoOpChatId: stage.chatId }
    }
    if (idleDecision.action === 'pause') {
      const pausedNoPr: MissionStage = {
        ...stage,
        status: 'paused',
        errorReason: idleDecision.reason.slice(0, 1000),
        ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
        ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
        updatedAt: nowIso,
      }
      return { stage: pausedNoPr, blockingPauseReason: idleDecision.reason }
    }
  }

  // 4) 无活跃 PR 但原任务仍在活跃执行中（且非失败态）-> 恢复为 running 继续跟踪
  if (isTaskActive && stage.status !== 'failed') {
    const resumedRunning: MissionStage = {
      ...stage,
      status: 'running',
      ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
      ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
      updatedAt: nowIso,
    }
    delete resumedRunning.errorReason
    return { stage: resumedRunning }
  }

  // 5) 无活跃 PR（未建 PR 或 PR 已 closed）且处于 paused / 允许重试的 failed / 已中断或已归档的 running/pr_open -> 重置为 pending 或 Fail-Closed 暂停
  if ((stage.status === 'running' || stage.status === 'pr_open') && (detail === null || isArchived)) {
    if (canResetFailed) {
      return {
        stage: resetStageToPending(stage, nowIso),
        unbindChatId: stage.chatId,
      }
    }
    const reason =
      detail === null
        ? `阶段「${stage.title}」关联子任务不存在或已被清理，无法继续跟踪`
        : `阶段「${stage.title}」关联子任务已归档且未完成交付，无法继续跟踪`
    return {
      stage: {
        ...stage,
        status: 'paused',
        errorReason: reason.slice(0, 1000),
        ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
        ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
        updatedAt: nowIso,
      },
      blockingPauseReason: reason,
      unbindChatId: stage.chatId,
    }
  }
  if (stage.status === 'running' && detail !== null && detail.turnState === 'interrupted') {
    if (canResetFailed) {
      return {
        stage: resetStageToPending(stage, nowIso),
        unbindChatId: stage.chatId,
      }
    }
    const reason = `阶段「${stage.title}」关联子任务已中断（interrupted），未正常完成`
    return {
      stage: {
        ...stage,
        status: 'failed',
        failureCount: stage.failureCount + 1,
        errorReason: reason.slice(0, 1000),
        ...(extracted.artifacts !== undefined ? { artifacts: extracted.artifacts } : {}),
        ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
        updatedAt: nowIso,
      },
      blockingPauseReason: reason,
      unbindChatId: stage.chatId,
    }
  }
  if (stage.status === 'paused' || (stage.status === 'failed' && canResetFailed)) {
    return {
      stage: resetStageToPending(stage, nowIso),
      unbindChatId: stage.chatId,
    }
  }

  // 其他情况（例如 failed 且 retryFailed=false）：保持原状态并同步最新 artifacts
  if (extracted.artifacts !== undefined) {
    return {
      stage: {
        ...stage,
        artifacts: extracted.artifacts,
        ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
        updatedAt: nowIso,
      },
    }
  }
  return { stage }
}

/** 断点续跑批量对账所有未满足阶段并返回汇总状态。 */
export async function reconcileStagesForResume(args: {
  stages: readonly MissionStage[]
  retryFailed: boolean
  targetStageId?: string
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
  nowIso: string
  fetchDetail: (chatId: string, deviceId?: string) => Promise<Record<string, unknown> | null>
}): Promise<{
  nextStages: MissionStage[]
  blockingReasons: string[]
  unbindChatIds: string[]
  recycleNoOpChatIds: string[]
}> {
  const nextStages: MissionStage[] = []
  const blockingReasons: string[] = []
  const unbindChatIds: string[] = []
  const recycleNoOpChatIds: string[] = []
  for (const stage of args.stages) {
    if (isMissionStageSatisfied(stage)) {
      nextStages.push(stage)
      continue
    }
    const detail = stage.chatId !== undefined ? await args.fetchDetail(stage.chatId, stage.deviceId) : null
    const outcome = decideStageAfterReconcile({
      stage,
      detail,
      retryFailed: args.retryFailed,
      ...(args.targetStageId !== undefined ? { targetStageId: args.targetStageId } : {}),
      ...(args.acceptanceCriteria !== undefined
        ? { acceptanceCriteria: args.acceptanceCriteria }
        : {}),
      nowIso: args.nowIso,
    })
    nextStages.push(outcome.stage)
    if (outcome.blockingPauseReason !== undefined) blockingReasons.push(outcome.blockingPauseReason)
    if (outcome.unbindChatId !== undefined) unbindChatIds.push(outcome.unbindChatId)
    if (outcome.recycleNoOpChatId !== undefined) recycleNoOpChatIds.push(outcome.recycleNoOpChatId)
  }
  return { nextStages, blockingReasons, unbindChatIds, recycleNoOpChatIds }
}

/** 当 Mission 处于 running 但既无活跃阶段也无新派发阶段时，生成清晰的停滞暂停原因。 */
export function buildStalledMissionPauseReason(ledger: MissionLedger): string {
  if (!ledger.budget.autoAdvanceEnabled) {
    return 'Mission 已关闭自动推进（autoAdvanceEnabled=false）且当前无活跃阶段，已自动暂停'
  }
  const stages = ledger.stages ?? []
  const failed = stages.filter(s => s.status === 'failed')
  if (failed.length > 0) {
    const names = failed.slice(0, 3).map(s => `「${s.title}」`).join('、')
    return `存在未重试的失败阶段（${names}）阻塞后续推进，Mission 已自动暂停`
  }
  const paused = stages.filter(s => s.status === 'paused')
  if (paused.length > 0) {
    const first = paused[0]!
    return (
      first.errorReason ??
      `阶段「${first.title}」仍处于暂停状态阻塞后续推进，Mission 已自动暂停`
    )
  }
  return '当前无活跃子任务且无可派发的就绪阶段，Mission 已自动暂停以避免空转'
}

/** 从重启对账时的 `getTaskDetail` 提取单条待处理的阶段信号（merged 优先于降级/暂停）。 */
export function extractReconcileSignal(
  stage: MissionStage,
  detail: Record<string, unknown>,
): MissionTaskSignal | null {
  if (stage.chatId === undefined) return null
  const alert = extractDeliveryAlertFromDetail(detail)
  const extracted = extractStageArtifactsFromDetail(detail, stage.artifacts)
  if (extracted.artifacts?.prState === 'merged') {
    return { chatId: stage.chatId, event: 'pr_merged' }
  }
  if (alert.downgradedToDraft) {
    return {
      chatId: stage.chatId,
      event: 'draft_downgraded',
      ...(alert.downgradeReason !== undefined ? { reason: alert.downgradeReason } : {}),
    }
  }
  if (alert.paused) {
    return {
      chatId: stage.chatId,
      event: 'delivery_paused',
      ...(alert.pausedReason !== undefined ? { reason: alert.pausedReason } : {}),
    }
  }
  if (extracted.artifacts?.prState === 'closed') {
    return { chatId: stage.chatId, event: 'pr_closed' }
  }
  if (isDetailCopyWorkspace(detail, stage) && isDetailCopyApplied(detail)) {
    return { chatId: stage.chatId, event: 'copy_applied' }
  }
  if (hasUnmergedOpenPr(detail, stage)) {
    return stage.status === 'running' ? { chatId: stage.chatId, event: 'pr_open' } : null
  }
  if (detail.archived === true) {
    return { chatId: stage.chatId, event: 'archived' }
  }
  if (
    stage.advanceOn === 'completed' &&
    detail.turnState === 'idle' &&
    !hasActiveBackgroundWorkOrDecision(detail)
  ) {
    return { chatId: stage.chatId, event: 'completed' }
  }
  if (
    stage.advanceOn === 'pr_merged' &&
    stage.status === 'running' &&
    detail.turnState === 'idle' &&
    !hasActiveBackgroundWorkOrDecision(detail)
  ) {
    return { chatId: stage.chatId, event: 'completed', skipDebounce: true }
  }
  if (detail.turnState === 'interrupted' && !hasUnmergedOpenPr(detail, stage)) {
    return {
      chatId: stage.chatId,
      event: 'error',
      reason: '阶段子任务已中断（interrupted），未正常完成',
      terminal: true,
    }
  }
  return null
}
