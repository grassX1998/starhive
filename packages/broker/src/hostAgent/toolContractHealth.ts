import type { Logger } from '../log.js'
import { isMissingToolsError } from './toolContractGuard.js'

/** 路由级被动健康统计默认滑动窗口（10 分钟）。 */
export const DEFAULT_TOOL_CONTRACT_HEALTH_WINDOW_MS = 10 * 60 * 1000
const DEFAULT_MAX_TRACKED_ROUTES = 128

export interface ToolContractRouteKey {
  providerId: string
  model: string
}

export interface ToolContractAnomalyMeta {
  responseModel?: string
  requestId?: string
  clientRequestId?: string
  responseId?: string
  diagnosticHeaders?: Readonly<Record<string, string>>
  matchedPattern?: string
}

export interface ToolContractRouteHealthSnapshot {
  providerId: string
  model: string
  degraded: boolean
  missingToolsCount: number
  consecutiveDegradedCount: number
  lastDegradedAt?: string
  lastResponseModel?: string
  lastRequestId?: string
  lastHealthyAt?: string
}

interface RouteHealthEntry {
  providerId: string
  model: string
  degradedTimestamps: number[]
  consecutiveDegradedCount: number
  lastDegradedAt?: string
  lastResponseModel?: string
  lastRequestId?: string
  lastHealthyAt?: string
  updatedAtMs: number
}

function routeKeyOf(route: ToolContractRouteKey): string {
  return `${route.providerId}\u0000${route.model}`
}

function pickBestRequestId(meta: ToolContractAnomalyMeta | undefined): string | undefined {
  if (meta === undefined) return undefined
  const headers = meta.diagnosticHeaders
  return (
    meta.requestId ??
    headers?.['x-request-id'] ??
    headers?.['request-id'] ??
    headers?.['anthropic-request-id'] ??
    meta.responseId ??
    meta.clientRequestId
  )
}

/**
 * 按 `(providerId, model)` 维度维护轻量内存滑动窗口被动健康状态：
 * - 记录最近窗口内 `upstream_missing_tools` 命中次数、连续命中次数及最近观测到的 `responseModel`/`requestId`；
 * - 路由恢复正常带工具响应时自动清零退化态，无异常完成时清零连续退化计数。
 */
export class ToolContractRouteHealthTracker {
  private readonly windowMs: number
  private readonly maxEntries: number
  private readonly entries = new Map<string, RouteHealthEntry>()

  constructor(options?: { windowMs?: number; maxEntries?: number }) {
    this.windowMs = Math.max(1_000, options?.windowMs ?? DEFAULT_TOOL_CONTRACT_HEALTH_WINDOW_MS)
    this.maxEntries = Math.max(8, options?.maxEntries ?? DEFAULT_MAX_TRACKED_ROUTES)
  }

