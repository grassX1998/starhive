import type {
  CronJob,
  HostAgentClearResponse,
  HostAgentCompressResponse,
  HostAgentCompressionStats,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostAgentToolCallInfo,
  HostAgentTranscriptEntry,
  HostAgentUsage,
  ModelProtocol,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import {
  buildPrunedLlmMessages,
  computeContextBudgets,
  computeNextActiveSpanStartSeq,
  type PruneContextOutput,
} from './contextPruner.js'
import type { HostLlmFetch } from './llmClient.js'
import {
  findUncoveredSeqRanges,
  mergeCompressionSpan,
  summarizeSpanWithLlm,
} from './spanSummarizer.js'
import type { HierarchicalMemoryStore } from '../memory/index.js'
import { buildActorLayer0MemoryProjection, buildMemoryActor } from './memoryBridge.js'
import {
  extractCompactLiveBoardSnapshot,
  extractStaticTopologyFromBoard,
  renderCompactLiveBoardBaseline,
} from './stateDelta.js'
import {
  buildLayer0SystemPrefix,
  type HostAgentBotContext,
} from './stateProjection.js'
import type { CompressionSpan, HostAgentMetaRecord, HostAgentStore } from './store.js'
import {
  DEVICE_HOST_ID,
  DEVICE_HOST_SCOPE,
  HOST_ZERO_CACHE_ALERT_MIN_TURNS,
  computeContiguousCompressedEndSeq,
  resolveAdaptiveSoftBudgetTokens,
  type HostCacheDiagnostics,
} from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { LlmStreamRequest, LlmStreamResponse, LlmToolDefinition } from './types.js'
import { materializeWireTurns, type HostWireTurnRecord } from './wireJournal.js'

export interface FinalizeTurnCompressionInput {
  hostId: string
  scope: HostAgentScope
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  now: () => Date
  listManagedProjects: () => string[]
  listCrons: (scope: HostAgentScope) => CronJob[]
  latestBoard: HostAgentStateBoard
  route: ResolvedHostLlmRoute
  pruned: PruneContextOutput
  exposedToolSchemas: readonly LlmToolDefinition[]
  softBudgetTokens: number
  hardBudgetTokens: number
  priorMemory: string
  priorLastCompressedAt?: string
  loopToolCalls: readonly HostAgentToolCallInfo[]
  aborted: boolean
  signal: AbortSignal
  botContext?: HostAgentBotContext
  proxyEnv?: Readonly<Record<string, string | undefined>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}

/**
 * 单轮收尾压缩闭环：
 * - 若同轮已成功调用 compress_history 或目标区间已被覆盖，跳过重复自动压缩；
 * - 否则仅对未覆盖子区间优先调用 LLM 语义摘要（失败/超时降级到确定性摘要）；
 * - 若发生压缩或记忆更新，基于最新状态与 tools Schema 重算 estimatedTokens。
 */
export async function finalizeTurnCompression(
  input: FinalizeTurnCompressionInput,
): Promise<HostAgentCompressionStats> {
  const {
    hostId,
    scope,
    store,
    memoryStore,
    now,
    listManagedProjects,
    listCrons,
    latestBoard,
    route,
    pruned,
    exposedToolSchemas,
    softBudgetTokens,
    hardBudgetTokens,
    priorMemory,
    priorLastCompressedAt,
    loopToolCalls,
    aborted,
    signal,
    botContext,
    proxyEnv,
    fetchImpl,
    streamImpl,
  } = input

  const manualCompressed = loopToolCalls.some(
    call => call.name === 'compress_history' && !call.isError,
  )
  let lastCompressedAt = manualCompressed ? now().toISOString() : priorLastCompressedAt

  const metaBefore = store.readMeta(hostId)
  const contextStartSeq = metaBefore?.contextStartSeq ?? 0
  const currentActiveSpanStartSeq = metaBefore?.activeSpanStartSeq ?? 0
  const isContextStale = (): boolean =>
    signal.aborted || (store.readMeta(hostId)?.contextStartSeq ?? 0) !== contextStartSeq

  if (
    !manualCompressed &&
    !aborted &&
    pruned.shouldAutoCompress &&
    pruned.suggestedCompressRange !== undefined
  ) {
    const currentSpans = store.readCompressions(hostId).filter(s => s.startSeq > contextStartSeq)
    const { startSeq: rawStartSeq, endSeq } = pruned.suggestedCompressRange
    const startSeq = Math.max(rawStartSeq, contextStartSeq + 1)
    const rangeEntries = endSeq >= startSeq ? store.readTranscriptRange(hostId, startSeq, endSeq) : []
    const uncovered = findUncoveredSeqRanges(rangeEntries, currentSpans, endSeq, startSeq)
    if (uncovered.length > 0) {
      const newlyGenerated: CompressionSpan[] = []
      const compressedAt = now().toISOString()
      for (const range of uncovered) {
        if (isContextStale()) break
        const res = await summarizeSpanWithLlm({
          entries: rangeEntries,
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          route,
          signal,
          ...(proxyEnv !== undefined ? { proxyEnv } : {}),
          ...(fetchImpl !== undefined ? { fetchImpl } : {}),
          ...(streamImpl !== undefined ? { streamImpl } : {}),
        })
        if (isContextStale() || res.fallbackReason === 'aborted') break
        newlyGenerated.push({
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          summary: res.summary,
          createdAt: compressedAt,
          source: res.source,
          ...(res.fallbackReason !== undefined ? { fallbackReason: res.fallbackReason } : {}),
        })
      }
      if (newlyGenerated.length > 0 && !isContextStale()) {
        let merged = store.readCompressions(hostId).filter(s => s.startSeq > contextStartSeq)
        for (const span of newlyGenerated) merged = mergeCompressionSpan(merged, span)
        store.writeCompressions(hostId, merged)
        lastCompressedAt = compressedAt
      }
    }
  }

  if (isContextStale()) return pruned.stats

  const actor = buildMemoryActor({
    ...(botContext !== undefined ? { botContext } : {}),
    listManagedProjects,
  })
  const latestMemoryProjection = buildActorLayer0MemoryProjection(memoryStore, actor)
  const latestCompressions = store.readCompressions(hostId).filter(s => s.startSeq > contextStartSeq)
  const latestDigests = store.readArchiveDigests(hostId)

  // 锯齿式批次归档：活跃摘要超限时原子推进 activeSpanStartSeq 回落至低水位
  const windowDecision = computeNextActiveSpanStartSeq(latestCompressions, currentActiveSpanStartSeq)
  const effectiveActiveSpanStartSeq = windowDecision.nextActiveSpanStartSeq
  if (windowDecision.advanced && !isContextStale()) {
    store.updateMeta(scope, now().toISOString(), cur => ({
      ...cur,
      activeSpanStartSeq: effectiveActiveSpanStartSeq,
    }))
  }
  if ((latestCompressions.length > 0 || windowDecision.advanced) && !isContextStale()) {
    store.pruneWireJournalForCompressions(hostId, latestCompressions, effectiveActiveSpanStartSeq)
  }

  // 每轮结束无论是否触发压缩，均基于最新 transcript 与活跃 Wire Journal 重算 estimatedTokens（避免落后一轮）
  const latestSkipSeq = computeContiguousCompressedEndSeq(latestCompressions, contextStartSeq)
  const latestTranscript = store.readTranscriptSinceSeq(hostId, latestSkipSeq)
  const latestWireTurns = (
    await materializeWireTurns(
      store
        .readWireJournal(hostId)
        .filter(t => t.endSeq > latestSkipSeq && t.endSeq > contextStartSeq),
      route.protocol,
    )
  ).turns
  const latestSystemPrefix = buildLayer0SystemPrefix({
    scope,
    memoryProjection: latestMemoryProjection,
    staticTopology: extractStaticTopologyFromBoard(latestBoard),
    ...(botContext !== undefined ? { botContext } : {}),
  })
  const latestBoardText =
    latestWireTurns.length === 0
      ? renderCompactLiveBoardBaseline(extractCompactLiveBoardSnapshot(latestBoard))
      : ''
  const recomputed = buildPrunedLlmMessages({
    systemPrefix: latestSystemPrefix,
    transcript: latestTranscript,
    compressions: latestCompressions,
    ...(latestWireTurns.length > 0 ? { wireTurns: latestWireTurns } : {}),
    ...(effectiveActiveSpanStartSeq > 0 ? { activeSpanStartSeq: effectiveActiveSpanStartSeq } : {}),
    liveTailMessage: latestBoardText,
    tools: exposedToolSchemas,
    skipEphemeralPrune: true,
    softBudgetTokens,
    hardBudgetTokens,
    archiveDigestCount: latestDigests.length,
    memoryBytes: Buffer.byteLength(latestMemoryProjection, 'utf8'),
    ...(lastCompressedAt !== undefined ? { lastCompressedAt } : {}),
  })
  return recomputed.stats
}

export interface CompressDeviceHostDeps {
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  taskBridge: HostTaskBridge
  buildStateBoard?: (scope: HostAgentScope, projectFilter?: string) => Promise<HostAgentStateBoard>
  ensureMeta: () => HostAgentMetaRecord
  listManagedProjects: () => string[]
  listCrons: () => CronJob[]
  resolveLlmRoute: (
    sel?: HostAgentMetaRecord['modelSelection'],
  ) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  listToolSchemas?: () => readonly LlmToolDefinition[]
  botContext?: HostAgentBotContext
  now: () => Date
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  buildSummary: (
    meta: HostAgentMetaRecord,
    existingBoard?: HostAgentStateBoard,
    projectFilter?: string,
  ) => Promise<HostAgentSummary>
  getProxyEnv?: () => Promise<Record<string, string>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}

/**
 * 按完整轮次（wireTurn 或 user/system_event -> assistant 边界）选取手动压缩截止 seq：
 * - 先合并重叠 wireTurn，绝不在并发重叠或单轮对话中间拦腰截断；
 * - 未覆盖轮次 >= 3 时保留最近 2 轮，恰好 2 轮时保留最近 1 轮，<= 1 轮时返回 undefined。
 */
export function selectManualCompressTargetEndSeq(
  entries: readonly HostAgentTranscriptEntry[],
  existingSpans: readonly CompressionSpan[],
  wireTurns?: readonly HostWireTurnRecord[],
): number | undefined {
  if (entries.length === 0) return undefined
  const sortedSpans = [...existingSpans].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
  const isCovered = (seq: number): boolean =>
    sortedSpans.some(s => seq >= s.startSeq && seq <= s.endSeq)

  const mergedWire: Array<{ startSeq: number; endSeq: number }> = []
  for (const wt of [...(wireTurns ?? [])].sort((a, b) => a.turnSeq - b.turnSeq || a.endSeq - b.endSeq)) {
    const prev = mergedWire[mergedWire.length - 1]
    if (prev !== undefined && wt.turnSeq <= prev.endSeq) {
      prev.endSeq = Math.max(prev.endSeq, wt.endSeq)
    } else {
      mergedWire.push({ startSeq: wt.turnSeq, endSeq: wt.endSeq })
    }
  }

  const turns: Array<{ startSeq: number; endSeq: number; hasUncovered: boolean }> = []
  let wireIdx = 0
  let i = 0
  while (i < entries.length) {
    const entry = entries[i]!
    while (wireIdx < mergedWire.length && mergedWire[wireIdx]!.endSeq < entry.seq) wireIdx += 1
    const wt = mergedWire[wireIdx]
    if (wt !== undefined && entry.seq >= wt.startSeq && entry.seq <= wt.endSeq) {
      let hasUncovered = false
      let maxSeq = entry.seq
      while (i < entries.length && entries[i]!.seq <= wt.endSeq) {
        if (!isCovered(entries[i]!.seq)) hasUncovered = true
        maxSeq = entries[i]!.seq
        i += 1
      }
      turns.push({ startSeq: entry.seq, endSeq: maxSeq, hasUncovered })
      continue
    }
    const startSeq = entry.seq
    let endSeq = entry.seq
    let hasUncovered = !isCovered(entry.seq)
    i += 1
    if (entry.kind === 'user' || entry.kind === 'system_event') {
      while (i < entries.length) {
        const next = entries[i]!
        if (next.kind === 'user' || next.kind === 'system_event') break
        const nextWt = mergedWire[wireIdx]
        if (nextWt !== undefined && next.seq >= nextWt.startSeq && next.seq <= nextWt.endSeq) break
        if (!isCovered(next.seq)) hasUncovered = true
        endSeq = next.seq
        i += 1
      }
    }
    turns.push({ startSeq, endSeq, hasUncovered })
  }

  const uncoveredTurns = turns.filter(t => t.hasUncovered)
  if (uncoveredTurns.length < 2) return undefined
  const keepTailTurns = uncoveredTurns.length >= 3 ? 2 : 1
  return uncoveredTurns[uncoveredTurns.length - keepTailTurns - 1]?.endSeq
}

/**
 * 手动立即压缩（compressNow）：
 * - 按完整轮次边界仅压缩尚未被 compressions.json 覆盖的区间（含历史空洞），绝不劈裂单轮或覆盖已有高质量分段；
 * - 优先使用 LLM 语义摘要，失败/超时/无路由时自动降级到改进版确定性摘要；
 * - 按动态模型水位与 tools Schema 重算 estimatedTokens，并透出本次实际新增压缩段数 compressedCount。
 */
export async function compressDeviceHostContextImpl(
  deps: CompressDeviceHostDeps,
): Promise<HostAgentCompressResponse> {
  const meta = deps.ensureMeta()
  const contextStartSeq = meta.contextStartSeq ?? 0
  const existingSpans = deps.store.readCompressions(DEVICE_HOST_ID).filter(s => s.startSeq > contextStartSeq)
  const skipCompressedSeq = computeContiguousCompressedEndSeq(existingSpans, contextStartSeq)
  const entries = deps.store.readTranscriptSinceSeq(DEVICE_HOST_ID, skipCompressedSeq)
  const activeWireRecords = deps.store
    .readWireJournal(DEVICE_HOST_ID)
    .filter(t => t.endSeq > skipCompressedSeq && t.endSeq > contextStartSeq)
  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  const route = routeRes.ok ? routeRes.route : undefined
  const nowIso = deps.now().toISOString()

  let lastCompressedAt = meta.compression.lastCompressedAt
  let newlyCompressedCount = 0
  const targetEndSeq = selectManualCompressTargetEndSeq(entries, existingSpans, activeWireRecords)
  if (targetEndSeq !== undefined) {
    const uncovered = findUncoveredSeqRanges(
      entries,
      existingSpans,
      targetEndSeq,
      Math.max(1, contextStartSeq + 1),
    )
    if (uncovered.length > 0) {
      const shellProxy =
        deps.getProxyEnv !== undefined
          ? await deps.getProxyEnv().catch(() => ({} as Record<string, string>))
          : undefined
      const proxyEnv =
        shellProxy !== undefined && Object.keys(shellProxy).length > 0
          ? { ...shellProxy, ...process.env }
          : undefined
      let merged = existingSpans
      for (const range of uncovered) {
        const res = await summarizeSpanWithLlm({
          entries,
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          ...(route !== undefined ? { route } : {}),
          ...(proxyEnv !== undefined ? { proxyEnv } : {}),
          ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.streamImpl !== undefined ? { streamImpl: deps.streamImpl } : {}),
        })
        merged = mergeCompressionSpan(merged, {
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          summary: res.summary,
          createdAt: nowIso,
          source: res.source,
          ...(res.fallbackReason !== undefined ? { fallbackReason: res.fallbackReason } : {}),
        })
        newlyCompressedCount += 1
      }
      deps.store.writeCompressions(DEVICE_HOST_ID, merged)
      lastCompressedAt = nowIso
    }
  }

  const board = await (deps.buildStateBoard
    ? deps.buildStateBoard(DEVICE_HOST_SCOPE)
    : deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE))
  const actor = buildMemoryActor({
    ...(deps.botContext !== undefined ? { botContext: deps.botContext } : {}),
    listManagedProjects: deps.listManagedProjects,
  })
  const memoryProjection = buildActorLayer0MemoryProjection(deps.memoryStore, actor)
  const digests = deps.store.readArchiveDigests(DEVICE_HOST_ID)
  const toolSchemas = deps.listToolSchemas?.()
  const baseBudgets = computeContextBudgets(route?.contextWindow)
  const hardBudgetTokens = baseBudgets.hardBudgetTokens
  const softBudgetTokens = resolveAdaptiveSoftBudgetTokens(
    baseBudgets.softBudgetTokens,
    hardBudgetTokens,
    deps.store.readCacheDiagnostics(DEVICE_HOST_ID),
  )
  const latestSpans = deps.store
    .readCompressions(DEVICE_HOST_ID)
    .filter(s => s.startSeq > contextStartSeq)
  const windowDecision = computeNextActiveSpanStartSeq(latestSpans, meta.activeSpanStartSeq ?? 0)
  const effectiveActiveSpanStartSeq = windowDecision.nextActiveSpanStartSeq
  deps.store.pruneWireJournalForCompressions(
    DEVICE_HOST_ID,
    latestSpans,
    effectiveActiveSpanStartSeq,
  )
  const latestSkipSeq = computeContiguousCompressedEndSeq(latestSpans, contextStartSeq)
  const remainingWireTurns = (
    await materializeWireTurns(
      deps.store
        .readWireJournal(DEVICE_HOST_ID)
        .filter(t => t.endSeq > latestSkipSeq && t.endSeq > contextStartSeq),
      route?.protocol,
    )
  ).turns
  const pruned = buildPrunedLlmMessages({
    systemPrefix: buildLayer0SystemPrefix({
      scope: DEVICE_HOST_SCOPE,
      memoryProjection,
      staticTopology: extractStaticTopologyFromBoard(board),
      ...(deps.botContext !== undefined ? { botContext: deps.botContext } : {}),
    }),
    transcript: entries,
    compressions: latestSpans,
    ...(remainingWireTurns.length > 0 ? { wireTurns: remainingWireTurns } : {}),
    ...(effectiveActiveSpanStartSeq > 0 ? { activeSpanStartSeq: effectiveActiveSpanStartSeq } : {}),
    liveTailMessage:
      remainingWireTurns.length === 0
        ? renderCompactLiveBoardBaseline(extractCompactLiveBoardSnapshot(board))
        : '',
    ...(toolSchemas !== undefined ? { tools: toolSchemas } : {}),
    skipEphemeralPrune: true,
    softBudgetTokens,
    hardBudgetTokens,
    archiveDigestCount: digests.length,
    memoryBytes: Buffer.byteLength(memoryProjection, 'utf8'),
    ...(lastCompressedAt !== undefined ? { lastCompressedAt } : {}),
  })
  const updated = deps.store.updateMeta(DEVICE_HOST_SCOPE, deps.now().toISOString(), cur => ({
    ...cur,
    ...(windowDecision.advanced ? { activeSpanStartSeq: effectiveActiveSpanStartSeq } : {}),
    compression: pruned.stats,
  }))
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
    type: 'summary_updated',
    summary: await deps.buildSummary(updated, board),
  })
  const compressedCount =
    newlyCompressedCount + (windowDecision.advanced ? windowDecision.archivedCount : 0)
  return { hostId: DEVICE_HOST_ID, compression: updated.compression, compressedCount }
}

