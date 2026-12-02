import { randomUUID } from 'node:crypto'

import type {
  BrokerEvtBody,
  TaskAutoMergeMode,
  TaskConflictStrategy,
  TaskDeliveryPolicy,
  TaskDeliveryState,
  TaskDeliveryUpdateBody,
  TaskDeliveryUpdateResponse,
  TaskMergeMethod,
  TaskRemoteStatus,
} from '@starhive/protocol'

import { loadChatState, readChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import { silentLogger, type Logger } from '../log.js'
import { KeyedLock } from '../shared/keyedLock.js'
import {
  DEFAULT_MAX_TRANSIENT_MERGE_RETRIES,
  DEFAULT_STALE_WATCH_MS,
  MAX_FAILED_CHECKS_TO_FETCH,
  buildDisabledDeliveryState,
  buildPausedDeliveryState,
  isBrokerFallbackMergeReady,
  isPrClosedOrDraftPauseReason,
  isTransientMergeError,
  resolveDefaultPolicy,
  resolveMergedPolicyInputs,
  shouldResetFixPhaseToWatching,
} from './autopilotPolicy.js'
import {
  AUTOPILOT_MESSAGE_PREFIX,
  buildCiFixPrompt,
  buildConflictPrompt,
  fingerprintFailure,
} from './autopilotPrompts.js'
import { readTaskDeliveryState, writeTaskDeliveryState } from './deliveryStore.js'
import { ScmError } from './errors.js'
import type { ScmManager } from './manager.js'
import { readTaskRemoteStatus, writeTaskRemoteStatus } from './remoteStatusStore.js'

export { AUTOPILOT_MESSAGE_PREFIX } from './autopilotPrompts.js'
export { resolveDefaultPolicy } from './autopilotPolicy.js'

export interface DeliveryChatBridge {
  isChatIdleAndReady(chatId: string): Promise<boolean>
  sendAutopilotPrompt(chatId: string, prompt: string): Promise<void>
  invalidateChatSummary?(chatId: string): void
}

export interface DeliveryAutopilotDeps {
  brokerRoot: string
  scm: ScmManager
  getGit: () => GitManager | undefined
  getChatBridge: () => DeliveryChatBridge | null
  sendTaskRemoteStatus: (body: BrokerEvtBody<'task.remoteStatus'>) => boolean
  now?: () => Date
  staleWatchMs?: number
  logger?: Logger
}

export interface ConfigureDeliveryInput {
  autoMerge?: boolean
  mergeMethod?: TaskMergeMethod
  autoFixCi?: boolean
  autoResolveConflict?: boolean
  conflictStrategy?: TaskConflictStrategy
  maxCiFixRounds?: number
  maxConflictRounds?: number
  prNumber?: number
  headSha?: string
  nodeId?: string
}

export interface DeliveryAutopilot {
  getState(chatId: string): Promise<TaskDeliveryState | null>
  attachDelivery(chatId: string, status: TaskRemoteStatus): Promise<TaskRemoteStatus>
  configureAfterPr(chatId: string, input: ConfigureDeliveryInput): Promise<TaskDeliveryState>
  handleUpdate(body: TaskDeliveryUpdateBody): Promise<TaskDeliveryUpdateResponse>
  pause(chatId: string, reason: string): Promise<TaskDeliveryState>
  onRemoteStatus(chatId: string, status: TaskRemoteStatus): Promise<TaskRemoteStatus>
  onUserInterrupt(chatId: string): Promise<void>
}

export function createDeliveryAutopilot(deps: DeliveryAutopilotDeps): DeliveryAutopilot {
  const now = deps.now ?? (() => new Date())
  const logger = deps.logger ?? silentLogger
  const staleWatchMs = deps.staleWatchMs ?? DEFAULT_STALE_WATCH_MS
  const locks = new KeyedLock()
  const transientMergeRetries = new Map<string, { key: string; count: number }>()

  async function saveAndPublish(
    chatId: string,
    delivery: TaskDeliveryState,
    existingRemote?: TaskRemoteStatus | null,
  ): Promise<TaskRemoteStatus | undefined> {
    await writeTaskDeliveryState(deps.brokerRoot, chatId, delivery)
    const remote =
      existingRemote !== undefined
        ? existingRemote
        : await readTaskRemoteStatus(deps.brokerRoot, chatId)
    if (remote === null) return undefined
    const nextRemote: TaskRemoteStatus = { ...remote, delivery }
    await writeTaskRemoteStatus(deps.brokerRoot, chatId, nextRemote)
    deps.sendTaskRemoteStatus({ chatId, status: nextRemote })
    deps.getChatBridge()?.invalidateChatSummary?.(chatId)
    return nextRemote
  }

  async function getState(chatId: string): Promise<TaskDeliveryState | null> {
    return readTaskDeliveryState(deps.brokerRoot, chatId)
  }

  async function attachDelivery(
    chatId: string,
    status: TaskRemoteStatus,
  ): Promise<TaskRemoteStatus> {
    const delivery = await readTaskDeliveryState(deps.brokerRoot, chatId)
    return delivery === null ? status : { ...status, delivery }
  }

  async function resolveAutoMergeSetup(params: {
    chatId: string
    wantAutoMerge: boolean
    mergeMethod: TaskMergeMethod
    allowFallback: boolean
    prNumber?: number
    headSha?: string
    nodeId?: string
  }): Promise<{ enabled: boolean; mode?: TaskAutoMergeMode; note?: string }> {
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
      logger.info(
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

  async function configureAfterPr(
    chatId: string,
    input: ConfigureDeliveryInput,
  ): Promise<TaskDeliveryState> {
    return locks.run(chatId, async () => {
      const meta = await readChatMeta(deps.brokerRoot, chatId)
      if (meta === null) throw new ScmError('NOT_FOUND', `对话不存在：${chatId}`)
      const projectDefaults =
        meta.projectPath !== undefined
          ? (await deps.scm.getProjectTaskDefaults(meta.projectPath).catch(() => null))
              ?.deliveryDefaults
          : undefined
      const basePolicy = resolveDefaultPolicy(projectDefaults)
      const prev = await readTaskDeliveryState(deps.brokerRoot, chatId)
      const stamp = now().toISOString()
      const merged = resolveMergedPolicyInputs(input, prev, basePolicy)
      const allowFallback = projectDefaults?.allowBrokerFallbackMerge !== false

      const autoMergeSetup = await resolveAutoMergeSetup({
        chatId,
        wantAutoMerge: merged.wantAutoMerge,
        mergeMethod: merged.mergeMethod,
        allowFallback,
        ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
        ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      })

      const active = autoMergeSetup.enabled || merged.autoFixCi || merged.autoResolveConflict
      const policy: TaskDeliveryPolicy = {
        autoMerge: autoMergeSetup.enabled,
        ...(autoMergeSetup.mode !== undefined ? { autoMergeMode: autoMergeSetup.mode } : {}),
        mergeMethod: merged.mergeMethod,
        autoFixCi: merged.autoFixCi,
        autoResolveConflict: merged.autoResolveConflict,
        conflictStrategy: merged.conflictStrategy,
        maxCiFixRounds: merged.maxCiFixRounds,
        maxConflictRounds: merged.maxConflictRounds,
      }

      const next: TaskDeliveryState = {
        phase: active ? 'watching' : 'off',
        policy,
        ciFixRounds: prev?.ciFixRounds ?? 0,
        conflictRounds: prev?.conflictRounds ?? 0,
        ...(prev?.lastHandledCiSha !== undefined ? { lastHandledCiSha: prev.lastHandledCiSha } : {}),
        ...(prev?.lastHandledConflictKey !== undefined
          ? { lastHandledConflictKey: prev.lastHandledConflictKey }
          : {}),
        ...(prev?.lastFailureFingerprint !== undefined
          ? { lastFailureFingerprint: prev.lastFailureFingerprint }
          : {}),
        ...(merged.wantAutoMerge && !autoMergeSetup.enabled && autoMergeSetup.note !== undefined
          ? { pausedReason: `自动合并未能开启：${autoMergeSetup.note}` }
          : {}),
        startedAt: prev?.startedAt ?? stamp,
        updatedAt: stamp,
      }
      await saveAndPublish(chatId, next)
      return next
    })
  }

  async function handleUpdate(body: TaskDeliveryUpdateBody): Promise<TaskDeliveryUpdateResponse> {
    return locks.run(body.chatId, async () => {
      const meta = await readChatMeta(deps.brokerRoot, body.chatId)
      if (meta === null) throw new ScmError('NOT_FOUND', `对话不存在：${body.chatId}`)
      if (meta.kind !== 'task') {
        throw new ScmError('BAD_REQUEST', '仅 Task 会话支持交付托管控制')
      }
      const projectDefaults =
        meta.projectPath !== undefined
          ? (await deps.scm.getProjectTaskDefaults(meta.projectPath).catch(() => null))
              ?.deliveryDefaults
          : undefined
      const basePolicy = resolveDefaultPolicy(projectDefaults)
      const prev = await readTaskDeliveryState(deps.brokerRoot, body.chatId)
      const stamp = now().toISOString()

      if (body.action === 'pause') {
        const next = buildPausedDeliveryState(
          prev,
          basePolicy,
          body.reason ?? '已手动暂停自动托管',
          stamp,
        )
        const remoteStatus = await saveAndPublish(body.chatId, next)
        return { delivery: next, ...(remoteStatus !== undefined ? { remoteStatus } : {}) }
      }

      if (body.action === 'disable') {
        await resolveAutoMergeSetup({
          chatId: body.chatId,
          wantAutoMerge: false,
          mergeMethod: prev?.policy.mergeMethod ?? basePolicy.mergeMethod,
          allowFallback: false,
        })
        const next = buildDisabledDeliveryState(prev, basePolicy, stamp)
        const remoteStatus = await saveAndPublish(body.chatId, next)
        return { delivery: next, ...(remoteStatus !== undefined ? { remoteStatus } : {}) }
      }

      const merged = resolveMergedPolicyInputs(body, prev, basePolicy)
      const allowFallback = projectDefaults?.allowBrokerFallbackMerge !== false
      let autoMergeEnabled = merged.wantAutoMerge
      let autoMergeMode = prev?.policy.autoMergeMode
      if (body.autoMerge !== undefined || body.mergeMethod !== undefined || body.action === 'resume') {
        const setup = await resolveAutoMergeSetup({
          chatId: body.chatId,
          wantAutoMerge: merged.wantAutoMerge,
          mergeMethod: merged.mergeMethod,
          allowFallback,
        })
        autoMergeEnabled = setup.enabled
        autoMergeMode = setup.mode
      }

      const active = autoMergeEnabled || merged.autoFixCi || merged.autoResolveConflict
      const resetCounters = body.action === 'resume'
      if (resetCounters) transientMergeRetries.delete(body.chatId)
      const next: TaskDeliveryState = {
        phase: active ? 'watching' : 'off',
        policy: {
          autoMerge: autoMergeEnabled,
          ...(autoMergeMode !== undefined ? { autoMergeMode } : {}),
          mergeMethod: merged.mergeMethod,
          autoFixCi: merged.autoFixCi,
          autoResolveConflict: merged.autoResolveConflict,
          conflictStrategy: merged.conflictStrategy,
          maxCiFixRounds: merged.maxCiFixRounds,
          maxConflictRounds: merged.maxConflictRounds,
        },
        ciFixRounds: resetCounters ? 0 : (prev?.ciFixRounds ?? 0),
        conflictRounds: resetCounters ? 0 : (prev?.conflictRounds ?? 0),
        ...(!resetCounters && prev?.lastHandledCiSha !== undefined
          ? { lastHandledCiSha: prev.lastHandledCiSha }
          : {}),
        ...(!resetCounters && prev?.lastHandledConflictKey !== undefined
          ? { lastHandledConflictKey: prev.lastHandledConflictKey }
          : {}),
        startedAt: stamp,
        updatedAt: stamp,
      }
      const remoteStatus = await saveAndPublish(body.chatId, next)
      return { delivery: next, ...(remoteStatus !== undefined ? { remoteStatus } : {}) }
    })
  }

  async function pause(chatId: string, reason: string): Promise<TaskDeliveryState> {
    return (await handleUpdate({ chatId, action: 'pause', reason })).delivery
  }

  async function resolveRemoteBaseSha(workRoot: string, baseBranch: string): Promise<string | undefined> {
    const git = deps.getGit()
    if (git === undefined) return undefined
    await git.fetch({ root: workRoot, ref: baseBranch }).catch(() => undefined)
    const check = await git
      .mergeCheck({ root: workRoot, branch: `origin/${baseBranch}`, baseRef: baseBranch })
      .catch(() => null)
    return check?.headSha ?? undefined
  }

  async function onRemoteStatus(
    chatId: string,
    incoming: TaskRemoteStatus,
  ): Promise<TaskRemoteStatus> {
    return locks.run(chatId, async () => {
      let state = await readTaskDeliveryState(deps.brokerRoot, chatId)
      if (state === null || state.phase === 'off') {
        return state !== null ? { ...incoming, delivery: state } : incoming
      }

      const stamp = now().toISOString()
      const nowMs = now().getTime()
      const pr = incoming.pr

      if (incoming.mergedIntoBase || pr?.state === 'merged') {
        if (state.phase !== 'merged') {
          state = { ...state, phase: 'merged', updatedAt: stamp }
          delete state.pausedReason
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        }
        return { ...incoming, delivery: state }
      }

      if (state.phase === 'paused' || state.phase === 'merged') {
        return { ...incoming, delivery: state }
      }

      const closedReason = isPrClosedOrDraftPauseReason(pr)
      if (closedReason !== null || pr === undefined) {
        state = {
          ...state,
          phase: 'paused',
          pausedReason: closedReason ?? '未找到关联 PR/MR，已暂停自动托管',
          updatedAt: stamp,
        }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        return { ...incoming, delivery: state }
      }

      if (shouldResetFixPhaseToWatching(state, incoming.headSha)) {
        state = { ...state, phase: 'watching', updatedAt: stamp }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
      }

      const anchorTime = Date.parse(state.updatedAt)
      if (Number.isFinite(anchorTime) && nowMs - anchorTime > staleWatchMs) {
        state = {
          ...state,
          phase: 'paused',
          pausedReason: '自动托管长时间无进展，已自动暂停，请检查 PR 状态',
          updatedAt: stamp,
        }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        return { ...incoming, delivery: state }
      }

      if (state.phase !== 'watching') return { ...incoming, delivery: state }

      const meta = await readChatMeta(deps.brokerRoot, chatId)
      if (meta === null || meta.closedAt !== undefined || meta.archived === true) {
        return { ...incoming, delivery: state }
      }

      // Broker 兜底自动合并（当仓库不支持平台原生 Auto-merge 时）
      if (isBrokerFallbackMergeReady(state, incoming, pr)) {
        const ctx = await deps.scm.resolveTaskRemote(meta).catch(() => null)
        if (ctx !== null) {
          try {
            state = { ...state, phase: 'merging', updatedAt: stamp }
            await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
            const mergeRes = await deps.scm.mergePr(ctx, {
              prNumber: pr.number,
              mergeMethod: state.policy.mergeMethod,
              ...(incoming.headSha !== undefined ? { headSha: incoming.headSha } : {}),
            })
            if (mergeRes.merged) {
              transientMergeRetries.delete(chatId)
              const mergedAt = now().toISOString()
              state = { ...state, phase: 'merged', updatedAt: mergedAt }
              delete state.pausedReason
              await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
              return {
                ...incoming,
                pr: { ...pr, state: 'merged', mergedAt },
                mergedIntoBase: true,
                delivery: state,
              }
            }
            state = { ...state, phase: 'watching', updatedAt: now().toISOString() }
            await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
          } catch (error) {
            const errMsg = (error as Error).message
            if (isTransientMergeError(errMsg)) {
              const retryKey = `${pr.number}:${incoming.headSha ?? ''}`
              const prevRetry = transientMergeRetries.get(chatId)
              const nextCount = prevRetry?.key === retryKey ? prevRetry.count + 1 : 1
              transientMergeRetries.set(chatId, { key: retryKey, count: nextCount })
              if (nextCount < DEFAULT_MAX_TRANSIENT_MERGE_RETRIES) {
                logger.warn(
                  `broker fallback merge transient failure for ${chatId} (${nextCount}/${DEFAULT_MAX_TRANSIENT_MERGE_RETRIES}), keeping watching: ${errMsg}`,
                )
                state = { ...state, phase: 'watching', updatedAt: now().toISOString() }
                await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
                return { ...incoming, delivery: state }
              }
            }
            transientMergeRetries.delete(chatId)
            logger.warn(`broker fallback merge failed for ${chatId}: ${errMsg}`)
            state = {
              ...state,
              phase: 'paused',
              pausedReason: `自动合并失败：${errMsg.slice(0, 300)}`,
              updatedAt: now().toISOString(),
            }
            await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
            return { ...incoming, delivery: state }
          }
        }
      }

      const bridge = deps.getChatBridge()
      if (bridge === null) return { ...incoming, delivery: state }

      // 代码冲突自动解决
      if (state.policy.autoResolveConflict && pr.hasConflicts === true) {
        if (state.conflictRounds >= state.policy.maxConflictRounds) {
          state = {
            ...state,
            phase: 'paused',
            pausedReason: `代码冲突自动解决已达上限（${state.policy.maxConflictRounds} 轮），请人工介入`,
            updatedAt: stamp,
          }
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
          return { ...incoming, delivery: state }
        }
        if (!(await bridge.isChatIdleAndReady(chatId))) return { ...incoming, delivery: state }
        const workRoot = meta.worktree?.path ?? meta.cwd
        const remoteBaseSha = (await resolveRemoteBaseSha(workRoot, incoming.baseBranch)) ?? 'unknown'
        const conflictKey = `${incoming.headSha ?? 'head'}:${remoteBaseSha}`
        if (state.lastHandledConflictKey === conflictKey) return { ...incoming, delivery: state }
        const nextRound = state.conflictRounds + 1
        const prompt = buildConflictPrompt({
          round: nextRound,
          maxRounds: state.policy.maxConflictRounds,
          branch: incoming.branch,
          baseBranch: incoming.baseBranch,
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
            updatedAt: now().toISOString(),
          }
          delete state.pausedReason
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        } catch (error) {
          logger.warn(
            `failed to trigger auto conflict resolution for ${chatId}: ${(error as Error).message}`,
          )
        }
        return { ...incoming, delivery: state }
      }

      // CI 失败自动修复
      if (state.policy.autoFixCi && incoming.ci.state === 'failed') {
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
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
          return { ...incoming, delivery: state }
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
        for (const check of failedChecks) {
          try {
            const log = await deps.scm.fetchFailedCheckLog(ctx, check.id)
            failedLogs.push({
              name: log.name,
              excerpt: log.excerpt,
              ...(log.url !== undefined ? { url: log.url } : {}),
            })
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
        const fp = fingerprintFailure(failedLogs)
        if (state.lastFailureFingerprint !== undefined && state.lastFailureFingerprint === fp) {
          state = {
            ...state,
            phase: 'paused',
            pausedReason: '连续两次 CI 失败日志完全相同，疑似外部环境或非代码问题，已暂停自动修复',
            updatedAt: stamp,
          }
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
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
          state = {
            ...state,
            phase: 'fixing_ci',
            ciFixRounds: nextRound,
            ...(incoming.headSha !== undefined ? { lastHandledCiSha: incoming.headSha } : {}),
            lastFailureFingerprint: fp,
            updatedAt: now().toISOString(),
          }
          delete state.pausedReason
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        } catch (error) {
          logger.warn(`failed to trigger auto CI fix for ${chatId}: ${(error as Error).message}`)
        }
        return { ...incoming, delivery: state }
      }

      return { ...incoming, delivery: state }
    })
  }

  async function onUserInterrupt(chatId: string): Promise<void> {
    await locks.run(chatId, async () => {
      const state = await readTaskDeliveryState(deps.brokerRoot, chatId)
      if (state === null) return
      if (state.phase !== 'fixing_ci' && state.phase !== 'resolving_conflict') return
      const next: TaskDeliveryState = {
        ...state,
        phase: 'paused',
        pausedReason: '用户手动中断了自动修复轮次，已暂停托管',
        updatedAt: now().toISOString(),
      }
      await saveAndPublish(chatId, next)
    })
  }

  return {
    getState,
    attachDelivery,
    configureAfterPr,
    handleUpdate,
    pause,
    onRemoteStatus,
    onUserInterrupt,
  }
}

/** 根据磁盘状态判断某个对话是否处于空闲且无挂起审批/问题，避免打断用户。 */
export async function isChatDiskStateIdle(brokerRoot: string, chatId: string): Promise<boolean> {
  const meta = await readChatMeta(brokerRoot, chatId)
  if (meta === null || meta.closedAt !== undefined || meta.archived === true) return false
  const { state } = await loadChatState(brokerRoot, meta)
  return state.turnState === 'idle' && state.pending.size === 0 && state.questions.size === 0
}

export function createAutopilotClientMessageId(): string {
  return `autopilot-${randomUUID()}`
}
