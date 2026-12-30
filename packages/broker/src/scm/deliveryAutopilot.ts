import { randomUUID } from 'node:crypto'

import type {
  BrokerEvtBody,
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
  isWritableWorktreeTaskMeta,
  resolveAutoMergeSetup,
  runBrokerFallbackMerge,
  triggerCiFix,
  triggerConflictResolution,
  type AutopilotActionDeps,
  type AutopilotChatBridge,
} from './autopilotActions.js'
import {
  DEFAULT_CI_NONE_SETTLE_MS,
  DEFAULT_MAX_UNKNOWN_MERGE_STATE_RETRIES,
  DEFAULT_MAX_UNKNOWN_MERGE_STATE_WAIT_MS,
  DEFAULT_STALE_WATCH_MS,
  DEFAULT_UNKNOWN_MERGE_BACKOFF_MS,
  buildDisabledDeliveryState,
  buildPausedDeliveryState,
  computeUnknownMergeBackoffMs,
  createCiNoneSettleTracker,
  isBrokerFallbackMergeEligible,
  isBrokerFallbackMergeReady,
  isPrClosedOrDraftPauseReason,
  isPrMergeabilityUnknown,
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

export type DeliveryChatBridge = AutopilotChatBridge

export interface DeliveryAutopilotDeps {
  brokerRoot: string
  scm: ScmManager
  getGit: () => GitManager | undefined
  getChatBridge: () => DeliveryChatBridge | null
  sendTaskRemoteStatus: (body: BrokerEvtBody<'task.remoteStatus'>) => boolean
  /** 调度一次延迟远端状态刷新（例如 mergeState=unknown 退避重试刷新 PR 状态）。 */
  scheduleRefresh?: (chatId: string, delayMs: number) => void
  now?: () => Date
  staleWatchMs?: number
  ciSettleMs?: number
  maxUnknownMergeStateRetries?: number
  maxUnknownMergeStateWaitMs?: number
  unknownMergeBackoffMs?: readonly number[]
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
  /** 确定性高危路径降级原因（存在时强制禁用 autoMerge 并将托管阶段置为 paused）。 */
  downgradeReason?: string
  /** 命中的高危路径列表。 */
  highRiskMatchedPaths?: string[]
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
  const maxUnknownMergeStateRetries = Math.max(
    0,
    Math.trunc(deps.maxUnknownMergeStateRetries ?? DEFAULT_MAX_UNKNOWN_MERGE_STATE_RETRIES),
  )
  const maxUnknownMergeStateWaitMs = Math.max(
    0,
    Math.trunc(deps.maxUnknownMergeStateWaitMs ?? DEFAULT_MAX_UNKNOWN_MERGE_STATE_WAIT_MS),
  )
  const unknownMergeBackoffMs = deps.unknownMergeBackoffMs ?? DEFAULT_UNKNOWN_MERGE_BACKOFF_MS

  const locks = new KeyedLock()
  const transientMergeRetries = new Map<string, { key: string; count: number }>()
  const unknownMergeStateWaits = new Map<
    string,
    { key: string; count: number; firstSeenAt: number }
  >()
  const ciNoneTracker = createCiNoneSettleTracker(deps.ciSettleMs ?? DEFAULT_CI_NONE_SETTLE_MS)
  const seededCiChats = new Set<string>()

  const actionDeps: AutopilotActionDeps = {
    brokerRoot: deps.brokerRoot,
    scm: deps.scm,
    getGit: deps.getGit,
    getChatBridge: deps.getChatBridge,
    ...(deps.scheduleRefresh !== undefined ? { scheduleRefresh: deps.scheduleRefresh } : {}),
    now,
    logger,
  }

  function clearRetryTrackers(chatId: string): void {
    transientMergeRetries.delete(chatId)
    unknownMergeStateWaits.delete(chatId)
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

  async function configureAfterPr(
    chatId: string,
    input: ConfigureDeliveryInput,
  ): Promise<TaskDeliveryState> {
    return locks.run(chatId, async () => {
      const meta = await readChatMeta(deps.brokerRoot, chatId)
      if (meta === null) throw new ScmError('NOT_FOUND', `对话不存在：${chatId}`)
      if (!isWritableWorktreeTaskMeta(meta)) {
        throw new ScmError('BAD_REQUEST', '仅可写独立 Worktree Task 支持开启 PR 交付托管')
      }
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
      const downgradeReason =
        input.downgradeReason !== undefined && input.downgradeReason.trim().length > 0
          ? input.downgradeReason.trim().slice(0, 512)
          : undefined
      const highRiskMatchedPaths =
        downgradeReason !== undefined &&
        input.highRiskMatchedPaths !== undefined &&
        input.highRiskMatchedPaths.length > 0
          ? input.highRiskMatchedPaths
          : undefined
      const wantAutoMerge = downgradeReason !== undefined ? false : merged.wantAutoMerge

      const autoMergeSetup = await resolveAutoMergeSetup(actionDeps, {
        chatId,
        wantAutoMerge,
        mergeMethod: merged.mergeMethod,
        allowFallback,
        ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
        ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      })

      clearRetryTrackers(chatId)
      ciNoneTracker.reset(chatId)
      const active = autoMergeSetup.enabled || merged.autoFixCi || merged.autoResolveConflict
      const policy: TaskDeliveryPolicy = {
        autoMerge: downgradeReason !== undefined ? false : autoMergeSetup.enabled,
        ...(downgradeReason === undefined && autoMergeSetup.mode !== undefined
          ? { autoMergeMode: autoMergeSetup.mode }
          : {}),
        mergeMethod: merged.mergeMethod,
        autoFixCi: merged.autoFixCi,
        autoResolveConflict: merged.autoResolveConflict,
        conflictStrategy: merged.conflictStrategy,
        maxCiFixRounds: merged.maxCiFixRounds,
        maxConflictRounds: merged.maxConflictRounds,
      }

      const next: TaskDeliveryState = {
        phase: downgradeReason !== undefined ? 'paused' : active ? 'watching' : 'off',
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
        ...(downgradeReason !== undefined
          ? {
              pausedReason: downgradeReason,
              downgradeReason,
              ...(highRiskMatchedPaths !== undefined ? { highRiskMatchedPaths } : {}),
            }
          : wantAutoMerge && !autoMergeSetup.enabled && autoMergeSetup.note !== undefined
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
        clearRetryTrackers(body.chatId)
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
        clearRetryTrackers(body.chatId)
        await resolveAutoMergeSetup(actionDeps, {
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
      if (
        (body.action === 'resume' ||
          merged.wantAutoMerge ||
          merged.autoFixCi ||
          merged.autoResolveConflict) &&
        !isWritableWorktreeTaskMeta(meta)
      ) {
        throw new ScmError('BAD_REQUEST', '仅可写独立 Worktree Task 支持开启或恢复 PR 交付托管')
      }
      const allowFallback = projectDefaults?.allowBrokerFallbackMerge !== false
      let autoMergeEnabled = merged.wantAutoMerge
      let autoMergeMode = prev?.policy.autoMergeMode
      if (body.autoMerge !== undefined || body.mergeMethod !== undefined || body.action === 'resume') {
        const setup = await resolveAutoMergeSetup(actionDeps, {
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
        clearRetryTrackers(body.chatId)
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
        clearRetryTrackers(chatId)
        return finish(state !== null ? { ...incoming, delivery: state } : incoming)
      }

      const stamp = now().toISOString()
      const nowMs = now().getTime()
      const pr = incoming.pr

      if (incoming.mergedIntoBase || pr?.state === 'merged') {
        clearRetryTrackers(chatId)
        if (
          state.phase !== 'merged' ||
          state.pausedReason !== undefined ||
          state.downgradeReason !== undefined ||
          state.highRiskMatchedPaths !== undefined
        ) {
          state = { ...state, phase: 'merged', updatedAt: stamp }
          delete state.pausedReason
          delete state.downgradeReason
          delete state.highRiskMatchedPaths
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        }
        return finish({ ...incoming, delivery: state })
      }

      if (state.phase === 'paused' || state.phase === 'merged') {
        clearRetryTrackers(chatId)
        return finish({ ...incoming, delivery: state })
      }

      const closedReason = isPrClosedOrDraftPauseReason(pr)
      if (closedReason !== null || pr === undefined) {
        clearRetryTrackers(chatId)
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

      if (shouldResetFixPhaseToWatching(state, incoming.headSha, incoming)) {
        state = { ...state, phase: 'watching', updatedAt: stamp }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
      }

      const anchorTime = Date.parse(state.updatedAt)
      if (Number.isFinite(anchorTime) && nowMs - anchorTime > staleWatchMs) {
        clearRetryTrackers(chatId)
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
      if (meta === null) {
        return finish({ ...incoming, delivery: state })
      }
      if (meta.closedAt !== undefined || meta.archived === true) {
        clearRetryTrackers(chatId)
        state = {
          ...state,
          phase: 'paused',
          pausedReason: '当前任务会话已关闭或归档，无法继续自动托管，已暂停',
          updatedAt: stamp,
        }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        return finish({ ...incoming, delivery: state })
      }

      // PR 刚推送更新后远端可能尚在后台计算可合并性（mergeState=unknown）：
      // 先在有限次数与超时预算内退避刷新远端状态，避免直接调 Merge API 误触发失败/暂停。
      const mergeableUnknown = isPrMergeabilityUnknown(pr)
      const fallbackMergeEligible = isBrokerFallbackMergeEligible(
        state,
        incoming,
        pr,
        ciNoneSettled,
      )
      let allowUnknownFallbackMerge = false

      if (!mergeableUnknown) {
        unknownMergeStateWaits.delete(chatId)
      } else if (
        fallbackMergeEligible ||
        (state.policy.autoResolveConflict && incoming.ci.state !== 'failed')
      ) {
        const waitKey = `${pr.number}:${incoming.headSha ?? ''}`
        const prevWait = unknownMergeStateWaits.get(chatId)
        const firstSeenAt = prevWait?.key === waitKey ? prevWait.firstSeenAt : nowMs
        const nextCount = prevWait?.key === waitKey ? prevWait.count + 1 : 1
        const elapsedMs = Math.max(0, nowMs - firstSeenAt)
        unknownMergeStateWaits.set(chatId, { key: waitKey, count: nextCount, firstSeenAt })

        const withinRetryBudget =
          nextCount <= maxUnknownMergeStateRetries && elapsedMs < maxUnknownMergeStateWaitMs
        if (withinRetryBudget) {
          const rateLimitedUntilMs =
            incoming.rateLimitedUntil !== undefined
              ? Date.parse(incoming.rateLimitedUntil)
              : Number.NaN
          const isRateLimited = Number.isFinite(rateLimitedUntilMs) && rateLimitedUntilMs > nowMs
          const delayMs = computeUnknownMergeBackoffMs(nextCount, unknownMergeBackoffMs)
          if (!isRateLimited) {
            deps.scheduleRefresh?.(chatId, delayMs)
          }
          if (fallbackMergeEligible) {
            logger.info(
              `PR #${pr.number} mergeState=unknown for ${chatId}, deferring broker_fallback merge (${nextCount}/${maxUnknownMergeStateRetries}, backoff=${delayMs}ms)`,
            )
            return finish({ ...incoming, delivery: state })
          }
        } else if (fallbackMergeEligible) {
          logger.info(
            `PR #${pr.number} mergeState=unknown wait budget exhausted for ${chatId} (count=${nextCount}, elapsed=${elapsedMs}ms), falling back to merge attempt`,
          )
          allowUnknownFallbackMerge = true
        }
      }

      if (
        isBrokerFallbackMergeReady(state, incoming, pr, ciNoneSettled) ||
        (allowUnknownFallbackMerge && fallbackMergeEligible)
      ) {
        const mergeOutcome = await runBrokerFallbackMerge({
          deps: actionDeps,
          transientMergeRetries,
          clearRetryTrackers,
          chatId,
          meta,
          incoming,
          pr,
          state,
          stamp,
        })
        if (mergeOutcome.handled) return finish(mergeOutcome.result)
      }

      if (state.policy.autoResolveConflict && pr.hasConflicts === true) {
        clearRetryTrackers(chatId)
        return finish(
          await triggerConflictResolution({
            deps: actionDeps,
            chatId,
            meta,
            incoming,
            pr,
            state,
            origin: 'pr_status',
          }),
        )
      }

      if (state.policy.autoFixCi && incoming.ci.state === 'failed') {
        return finish(
          await triggerCiFix({
            deps: actionDeps,
            chatId,
            meta,
            incoming,
            pr,
            state,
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
      clearRetryTrackers(chatId)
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