  private getOrCreate(route: ToolContractRouteKey, nowMs: number): RouteHealthEntry {
    const key = routeKeyOf(route)
    let entry = this.entries.get(key)
    if (entry !== undefined) return entry
    if (this.entries.size >= this.maxEntries) {
      let oldestKey: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [k, v] of this.entries) {
        if (v.updatedAtMs < oldestAt) {
          oldestAt = v.updatedAtMs
          oldestKey = k
        }
      }
      if (oldestKey !== undefined) this.entries.delete(oldestKey)
    }
    entry = {
      providerId: route.providerId,
      model: route.model,
      degradedTimestamps: [],
      consecutiveDegradedCount: 0,
      updatedAtMs: nowMs,
    }
    this.entries.set(key, entry)
    return entry
  }

  private prune(entry: RouteHealthEntry, nowMs: number): void {
    const cutoff = nowMs - this.windowMs
    if (entry.degradedTimestamps.length > 0) {
      entry.degradedTimestamps = entry.degradedTimestamps.filter(ts => ts >= cutoff)
    }
    if (entry.degradedTimestamps.length === 0) {
      entry.consecutiveDegradedCount = 0
    }
  }

  private toSnapshot(entry: RouteHealthEntry): ToolContractRouteHealthSnapshot {
    const missingToolsCount = entry.degradedTimestamps.length
    return {
      providerId: entry.providerId,
      model: entry.model,
      degraded: missingToolsCount > 0 && entry.consecutiveDegradedCount > 0,
      missingToolsCount,
      consecutiveDegradedCount: entry.consecutiveDegradedCount,
      ...(entry.lastDegradedAt !== undefined ? { lastDegradedAt: entry.lastDegradedAt } : {}),
      ...(entry.lastResponseModel !== undefined
        ? { lastResponseModel: entry.lastResponseModel }
        : {}),
      ...(entry.lastRequestId !== undefined ? { lastRequestId: entry.lastRequestId } : {}),
      ...(entry.lastHealthyAt !== undefined ? { lastHealthyAt: entry.lastHealthyAt } : {}),
    }
  }

  recordDegraded(
    route: ToolContractRouteKey,
    nowMs: number,
    meta?: ToolContractAnomalyMeta,
  ): ToolContractRouteHealthSnapshot {
    const entry = this.getOrCreate(route, nowMs)
    this.prune(entry, nowMs)
    entry.degradedTimestamps.push(nowMs)
    entry.consecutiveDegradedCount += 1
    entry.lastDegradedAt = new Date(nowMs).toISOString()
    entry.updatedAtMs = nowMs
    if (meta?.responseModel !== undefined && meta.responseModel.trim().length > 0) {
      entry.lastResponseModel = meta.responseModel.trim()
    }
    const reqId = pickBestRequestId(meta)
    if (reqId !== undefined && reqId.trim().length > 0) {
      entry.lastRequestId = reqId.trim()
    }
    return this.toSnapshot(entry)
  }

  recordHealthy(
    route: ToolContractRouteKey,
    nowMs: number,
    options?: { hadToolCalls?: boolean },
  ): ToolContractRouteHealthSnapshot {
    const entry = this.getOrCreate(route, nowMs)
    this.prune(entry, nowMs)
    entry.consecutiveDegradedCount = 0
    if (options?.hadToolCalls === true) {
      entry.degradedTimestamps = []
    }
    entry.lastHealthyAt = new Date(nowMs).toISOString()
    entry.updatedAtMs = nowMs
    return this.toSnapshot(entry)
  }

  getSnapshot(route: ToolContractRouteKey, nowMs: number): ToolContractRouteHealthSnapshot {
    const entry = this.entries.get(routeKeyOf(route))
    if (entry === undefined) {
      return {
        providerId: route.providerId,
        model: route.model,
        degraded: false,
        missingToolsCount: 0,
        consecutiveDegradedCount: 0,
      }
    }
    this.prune(entry, nowMs)
    return this.toSnapshot(entry)
  }

  clear(): void {
    this.entries.clear()
  }
}

const defaultToolContractHealthTracker = new ToolContractRouteHealthTracker()

export function getDefaultToolContractHealthTracker(): ToolContractRouteHealthTracker {
  return defaultToolContractHealthTracker
}

