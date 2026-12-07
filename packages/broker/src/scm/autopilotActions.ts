import type { TaskDeliveryState, TaskPrInfo, TaskRemoteStatus } from '@starhive/protocol'

import type { ChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import type { Logger } from '../log.js'
import {
  DEFAULT_MAX_TRANSIENT_MERGE_RETRIES,
  MAX_FAILED_CHECKS_TO_FETCH,
  consumeTransientMergeRetry,
  isTransientMergeError,
} from './autopilotPolicy.js'
import { buildCiFixPrompt, buildConflictPrompt, fingerprintFailure } from './autopilotPrompts.js'
import { writeTaskDeliveryState } from './deliveryStore.js'
import type { ScmManager } from './manager.js'

export interface DeliveryChatBridge {
  isChatIdleAndReady(chatId: string): Promise<boolean>
  sendAutopilotPrompt(chatId: string, prompt: string): Promise<void>
  invalidateChatSummary?(chatId: string): void
}

export interface AutopilotActionContext {
  brokerRoot: string
  scm: ScmManager
  getGit: () => GitManager | undefined
  now: () => Date
  logger: Logger
  transientMergeRetries: Map<string, { key: string; count: number }>
}

async function resolveRemoteBaseSha(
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

export async function runBrokerFallbackMerge(params: {
  actionCtx: AutopilotActionContext
  chatId: string
  meta: ChatMeta
  state: TaskDeliveryState
  incoming: TaskRemoteStatus
  pr: TaskPrInfo
  stamp: string
}): Promise<{ handled: boolean; result: TaskRemoteStatus }> {
  const { actionCtx, chatId, meta, incoming, pr, stamp } = params
  let { state } = params
  const ctx = await actionCtx.scm.resolveTaskRemote(meta).catch(() => null)
  if (ctx === null) {
    return { handled: false, result: { ...incoming, delivery: state } }
  }
  const prevUpdatedAt = state.updatedAt
  const retryKey = `${pr.number}:${incoming.headSha ?? ''}`
  try {
    state = { ...state, phase: 'merging', updatedAt: stamp }
    await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
    const mergeRes = await actionCtx.scm.mergePr(ctx, {
      prNumber: pr.number,
      mergeMethod: state.policy.mergeMethod,
      ...(incoming.headSha !== undefined ? { headSha: incoming.headSha } : {}),
    })
    if (mergeRes.merged) {
      actionCtx.transientMergeRetries.delete(chatId)
      const mergedAt = actionCtx.now().toISOString()
      state = { ...state, phase: 'merged', updatedAt: mergedAt }
      delete state.pausedReason
      await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
      return {
        handled: true,
        result: {
          ...incoming,
          pr: { ...pr, state: 'merged', mergedAt },
          mergedIntoBase: true,
          delivery: state,
        },
      }
    }
    const retry = consumeTransientMergeRetry(actionCtx.transientMergeRetries, chatId, retryKey)
    if (retry.canRetry) {
      state = { ...state, phase: 'watching', updatedAt: prevUpdatedAt }
      await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
      return { handled: true, result: { ...incoming, delivery: state } }
    }
    state = {
      ...state,
      phase: 'paused',
      pausedReason: `自动合并未生效：${(mergeRes.message ?? '远端返回未合并').slice(0, 300)}`,
      updatedAt: actionCtx.now().toISOString(),
    }
    await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
    return { handled: true, result: { ...incoming, delivery: state } }
  } catch (error) {
    const errMsg = (error as Error).message
    if (isTransientMergeError(errMsg)) {
      const retry = consumeTransientMergeRetry(actionCtx.transientMergeRetries, chatId, retryKey)
      if (retry.canRetry) {
        actionCtx.logger.warn(
          `broker fallback merge transient failure for ${chatId} (${retry.count}/${DEFAULT_MAX_TRANSIENT_MERGE_RETRIES}), keeping watching: ${errMsg}`,
        )
        state = { ...state, phase: 'watching', updatedAt: prevUpdatedAt }
        await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
        return { handled: true, result: { ...incoming, delivery: state } }
      }
    }
    actionCtx.transientMergeRetries.delete(chatId)
    actionCtx.logger.warn(`broker fallback merge failed for ${chatId}: ${errMsg}`)
    state = {
      ...state,
      phase: 'paused',
      pausedReason: `自动合并失败：${errMsg.slice(0, 300)}`,
      updatedAt: actionCtx.now().toISOString(),
    }
    await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
    return { handled: true, result: { ...incoming, delivery: state } }
  }
}

export async function runAutoResolveConflict(params: {
  actionCtx: AutopilotActionContext
  bridge: DeliveryChatBridge
  chatId: string
  meta: ChatMeta
  state: TaskDeliveryState
  incoming: TaskRemoteStatus
  pr: TaskPrInfo
  stamp: string
}): Promise<TaskRemoteStatus> {
  const { actionCtx, bridge, chatId, meta, incoming, pr, stamp } = params
  let { state } = params
  if (state.conflictRounds >= state.policy.maxConflictRounds) {
    state = {
      ...state,
      phase: 'paused',
      pausedReason: `代码冲突自动解决已达上限（${state.policy.maxConflictRounds} 轮），请人工介入`,
      updatedAt: stamp,
    }
    await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
    return { ...incoming, delivery: state }
  }
  if (!(await bridge.isChatIdleAndReady(chatId))) return { ...incoming, delivery: state }
  const ctx = await actionCtx.scm.resolveTaskRemote(meta).catch(() => null)
  const remoteName = ctx?.remoteName ?? ctx?.config?.remoteName ?? 'origin'
  const workRoot = meta.worktree?.path ?? meta.cwd
  const remoteBaseSha =
    (await resolveRemoteBaseSha(actionCtx.getGit, workRoot, incoming.baseBranch, remoteName)) ??
    'unknown'
  const conflictKey = `${incoming.headSha ?? 'head'}:${remoteBaseSha}`
  if (state.lastHandledConflictKey === conflictKey) return { ...incoming, delivery: state }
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
    state = {
      ...state,
      phase: 'resolving_conflict',
      conflictRounds: nextRound,
      lastHandledConflictKey: conflictKey,
      updatedAt: actionCtx.now().toISOString(),
    }
    delete state.pausedReason
    await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
  } catch (error) {
    actionCtx.logger.warn(
      `failed to trigger auto conflict resolution for ${chatId}: ${(error as Error).message}`,
    )
  }
  return { ...incoming, delivery: state }
}

export async function runAutoFixCi(params: {
  actionCtx: AutopilotActionContext
  bridge: DeliveryChatBridge
  chatId: string
  meta: ChatMeta
  state: TaskDeliveryState
  incoming: TaskRemoteStatus
  pr: TaskPrInfo
  stamp: string
}): Promise<TaskRemoteStatus> {
  const { actionCtx, bridge, chatId, meta, incoming, pr, stamp } = params
  let { state } = params
  if (incoming.headSha !== undefined && state.lastHandledCiSha === incoming.headSha) {
    return { ...incoming, delivery: state }
  }
  if (state.ciFixRounds >= state.policy.maxCiFixRounds) {
    state = {
      ...state,
      phase: 'paused',
      pausedReason: `CI 自动修复已达上限（${state.policy.maxCiFixRounds} 轮），请人工介入`,
      updatedAt: stamp,
    }
    await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
    return { ...incoming, delivery: state }
  }
  if (!(await bridge.isChatIdleAndReady(chatId))) return { ...incoming, delivery: state }
  const ctx = await actionCtx.scm.resolveTaskRemote(meta).catch(() => null)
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
      const log = await actionCtx.scm.fetchFailedCheckLog(ctx, check.id)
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
    state = {
      ...state,
      phase: 'paused',
      pausedReason: '连续两次 CI 失败日志完全相同，疑似外部环境或非代码问题，已暂停自动修复',
      updatedAt: stamp,
    }
    await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
    return { ...incoming, delivery: state }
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
    const nextState: TaskDeliveryState = {
      ...state,
      phase: 'fixing_ci',
      ciFixRounds: nextRound,
      ...(incoming.headSha !== undefined ? { lastHandledCiSha: incoming.headSha } : {}),
      updatedAt: actionCtx.now().toISOString(),
    }
    if (fp !== undefined) nextState.lastFailureFingerprint = fp
    else delete nextState.lastFailureFingerprint
    delete nextState.pausedReason
    state = nextState
    await writeTaskDeliveryState(actionCtx.brokerRoot, chatId, state)
  } catch (error) {
    actionCtx.logger.warn(
      `failed to trigger auto CI fix for ${chatId}: ${(error as Error).message}`,
    )
  }
  return { ...incoming, delivery: state }
}
