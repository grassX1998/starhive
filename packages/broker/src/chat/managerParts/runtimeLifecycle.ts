import type { ChatTurnState } from '@starhive/protocol'

import { ChatOpError } from '../errors.js'
import {
  patchChatMeta,
  writeChatMeta,
  type ChatMeta,
  type PatchChatMetaOptions,
} from '../log.js'
import { resetChatActivity } from './stallWatchdog.js'
import type { CachedListSummary, ChatManagerOpsContext, ChatRuntime, PendingHostOp } from './types.js'

/** `listSummaryCache` 默认最大条目上限（LRU 淘汰），防止大量历史对话常驻内存。 */
export const DEFAULT_LIST_SUMMARY_CACHE_MAX = 512

/**
 * 有界 LRU 摘要缓存：实现标准 `Map` 契约以零侵入兼容所有现有调用方与测试，
 * 命中读取与写入均刷新最近使用顺序，超出上限自动淘汰最久未用条目。
 */
export class BoundedSummaryCache extends Map<string, CachedListSummary> {
  readonly maxEntries: number

  constructor(maxEntries = DEFAULT_LIST_SUMMARY_CACHE_MAX) {
    super()
    this.maxEntries = Math.max(1, Math.trunc(maxEntries))
  }

  override get(chatId: string): CachedListSummary | undefined {
    const existing = super.get(chatId)
    if (existing === undefined) return undefined
    super.delete(chatId)
    super.set(chatId, existing)
    return existing
  }

  override set(chatId: string, value: CachedListSummary): this {
    if (super.has(chatId)) super.delete(chatId)
    super.set(chatId, value)
    while (this.size > this.maxEntries) {
      const oldestKey = this.keys().next().value
      if (oldestKey === undefined) break
      super.delete(oldestKey)
    }
    return this
  }

  invalidate(chatId: string): boolean {
    return super.delete(chatId)
  }
}

export interface SummaryCacheWriteTarget {
  root: string
  listSummaryCache?: Map<string, unknown>
}

/** 统一摘要缓存失效入口。 */
export function invalidateSummaryCache(
  target: Pick<SummaryCacheWriteTarget, 'listSummaryCache'> | Map<string, unknown> | undefined,
  chatId: string,
): void {
  if (target === undefined) return
  if (target instanceof Map) {
    target.delete(chatId)
    return
  }
  target.listSummaryCache?.delete(chatId)
}

/** 统一摘要缓存失效并触发列表变更防抖通知。 */
export function invalidateSummaryAndNotify(
  ctx: Pick<ChatManagerOpsContext, 'notifyChatsChanged'> & {
    listSummaryCache?: Map<string, unknown>
  },
  chatId: string,
): void {
  ctx.listSummaryCache?.delete(chatId)
  ctx.notifyChatsChanged()
}

/** 元信息写入并自动失效对应摘要缓存（写穿收口）。 */
export async function writeChatMetaAndInvalidate(
  target: SummaryCacheWriteTarget,
  meta: ChatMeta,
): Promise<void> {
  await writeChatMeta(target.root, meta)
  target.listSummaryCache?.delete(meta.chatId)
}

/** 元信息局部更新并自动失效对应摘要缓存（写穿收口）。 */
export async function patchChatMetaAndInvalidate(
  target: SummaryCacheWriteTarget,
  chatId: string,
  patch: Partial<Omit<ChatMeta, 'chatId' | 'engine'>>,
  options?: PatchChatMetaOptions,
): Promise<ChatMeta | null> {
  const updated = await patchChatMeta(target.root, chatId, patch, options)
  target.listSummaryCache?.delete(chatId)
  return updated
}

export interface DisposeRuntimeDeps {
  runtimes: Map<string, ChatRuntime>
  knownTurnStates?: Map<string, ChatTurnState>
  listSummaryCache?: Map<string, CachedListSummary>
  closeServer: (runtime: ChatRuntime, removeFile: boolean) => Promise<void>
  onDisposed?: (chatId: string) => void
  removeOrphanSocket?: (chatId: string) => void
}

/**
 * 统一的 `ChatRuntime` 终态释放入口：
 * - 拒绝对话级挂起连接等待器与未决 RPC（清理全部定时器）；
 * - 等待并发 `ensureServer` 落稳并关闭 Unix Socket / Named Pipe 服务端；
 * - 清空 `liveBuffer`（最多 10,000 条事件的环形缓冲）、活跃工具映射与运行态字段；
 * - 从 `runtimes`、`knownTurnStates`、`listSummaryCache` 及外部观察器中移除 `chatId`；
 * - 绝不通过 `runtimeFor` 为已关闭/已归档对话重新实例化。
 */