/**
 * 清空会话上下文（1A 软截断 Session Epoch）：
 * - 将 `meta.contextStartSeq` 原子设为当前 `meta.lastSeq`，保留完整 `transcript.jsonl` 供 Dreaming 与 `search_history` 使用；
 * - 清空 `compressions.json` 旧压缩段并重置 `cache-diagnostics.json` 连续 0 命中计数；
 * - 重置 `compression` 对话统计（保留 `memoryBytes`、`archiveDigestCount` 与动态预算水位），并广播 `context_cleared` 与 `summary_updated`。
 */
export async function clearDeviceHostContextImpl(
  deps: Pick<
    CompressDeviceHostDeps,
    | 'store'
    | 'memoryStore'
    | 'taskBridge'
    | 'buildStateBoard'
    | 'ensureMeta'
    | 'listManagedProjects'
    | 'resolveLlmRoute'
    | 'botContext'
    | 'now'
    | 'emit'
    | 'buildSummary'
  >,
): Promise<HostAgentClearResponse> {
  const nowIso = deps.now().toISOString()
  const current = deps.ensureMeta()
  const contextStartSeq = current.lastSeq

  deps.store.writeCompressions(DEVICE_HOST_ID, [])
  deps.store.clearWireJournal(DEVICE_HOST_ID)
  deps.store.resetCacheDiagnosticsZeroStreak(DEVICE_HOST_ID, nowIso)

  const routeRes = deps.resolveLlmRoute(current.modelSelection)
  const budgets = computeContextBudgets(routeRes.ok ? routeRes.route.contextWindow : undefined)
  const actor = buildMemoryActor({
    ...(deps.botContext !== undefined ? { botContext: deps.botContext } : {}),
    listManagedProjects: deps.listManagedProjects,
  })
  const memoryProjection = buildActorLayer0MemoryProjection(deps.memoryStore, actor)
  const digests = deps.store.readArchiveDigests(DEVICE_HOST_ID)
  const resetCompression: HostAgentCompressionStats = {
    estimatedTokens: 0,
    softBudgetTokens: budgets.softBudgetTokens,
    hardBudgetTokens: budgets.hardBudgetTokens,
    compressedSpans: 0,
    prunedToolResults: 0,
    archiveDigestCount: digests.length,
    memoryBytes: Buffer.byteLength(memoryProjection, 'utf8'),
  }

  const updated = deps.store.updateMeta(DEVICE_HOST_SCOPE, nowIso, cur => ({
    ...cur,
    contextStartSeq,
    activeSpanStartSeq: 0,
    compression: resetCompression,
  }))
  const board = await (deps.buildStateBoard
    ? deps.buildStateBoard(DEVICE_HOST_SCOPE)
    : deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE))
  const summary = await deps.buildSummary(updated, board)
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
    type: 'context_cleared',
    contextStartSeq,
    summary,
  })
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'summary_updated', summary })
  return { hostId: DEVICE_HOST_ID, contextStartSeq, summary }
}

