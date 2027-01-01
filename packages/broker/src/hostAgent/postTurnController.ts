import type {
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostAgentToolCallInfo,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import type { HierarchicalMemoryStore } from '../memory/index.js'
import { computeNextActiveSpanStartSeq } from './contextBudget.js'
import { buildPrunedLlmMessages, type PruneContextOutput } from './contextPruner.js'
import type { HostLlmFetch } from './llmClient.js'
import { buildActorLayer0MemoryProjection, buildMemoryActor } from './memoryBridge.js'
import {
  applyTtlGateToPruned,
  buildShadowPreSummaryTask,
  findReusableShadowSummary,
  pruneStaleShadowSummaries,
  type ShadowPreSummaryTask,
} from './shadowSummary.js'
import { findUncoveredSeqRanges, mergeCompressionSpan } from './spanSummarizer.js'
import {
  composeImmutableTurnPayload,
  extractCompactLiveBoardSnapshot,
  extractStaticTopologyFromBoard,
  renderCompactLiveBoardBaseline,
  type CompactLiveBoardSnapshot,
} from './stateDelta.js'
import { buildLayer0SystemPrefix, type HostAgentBotContext } from './stateProjection.js'
import type { HostAgentMetaRecord, HostAgentStore } from './store.js'
import {
  computeContiguousCompressedEndSeq,
  resolveAdaptiveSoftBudgetTokens,
  type CompressionSpan,
  type HostCacheDiagnostics,
} from './storeHelpers.js'
import {
  finalizeTurnCompression,
  needsAsyncTurnAutoCompression,
  type FinalizeTurnCompressionInput,
} from './turnCompression.js'
import type {
  LlmDocumentBlock,
  LlmImageBlock,
  LlmStreamRequest,
  LlmStreamResponse,
  LlmToolDefinition,
  WireAttachmentRef,
} from './types.js'
import {
  MAX_ACTIVE_WIRE_IMAGES,
  materializeWireTurns,
  resolveLatestBaselineSnapshot,
  resolveNextWireEpoch,
  type MaterializedWireTurn,
} from './wireJournal.js'

export type PostTurnCompressionPriority = 'normal' | 'hard_budget'

/** 硬水位异步压缩在新轮次到来时的默认有界等待时长（毫秒）。 */
export const DEFAULT_HARD_BUDGET_WAIT_MS = 5_000

export interface PostTurnCompressionTask {
  input: Omit<FinalizeTurnCompressionInput, 'signal'>
  expectedContextStartSeq: number
  priority?: PostTurnCompressionPriority
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  buildSummary: (meta: HostAgentMetaRecord, board?: HostAgentStateBoard) => Promise<HostAgentSummary>
  logger?: Logger
}

/**
 * 锁外可取消的轮后异步压缩控制器（永不获取 `turnLocks`，零死锁风险）：
 * - `normal` 优先级：新轮次到达时立即中止，绝不阻塞用户追问；
 * - `hard_budget` 优先级：新轮次到达时不误杀，并允许新轮次通过 `waitForPriorityOrCancel(5_000)`
 *   有界等待其完成落盘；若超时或收到 abort/clear/compress/stop/drain 立即同步置位 signal.aborted 防延迟写盘。
 */
export class HostPostTurnCompressionController {
  private activeAbort: AbortController | null = null
  private activePromise: Promise<void> | null = null
  private activePriority: PostTurnCompressionPriority | null = null

  constructor(
    private readonly hooks: {
      isCancelled: (priority: PostTurnCompressionPriority) => boolean
      onSettled?: () => void
    },
  ) {}

  isRunning(): boolean {
    return this.activePromise !== null
  }

  getActivePriority(): PostTurnCompressionPriority | null {
    return this.activePriority
  }

  waitForIdle(): Promise<void> {
    return this.activePromise ?? Promise.resolve()
  }

  cancel(): void {
    if (this.activeAbort !== null) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    this.activePriority = null
  }

  /** 仅中止普通优先级异步压缩，保留 `hard_budget` 在途任务供新轮次有界等待。 */
  cancelIfNormal(): void {
    if (this.activePriority !== 'hard_budget') {
      this.cancel()
    }
  }

  /**
   * 新轮次进入 `turnLocks` 后执行 `executeHostTurn` 前调用：
   * - 若存在 `hard_budget` 在途压缩，有界等待至多 `maxWaitMs`（默认 5s）；
   * - 等待期间若 `abortTurn`/`clearContext`/`stop` 触发 `cancel()` 或 `signal` 中止则 0ms 立即唤醒；
   * - 超时则同步 `cancel()` 置位 `signal.aborted`，彻底杜绝超时后并发覆写。
   */
  waitForPriorityOrCancel(
    maxWaitMs = DEFAULT_HARD_BUDGET_WAIT_MS,
    signal?: AbortSignal,
  ): Promise<void> {
    const pending = this.activePromise
    if (pending === null) return Promise.resolve()
    if (this.activePriority !== 'hard_budget') {
      this.cancel()
      return Promise.resolve()
    }
    if (signal?.aborted === true) {
      return Promise.resolve()
    }
    const safeWaitMs = Math.max(0, Math.floor(maxWaitMs))
    if (safeWaitMs === 0) {
      this.cancel()
      return Promise.resolve()
    }
    const activeCtrl = this.activeAbort
    return new Promise<void>(resolve => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onExternalAbort)
        activeCtrl?.signal.removeEventListener('abort', onActiveAbort)
        resolve()
      }
      const onExternalAbort = (): void => done()
      const onActiveAbort = (): void => done()
      const timer = setTimeout(() => {
        this.cancel()
        done()
      }, safeWaitMs)
      if (typeof timer.unref === 'function') timer.unref()
      signal?.addEventListener('abort', onExternalAbort, { once: true })
      activeCtrl?.signal.addEventListener('abort', onActiveAbort, { once: true })
      void pending.then(done, done)
    })
  }

  schedule(task: PostTurnCompressionTask): void {
    const priority: PostTurnCompressionPriority = task.priority ?? 'normal'
    this.cancel()
    if (this.hooks.isCancelled(priority)) return
    const ctrl = new AbortController()
    this.activeAbort = ctrl
    this.activePriority = priority
    const run = this.execute(task, priority, ctrl.signal).finally(() => {
      if (this.activeAbort === ctrl) this.activeAbort = null
      if (this.activePromise === run) {
        this.activePromise = null
        this.activePriority = null
      }
      this.hooks.onSettled?.()
    })
    this.activePromise = run
  }

  private async execute(
    task: PostTurnCompressionTask,
    priority: PostTurnCompressionPriority,
    signal: AbortSignal,
  ): Promise<void> {
    const { input, expectedContextStartSeq, emit, buildSummary, logger } = task
    const isStale = (): boolean =>
      signal.aborted ||
      this.hooks.isCancelled(priority) ||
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

export interface PreTurnShadowSwitchInput {
  hostId: string
  scope: HostAgentScope
  store: HostAgentStore
  contextStartSeq: number
  activeSpanStartSeq: number
  suggestedCompressRange: { startSeq: number; endSeq: number }
  nowIso: string
  nowMs: number
  systemPrefix: string
  transcript: readonly HostAgentTranscriptEntry[]
  materializedWireTurns: readonly MaterializedWireTurn[]
  excludeSeqs: ReadonlySet<number>
  effectivePayload: string
  compactSnapshot: CompactLiveBoardSnapshot
  liveTailImages?: readonly LlmImageBlock[]
  liveTailDocuments?: readonly LlmDocumentBlock[]
  liveTailAttachmentRefs?: readonly WireAttachmentRef[]
  tools: readonly LlmToolDefinition[]
  tokenCalibrationFactor: number
  softBudgetTokens: number
  hardBudgetTokens: number
  archiveDigestCount: number
  memoryBytes: number
  logger?: Logger
}

export type PreTurnShadowSwitchResult =
  | { applied: false }
  | {
      applied: true
      pruned: PruneContextOutput
      isBaseline: boolean
      wireEpoch: number
      lastCompressedAt: string
      shadowHits: number
      alignedHits: number
    }

/**
 * 边界 1A 轮前 0ms Shadow 原子切换：
 * - 仅在冷轮/高水位已放行自动压缩且存在就绪 Shadow（支持精确或 >=50% 前缀对齐）时触发；
 * - 严禁调用 LLM，0ms 原子提交 compressions.json 并内存级重算 baseline/wireEpoch/pruned，
 *   让 Step-1 直接以压缩后紧凑前缀预热 Prompt Cache。
 */
export function tryApplyPreTurnShadowCompression(
  input: PreTurnShadowSwitchInput,
): PreTurnShadowSwitchResult {
  const { hostId, scope, store, contextStartSeq, suggestedCompressRange, nowIso, nowMs } = input
  const startSeq = Math.max(suggestedCompressRange.startSeq, contextStartSeq + 1)
  const endSeq = suggestedCompressRange.endSeq
  if (endSeq < startSeq) return { applied: false }

  const currentSpans = store.readCompressions(hostId).filter(s => s.startSeq > contextStartSeq)
  const rangeEntries = store.readTranscriptRange(hostId, startSeq, endSeq)
  const uncovered = findUncoveredSeqRanges(rangeEntries, currentSpans, endSeq, startSeq)
  if (uncovered.length === 0) return { applied: false }

  const existingShadows = store.readShadowSummaries(hostId)
  const appliedSpans: CompressionSpan[] = []
  let shadowHits = 0
  let alignedHits = 0
  for (const range of uncovered) {
    const matched = findReusableShadowSummary(existingShadows, {
      startSeq: range.startSeq,
      endSeq: range.endSeq,
      contextStartSeq,
      entries: rangeEntries,
      nowMs,
      allowPrefixAlign: true,
    })
    if (matched === undefined) continue
    shadowHits += 1
    if (matched.matchKind === 'aligned') alignedHits += 1
    appliedSpans.push({
      startSeq: matched.entry.startSeq,
      endSeq: matched.entry.endSeq,
      summary: matched.entry.summary,
      createdAt: nowIso,
      source: matched.entry.source,
    })
  }
  if (appliedSpans.length === 0) return { applied: false }

  let merged = currentSpans
  for (const span of appliedSpans) merged = mergeCompressionSpan(merged, span)
  store.writeCompressions(hostId, merged)
  store.writeShadowSummaries(
    hostId,
    pruneStaleShadowSummaries(existingShadows, { contextStartSeq, existingSpans: merged, nowMs }),
  )
  store.recordShadowSummaryHit(hostId, nowIso, shadowHits, alignedHits)

  const windowDecision = computeNextActiveSpanStartSeq(merged, input.activeSpanStartSeq)
  const effectiveActiveSpanStartSeq = windowDecision.nextActiveSpanStartSeq
  if (windowDecision.advanced) {
    store.updateMeta(scope, nowIso, cur => ({
      ...cur,
      activeSpanStartSeq: effectiveActiveSpanStartSeq,
    }))
  }
  store.pruneWireJournalForCompressions(hostId, merged, effectiveActiveSpanStartSeq)

  // 内存级重算（零额外附件读盘），确保旧基线被压缩移出后自动补齐新 isBaseline 与 epoch
  const nextSkipSeq = computeContiguousCompressedEndSeq(merged, contextStartSeq)
  const nextRawWireTurns = store
    .readWireJournal(hostId)
    .filter(
      t => t.endSeq > nextSkipSeq && t.endSeq > contextStartSeq && !input.excludeSeqs.has(t.turnSeq),
    )
  const keptTurnSeqs = new Set(nextRawWireTurns.map(t => t.turnSeq))
  const nextMaterialized = input.materializedWireTurns.filter(t => keptTurnSeqs.has(t.turnSeq))
  let mediaBlocks = 0
  for (const wt of nextMaterialized) {
    for (const msg of wt.messages) {
      if (msg.role === 'user') mediaBlocks += (msg.images?.length ?? 0) + (msg.documents?.length ?? 0)
    }
  }
  const nextImageLimitExceeded = mediaBlocks > MAX_ACTIVE_WIRE_IMAGES
  const nextPrevSnapshot = resolveLatestBaselineSnapshot(nextRawWireTurns)
  const nextComposed = composeImmutableTurnPayload({
    effectivePayload: input.effectivePayload,
    snapshot: input.compactSnapshot,
    ...(nextPrevSnapshot !== undefined ? { prevSnapshot: nextPrevSnapshot } : {}),
  })
  const nextWireEpoch = resolveNextWireEpoch(nextRawWireTurns, nextComposed.isBaseline)
  const nextTranscript = input.transcript.filter(e => e.seq > nextSkipSeq)
  const nextPruned = buildPrunedLlmMessages({
    systemPrefix: input.systemPrefix,
    transcript: nextTranscript,
    compressions: merged,
    ...(nextMaterialized.length > 0 ? { wireTurns: nextMaterialized } : {}),
    ...(nextImageLimitExceeded ? { wireImageLimitExceeded: true } : {}),
    ...(effectiveActiveSpanStartSeq > 0 ? { activeSpanStartSeq: effectiveActiveSpanStartSeq } : {}),
    excludeSeqs: input.excludeSeqs,
    liveTailMessage: nextComposed.payload,
    ...(input.liveTailImages !== undefined && input.liveTailImages.length > 0
      ? { liveTailImages: input.liveTailImages }
      : {}),
    ...(input.liveTailDocuments !== undefined && input.liveTailDocuments.length > 0
      ? { liveTailDocuments: input.liveTailDocuments }
      : {}),
    ...(input.liveTailAttachmentRefs !== undefined && input.liveTailAttachmentRefs.length > 0
      ? { liveTailAttachmentRefs: input.liveTailAttachmentRefs }
      : {}),
    tools: input.tools,
    tokenCalibrationFactor: input.tokenCalibrationFactor,
    softBudgetTokens: input.softBudgetTokens,
    hardBudgetTokens: input.hardBudgetTokens,
    archiveDigestCount: input.archiveDigestCount,
    memoryBytes: input.memoryBytes,
    lastCompressedAt: nowIso,
  })
  input.logger?.info?.('hostAgent.shadow_summary_applied', {
    phase: 'pre_turn',
    shadowHits,
    ...(alignedHits > 0 ? { alignedHits } : {}),
  })
  return {
    applied: true,
    pruned: nextPruned,
    isBaseline: nextComposed.isBaseline,
    wireEpoch: nextWireEpoch,
    lastCompressedAt: nowIso,
    shadowHits,
    alignedHits,
  }
}

export interface EvaluatePostTurnCompressionInput {
  hostId: string
  scope: HostAgentScope
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  listManagedProjects: () => string[]
  latestBoard: HostAgentStateBoard
  route: ResolvedHostLlmRoute
  summaryRoute: ResolvedHostLlmRoute
  contextStartSeq: number
  exposedToolSchemas: readonly LlmToolDefinition[]
  baseSoftBudgetTokens: number
  hardBudgetTokens: number
  postDiagnostics: HostCacheDiagnostics
  postCalFactor: number
  fallbackPruned: PruneContextOutput
  lastCompressedAt?: string
  loopToolCalls: readonly HostAgentToolCallInfo[]
  aborted: boolean
  now: () => Date
  botContext?: HostAgentBotContext
  proxyEnv?: Readonly<Record<string, string | undefined>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  logger?: Logger
}

export interface PostTurnCompressionPlan {
  pruned: PruneContextOutput
  softBudgetTokens: number
  priority: PostTurnCompressionPriority
  shouldDeferAsync: boolean
  shadowPreSummary?: ShadowPreSummaryTask
}

/**
 * 轮后最新态重判（同时根治 1A 无 Shadow 冷轮尾后击穿与 1B 单轮膨胀跨硬水位）：
 * - 基于刚刷新的 `postDiagnostics`（`lastLlmCallAtMs = now`）与 `postCalFactor` 重算持久态 Token 与建议区间；
 * - 冷轮无 Shadow 且轮后 `< warmHighWaterTokens` 时，已自动转入热窗保护，放弃即时压缩并调度后台 Shadow；
 * - 热轮膨胀跨过 `warmHighWaterTokens` / `hardBudgetTokens` 时立即放行，并在 `>= hardBudgetTokens` 时标记 `priority='hard_budget'`。
 */
export async function evaluatePostTurnCompressionPlan(
  input: EvaluatePostTurnCompressionInput,
): Promise<PostTurnCompressionPlan> {
  const postSoftBudgetTokens = resolveAdaptiveSoftBudgetTokens(
    input.baseSoftBudgetTokens,
    input.hardBudgetTokens,
    input.postDiagnostics,
  )
  if (input.aborted) {
    return {
      pruned: input.fallbackPruned,
      softBudgetTokens: postSoftBudgetTokens,
      priority: 'normal',
      shouldDeferAsync: false,
    }
  }

  const { hostId, scope, store, contextStartSeq, route, hardBudgetTokens } = input
  const latestMeta = store.readMeta(hostId)
  const latestActiveSpanStartSeq = latestMeta?.activeSpanStartSeq ?? 0
  const latestCompressions = store.readCompressions(hostId).filter(s => s.startSeq > contextStartSeq)
  const latestSkipSeq = computeContiguousCompressedEndSeq(latestCompressions, contextStartSeq)
  const latestTranscript = store.readTranscriptSinceSeq(hostId, latestSkipSeq)
  const rawWireTurns = store
    .readWireJournal(hostId)
    .filter(t => t.endSeq > latestSkipSeq && t.endSeq > contextStartSeq)
  const { turns: latestWireTurns, imageLimitExceeded: postImageLimitExceeded } =
    await materializeWireTurns(rawWireTurns, route.protocol)

  const actor = buildMemoryActor({
    ...(input.botContext !== undefined ? { botContext: input.botContext } : {}),
    listManagedProjects: input.listManagedProjects,
  })
  const latestMemoryProjection = buildActorLayer0MemoryProjection(input.memoryStore, actor)
  const latestDigests = store.readArchiveDigests(hostId)
  const postSystemPrefix = buildLayer0SystemPrefix({
    scope,
    memoryProjection: latestMemoryProjection,
    staticTopology: extractStaticTopologyFromBoard(input.latestBoard),
    ...(input.botContext !== undefined ? { botContext: input.botContext } : {}),
  })
  const postBoardText =
    latestWireTurns.length === 0
      ? renderCompactLiveBoardBaseline(extractCompactLiveBoardSnapshot(input.latestBoard))
      : ''

  const rawPostPruned = buildPrunedLlmMessages({
    systemPrefix: postSystemPrefix,
    transcript: latestTranscript,
    compressions: latestCompressions,
    ...(latestWireTurns.length > 0 ? { wireTurns: latestWireTurns } : {}),
    ...(postImageLimitExceeded ? { wireImageLimitExceeded: true } : {}),
    ...(latestActiveSpanStartSeq > 0 ? { activeSpanStartSeq: latestActiveSpanStartSeq } : {}),
    liveTailMessage: postBoardText,
    tools: input.exposedToolSchemas,
    skipEphemeralPrune: true,
    keepSuggestedRangeWhenSkipEphemeral: true,
    tokenCalibrationFactor: input.postCalFactor,
    softBudgetTokens: postSoftBudgetTokens,
    hardBudgetTokens,
    archiveDigestCount: latestDigests.length,
    memoryBytes: Buffer.byteLength(latestMemoryProjection, 'utf8'),
    ...(input.lastCompressedAt !== undefined ? { lastCompressedAt: input.lastCompressedAt } : {}),
  })

  const { pruned: postPruned, ttlDecision: postTtlDecision } = applyTtlGateToPruned({
    rawPruned: rawPostPruned,
    nowMs: input.now().getTime(),
    diagnostics: input.postDiagnostics,
    softBudgetTokens: postSoftBudgetTokens,
    hardBudgetTokens,
    wireImageLimitExceeded: postImageLimitExceeded,
    ...(input.logger !== undefined ? { logger: input.logger } : {}),
  })
  const priority: PostTurnCompressionPriority =
    rawPostPruned.stats.estimatedTokens >= hardBudgetTokens ? 'hard_budget' : 'normal'
  const shadowPreSummary = buildShadowPreSummaryTask({
    aborted: false,
    pruned: postPruned,
    rawPruned: rawPostPruned,
    ttlDecision: postTtlDecision,
    hostId,
    contextStartSeq,
    route: input.summaryRoute,
    store,
    now: input.now,
    ...(input.proxyEnv !== undefined ? { proxyEnv: input.proxyEnv } : {}),
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.streamImpl !== undefined ? { streamImpl: input.streamImpl } : {}),
    ...(input.logger !== undefined ? { logger: input.logger } : {}),
  })
  const shouldDeferAsync = needsAsyncTurnAutoCompression({
    pruned: postPruned,
    loopToolCalls: input.loopToolCalls,
    aborted: false,
  })
  return {
    pruned: postPruned,
    softBudgetTokens: postSoftBudgetTokens,
    priority,
    shouldDeferAsync,
    ...(shadowPreSummary !== undefined ? { shadowPreSummary } : {}),
  }
}
