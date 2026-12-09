import { isSystemEngine, type ChatStreamEvent, type ChatSummary } from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { planRecoveryExpirations } from '../approvals.js'
import { isHostLockAlive } from '../host/snapshotAndLog.js'
import {
  appendChatEvents,
  loadChatState,
  patchChatMeta,
  readChatMeta,
  withChatMetaLock,
  type ChatMeta,
} from '../log.js'
import type { BrokerToHostMessage, ChatHostOp } from '../wire.js'
import { enrichRuntimeWithSubtaskIpc } from './subtasks.js'
import { applyTaskRuntimePatch } from './tasks.js'
import type { ChatManagerOptions, ChatRuntime } from './types.js'

export interface HostRuntimeDeliveryDeps {
  options: ChatManagerOptions
  logger: Logger
  now: () => Date
  sendHostMessage: (runtime: ChatRuntime, message: BrokerToHostMessage) => boolean
  emit: (chatId: string, seq: number, event: ChatStreamEvent, subscriptionId?: string) => void
}

export async function resolveRuntimeForChat(
  deps: HostRuntimeDeliveryDeps,
  meta: ChatMeta,
): Promise<ChatRuntime['runtime']> {
  try {
    const result = await deps.options.runtimeProvider.resolve(
      meta.engine,
      meta.configRev > 0 ? { configRev: meta.configRev } : undefined,
    )
    if ('unavailable' in result) return { unavailable: result.unavailable }
    return enrichRuntimeWithSubtaskIpc(result, meta, deps.options.subtaskRuntimeFor)
  } catch (error) {
    return { unavailable: { reason: 'install-failed', message: (error as Error).message } }
  }
}

async function bindRuntimeMeta(
  deps: HostRuntimeDeliveryDeps,
  meta: ChatMeta,
  result: ChatRuntime['runtime'],
): Promise<void> {
  if (result === null || 'unavailable' in result) return
  const needsInitialBind = meta.configRev === 0
  const needsFallbackRebind =
    meta.configRev > 0 && result.configRev > 0 && meta.configRev !== result.configRev
  const needsAuth = meta.authMode === undefined && result.authMode !== undefined
  if (!needsInitialBind && !needsFallbackRebind && !needsAuth) return
  const patch: Partial<Omit<ChatMeta, 'chatId' | 'engine'>> = {}
  const unset: (keyof ChatMeta)[] = []
  if (needsInitialBind) {
    meta.configRev = result.configRev
    meta.engineVersion = result.version
    patch.configRev = result.configRev
    patch.engineVersion = result.version
  } else if (needsFallbackRebind) {
    meta.configRev = result.configRev
    patch.configRev = result.configRev
  }
  if (result.authMode !== undefined) {
    meta.authMode = result.authMode
    patch.authMode = result.authMode
    if (result.authMode === 'provider' && result.providerId !== undefined) {
      meta.providerId = result.providerId
      patch.providerId = result.providerId
    } else {
      delete meta.providerId
      unset.push('providerId')
    }
  }
  meta.updatedAt = deps.now().toISOString()
  patch.updatedAt = meta.updatedAt
  await patchChatMeta(deps.options.root, meta.chatId, patch, unset.length > 0 ? { unset } : {})
}

function isDeferredMissingSecret(
  options: ChatManagerOptions,
  result: ChatRuntime['runtime'],
): boolean {
  return (
    result !== null &&
    'unavailable' in result &&
    result.unavailable.reason === 'missing-secret' &&
    options.runtimeProvider.isPendingInitialSync?.() === true
  )
}

export async function populateHostRuntime(
  deps: HostRuntimeDeliveryDeps,
  meta: ChatMeta,
  runtime: ChatRuntime,
): Promise<void> {
  if (runtime.runtime !== null && !('unavailable' in runtime.runtime)) return
  const resolved = await resolveRuntimeForChat(deps, meta)
  if (isDeferredMissingSecret(deps.options, resolved)) {
    runtime.runtime = null
    return
  }
  await bindRuntimeMeta(deps, meta, resolved).catch(error => {
    deps.logger.warn(`failed to bind runtime meta: ${(error as Error).message}`)
  })
  runtime.runtime = await applyTaskRuntimePatch(
    meta,
    resolved,
    deps.options.resolveTaskRuntimePatch,
    deps.logger,
  )
}