/**
 * 记录本轮 Prompt Cache 命中统计；当连续 0 命中达到告警阈值时，
 * 在首次触发及每满阈值倍数的轮次写入 0-Token `system_event`（`host.zero_cache_alert`），供状态栏展示。
 */
export function recordHostCacheUsageAndAlert(input: {
  hostId: string
  scope: HostAgentScope
  meta: HostAgentMetaRecord
  store: HostAgentStore
  usage: HostAgentUsage
  routeProtocol: ModelProtocol
  at: string
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
}): { diagnostics: HostCacheDiagnostics; alerted: boolean } {
  const prevAlerts = input.store.readCacheDiagnostics(input.hostId)?.zeroCacheAlertCount ?? 0
  const diagnostics = input.store.recordCacheUsage(input.hostId, {
    ...input.usage,
    routeProtocol: input.routeProtocol,
    at: input.at,
  })
  const alerted = diagnostics.zeroCacheAlertCount > prevAlerts
  if (alerted) {
    if (
      diagnostics.zeroCacheAlertCount === 1 ||
      diagnostics.consecutiveZeroCacheTurns % HOST_ZERO_CACHE_ALERT_MIN_TURNS === 0
    ) {
      const entry = input.store.appendTranscriptEntry(input.meta, {
        at: input.at,
        kind: 'system_event',
        source: 'host.zero_cache_alert',
        summary: `Prompt Cache 连续 ${diagnostics.consecutiveZeroCacheTurns} 轮 0 命中（累计输入 ${diagnostics.consecutiveZeroCacheInputTokens} tokens，协议 ${input.routeProtocol}），请排查上游 LLM 路由/代理是否透传 Prompt Cache 断点`,
      })
      input.emit(input.hostId, input.scope, { type: 'entry_appended', entry })
    }
  }
  return { diagnostics, alerted }
}

