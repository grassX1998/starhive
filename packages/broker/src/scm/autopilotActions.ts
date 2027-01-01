import type {
  TaskAutoMergeMode,
  TaskDeliveryState,
  TaskMergeMethod,
  TaskPrInfo,
  TaskRemoteStatus,
} from '@starhive/protocol'

import { readChatMeta, type ChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import type { Logger } from '../log.js'
import {
  DEFAULT_MAX_TRANSIENT_MERGE_RETRIES,
  DEFAULT_TRANSIENT_MERGE_BACKOFF_MS,
  MAX_FAILED_CHECKS_TO_FETCH,
  computeUnknownMergeBackoffMs,
  consumeTransientMergeRetry,
  isMergeConflictError,
  isTransientMergeError,
} from './autopilotPolicy.js'
import {
  buildCiFixPrompt,
  buildConflictPrompt,
  fingerprintFailure,
} from './autopilotPrompts.js'
import { writeTaskDeliveryState } from './deliveryStore.js'
import type { ScmManager } from './manager.js'
import { readTaskRemoteStatus } from './remoteStatusStore.js'

export interface AutopilotChatBridge {
  isChatIdleAndReady(chatId: string): Promise<boolean>
  sendAutopilotPrompt(chatId: string, prompt: string): Promise<void>
  invalidateChatSummary?(chatId: string): void
}

export interface AutopilotActionDeps {
  brokerRoot: string
  scm: ScmManager
  getGit: () => GitManager | undefined
  getChatBridge: () => AutopilotChatBridge | null
  scheduleRefresh?: (chatId: string, delayMs: number) => void
  now: () => Date
  logger: Logger
}

const READ_ONLY_OR_NON_WORKTREE_PAUSE_REASON =
  '当前任务工作区为只读或未绑定独立 Worktree，不支持自动冲突/CI 修复，已暂停'
const INACTIVE_SESSION_AUTOPILOT_PAUSE_REASON =
  '当前任务会话已关闭或归档，无法唤醒执行自动冲突/CI 修复，已暂停'

/**
 * 判定任务是否具备可写的独立 Worktree：
 * - 跨项目 Subtask（带 `meta.parentTask`）仅表示对人类 UI / 公共 `chat.send` 只读，
 *   只要拥有独立可写 Worktree，仍允许经进程内 `sendSystemPrompt` 自动解冲突与修 CI；
 * - 真正不可写的情形是只读工作区（`workspace.readonly === true`）、非 Worktree 模式或未绑定 Worktree。
 */
export function isWritableWorktreeTaskMeta(meta: ChatMeta): boolean {
  return (
    meta.kind === 'task' &&
    meta.worktree !== undefined &&
    meta.workspace?.readonly !== true &&
    (meta.workspace === undefined || meta.workspace.mode === 'worktree')
  )
}

function getAutopilotFixBlockReason(meta: ChatMeta): string | null {
  if (!isWritableWorktreeTaskMeta(meta)) {
    return READ_ONLY_OR_NON_WORKTREE_PAUSE_REASON
  }
  if (meta.archived === true || meta.closedAt !== undefined) {
    return INACTIVE_SESSION_AUTOPILOT_PAUSE_REASON
  }
  return null
}

function isNonRecoverableAutopilotSendError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : ''
  if (code === 'SUBTASK_READ_ONLY' || code === 'NOT_FOUND') return true
  const msg = error instanceof Error ? error.message : String(error)
  return /已归档|已关闭|SUBTASK_READ_ONLY|不存在/.test(msg)
}

