import { readFile } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { join } from 'node:path'

import {
  HOST_PROTO, chatMuteStallBodySchema, chatRestartEngineBodySchema,
  type ChatMuteStallResponse, type ChatRestartEngineResponse, type ChatStreamEvent, type ChatSummary, type ChatTurnState,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { ChatOpError } from '../errors.js'
import { planRecoveryExpirations } from '../approvals.js'
import { isDirectoryExisting } from '../host/helpers.js'
import { isHostLockAlive } from '../host/snapshotAndLog.js'
import {
  appendChatEvents,
  loadChatState,
  patchChatMeta,
  readChatLog,
  readChatMeta,
  withChatMetaLock,
  type ChatMeta,
} from '../log.js'
import type { ChatHostPlannedExitReason } from '../storage/paths.js'
import type { BrokerToHostMessage, ChatHostOp } from '../wire.js'
import { buildChatRuntimePin } from './accountLeaseTurn.js'
import { invalidateSummaryAndNotify } from './runtimeLifecycle.js'
import { enrichRuntimeWithSubtaskIpc } from './subtasks.js'
import { hydrateChatActivityFromState, resetChatActivity } from './stallWatchdog.js'
import { applyTaskRuntimePatch } from './tasks.js'
import type { ChatManagerOpsContext, ChatManagerOptions, ChatRuntime } from './types.js'

export interface HostRuntimeDeliveryDeps {
  options: ChatManagerOptions
  logger: Logger
  now: () => Date
  sendHostMessage: (runtime: ChatRuntime, message: BrokerToHostMessage) => boolean
  emit: (chatId: string, seq: number, event: ChatStreamEvent, subscriptionId?: string) => void
  knownTurnStates?: Map<string, ChatTurnState>
}

export async function resolveRuntimeForChat(
  deps: HostRuntimeDeliveryDeps,
  meta: ChatMeta,
): Promise<ChatRuntime['runtime']> {
  try {
    const result = await deps.options.runtimeProvider.resolve(meta.engine, buildChatRuntimePin(meta))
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
  const needsAccount = result.accountId !== undefined && meta.accountId !== result.accountId
  if (!needsInitialBind && !needsFallbackRebind && !needsAuth && !needsAccount) return
  const patch: Partial<Omit<ChatMeta, 'chatId' | 'engine'>> = {}
  const unset: (keyof ChatMeta)[] = []
  if (needsInitialBind) {
    meta.configRev = result.configRev; meta.engineVersion = result.version
    patch.configRev = result.configRev; patch.engineVersion = result.version
  } else if (needsFallbackRebind) {
    meta.configRev = result.configRev; patch.configRev = result.configRev
  }
  if (needsAccount && result.accountId !== undefined) {
    meta.accountId = result.accountId; patch.accountId = result.accountId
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

/**
 * 编排 agent-host hello 握手后的 welcome 与 runtime 下发，并在二者均落定且连接仍存活时才放行 connectWaiters，
 * 避免 `op: 'send'` 在异步重算 runtime 期间抢先到达 host 导致误报「引擎运行时不可用」。
 */
export async function deliverHelloHandshake(
  deps: HostRuntimeDeliveryDeps,
  runtime: ChatRuntime,
  socket: Socket,
  resolveWaiters: (runtime: ChatRuntime) => void,
): Promise<void> {
  const sendWelcome = async (): Promise<void> => {
    let lastSeq = 0
    try {
      const meta = await readChatMeta(deps.options.root, runtime.chatId)
      if (meta === null) {
        lastSeq = (await readChatLog(deps.options.root, runtime.chatId, { logger: deps.logger })).lastSeq
      } else {
        const { state } = await loadChatState(deps.options.root, meta, { logger: deps.logger })
        lastSeq = state.lastSeq
        if (runtime.socket === socket && runtime.connected) {
          deps.knownTurnStates?.set(runtime.chatId, state.turnState)
          if (state.turnState === 'running') {
            await hydrateChatActivityFromState(deps.options.root, runtime, meta, state, deps.now().getTime())
          }
        }
      }
    } catch {
      lastSeq = 0
    }
    if (runtime.socket === socket && runtime.connected) {
      deps.sendHostMessage(runtime, { t: 'welcome', hostProto: HOST_PROTO, lastSeq })
    }
  }
  const welcomePromise = sendWelcome()
  const runtimePromise = sendHostRuntime(deps, runtime).catch(error => {
    deps.logger.warn(`failed to send runtime: ${(error as Error).message}`)
  })
  try {
    await Promise.all([welcomePromise, runtimePromise])
  } finally {
    if (runtime.socket === socket && runtime.connected) {
      resolveWaiters(runtime)
    }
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
    meta.authMode ?? rt?.authMode ?? (meta.engine === 'agy' ? 'subscription' : 'unknown')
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

export async function markHostInstancesEnded(
  root: string,
  meta: ChatMeta,
  now: () => Date,
  options: { pendingNativeConfirms?: string[]; exitReason?: ChatHostPlannedExitReason } = {},
): Promise<void> {
  await withChatMetaLock(root, meta.chatId, async () => {
    const latest = (await readChatMeta(root, meta.chatId)) ?? meta
    const stamp = now().toISOString()
    let changed = false
    const nextInstances = latest.hostInstances.map(item => {
      if (item.endedAt === undefined) {
        changed = true
        return {
          ...item,
          endedAt: stamp,
          ...(options.exitReason !== undefined && item.exitReason === undefined
            ? { exitReason: options.exitReason }
            : {}),
        }
      }
      return item
    })
    const patch: Partial<Omit<ChatMeta, 'chatId' | 'engine'>> = {}
    if (changed) {
      patch.hostInstances = nextInstances
      meta.hostInstances = nextInstances
    }
    if (options.pendingNativeConfirms !== undefined) {
      patch.pendingNativeConfirms = options.pendingNativeConfirms
      meta.pendingNativeConfirms = options.pendingNativeConfirms
      changed = true
    }
    if (changed) {
      patch.updatedAt = stamp
      meta.updatedAt = stamp
      await patchChatMeta(root, meta.chatId, patch)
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
): Promise<boolean> {
  const root = deps.options.root
  if (await isHostStillActive(deps, runtime)) {
    deps.logger.debug(`skip recovery for ${runtime.chatId}: agent-host is still alive or stopping`)
    return false
  }
  const meta = await readChatMeta(root, runtime.chatId)
  if (meta === null || meta.closedAt !== undefined) return false
  const { state } = await loadChatState(root, meta)
  if (await isHostStillActive(deps, runtime)) {
    deps.logger.debug(`skip recovery write for ${runtime.chatId}: agent-host became active`)
    return false
  }
  if (
    state.pending.size === 0 &&
    meta.pendingNativeConfirms.length === 0 &&
    state.questions.size === 0 &&
    state.runningTools.size === 0 &&
    state.turnState !== 'running'
  ) {
    await markHostInstancesEnded(root, meta, deps.now)
    return false
  }
  const plan = planRecoveryExpirations({
    startSeq: state.lastSeq,
    pending: state.pending,
    pendingNativeConfirms: meta.pendingNativeConfirms,
    questions: state.questions,
    runningTools: state.runningTools,
    turnState: state.turnState,
    note: 'host 已退出',
    toolOutput: () => 'host 已退出，任务未完成',
  })
  if (plan.entries.length > 0) {
    await appendChatEvents(root, runtime.chatId, plan.entries)
    for (const entry of plan.entries) deps.emit(runtime.chatId, entry.seq, entry.event)
  }
  await markHostInstancesEnded(root, meta, deps.now, {
    pendingNativeConfirms: plan.pendingNativeConfirms,
  })
  return plan.entries.length > 0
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

/** 计算运行时网络代理策略指纹，用于识别 Provider 代理配置变更并安全热重启空闲 host。 */
export function runtimeProxyFingerprint(
  runtime: ChatRuntime['runtime'],
): string | null {
  if (runtime === null || 'unavailable' in runtime) return null
  return JSON.stringify([
    runtime.authMode ?? '',
    runtime.providerId ?? '',
    runtime.providerBaseUrl ?? '',
    runtime.providerProxyMode ?? 'auto',
    runtime.providerProxyUrl ?? '',
  ])
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function readLiveLockPid(lockPath: string): Promise<number | null> {
  try {
    const raw = JSON.parse(await readFile(lockPath, 'utf8')) as { pid?: unknown }
    if (typeof raw.pid !== 'number' || raw.pid === process.pid || !isPidAlive(raw.pid)) return null
    return raw.pid
  } catch {
    return null
  }
}

async function pollLockCleared(lockPath: string, timeoutMs: number): Promise<number | null> {
  const deadline = Date.now() + timeoutMs
  let livePid = await readLiveLockPid(lockPath)
  while (livePid !== null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
    livePid = await readLiveLockPid(lockPath)
  }
  return livePid
}

/**
 * 等待旧 agent-host 退出并释放 host.lock（避免 tmux kill 异步收尾期间新 host 立即因锁冲突退出）。
 * 优雅等待超时后若旧 PID 仍存活，仅向 host.lock 确认的旧 PID 补发 SIGTERM 再短等；仍未退出则返回 false。
 */
export async function waitForHostLockCleared(
  root: string,
  chatId: string,
  options: { timeoutMs?: number; sigtermGraceMs?: number; signalPid?: (pid: number) => void } = {},
): Promise<boolean> {
  const lockPath = join(root, 'state', 'chats', chatId, 'host.lock')
  const livePid = await pollLockCleared(lockPath, options.timeoutMs ?? 3_500)
  if (livePid === null) return true
  const sendTerm =
    options.signalPid ??
    ((pid: number) => {
      try { process.kill(pid, 'SIGTERM') } catch { /* 进程可能恰好已退出 */ }
    })
  sendTerm(livePid)
  return (await pollLockCleared(lockPath, options.sigtermGraceMs ?? 1_500)) === null
}

async function restartIdleHost(
  deps: StaleHostRecycleDeps,
  runtime: ChatRuntime,
  reasonLabel: string,
  exitReason: 'version_recycle' | 'proxy_recycle',
  markVersionRecycleAttempted: boolean,
): Promise<boolean> {
  const { options, logger } = deps
  const meta = await readChatMeta(options.root, runtime.chatId)
  if (meta === null || meta.closedAt !== undefined) return false
  const stateRes = (await deps.requestHost(runtime, 'state', {})) as { summary?: ChatSummary; runningTools?: number }
  const summary = stateRes?.summary
  if (
    summary === undefined ||
    summary.turnState === 'running' ||
    summary.pendingApprovals > 0 ||
    (stateRes.runningTools ?? 0) > 0 ||
    (summary.runningSubagents ?? 0) > 0 ||
    (summary.runningBgTasks ?? 0) > 0
  ) {
    return false
  }
  if (markVersionRecycleAttempted) runtime.recycleAttempted = true
  runtime.configRecyclePending = false
  logger.info(reasonLabel)
  runtime.stopping = true
  await options.launcher.stop(runtime.chatId).catch(() => undefined)
  runtime.socket?.destroy()
  runtime.socket = null
  runtime.connected = false
  runtime.runtime = null
  runtime.hostVersion = undefined
  const lockCleared = await waitForHostLockCleared(options.root, runtime.chatId)
  if (!lockCleared) {
    if (!deps.isStopping()) runtime.stopping = false
    if (markVersionRecycleAttempted) runtime.recycleAttempted = false
    logger.warn(
      `deferring recycle for ${runtime.chatId}: previous agent-host still holds host.lock after stop`,
    )
    return false
  }
  if (deps.isStopping()) return false
  const latestMeta = await readChatMeta(options.root, runtime.chatId)
  if (latestMeta === null || latestMeta.closedAt !== undefined) return false
  await markHostInstancesEnded(options.root, latestMeta, () => new Date(), { exitReason })
  runtime.stopping = false
  if (!(await isDirectoryExisting(latestMeta.cwd))) {
    logger.warn(
      `skip restarting recycled agent-host for ${runtime.chatId}: cwd missing (${latestMeta.cwd})`,
    )
    deps.notifyChatsChanged()
    return true
  }
  await deps.ensureHost(runtime.chatId)
  deps.notifyChatsChanged()
  return true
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
      await restartIdleHost(
        deps,
        runtime,
        `recycling stale idle agent-host for ${runtime.chatId} (${runtime.hostVersion ?? 'legacy'} -> ${brokerVersion})`,
        'version_recycle',
        true,
      )
    } catch (error) {
      if (!deps.isStopping()) runtime.stopping = false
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

/** Provider 网络代理策略变更时安全重启空闲 agent-host；运行中则标记延迟，待本轮结束后自动重启。 */
export async function recycleHostOnProxyConfigChange(
  deliveryDeps: HostRuntimeDeliveryDeps,
  recycleDeps: StaleHostRecycleDeps,
  runtime: ChatRuntime,
): Promise<void> {
  if (
    recycleDeps.isStopping() ||
    runtime.stopping ||
    !runtime.connected ||
    runtime.runtime === null ||
    'unavailable' in runtime.runtime ||
    deliveryDeps.options.runtimeProvider.isPendingInitialSync?.() === true
  ) {
    return
  }
  const prevFp = runtimeProxyFingerprint(runtime.runtime)
  if (prevFp === null) return
  const meta = await readChatMeta(deliveryDeps.options.root, runtime.chatId)
  if (meta === null || meta.closedAt !== undefined) return
  const fresh = await resolveRuntimeForChat(deliveryDeps, meta)
  const nextFp = runtimeProxyFingerprint(fresh)
  if (nextFp === null || nextFp === prevFp) {
    runtime.configRecyclePending = false
    return
  }
  if (runtime.recycling !== null) {
    runtime.configRecyclePending = true
    return
  }
  const run = (async () => {
    try {
      const restarted = await restartIdleHost(
        recycleDeps,
        runtime,
        `recycling idle agent-host for ${runtime.chatId} after provider proxy config change`,
        'proxy_recycle',
        false,
      )
      if (!restarted) {
        runtime.configRecyclePending = true
      }
    } catch (error) {
      if (!recycleDeps.isStopping()) runtime.stopping = false
      recycleDeps.logger.warn(
        `failed to recycle agent-host ${runtime.chatId} after proxy config change: ${(error as Error).message}`,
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

/** 安全中断并回收重启当前对话的 agent-host 进程（仅按 host.lock 确认 PID 信号，严禁 pkill -f）。 */
export async function restartChatHostEngine(
  deliveryDeps: HostRuntimeDeliveryDeps,
  recycleDeps: StaleHostRecycleDeps,
  runtime: ChatRuntime,
): Promise<boolean> {
  if (recycleDeps.isStopping()) return false
  const { options, logger } = recycleDeps
  const meta = await readChatMeta(options.root, runtime.chatId)
  if (meta === null || meta.closedAt !== undefined || meta.archived === true) return false
  if (runtime.recycling !== null) await runtime.recycling.catch(() => undefined)
  runtime.stopping = true
  try {
    if (runtime.connected) await recycleDeps.requestHost(runtime, 'interrupt', { chatId: runtime.chatId }, 4_000).catch(() => undefined)
    await options.launcher.stop(runtime.chatId).catch(error => logger.warn(`restartEngine stop host failed (${runtime.chatId}): ${(error as Error).message}`))
    runtime.socket?.destroy(); runtime.socket = null; runtime.connected = false; runtime.runtime = null; runtime.hostVersion = undefined
    resetChatActivity(runtime)
    if (!(await waitForHostLockCleared(options.root, runtime.chatId))) { logger.warn(`restartEngine lock still held for ${runtime.chatId}`); return false }
    await recoverAfterHostDeathInternal(deliveryDeps, runtime).catch(() => undefined)
    const latestMeta = await readChatMeta(options.root, runtime.chatId)
    if (latestMeta === null || latestMeta.closedAt !== undefined) return false
    await markHostInstancesEnded(options.root, latestMeta, deliveryDeps.now, { exitReason: 'manual_restart' })
  } finally {
    if (!recycleDeps.isStopping()) runtime.stopping = false
  }
  if (!(await isDirectoryExisting(meta.cwd))) { recycleDeps.notifyChatsChanged(); return false }
  await recycleDeps.ensureHost(runtime.chatId)
  recycleDeps.notifyChatsChanged()
  return true
}

export async function handleMuteStallOp(ctx: ChatManagerOpsContext, body: unknown): Promise<ChatMuteStallResponse> {
  const parsed = chatMuteStallBodySchema.safeParse(body)
  if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.muteStall body')
  const meta = await ctx.requireMeta(parsed.data.chatId)
  if (meta.closedAt !== undefined || meta.archived === true) return { muted: false }
  const runtime = ctx.runtimes !== undefined ? ctx.runtimes.get(parsed.data.chatId) : ctx.runtimeFor(parsed.data.chatId)
  const turnId = parsed.data.turnId ?? runtime?.currentTurnId ?? undefined
  if (runtime === undefined || turnId === undefined) return { muted: false }
  runtime.stallMutedTurnId = turnId; invalidateSummaryAndNotify(ctx, parsed.data.chatId)
  return { muted: true, turnId }
}

export async function handleRestartEngineOp(
  ctx: ChatManagerOpsContext,
  body: unknown,
  assertNotReadOnlySubtask: (meta: ChatMeta) => void,
): Promise<ChatRestartEngineResponse> {
  const parsed = chatRestartEngineBodySchema.safeParse(body)
  if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.restartEngine body')
  const meta = await ctx.requireMeta(parsed.data.chatId)
  assertNotReadOnlySubtask(meta)
  if (meta.closedAt !== undefined || meta.archived === true) return { restarted: false }
  const restarted = (await ctx.restartHostEngine?.(ctx.runtimeFor(meta.chatId))) ?? false
  if (restarted) invalidateSummaryAndNotify(ctx, meta.chatId)
  return { restarted }
}
