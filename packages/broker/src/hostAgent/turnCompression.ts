import type {
  CronJob,
  HostAgentCompressResponse,
  HostAgentCompressionStats,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostAgentToolCallInfo,
  HostAgentUsage,
  HostProposal,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import {
  buildPrunedLlmMessages,
  computeContextBudgets,
  type PruneContextOutput,
} from './contextPruner.js'
import type { HostLlmFetch } from './llmClient.js'
import type { ProposalStore } from './proposalStore.js'
import {
  findUncoveredSeqRanges,
  mergeCompressionSpan,
  summarizeSpanWithLlm,
} from './spanSummarizer.js'
import type { HierarchicalMemoryStore } from '../memory/index.js'
import { buildActorLayer0MemoryProjection, buildMemoryActor } from './memoryBridge.js'
import {
  buildLayer0SystemPrefix,
  renderLayer2LiveStateBoard,
  type HostAgentBotContext,
} from './stateProjection.js'
import type { HostAgentMetaRecord, HostAgentStore } from './store.js'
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

export interface FinalizeTurnCompressionInput {
  hostId: string
  scope: HostAgentScope
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  proposals: ProposalStore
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
    proposals,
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
  let didCompress = manualCompressed

  if (
    !manualCompressed &&
    !aborted &&
    pruned.shouldAutoCompress &&
    pruned.suggestedCompressRange !== undefined
  ) {
    const currentSpans = store.readCompressions(hostId)
    const { startSeq, endSeq } = pruned.suggestedCompressRange
    const rangeEntries = store.readTranscriptRange(hostId, startSeq, endSeq)
    const uncovered = findUncoveredSeqRanges(rangeEntries, currentSpans, endSeq, startSeq)
    if (uncovered.length > 0) {
      let merged = currentSpans
      const compressedAt = now().toISOString()
      for (const range of uncovered) {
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
        merged = mergeCompressionSpan(merged, {
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          summary: res.summary,
          createdAt: compressedAt,
          source: res.source,
          ...(res.fallbackReason !== undefined ? { fallbackReason: res.fallbackReason } : {}),
        })
      }
      store.writeCompressions(hostId, merged)
      lastCompressedAt = compressedAt
      didCompress = true
    }
  }

  const actor = buildMemoryActor({
    ...(botContext !== undefined ? { botContext } : {}),
    listManagedProjects,
  })
  const latestMemoryProjection = buildActorLayer0MemoryProjection(memoryStore, actor)
  const latestCompressions = store.readCompressions(hostId)
  const latestDigests = store.readArchiveDigests(hostId)
  const memoryChanged = latestMemoryProjection !== priorMemory

  if (didCompress || memoryChanged) {
    const latestTranscript = store.readTranscriptSinceSeq(
      hostId,
      computeContiguousCompressedEndSeq(latestCompressions),
    )
    const latestSystemPrefix = buildLayer0SystemPrefix({
      scope,
      memoryProjection: latestMemoryProjection,
      ...(botContext !== undefined ? { botContext } : {}),
    })
    const latestBoardText = renderLayer2LiveStateBoard({
      board: latestBoard,
      pendingProposals: proposals.list(DEVICE_HOST_ID, 'pending') as HostProposal[],
      crons: listCrons(scope),
      ...(latestDigests.length > 0 ? { archiveDigests: latestDigests } : {}),
    })
    const recomputed = buildPrunedLlmMessages({
      systemPrefix: latestSystemPrefix,
      transcript: latestTranscript,
      compressions: latestCompressions,
      liveTailMessage: latestBoardText,
      tools: exposedToolSchemas,
      softBudgetTokens,
      hardBudgetTokens,
      archiveDigestCount: latestDigests.length,
      memoryBytes: Buffer.byteLength(latestMemoryProjection, 'utf8'),
      ...(lastCompressedAt !== undefined ? { lastCompressedAt } : {}),
    })
    return recomputed.stats
  }

  return {
    ...pruned.stats,
    memoryBytes: Buffer.byteLength(latestMemoryProjection, 'utf8'),
    compressedSpans: latestCompressions.length,
    archiveDigestCount: latestDigests.length,
    ...(lastCompressedAt !== undefined ? { lastCompressedAt } : {}),
  }
}

export interface CompressDeviceHostDeps {
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  proposals: ProposalStore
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
 * 手动立即压缩（compressNow）：
 * - 仅压缩尚未被 compressions.json 覆盖的区间，绝不从 entries[0].seq 重头覆盖已有高质量分段；
 * - 优先使用 LLM 语义摘要，失败/超时/无路由时自动降级到改进版确定性摘要；
 * - 按动态模型水位与 tools Schema 重算 estimatedTokens。
 */
export async function compressDeviceHostContextImpl(
  deps: CompressDeviceHostDeps,
): Promise<HostAgentCompressResponse> {
  const meta = deps.ensureMeta()
  const existingSpans = deps.store.readCompressions(DEVICE_HOST_ID)
  const skipCompressedSeq = computeContiguousCompressedEndSeq(existingSpans)
  const entries = deps.store.readTranscriptSinceSeq(DEVICE_HOST_ID, skipCompressedSeq)
  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  const route = routeRes.ok ? routeRes.route : undefined
  const nowIso = deps.now().toISOString()

  let lastCompressedAt = meta.compression.lastCompressedAt
  if (entries.length > 4) {
    const endIdx = Math.max(0, entries.length - 5)
    const targetEndSeq = entries[endIdx]!.seq
    const lastCompressedEndSeq = existingSpans.reduce((max, s) => Math.max(max, s.endSeq), 0)
    const uncovered = findUncoveredSeqRanges(
      entries,
      existingSpans,
      targetEndSeq,
      lastCompressedEndSeq + 1,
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
  const pruned = buildPrunedLlmMessages({
    systemPrefix: buildLayer0SystemPrefix({
      scope: DEVICE_HOST_SCOPE,
      memoryProjection,
      ...(deps.botContext !== undefined ? { botContext: deps.botContext } : {}),
    }),
    transcript: entries,
    compressions: deps.store.readCompressions(DEVICE_HOST_ID),
    liveTailMessage: renderLayer2LiveStateBoard({
      board,
      pendingProposals: deps.proposals.list(DEVICE_HOST_ID, 'pending'),
      crons: deps.listCrons(),
      ...(digests.length > 0 ? { archiveDigests: digests } : {}),
    }),
    ...(toolSchemas !== undefined ? { tools: toolSchemas } : {}),
    softBudgetTokens,
    hardBudgetTokens,
    archiveDigestCount: digests.length,
    memoryBytes: Buffer.byteLength(memoryProjection, 'utf8'),
    ...(lastCompressedAt !== undefined ? { lastCompressedAt } : {}),
  })
  const updated = deps.store.updateMeta(DEVICE_HOST_SCOPE, deps.now().toISOString(), cur => ({
    ...cur,
    compression: pruned.stats,
  }))
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
    type: 'summary_updated',
    summary: await deps.buildSummary(updated, board),
  })
  return { hostId: DEVICE_HOST_ID, compression: updated.compression }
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
  routeProtocol: 'anthropic-messages' | 'openai-chat'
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