export async function resolveAutoMergeSetup(
  deps: Pick<AutopilotActionDeps, 'brokerRoot' | 'scm' | 'logger'>,
  params: {
    chatId: string
    wantAutoMerge: boolean
    mergeMethod: TaskMergeMethod
    allowFallback: boolean
    prNumber?: number
    headSha?: string
    nodeId?: string
  },
): Promise<{ enabled: boolean; mode?: TaskAutoMergeMode; note?: string }> {
  const meta = await readChatMeta(deps.brokerRoot, params.chatId)
  if (meta === null) return { enabled: false }
  const ctx = await deps.scm.resolveTaskRemote(meta).catch(() => null)
  const cachedRemote = await readTaskRemoteStatus(deps.brokerRoot, params.chatId)
  const prNumber = params.prNumber ?? cachedRemote?.pr?.number
  const headSha = params.headSha ?? cachedRemote?.headSha

  if (!params.wantAutoMerge) {
    if (ctx !== null && prNumber !== undefined) {
      await deps.scm
        .disableAutoMerge(ctx, {
          prNumber,
          ...(params.nodeId !== undefined ? { nodeId: params.nodeId } : {}),
        })
        .catch(() => undefined)
    }
    return { enabled: false }
  }

  if (ctx === null || prNumber === undefined) {
    return {
      enabled: params.allowFallback,
      ...(params.allowFallback ? { mode: 'broker_fallback' as const } : {}),
    }
  }

  const attempt = await deps.scm
    .enableAutoMerge(ctx, {
      prNumber,
      mergeMethod: params.mergeMethod,
      ...(headSha !== undefined ? { headSha } : {}),
      ...(params.nodeId !== undefined ? { nodeId: params.nodeId } : {}),
    })
    .catch((error: unknown) => ({
      ok: false,
      fallbackAllowed: true,
      reason: (error as Error).message,
    }))

  if (attempt.ok) return { enabled: true, mode: 'native' }
  if (attempt.fallbackAllowed !== false && params.allowFallback) {
    deps.logger.info(
      `native auto-merge unavailable for ${params.chatId} (#${prNumber}), using broker_fallback: ${attempt.reason ?? ''}`,
    )
    return {
      enabled: true,
      mode: 'broker_fallback',
      ...(attempt.reason !== undefined ? { note: attempt.reason } : {}),
    }
  }
  return {
    enabled: false,
    ...(attempt.reason !== undefined ? { note: attempt.reason } : {}),
  }
}

export async function resolveRemoteBaseSha(
  getGit: () => GitManager | undefined,
  workRoot: string,
  baseBranch: string,
  remoteName?: string,
): Promise<string | undefined> {
  const git = getGit()
  if (git === undefined) return undefined
  const effectiveRemote = remoteName ?? 'origin'
  await git
    .fetch({
      root: workRoot,
      ...(remoteName !== undefined ? { remote: remoteName } : {}),
      ref: baseBranch,
    })
    .catch(() => undefined)
  if (git.resolveRefSha !== undefined) {
    const sha = await git
      .resolveRefSha(workRoot, `refs/remotes/${effectiveRemote}/${baseBranch}`)
      .catch(() => null)
    return sha ?? undefined
  }
  const check = await git
    .mergeCheck({ root: workRoot, branch: `${effectiveRemote}/${baseBranch}`, baseRef: baseBranch })
    .catch(() => null)
  return check?.headSha ?? undefined
}