export async function sendHostRuntime(
  deps: HostRuntimeDeliveryDeps,
  runtime: ChatRuntime,
): Promise<void> {
  if (runtime.runtimeSending !== null) {
    await runtime.runtimeSending
    return
  }
  const run = (async () => {
    if (runtime.runtime === null || 'unavailable' in runtime.runtime) {
      const meta = await readChatMeta(deps.options.root, runtime.chatId)
      if (meta === null) return
      await populateHostRuntime(deps, meta, runtime)
    }
    const result = runtime.runtime
    if (result === null) return
    if ('unavailable' in result) {
      deps.sendHostMessage(runtime, { t: 'runtime_unavailable', unavailable: result.unavailable })
    } else {
      deps.sendHostMessage(runtime, { t: 'runtime', runtime: result })
    }
  })()
  runtime.runtimeSending = run
  try {
    await run
  } finally {
    if (runtime.runtimeSending === run) runtime.runtimeSending = null
  }
}

export async function reportHostUsageEvent(
  deps: HostRuntimeDeliveryDeps,
  chatId: string,
  seq: number,
  event: Extract<ChatStreamEvent, { type: 'usage' }>,
  cachedRuntime: ChatRuntime['runtime'],
): Promise<void> {
  if (deps.options.onUsage === undefined || event.turn === undefined) return
  const meta = await readChatMeta(deps.options.root, chatId)
  if (meta === null) return
  const rt = cachedRuntime !== null && !('unavailable' in cachedRuntime) ? cachedRuntime : null
  const authMode =
    meta.authMode ?? rt?.authMode ?? (isSystemEngine(meta.engine) ? 'subscription' : 'unknown')
  const providerId = authMode === 'provider' ? (meta.providerId ?? rt?.providerId) : undefined
  const turn = event.turn
  const inputTokens = Math.max(0, Math.floor(turn.inputTokens ?? 0))
  const outputTokens = Math.max(0, Math.floor(turn.outputTokens ?? 0))
  const reasoningTokens = Math.max(0, Math.floor(turn.thinkingTokens ?? 0))
  const cacheReadTokens = Math.max(0, Math.floor(turn.cacheReadTokens ?? 0))
  const cacheWriteTokens = Math.max(0, Math.floor(turn.cacheWriteTokens ?? 0))
  const rawTotal = Math.max(0, Math.floor(turn.totalTokens ?? 0))
  const totalTokens =
    rawTotal > 0
      ? rawTotal
      : inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens
  deps.options.onUsage({
    chatId,
    seq,
    ts: deps.now().toISOString(),
    cwd: meta.cwd,
    engine: meta.engine,
    authMode,
    ...(providerId !== undefined ? { providerId } : {}),
    ...(event.model !== undefined && event.model.trim().length > 0
      ? { model: event.model.trim().slice(0, 200) }
      : {}),
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(event.costUsd !== undefined && Number.isFinite(event.costUsd) && event.costUsd >= 0
      ? { nativeCostUsd: event.costUsd }
      : {}),
  })
}

async function markHostInstancesEnded(
  deps: HostRuntimeDeliveryDeps,
  meta: ChatMeta,
  pendingNativeConfirms?: string[],
): Promise<void> {
  await withChatMetaLock(deps.options.root, meta.chatId, async () => {
    const latest = (await readChatMeta(deps.options.root, meta.chatId)) ?? meta
    const stamp = deps.now().toISOString()
    let changed = false
    const nextInstances = latest.hostInstances.map(item => {
      if (item.endedAt === undefined) {
        changed = true
        return { ...item, endedAt: stamp }
      }
      return item
    })
    const patch: Partial<Omit<ChatMeta, 'chatId' | 'engine'>> = {}
    if (changed) {
      patch.hostInstances = nextInstances
      meta.hostInstances = nextInstances
    }
    if (pendingNativeConfirms !== undefined) {
      patch.pendingNativeConfirms = pendingNativeConfirms
      meta.pendingNativeConfirms = pendingNativeConfirms
      changed = true
    }
    if (changed) {
      patch.updatedAt = stamp
      meta.updatedAt = stamp
      await patchChatMeta(deps.options.root, meta.chatId, patch)
    }
  })
}