export interface PostTurnCompressionTask {
  input: Omit<FinalizeTurnCompressionInput, 'signal'>
  expectedContextStartSeq: number
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  buildSummary: (meta: HostAgentMetaRecord, board?: HostAgentStateBoard) => Promise<HostAgentSummary>
  logger?: Logger
}

/** 判定本轮是否会触发耗时的 LLM 自动压缩（须移出 turnLocks 临界区异步执行）。 */
export function needsAsyncTurnAutoCompression(
  params: Pick<FinalizeTurnCompressionInput, 'pruned' | 'loopToolCalls' | 'aborted'>,
): boolean {
  if (params.aborted || !params.pruned.shouldAutoCompress || params.pruned.suggestedCompressRange === undefined) {
    return false
  }
  return !params.loopToolCalls.some(call => call.name === 'compress_history' && !call.isError)
}

/** 锁外可取消的轮后异步压缩控制器：新轮次/清空/手动压缩/停机到来时立即中止在途摘要，避免阻塞用户追问。 */
export class HostPostTurnCompressionController {
  private activeAbort: AbortController | null = null
  private activePromise: Promise<void> | null = null

  constructor(private readonly hooks: { isCancelled: () => boolean; onSettled?: () => void }) {}

  isRunning(): boolean { return this.activePromise !== null }
  waitForIdle(): Promise<void> { return this.activePromise ?? Promise.resolve() }
  cancel(): void {
    if (this.activeAbort !== null) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
  }