export async function triggerConflictResolution(params: {
  deps: AutopilotActionDeps
  chatId: string
  meta: ChatMeta
  incoming: TaskRemoteStatus
  pr: TaskPrInfo
  state: TaskDeliveryState
  origin: 'pr_status' | 'merge_api'
  mergeErrorMessage?: string
}): Promise<TaskRemoteStatus> {
  const { deps, chatId, meta, incoming, pr, state, origin } = params
  const conflictPr: TaskPrInfo =
    origin === 'merge_api'
      ? { ...pr, mergeable: false, hasConflicts: true, mergeState: 'dirty' }
      : pr
  const baseResult: TaskRemoteStatus =
    origin === 'merge_api' ? { ...incoming, pr: conflictPr } : incoming

  const blockReason = getAutopilotFixBlockReason(meta)
  if (blockReason !== null) {
    const paused: TaskDeliveryState = {
      ...state,
      phase: 'paused',
      pausedReason: blockReason,
      updatedAt: deps.now().toISOString(),
    }
    await writeTaskDeliveryState(deps.brokerRoot, chatId, paused)
    return { ...baseResult, delivery: paused }
  }

  const bridge = deps.getChatBridge()
  if (origin === 'pr_status' && bridge === null) {
    return { ...baseResult, delivery: state }
  }

  if (state.conflictRounds >= state.policy.maxConflictRounds) {
    const paused: TaskDeliveryState = {
      ...state,
      phase: 'paused',
      pausedReason: `代码冲突自动解决已达上限（${state.policy.maxConflictRounds} 轮），请人工介入`,
      updatedAt: deps.now().toISOString(),
    }
    await writeTaskDeliveryState(deps.brokerRoot, chatId, paused)
    return { ...baseResult, delivery: paused }
  }

  if (bridge === null) {
    const paused: TaskDeliveryState = {
      ...state,
      phase: 'paused',
      pausedReason: `自动合并失败：${(params.mergeErrorMessage ?? '存在合并冲突').slice(0, 300)}`,
      updatedAt: deps.now().toISOString(),
    }
    await writeTaskDeliveryState(deps.brokerRoot, chatId, paused)
    return { ...baseResult, delivery: paused }
  }

  if (!(await bridge.isChatIdleAndReady(chatId))) {
    if (origin === 'merge_api') {
      const watching: TaskDeliveryState = {
        ...state,
        phase: 'watching',
        updatedAt: deps.now().toISOString(),
      }
      await writeTaskDeliveryState(deps.brokerRoot, chatId, watching)
      return { ...baseResult, delivery: watching }
    }
    return { ...baseResult, delivery: state }
  }

  const ctx = await deps.scm.resolveTaskRemote(meta).catch(() => null)
  const remoteName = ctx?.remoteName ?? ctx?.config?.remoteName ?? 'origin'
  const workRoot = meta.worktree?.path ?? meta.cwd
  const remoteBaseSha =
    (await resolveRemoteBaseSha(deps.getGit, workRoot, incoming.baseBranch, remoteName)) ??
    'unknown'
  const conflictKey = `${incoming.headSha ?? 'head'}:${remoteBaseSha}${origin === 'merge_api' ? ':merge_api' : ''}`
  if (state.lastHandledConflictKey === conflictKey) {
    if (origin === 'merge_api') {
      const paused: TaskDeliveryState = {
        ...state,
        phase: 'paused',
        pausedReason: '自动合并仍存在代码冲突（当前提交已尝试过自动解冲突且基线未变化），请人工介入',
        updatedAt: deps.now().toISOString(),
      }
      await writeTaskDeliveryState(deps.brokerRoot, chatId, paused)
      return { ...baseResult, delivery: paused }
    }
    return { ...baseResult, delivery: state }
  }

  const nextRound = state.conflictRounds + 1
  const prompt = buildConflictPrompt({
    round: nextRound,
    maxRounds: state.policy.maxConflictRounds,
    branch: incoming.branch,
    baseBranch: incoming.baseBranch,
    remoteName,
    strategy: state.policy.conflictStrategy,
    prNumber: pr.number,
    prUrl: pr.url,
  })
  try {
    await bridge.sendAutopilotPrompt(chatId, prompt)
    const resolving: TaskDeliveryState = {
      ...state,
      phase: 'resolving_conflict',
      conflictRounds: nextRound,
      lastHandledConflictKey: conflictKey,
      updatedAt: deps.now().toISOString(),
    }
    delete resolving.pausedReason
    await writeTaskDeliveryState(deps.brokerRoot, chatId, resolving)
    return { ...baseResult, delivery: resolving }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error)
    deps.logger.warn(`failed to trigger auto conflict resolution for ${chatId}: ${errMsg}`)
    if (isNonRecoverableAutopilotSendError(error)) {
      const paused: TaskDeliveryState = {
        ...state,
        phase: 'paused',
        pausedReason: `无法唤醒会话执行自动解冲突：${errMsg.slice(0, 260)}`,
        updatedAt: deps.now().toISOString(),
      }
      await writeTaskDeliveryState(deps.brokerRoot, chatId, paused)
      return { ...baseResult, delivery: paused }
    }
    if (origin === 'merge_api') {
      const watching: TaskDeliveryState = {
        ...state,
        phase: 'watching',
        updatedAt: deps.now().toISOString(),
      }
      await writeTaskDeliveryState(deps.brokerRoot, chatId, watching)
      return { ...baseResult, delivery: watching }
    }
    return { ...baseResult, delivery: state }
  }
}