async function isHostStillActive(
  deps: HostRuntimeDeliveryDeps,
  runtime: ChatRuntime,
): Promise<boolean> {
  if (runtime.stopping || runtime.connected) return true
  if (await deps.options.launcher.isAlive(runtime.chatId).catch(() => false)) return true
  if (await isHostLockAlive(deps.options.root, runtime.chatId).catch(() => false)) return true
  return false
}

export async function recoverAfterHostDeathInternal(
  deps: HostRuntimeDeliveryDeps,
  runtime: ChatRuntime,
): Promise<void> {
  const root = deps.options.root
  if (await isHostStillActive(deps, runtime)) {
    deps.logger.debug(`skip recovery for ${runtime.chatId}: agent-host is still alive or stopping`)
    return
  }
  const meta = await readChatMeta(root, runtime.chatId)
  if (meta === null || meta.closedAt !== undefined) return
  const { state } = await loadChatState(root, meta)
  if (await isHostStillActive(deps, runtime)) {
    deps.logger.debug(`skip recovery write for ${runtime.chatId}: agent-host became active`)
    return
  }
  if (
    state.pending.size === 0 &&
    meta.pendingNativeConfirms.length === 0 &&
    state.questions.size === 0 &&
    state.runningTools.size === 0
  ) {
    await markHostInstancesEnded(deps, meta)
    return
  }
  const plan = planRecoveryExpirations({
    startSeq: state.lastSeq,
    pending: state.pending,
    pendingNativeConfirms: meta.pendingNativeConfirms,
    questions: state.questions,
    runningTools: state.runningTools,
    note: 'host 已退出',
    toolOutput: () => 'host 已退出，任务未完成',
  })
  if (plan.entries.length > 0) {
    await appendChatEvents(root, runtime.chatId, plan.entries)
    for (const entry of plan.entries) deps.emit(runtime.chatId, entry.seq, entry.event)
  }
  await markHostInstancesEnded(deps, meta, plan.pendingNativeConfirms)
}

export interface StaleHostRecycleDeps {
  options: ChatManagerOptions
  logger: Logger
  brokerVersion?: string
  isStopping: () => boolean
  requestHost: (
    runtime: ChatRuntime,
    op: ChatHostOp,
    body: unknown,
    timeoutMs?: number,
  ) => Promise<unknown>
  ensureHost: (chatId: string) => Promise<ChatMeta>
  notifyChatsChanged: () => void
}

/** 空闲时自动回收并重启版本落后的 agent-host，避免升级后长期驻留旧进程。 */
export async function recycleStaleHost(
  deps: StaleHostRecycleDeps,
  runtime: ChatRuntime,
): Promise<void> {
  const { options, logger, brokerVersion } = deps
  if (
    brokerVersion === undefined ||
    deps.isStopping() ||
    runtime.stopping ||
    !runtime.connected ||
    runtime.hostVersion === brokerVersion ||
    runtime.recycleAttempted ||
    options.runtimeProvider.isPendingInitialSync?.() === true
  ) {
    return
  }
  if (runtime.recycling !== null) {
    await runtime.recycling
    return
  }
  const run = (async () => {
    try {
      const meta = await readChatMeta(options.root, runtime.chatId)
      if (meta === null || meta.closedAt !== undefined) return
      const stateRes = (await deps.requestHost(runtime, 'state', {})) as {
        summary?: ChatSummary
        runningTools?: number
      }
      const summary = stateRes?.summary
      if (
        summary === undefined ||
        summary.turnState === 'running' ||
        summary.pendingApprovals > 0 ||
        (stateRes.runningTools ?? 0) > 0
      ) {
        return
      }
      runtime.recycleAttempted = true
      logger.info(
        `recycling stale idle agent-host for ${runtime.chatId} (${runtime.hostVersion ?? 'legacy'} -> ${brokerVersion})`,
      )
      runtime.stopping = true
      await options.launcher.stop(runtime.chatId).catch(() => undefined)
      runtime.socket?.destroy()
      runtime.socket = null
      runtime.connected = false
      runtime.runtime = null
      runtime.hostVersion = undefined
      runtime.stopping = false
      await deps.ensureHost(runtime.chatId)
      deps.notifyChatsChanged()
    } catch (error) {
      runtime.stopping = false
      logger.warn(
        `failed to recycle stale agent-host ${runtime.chatId}: ${(error as Error).message}`,
      )
    }
  })()
  runtime.recycling = run
  try {
    await run
  } finally {
    if (runtime.recycling === run) runtime.recycling = null
  }
}