  schedule(task: PostTurnCompressionTask): void {
    this.cancel()
    if (this.hooks.isCancelled()) return
    const ctrl = new AbortController()
    this.activeAbort = ctrl
    const run = this.execute(task, ctrl.signal).finally(() => {
      if (this.activeAbort === ctrl) this.activeAbort = null
      if (this.activePromise === run) this.activePromise = null
      this.hooks.onSettled?.()
    })
    this.activePromise = run
  }

  private async execute(task: PostTurnCompressionTask, signal: AbortSignal): Promise<void> {
    const { input, expectedContextStartSeq, emit, buildSummary, logger } = task
    const isStale = (): boolean =>
      signal.aborted ||
      this.hooks.isCancelled() ||
      (input.store.readMeta(input.hostId)?.contextStartSeq ?? 0) !== expectedContextStartSeq
    if (isStale()) return
    let updatedMeta = input.store.readMeta(input.hostId)
    try {
      const finalStats = await finalizeTurnCompression({ ...input, signal })
      if (isStale()) return
      updatedMeta = input.store.updateMeta(input.scope, input.now().toISOString(), cur => ({
        ...cur,
        compression: finalStats,
      }))
    } catch (error) {
      if (isStale()) return
      logger?.warn?.(
        `hostAgent post-turn compression failed (${input.hostId}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (isStale() || updatedMeta === null) return
    emit(input.hostId, input.scope, {
      type: 'summary_updated',
      summary: await buildSummary(updatedMeta, input.latestBoard),
    })
  }
}