export async function runBrokerFallbackMerge(params: {
  deps: AutopilotActionDeps
  transientMergeRetries: Map<string, { key: string; count: number }>
  clearRetryTrackers: (chatId: string) => void
  chatId: string
  meta: ChatMeta
  incoming: TaskRemoteStatus
  pr: TaskPrInfo
  state: TaskDeliveryState
  stamp: string
}): Promise<{ handled: boolean; result: TaskRemoteStatus }> {
  const { deps, transientMergeRetries, clearRetryTrackers, chatId, meta, incoming, pr, stamp } =
    params
  let { state } = params
  const ctx = await deps.scm.resolveTaskRemote(meta).catch(() => null)
  if (ctx === null) {
    return { handled: false, result: { ...incoming, delivery: state } }
  }
  const resolvedCtx = ctx
  const prevUpdatedAt = state.updatedAt
  const retryKey = `${pr.number}:${incoming.headSha ?? ''}`

  async function finalizeMerged(
    mergedAt = deps.now().toISOString(),
    remoteStatus?: TaskRemoteStatus,
    mergeCommitSha?: string,
  ): Promise<{ handled: boolean; result: TaskRemoteStatus }> {
    clearRetryTrackers(chatId)
    state = { ...state, phase: 'merged', updatedAt: mergedAt }
    delete state.pausedReason
    delete state.downgradeReason
    delete state.highRiskMatchedPaths
    await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
    const base = remoteStatus ?? incoming
    const basePr = remoteStatus?.pr ?? pr
    const { mergeCommitSha: _staleMergeCommitSha, ...sanitizedBasePr } = basePr
    const authoritativeMergeSha = (
      typeof mergeCommitSha === 'string' && mergeCommitSha.trim().length > 0
        ? mergeCommitSha.trim()
        : remoteStatus?.pr?.state === 'merged' &&
            typeof remoteStatus.pr.mergeCommitSha === 'string' &&
            remoteStatus.pr.mergeCommitSha.trim().length > 0
          ? remoteStatus.pr.mergeCommitSha.trim()
          : undefined
    )?.slice(0, 64)
    return {
      handled: true,
      result: {
        ...base,
        pr: {
          ...sanitizedBasePr,
          state: 'merged',
          mergedAt: sanitizedBasePr.mergedAt ?? mergedAt,
          ...(authoritativeMergeSha !== undefined ? { mergeCommitSha: authoritativeMergeSha } : {}),
        },
        mergedIntoBase: true,
        delivery: state,
      },
    }
  }

  async function reconcileRemoteMerged(): Promise<{
    handled: boolean
    result: TaskRemoteStatus
  } | null> {
    let polled: Awaited<ReturnType<ScmManager['pollTaskRemote']>> | undefined
    try {
      polled = await deps.scm.pollTaskRemote(resolvedCtx, { previous: incoming })
    } catch {
      return null
    }
    const remote = polled?.status
    if (remote !== undefined && (remote.mergedIntoBase || remote.pr?.state === 'merged')) {
      deps.logger.info(
        `broker fallback merge reconciled already-merged PR #${pr.number} for ${chatId}`,
      )
      return finalizeMerged(remote.pr?.mergedAt ?? deps.now().toISOString(), remote)
    }
    return null
  }

  try {
    state = { ...state, phase: 'merging', updatedAt: stamp }
    await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
    const mergeRes = await deps.scm.mergePr(ctx, {
      prNumber: pr.number,
      mergeMethod: state.policy.mergeMethod,
      ...(incoming.headSha !== undefined ? { headSha: incoming.headSha } : {}),
    })
    if (mergeRes.merged) {
      return finalizeMerged(deps.now().toISOString(), undefined, mergeRes.sha)
    }
    const retry = consumeTransientMergeRetry(
      transientMergeRetries,
      chatId,
      retryKey,
      Math.max(1, DEFAULT_MAX_TRANSIENT_MERGE_RETRIES - 1),
    )
    if (retry.canRetry) {
      const delayMs = computeUnknownMergeBackoffMs(retry.count, DEFAULT_TRANSIENT_MERGE_BACKOFF_MS)
      state = { ...state, phase: 'watching', updatedAt: prevUpdatedAt }
      await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
      deps.scheduleRefresh?.(chatId, delayMs)
      return { handled: true, result: { ...incoming, delivery: state } }
    }
    const reconciled = await reconcileRemoteMerged()
    if (reconciled !== null) return reconciled
    clearRetryTrackers(chatId)
    state = {
      ...state,
      phase: 'paused',
      pausedReason: `自动合并未生效：${(mergeRes.message ?? '远端返回未合并').slice(0, 300)}`,
      updatedAt: deps.now().toISOString(),
    }
    await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
    return { handled: true, result: { ...incoming, delivery: state } }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error)
    if (isTransientMergeError(error)) {
      const retry = consumeTransientMergeRetry(transientMergeRetries, chatId, retryKey)
      if (retry.canRetry) {
        const delayMs = computeUnknownMergeBackoffMs(retry.count, DEFAULT_TRANSIENT_MERGE_BACKOFF_MS)
        deps.logger.warn(
          `broker fallback merge transient failure for ${chatId} (${retry.count}/${DEFAULT_MAX_TRANSIENT_MERGE_RETRIES}, backoff=${delayMs}ms), keeping watching: ${errMsg}`,
        )
        state = { ...state, phase: 'watching', updatedAt: prevUpdatedAt }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        deps.scheduleRefresh?.(chatId, delayMs)
        return { handled: true, result: { ...incoming, delivery: state } }
      }
    }
    const reconciled = await reconcileRemoteMerged()
    if (reconciled !== null) return reconciled
    if (state.policy.autoResolveConflict && isMergeConflictError(error)) {
      clearRetryTrackers(chatId)
      deps.logger.info(
        `broker fallback merge hit conflict for ${chatId} (#${pr.number}), routing to auto conflict resolution: ${errMsg}`,
      )
      return {
        handled: true,
        result: await triggerConflictResolution({
          deps,
          chatId,
          meta,
          incoming,
          pr,
          state,
          origin: 'merge_api',
          mergeErrorMessage: errMsg,
        }),
      }
    }
    clearRetryTrackers(chatId)
    deps.logger.warn(`broker fallback merge failed for ${chatId}: ${errMsg}`)
    state = {
      ...state,
      phase: 'paused',
      pausedReason: `自动合并失败：${errMsg.slice(0, 300)}`,
      updatedAt: deps.now().toISOString(),
    }
    await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
    return { handled: true, result: { ...incoming, delivery: state } }
  }
}