export function rejectConnectWaiters(runtime: ChatRuntime, error: Error): void {
  if (!Array.isArray(runtime.connectWaiters)) return
  for (const waiter of runtime.connectWaiters.splice(0)) {
    clearTimeout(waiter.timer)
    waiter.reject(error)
  }
}

export function resolveConnectWaiters(runtime: ChatRuntime): void {
  if (!Array.isArray(runtime.connectWaiters)) return
  for (const waiter of runtime.connectWaiters.splice(0)) {
    clearTimeout(waiter.timer)
    waiter.resolve()
  }
}

export interface SchedulePendingHostOpTimeoutOptions {
  pendingOps: Map<string, PendingHostOp>
  id: string
  effectiveTimeoutMs: number
  deadlineMs: number
  onExpired: () => void
  now?: () => number
}

/**
 * 对齐单调定时器（libuv `setTimeout`）与墙钟 `deadlineMs`：
 * 当定时器早于 `deadlineMs` 触发时按剩余毫秒重挂（受 `maxSkewGraceMs` 封顶以防时钟大幅回拨卡死），
 * 确保 Broker 宣告 TIMEOUT 前满足 `now() >= deadlineMs`，并同步刷新 `pending.timer`。
 */
export function schedulePendingHostOpTimeout(
  options: SchedulePendingHostOpTimeoutOptions,
): NodeJS.Timeout {
  const { pendingOps, id, effectiveTimeoutMs, deadlineMs, onExpired } = options
  const now = options.now ?? Date.now
  const maxSkewGraceMs = Math.min(Math.max(0, effectiveTimeoutMs), 1_000)

  const onTimeout = (): void => {
    const pending = pendingOps.get(id)
    if (pending === undefined) return
    const remainingMs = deadlineMs - now()
    if (remainingMs > 0 && remainingMs <= maxSkewGraceMs) {
      const retry = setTimeout(onTimeout, remainingMs)
      retry.unref?.()
      pending.timer = retry
      return
    }
    pendingOps.delete(id)
    onExpired()
  }

  const timer = setTimeout(onTimeout, effectiveTimeoutMs)
  timer.unref?.()
  return timer
}

export function rejectPendingHostOps(runtime: ChatRuntime, error: Error): void {
  if (!(runtime.pendingOps instanceof Map)) return
  for (const [id, pending] of runtime.pendingOps) {
    runtime.pendingOps.delete(id)
    clearTimeout(pending.timer)
    pending.reject(error)
  }
}

export async function disposeChatRuntimeEntry(
  deps: DisposeRuntimeDeps,
  chatId: string,
  removeFile = true,
  reason = '对话已关闭',
): Promise<void> {
  const runtime = deps.runtimes.get(chatId)
  if (runtime !== undefined) {
    runtime.stopping = true
    const closedErr = new ChatOpError('SERVICE_UNAVAILABLE', reason)
    rejectConnectWaiters(runtime, closedErr)
    rejectPendingHostOps(runtime, closedErr)
    if (runtime.serverPromise != null) {
      await runtime.serverPromise.catch(() => undefined)
    }
    await deps.closeServer(runtime, removeFile).catch(() => undefined)
    if (Array.isArray(runtime.liveBuffer)) runtime.liveBuffer.length = 0
    runtime.hostCaps = []
    runtime.runtime = null
    runtime.runtimeSending = null
    runtime.hostVersion = undefined
    runtime.replayDepth = 0
    runtime.maxReplayTo = 0
    if (runtime.activeTools instanceof Map) resetChatActivity(runtime)
    if (deps.runtimes.get(chatId) === runtime) {
      deps.runtimes.delete(chatId)
    }
  } else if (removeFile) {
    deps.removeOrphanSocket?.(chatId)
  }
  deps.onDisposed?.(chatId)
  deps.knownTurnStates?.delete(chatId)
  deps.listSummaryCache?.delete(chatId)
}

/** 供 `managerParts` 各终态路径调用的统一释放包装（兼容精简测试 mock context）。 */
export async function disposeChatRuntimeFromContext(
  ctx: Partial<
    Pick<ChatManagerOpsContext, 'runtimes' | 'listSummaryCache' | 'closeServer' | 'disposeRuntime'>
  >,
  chatId: string,
  removeFile = true,
): Promise<void> {
  if (ctx.disposeRuntime !== undefined) {
    await ctx.disposeRuntime(chatId, removeFile)
    return
  }
  if (ctx.runtimes === undefined || ctx.closeServer === undefined) {
    ctx.listSummaryCache?.delete(chatId)
    return
  }
  await disposeChatRuntimeEntry(
    {
      runtimes: ctx.runtimes,
      ...(ctx.listSummaryCache !== undefined ? { listSummaryCache: ctx.listSummaryCache } : {}),
      closeServer: ctx.closeServer,
    },
    chatId,
    removeFile,
  )
}