export function extractToolContractAnomalyMeta(error: unknown): ToolContractAnomalyMeta | undefined {
  if (!isMissingToolsError(error)) return undefined
  const diag = error.diagnostic
  if (diag === undefined) return undefined
  const requestId = pickBestRequestId({
    ...(diag.clientRequestId !== undefined ? { clientRequestId: diag.clientRequestId } : {}),
    ...(diag.responseId !== undefined ? { responseId: diag.responseId } : {}),
    ...(diag.diagnosticHeaders !== undefined ? { diagnosticHeaders: diag.diagnosticHeaders } : {}),
  })
  return {
    ...(diag.responseModel !== undefined ? { responseModel: diag.responseModel } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(diag.clientRequestId !== undefined ? { clientRequestId: diag.clientRequestId } : {}),
    ...(diag.responseId !== undefined ? { responseId: diag.responseId } : {}),
    ...(diag.diagnosticHeaders !== undefined ? { diagnosticHeaders: diag.diagnosticHeaders } : {}),
    ...(diag.matchedPattern !== undefined ? { matchedPattern: diag.matchedPattern } : {}),
  }
}

function buildRouteDiagnosticParts(
  route: ToolContractRouteKey,
  snapshot: ToolContractRouteHealthSnapshot,
  meta?: ToolContractAnomalyMeta,
): {
  responseModel?: string
  requestId?: string
  summary: string
} {
  const responseModel = meta?.responseModel ?? snapshot.lastResponseModel
  const requestId = pickBestRequestId(meta) ?? snapshot.lastRequestId
  const parts = [`providerId=${route.providerId}`, `model=${route.model}`]
  if (responseModel !== undefined) parts.push(`responseModel=${responseModel}`)
  if (requestId !== undefined) parts.push(`requestId=${requestId}`)
  parts.push(`recentDegradedCount=${snapshot.missingToolsCount}`)
  return {
    ...(responseModel !== undefined ? { responseModel } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    summary: parts.join(', '),
  }
}

/** 轮次重试回调贯通：若本次重试由 `upstream_missing_tools` 触发，更新路由健康统计并在连续异常时告警。 */
export function recordHostTurnRetryHealth(input: {
  tracker: ToolContractRouteHealthTracker
  route: ToolContractRouteKey
  nowMs: number
  error: unknown
  attempt: number
  maxRetries: number
  logger?: Logger
}): void {
  if (!isMissingToolsError(input.error)) return
  const meta = extractToolContractAnomalyMeta(input.error)
  const snapshot = input.tracker.recordDegraded(input.route, input.nowMs, meta)
  if (snapshot.consecutiveDegradedCount >= 2) {
    const diag = buildRouteDiagnosticParts(input.route, snapshot, meta)
    input.logger?.warn('hostAgent route tool-contract degraded', {
      providerId: input.route.providerId,
      model: input.route.model,
      ...(diag.responseModel !== undefined ? { responseModel: diag.responseModel } : {}),
      ...(diag.requestId !== undefined ? { requestId: diag.requestId } : {}),
      recentDegradedCount: snapshot.missingToolsCount,
      consecutiveDegradedCount: snapshot.consecutiveDegradedCount,
      retryAttempt: input.attempt,
      maxRetries: input.maxRetries,
      ...(snapshot.lastDegradedAt !== undefined ? { lastDegradedAt: snapshot.lastDegradedAt } : {}),
    })
  }
}

/**
 * 轮次失败落盘前的错误归因增强：
 * - 当 `upstream_missing_tools` 重试耗尽时记录最终退化并输出明确上游路由异常诊断与排查建议；
 * - 当路由本身处于退化态且本轮失败时附带路由健康上下文，避免误以为 Starhive 本地未挂载控制面工具。
 */
export function formatHostTurnErrorWithRouteHealth(input: {
  tracker: ToolContractRouteHealthTracker
  route: ToolContractRouteKey
  nowMs: number
  error: unknown
  logger?: Logger
}): string {
  const rawMessage = input.error instanceof Error ? input.error.message : String(input.error)
  if (isMissingToolsError(input.error)) {
    const meta = extractToolContractAnomalyMeta(input.error)
    const snapshot = input.tracker.recordDegraded(input.route, input.nowMs, meta)
    const diag = buildRouteDiagnosticParts(input.route, snapshot, meta)
    input.logger?.warn('hostAgent route tool-contract exhausted', {
      providerId: input.route.providerId,
      model: input.route.model,
      ...(diag.responseModel !== undefined ? { responseModel: diag.responseModel } : {}),
      ...(diag.requestId !== undefined ? { requestId: diag.requestId } : {}),
      ...(meta?.clientRequestId !== undefined ? { clientRequestId: meta.clientRequestId } : {}),
      ...(meta?.matchedPattern !== undefined ? { matchedPattern: meta.matchedPattern } : {}),
      recentDegradedCount: snapshot.missingToolsCount,
      consecutiveDegradedCount: snapshot.consecutiveDegradedCount,
      ...(snapshot.lastDegradedAt !== undefined ? { lastDegradedAt: snapshot.lastDegradedAt } : {}),
    })
    return (
      `上游模型路由异常（upstream_missing_tools）：多次破粘性重试后仍未返回控制面工具响应（${diag.summary}）。` +
      `此异常由上游网关通道异常或跨协议转换静默丢弃 tools 声明导致，并非 Starhive 本地未挂载控制面工具；` +
      `建议排查上游网关对应渠道配置或临时切换其他模型。`
    )
  }

  const snapshot = input.tracker.getSnapshot(input.route, input.nowMs)
  if (!snapshot.degraded) return rawMessage
  const diag = buildRouteDiagnosticParts(input.route, snapshot)
  input.logger?.warn('hostAgent turn failed on degraded tool-contract route', {
    providerId: input.route.providerId,
    model: input.route.model,
    ...(diag.responseModel !== undefined ? { responseModel: diag.responseModel } : {}),
    ...(diag.requestId !== undefined ? { requestId: diag.requestId } : {}),
    recentDegradedCount: snapshot.missingToolsCount,
    consecutiveDegradedCount: snapshot.consecutiveDegradedCount,
  })
  return `${rawMessage}（关联上游路由近期工具契约异常：${diag.summary}；建议排查上游网关通道或切换模型）`
}
