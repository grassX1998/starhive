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
  runAutoFixCi,
  runAutoResolveConflict,
  runBrokerFallbackMerge,
  type AutopilotActionContext,
  type DeliveryChatBridge,
} from './autopilotActions.js'
import {
  DEFAULT_CI_NONE_SETTLE_MS,
  DEFAULT_STALE_WATCH_MS,
  buildDisabledDeliveryState,
  buildPausedDeliveryState,
  createCiNoneSettleTracker,
  isBrokerFallbackMergeReady,
  isPrClosedOrDraftPauseReason,
  resolveConfiguredDeliveryPhase,
  resolveDefaultPolicy,
  resolveMergedPolicyInputs,
  shouldResetFixPhaseToWatching,
} from './autopilotPolicy.js'
import { readTaskDeliveryState, writeTaskDeliveryState } from './deliveryStore.js'
import { ScmError } from './errors.js'
import type { ScmManager } from './manager.js'
import { readTaskRemoteStatus, writeTaskRemoteStatus } from './remoteStatusStore.js'

export { AUTOPILOT_MESSAGE_PREFIX } from './autopilotPrompts.js'
export { resolveDefaultPolicy } from './autopilotPolicy.js'
export type { DeliveryChatBridge }

export interface DeliveryAutopilotDeps {
  brokerRoot: string
  scm: ScmManager
  getGit: () => GitManager | undefined
  getChatBridge: () => DeliveryChatBridge | null
  sendTaskRemoteStatus: (body: BrokerEvtBody<'task.remoteStatus'>) => boolean
  now?: () => Date
  staleWatchMs?: number
  ciSettleMs?: number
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
  onRemoteStatus(
    chatId: string,
    status: TaskRemoteStatus,
    onCommitted?: (finalStatus: TaskRemoteStatus) => Promise<void>,
  ): Promise<TaskRemoteStatus>
  onUserInterrupt(chatId: string): Promise<void>
}

export function createDeliveryAutopilot(deps: DeliveryAutopilotDeps): DeliveryAutopilot {
  const now = deps.now ?? (() => new Date())
  const logger = deps.logger ?? silentLogger
  const staleWatchMs = deps.staleWatchMs ?? DEFAULT_STALE_WATCH_MS
  const locks = new KeyedLock()
  const transientMergeRetries = new Map<string, { key: string; count: number }>()
  const ciNoneTracker = createCiNoneSettleTracker(deps.ciSettleMs ?? DEFAULT_CI_NONE_SETTLE_MS)
  const seededCiChats = new Set<string>()
  const actionCtx: AutopilotActionContext = {
    brokerRoot: deps.brokerRoot,
    scm: deps.scm,
    getGit: deps.getGit,
    now,
    logger,
    transientMergeRetries,
  }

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
      ciNoneTracker.reset(chatId)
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
      if (resetCounters) {
        transientMergeRetries.delete(body.chatId)
        ciNoneTracker.reset(body.chatId)
      }
      const { phase, preservePausedReason } = resolveConfiguredDeliveryPhase(
        body.action,
        prev,
        active,
        merged,
      )
      const next: TaskDeliveryState = {
        phase,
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
        ...(!resetCounters && prev?.lastFailureFingerprint !== undefined
          ? { lastFailureFingerprint: prev.lastFailureFingerprint }
          : {}),
        ...(preservePausedReason && prev?.pausedReason !== undefined
          ? { pausedReason: prev.pausedReason }
          : {}),
        startedAt: resetCounters ? stamp : (prev?.startedAt ?? stamp),
        updatedAt: stamp,
      }
      const remoteStatus = await saveAndPublish(body.chatId, next)
      return { delivery: next, ...(remoteStatus !== undefined ? { remoteStatus } : {}) }
    })
  }

  async function pause(chatId: string, reason: string): Promise<TaskDeliveryState> {
    return (await handleUpdate({ chatId, action: 'pause', reason })).delivery
  }

  async function onRemoteStatus(
    chatId: string,
    incoming: TaskRemoteStatus,
    onCommitted?: (finalStatus: TaskRemoteStatus) => Promise<void>,
  ): Promise<TaskRemoteStatus> {
    return locks.run(chatId, async () => {
      const finish = async (result: TaskRemoteStatus): Promise<TaskRemoteStatus> => {
        await onCommitted?.(result)
        return result
      }
      if (!seededCiChats.has(chatId)) {
        seededCiChats.add(chatId)
        ciNoneTracker.seedFromCached(chatId, await readTaskRemoteStatus(deps.brokerRoot, chatId))
      }
      let state = await readTaskDeliveryState(deps.brokerRoot, chatId)
      if (state === null || state.phase === 'off') {
        return finish(state !== null ? { ...incoming, delivery: state } : incoming)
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
        return finish({ ...incoming, delivery: state })
      }

      if (state.phase === 'paused' || state.phase === 'merged') {
        return finish({ ...incoming, delivery: state })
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
        return finish({ ...incoming, delivery: state })
      }

      // 进程重启前若中断在 merging 阶段，因锁内无在途 mergePr，直接恢复为 watching 避免死锁 2h。
      if (state.phase === 'merging') {
        state = { ...state, phase: 'watching', updatedAt: stamp }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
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
        return finish({ ...incoming, delivery: state })
      }

      const ciNoneSettled = ciNoneTracker.observe(chatId, incoming, pr, nowMs)
      if (state.phase !== 'watching') return finish({ ...incoming, delivery: state })

      const meta = await readChatMeta(deps.brokerRoot, chatId)
      if (meta === null || meta.closedAt !== undefined || meta.archived === true) {
        return finish({ ...incoming, delivery: state })
      }

      if (isBrokerFallbackMergeReady(state, incoming, pr, ciNoneSettled)) {
        const mergeOutcome = await runBrokerFallbackMerge({
          actionCtx,
          chatId,
          meta,
          state,
          incoming,
          pr,
          stamp,
        })
        if (mergeOutcome.handled) return finish(mergeOutcome.result)
      }

      const bridge = deps.getChatBridge()
      if (bridge === null) return finish({ ...incoming, delivery: state })

      if (state.policy.autoResolveConflict && pr.hasConflicts === true) {
        return finish(
          await runAutoResolveConflict({
            actionCtx,
            bridge,
            chatId,
            meta,
            state,
            incoming,
            pr,
            stamp,
          }),
        )
      }

      if (state.policy.autoFixCi && incoming.ci.state === 'failed') {
        return finish(
          await runAutoFixCi({
            actionCtx,
            bridge,
            chatId,
            meta,
            state,
            incoming,
            pr,
            stamp,
          }),
        )
      }

      return finish({ ...incoming, delivery: state })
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