export async function triggerCiFix(params: {
  deps: AutopilotActionDeps
  chatId: string
  meta: ChatMeta
  incoming: TaskRemoteStatus
  pr: TaskPrInfo
  state: TaskDeliveryState
  stamp: string
}): Promise<TaskRemoteStatus> {
  const { deps, chatId, meta, incoming, pr, state, stamp } = params
  const blockReason = getAutopilotFixBlockReason(meta)
  if (blockReason !== null) {
    const paused: TaskDeliveryState = {
      ...state,
      phase: 'paused',
      pausedReason: blockReason,
      updatedAt: stamp,
    }
    await writeTaskDeliveryState(deps.brokerRoot, chatId, paused)
    return { ...incoming, delivery: paused }
  }
  const bridge = deps.getChatBridge()
  if (bridge === null) return { ...incoming, delivery: state }

  if (incoming.headSha !== undefined && state.lastHandledCiSha === incoming.headSha) {
    return { ...incoming, delivery: state }
  }
  if (state.ciFixRounds >= state.policy.maxCiFixRounds) {
    const paused: TaskDeliveryState = {
      ...state,
      phase: 'paused',
      pausedReason: `CI 自动修复已达上限（${state.policy.maxCiFixRounds} 轮），请人工介入`,
      updatedAt: stamp,
    }
    await writeTaskDeliveryState(deps.brokerRoot, chatId, paused)
    return { ...incoming, delivery: paused }
  }
  if (!(await bridge.isChatIdleAndReady(chatId))) return { ...incoming, delivery: state }
  const ctx = await deps.scm.resolveTaskRemote(meta).catch(() => null)
  if (ctx === null) return { ...incoming, delivery: state }

  const failedChecks = incoming.ci.checks
    .filter(
      check =>
        check.status === 'completed' &&
        (check.conclusion === 'failure' || check.conclusion === 'timed_out'),
    )
    .slice(0, MAX_FAILED_CHECKS_TO_FETCH)
  const failedLogs: Array<{ name: string; excerpt: string; url?: string }> = []
  const meaningfulLogs: Array<{ name: string; excerpt: string }> = []
  for (const check of failedChecks) {
    try {
      const log = await deps.scm.fetchFailedCheckLog(ctx, check.id)
      failedLogs.push({
        name: log.name,
        excerpt: log.excerpt,
        ...(log.url !== undefined ? { url: log.url } : {}),
      })
      if (log.hasLog !== false) {
        meaningfulLogs.push({ name: log.name, excerpt: log.excerpt })
      }
    } catch (error) {
      failedLogs.push({
        name: check.name,
        excerpt: `拉取检查日志失败：${(error as Error).message}`,
        ...(check.url !== undefined ? { url: check.url } : {}),
      })
    }
  }
  if (failedLogs.length === 0) {
    failedLogs.push({
      name: 'CI',
      excerpt: '远端 CI 报告失败，请运行 `starhive-task ci-logs --failed` 或本地测试排查。',
    })
  }

  const fp = meaningfulLogs.length > 0 ? fingerprintFailure(meaningfulLogs) : undefined
  if (fp !== undefined && state.lastFailureFingerprint === fp) {
    const paused: TaskDeliveryState = {
      ...state,
      phase: 'paused',
      pausedReason: '连续两次 CI 失败日志完全相同，疑似外部环境或非代码问题，已暂停自动修复',
      updatedAt: stamp,
    }
    await writeTaskDeliveryState(deps.brokerRoot, chatId, paused)
    return { ...incoming, delivery: paused }
  }

  const nextRound = state.ciFixRounds + 1
  const prompt = buildCiFixPrompt({
    round: nextRound,
    maxRounds: state.policy.maxCiFixRounds,
    branch: incoming.branch,
    baseBranch: incoming.baseBranch,
    prNumber: pr.number,
    prUrl: pr.url,
    failedLogs,
  })
  try {
    await bridge.sendAutopilotPrompt(chatId, prompt)
    const fixing: TaskDeliveryState = {
      ...state,
      phase: 'fixing_ci',
      ciFixRounds: nextRound,
      ...(incoming.headSha !== undefined ? { lastHandledCiSha: incoming.headSha } : {}),
      updatedAt: deps.now().toISOString(),
    }
    if (fp !== undefined) fixing.lastFailureFingerprint = fp
    else delete fixing.lastFailureFingerprint
    delete fixing.pausedReason
    await writeTaskDeliveryState(deps.brokerRoot, chatId, fixing)
    return { ...incoming, delivery: fixing }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error)
    deps.logger.warn(`failed to trigger auto CI fix for ${chatId}: ${errMsg}`)
    if (isNonRecoverableAutopilotSendError(error)) {
      const paused: TaskDeliveryState = {
        ...state,
        phase: 'paused',
        pausedReason: `无法唤醒会话执行自动修 CI：${errMsg.slice(0, 260)}`,
        updatedAt: deps.now().toISOString(),
      }
      await writeTaskDeliveryState(deps.brokerRoot, chatId, paused)
      return { ...incoming, delivery: paused }
    }
    return { ...incoming, delivery: state }
  }
}
