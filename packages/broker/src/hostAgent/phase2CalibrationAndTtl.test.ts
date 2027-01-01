import { resolve } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { HostAgentScope, HostAgentTranscriptEntry } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { HierarchicalMemoryStore } from '../memory/index.js'
import {
  deriveCalibrationModelKey,
  recordHostShadowSummaryHit,
  resolveEffectiveTokenCalibrationFactor,
  summarizeHostCacheDiagnostics,
  updateHostCacheDiagnostics,
  type HostCacheDiagnostics,
} from './cacheDiagnostics.js'
import {
  MIN_COMPRESS_HISTORY_SEQ_SPAN,
  PROMPT_CACHE_COLD_TTL_MS,
  PROMPT_CACHE_WARM_TTL_MS,
  evaluateCompressHistoryGuard,
  evaluateTtlAwareCompression,
  resolveCompressionLlmRoute,
} from './compressionPolicy.js'
import {
  applyTokenCalibration,
  estimateJsonSchemaTokens,
  estimateLlmMessageTokens,
  estimateTokens,
  estimateToolsTokens,
} from './contextBudget.js'
import { buildPrunedLlmMessages } from './contextPruner.js'
import { searchTranscriptFileSnippets } from './historyRecall.js'
import { HostIdleCompressor } from './idleCompression.js'
import { buildOpenAiPayload, deriveOpenAiPromptCacheKey } from './llmPayload.js'
import { enforceLoopStepBudget } from './loopGuards.js'
import { HostAgentManager } from './manager.js'
import { HostPostTurnCompressionController } from './postTurnController.js'
import {
  DEFAULT_SHADOW_SUMMARY_MAX_AGE_MS,
  HostShadowSummaryController,
  computeShadowRangeFingerprint,
  findMatchingShadowSummary,
  findReusableShadowSummary,
  pruneStaleShadowSummaries,
  summarizeRangePreferShadow,
} from './shadowSummary.js'
import { extractCompactLiveBoardSnapshot } from './stateDelta.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, HostAgentStore } from './store.js'
import { useTempRoots } from './testFixtures.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import { finalizeTurnCompression, needsAsyncTurnAutoCompression } from './turnCompression.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

const makeRoot = useTempRoots('starhive-host-p2-')

const MAIN_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'main-prov',
  providerName: 'Main',
  model: 'claude-sonnet-main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://main.example/v1/messages',
  apiKey: 'sk-main',
  contextWindow: 128_000,
}

const DREAM_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'cheap-prov',
  providerName: 'Cheap',
  model: 'haiku-cheap-summary',
  protocol: 'openai-chat',
  endpointUrl: 'https://cheap.example/v1/chat/completions',
  apiKey: 'sk-cheap',
  contextWindow: 32_000,
}

function makeTurnEntries(userTurns: number, bodyLen = 200): HostAgentTranscriptEntry[] {
  const out: HostAgentTranscriptEntry[] = []
  const pad = '上下文技术排查详情记录'.repeat(Math.ceil(bodyLen / 10)).slice(0, bodyLen)
  let seq = 1
  for (let i = 1; i <= userTurns; i += 1) {
    const mm = String(i).padStart(2, '0')
    out.push({ seq: seq++, at: `2026-12-31T01:${mm}:00.000Z`, kind: 'user', text: `第 ${i} 轮：${pad}` })
    out.push({ seq: seq++, at: `2026-12-31T01:${mm}:10.000Z`, kind: 'assistant', text: `结论 ${i}：${pad}`, origin: 'user' })
  }
  return out
}

function appendTurnEntries(
  store: HostAgentStore,
  meta: ReturnType<HostAgentStore['ensureMeta']>,
  userTurns: number,
  bodyLen = 200,
): void {
  for (const entry of makeTurnEntries(userTurns, bodyLen)) {
    if (entry.kind === 'user') {
      store.appendTranscriptEntry(meta, { at: entry.at, kind: 'user', text: entry.text })
    } else if (entry.kind === 'assistant') {
      store.appendTranscriptEntry(meta, { at: entry.at, kind: 'assistant', text: entry.text, origin: 'user' })
    }
  }
}

describe('Phase 2: Token calibration, TTL-Aware compression, Shadow Pre-Summary & protocol recall', () => {
  it('calibrates tool JSON schema weights and converges EMA calibration ratio within +-15% (reset on model switch/clear)', async () => {
    const sampleTools = [
      {
        name: 'create_task',
        description: 'Create coding task.',
        inputSchema: {
          type: 'object',
          required: ['projectPath', 'title'],
          properties: {
            projectPath: { type: 'string' },
            title: { type: 'string' },
            mode: { type: 'string', enum: ['task', 'plan', 'explore'] },
          },
        },
      },
    ]
    const rawJson = JSON.stringify(sampleTools[0]!.inputSchema)
    expect(estimateJsonSchemaTokens(rawJson)).toBeGreaterThan(estimateTokens(rawJson))
    expect(estimateToolsTokens(sampleTools)).toBeGreaterThan(
      estimateTokens(sampleTools[0]!.name) + estimateTokens(sampleTools[0]!.description) + 120,
    )

    // EMA 收敛：真实输入恒定为原始估算的 1.75x，经 3 轮收敛至 +-5% 以内，异常极值受 [0.5, 2.5] clamp
    const modelA = deriveCalibrationModelKey('prov-a', 'model-a', 'anthropic-messages')
    const modelB = deriveCalibrationModelKey('prov-b', 'model-b', 'openai-chat')
    expect(modelA).toMatch(/^[a-f0-9]{16}$/)
    expect(modelA).not.toContain('prov-a')

    let diag: HostCacheDiagnostics | null = null
    for (let i = 1; i <= 4; i += 1) {
      diag = updateHostCacheDiagnostics(diag, {
        inputTokens: 1_500,
        cacheReadTokens: 16_000,
        routeProtocol: 'anthropic-messages',
        at: `2026-12-31T02:0${i}:00.000Z`,
        calibrationSample: { rawEstimatedTokens: 10_000, actualInputTokens: 17_500, modelKey: modelA },
        step1CacheReadTokens: i === 1 ? 0 : 16_000,
      })
    }
    const factor = resolveEffectiveTokenCalibrationFactor(diag, modelA)
    expect(factor).toBeGreaterThan(1.6)
    expect(factor).toBeLessThan(1.9)
    expect(Math.abs(applyTokenCalibration(10_000, factor) - 17_500) / 17_500).toBeLessThan(0.15)
    // 不同模型指纹回退 1.0；摘要透出校准系数与热窗 Step-1 命中率（100%）
    expect(resolveEffectiveTokenCalibrationFactor(diag, modelB)).toBe(1)
    const summary = summarizeHostCacheDiagnostics(diag)
    expect(summary?.tokenCalibrationRatio).toBeCloseTo(1.75, 1)
    expect(summary?.shortIntervalStep1HitRatePct).toBe(100)

    // buildPrunedLlmMessages 按校准系数同步修正 estimatedTokens 与软水位判定
    const history = makeTurnEntries(4, 150)
    const uncalibrated = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript: history,
      compressions: [],
      liveTailMessage: 'tail',
      tools: sampleTools,
      softBudgetTokens: 20_000,
      hardBudgetTokens: 40_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const calibrated = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript: history,
      compressions: [],
      liveTailMessage: 'tail',
      tools: sampleTools,
      tokenCalibrationFactor: 1.8,
      softBudgetTokens: 20_000,
      hardBudgetTokens: 40_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(calibrated.stats.estimatedTokens).toBeGreaterThan(uncalibrated.stats.estimatedTokens * 1.65)

    // 端到端 HostAgentManager：模型切换与清空上下文重置校准偏置
    const root = makeRoot()
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: sel => ({
        ok: true,
        route: { ...MAIN_ROUTE, model: sel?.model ?? 'model-a' },
      }),
      publishEvent: () => true,
      streamImpl: async () => ({
        text: 'ok',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 1_000, cacheReadTokens: 19_000, outputTokens: 20 },
      }),
    })
    try {
      await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '第一轮测试校准采样')
      const afterFirst = manager.store.readCacheDiagnostics(DEVICE_HOST_ID)
      expect(afterFirst?.tokenCalibrationFactor).toBeDefined()
      expect(afterFirst?.lastLlmCallAtMs).toBeGreaterThan(0)

      await manager.configureAgent({
        scope: DEVICE_HOST_SCOPE,
        modelSelection: { providerId: MAIN_ROUTE.providerId, model: 'model-b' },
      })
      expect(manager.store.readCacheDiagnostics(DEVICE_HOST_ID)?.tokenCalibrationFactor).toBeUndefined()

      await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '新模型采样')
      expect(manager.store.readCacheDiagnostics(DEVICE_HOST_ID)?.tokenCalibrationFactor).toBeDefined()
      await manager.clearContext(DEVICE_HOST_SCOPE)
      expect(manager.store.readCacheDiagnostics(DEVICE_HOST_ID)?.tokenCalibrationFactor).toBeUndefined()
    } finally {
      manager.stop()
    }
  })

  it.each([
    {
      name: 'warm TTL <=5min below high-water preserves Append-Only and requests Shadow Pre-Summary',
      ageMs: 2 * 60_000,
      estimatedTokens: 52_000,
      uncompressedTokens: 12_000,
      diag: { eligibleTurns: 4, totalInputTokens: 4_000, totalCacheReadTokens: 40_000, totalPromptTokens: 44_000, consecutiveZeroCacheTurns: 0, consecutiveZeroCacheInputTokens: 0, zeroCacheAlertCount: 0, updatedAt: '2026-12-31T02:00:00.000Z' } satisfies HostCacheDiagnostics,
      allowAutoCompress: false,
      shouldGenerateShadow: true,
      mode: 'warm',
    },
    {
      name: 'warm TTL <=5min at high-water large batch allows atomic switch',
      ageMs: 2 * 60_000,
      estimatedTokens: 70_000,
      uncompressedTokens: 20_000,
      diag: { eligibleTurns: 4, totalInputTokens: 4_000, totalCacheReadTokens: 40_000, totalPromptTokens: 44_000, consecutiveZeroCacheTurns: 0, consecutiveZeroCacheInputTokens: 0, zeroCacheAlertCount: 0, updatedAt: '2026-12-31T02:00:00.000Z' } satisfies HostCacheDiagnostics,
      allowAutoCompress: true,
      shouldGenerateShadow: false,
      mode: 'warm',
    },
    {
      name: 'cold TTL >5.5min allows zero-penalty batch compression at soft budget',
      ageMs: PROMPT_CACHE_COLD_TTL_MS + 10_000,
      estimatedTokens: 50_000,
      uncompressedTokens: 8_000,
      diag: { eligibleTurns: 4, totalInputTokens: 4_000, totalCacheReadTokens: 40_000, totalPromptTokens: 44_000, consecutiveZeroCacheTurns: 0, consecutiveZeroCacheInputTokens: 0, zeroCacheAlertCount: 0, updatedAt: '2026-12-31T02:00:00.000Z' } satisfies HostCacheDiagnostics,
      allowAutoCompress: true,
      shouldGenerateShadow: false,
      mode: 'cold',
    },
    {
      name: '0-Cache degraded mode immediately allows compression even within warm TTL',
      ageMs: 30_000,
      estimatedTokens: 49_000,
      uncompressedTokens: 6_000,
      diag: { eligibleTurns: 3, totalInputTokens: 30_000, totalCacheReadTokens: 0, totalPromptTokens: 30_000, consecutiveZeroCacheTurns: 3, consecutiveZeroCacheInputTokens: 30_000, zeroCacheAlertCount: 1, updatedAt: '2026-12-31T02:00:00.000Z' } satisfies HostCacheDiagnostics,
      allowAutoCompress: true,
      shouldGenerateShadow: false,
      mode: 'degraded',
    },
  ])('TTL-Aware policy: $name', ({ ageMs, estimatedTokens, uncompressedTokens, diag, allowAutoCompress, shouldGenerateShadow, mode }) => {
    const nowMs = Date.parse('2026-12-31T02:10:00.000Z')
    const decision = evaluateTtlAwareCompression({
      nowMs,
      lastLlmCallAtMs: nowMs - ageMs,
      diagnostics: diag,
      estimatedTokens,
      softBudgetTokens: 48_000,
      hardBudgetTokens: 80_000,
      uncompressedTokens,
    })
    expect(decision.thermal.mode).toBe(mode)
    expect(decision.allowAutoCompress).toBe(allowAutoCompress)
    expect(decision.shouldGenerateShadow).toBe(shouldGenerateShadow)
  })

  it('reconciles HostIdleCompressor on startup by persisted idle duration and routes summaries via resolveDreamLlmRoute with fallback', async () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-31T01:00:00.000Z')
    appendTurnEntries(store, meta, 6, 300)
    // 持久化最近 LLM 调用为 01:06:10，当前时间为 01:15:00（已空闲 >6min）
    store.recordCacheUsage(DEVICE_HOST_ID, {
      inputTokens: 1_000, cacheReadTokens: 5_000, routeProtocol: 'anthropic-messages',
      at: '2026-12-31T01:06:10.000Z',
    })

    const usedModels: string[] = []
    let dreamAvailable = true
    const compressor = new HostIdleCompressor(
      {
        store,
        memoryStore: new HierarchicalMemoryStore(resolve(store.baseDir, '../..')),
        taskBridge: {} as never,
        buildStateBoard: async () => ({
          scope: DEVICE_HOST_SCOPE, generatedAt: '2026-12-31T01:15:00.000Z',
          activeTasks: [], pendingDecisions: [], enabledCronsCount: 0,
        }),
        ensureMeta: () => store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-31T01:00:00.000Z'),
        listManagedProjects: () => [],
        resolveLlmRoute: () => ({ ok: true, route: MAIN_ROUTE }),
        resolveDreamLlmRoute: () =>
          dreamAvailable ? { ok: true, route: DREAM_ROUTE } : { ok: false, reason: 'dream_unavailable' },
        now: () => new Date('2026-12-31T01:15:00.000Z'),
        emit: () => undefined,
        buildSummary: async m => ({
          hostId: m.hostId, scope: DEVICE_HOST_SCOPE, title: m.title, turnState: 'idle',
          modelSelection: m.modelSelection, activeTasksCount: 0, pendingDecisionsCount: 0,
          enabledCronsCount: 0, compression: m.compression, lastSeq: m.lastSeq, updatedAt: m.updatedAt,
        }),
        isStopped: () => false,
        isDraining: () => false,
        isBusy: () => false,
        streamImpl: async route => {
          usedModels.push(route.model)
          return {
            text: '低成本空闲摘要：已完成前序阶段排查与关键结论沉淀。',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 100, outputTokens: 30 },
          }
        },
      },
      { idleAfterMs: 6 * 60_000, minEntries: 4, minTokens: 200, dream: { enabled: false } },
    )
    try {
      const ran = await compressor.reconcileOnStartup()
      expect(ran).toBe(true)
      expect(usedModels).toEqual([DREAM_ROUTE.model])
      expect(store.readCompressions(DEVICE_HOST_ID)).toHaveLength(1)
      // 主模型 contextWindow=128k 决定软硬水位（57.6k/92.16k），不被 Dream 32k 窗口覆盖
      expect(store.readMeta(DEVICE_HOST_ID)?.compression.hardBudgetTokens).toBe(92_160)

      // Dream 不可用时无缝回退主模型
      dreamAvailable = false
      const resolvedFallback = resolveCompressionLlmRoute({
        resolveDreamLlmRoute: () => ({ ok: false, reason: 'disabled' }),
        resolveLlmRoute: () => ({ ok: true, route: MAIN_ROUTE }),
      })
      expect(resolvedFallback.ok && resolvedFallback.route.model).toBe(MAIN_ROUTE.model)
    } finally {
      compressor.stop()
    }

    // 持久化空闲未满 idleAfterMs 时，reconcileOnStartup 精准武装剩余倒计时定时器而非立即执行
    const root2 = makeRoot()
    const store2 = new HostAgentStore(root2)
    const meta2 = store2.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-31T01:00:00.000Z')
    appendTurnEntries(store2, meta2, 5, 200)
    store2.recordCacheUsage(DEVICE_HOST_ID, {
      inputTokens: 1_000, cacheReadTokens: 2_000, routeProtocol: 'anthropic-messages',
      at: '2026-12-31T01:13:00.000Z',
    })
    const compressor2 = new HostIdleCompressor(
      {
        store: store2,
        memoryStore: new HierarchicalMemoryStore(resolve(store2.baseDir, '../..')),
        taskBridge: {} as never,
        ensureMeta: () => meta2,
        listManagedProjects: () => [],
        resolveLlmRoute: () => ({ ok: true, route: MAIN_ROUTE }),
        now: () => new Date('2026-12-31T01:15:00.000Z'), // 仅空闲 2 分钟 < 6 分钟
        emit: () => undefined,
        buildSummary: async () => ({}) as never,
        isStopped: () => false,
        isDraining: () => false,
        isBusy: () => false,
      },
      { idleAfterMs: 6 * 60_000, dream: { enabled: false } },
    )
    try {
      const ranImmediate = await compressor2.reconcileOnStartup()
      expect(ranImmediate).toBe(false)
      expect(compressor2.hasPendingTimer()).toBe(true)
    } finally {
      compressor2.stop()
    }
  })

  it('enforces compress_history min-span & warm-cache guard and does not short-circuit overflow auto-compression on small manual span', async () => {
    const nowMs = Date.parse('2026-12-31T03:00:00.000Z')
    // 1. 最小跨度护栏拦截 <4 seq
    const narrow = evaluateCompressHistoryGuard({
      startSeq: 1,
      endSeq: MIN_COMPRESS_HISTORY_SEQ_SPAN - 1,
      nowMs,
    })
    expect(narrow.allowed).toBe(false)
    expect(narrow.reason).toContain('区间跨度过小')

    // 2. 热缓存保护护栏：5min 热窗 + 未达高水位时拒绝；冷窗放行
    const warmDiag: HostCacheDiagnostics = {
      eligibleTurns: 2,
      totalInputTokens: 2_000,
      totalCacheReadTokens: 20_000,
      totalPromptTokens: 22_000,
      consecutiveZeroCacheTurns: 0,
      consecutiveZeroCacheInputTokens: 0,
      zeroCacheAlertCount: 0,
      lastLlmCallAtMs: nowMs - 60_000,
      updatedAt: '2026-12-31T02:59:00.000Z',
    }
    const metaLow = {
      hostId: DEVICE_HOST_ID,
      scope: DEVICE_HOST_SCOPE,
      title: 'Host',
      modelSelection: {},
      lastSeq: 20,
      compression: {
        estimatedTokens: 30_000,
        softBudgetTokens: 48_000,
        hardBudgetTokens: 80_000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      createdAt: '2026-12-31T01:00:00.000Z',
      updatedAt: '2026-12-31T02:59:00.000Z',
    }
    const warmBlocked = evaluateCompressHistoryGuard({
      startSeq: 1, endSeq: 8, nowMs, diagnostics: warmDiag, meta: metaLow,
    })
    expect(warmBlocked.allowed).toBe(false)
    expect(warmBlocked.reason).toContain('热缓存保护')

    const coldAllowed = evaluateCompressHistoryGuard({
      startSeq: 1, endSeq: 8, nowMs: nowMs + PROMPT_CACHE_WARM_TTL_MS + 60_000, diagnostics: warmDiag, meta: metaLow,
    })
    expect(coldAllowed.allowed).toBe(true)

    // 3. 修复 turnCompression.ts 小跨度 compress_history 误短路剩余溢出区
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-31T01:00:00.000Z')
    appendTurnEntries(store, meta, 8, 120)
    // 模拟模型同轮仅手动压缩了 [1..4]，而建议自动压缩区间为 [1..12]
    store.writeCompressions(DEVICE_HOST_ID, [
      { startSeq: 1, endSeq: 4, summary: '手动小跨度摘要：前两轮已完成初始化。', createdAt: '2026-12-31T02:00:00.000Z' },
    ])
    const manualSmallCall = [
      {
        callId: 'c1',
        name: 'compress_history',
        inputJson: '{"startSeq":1,"endSeq":4,"summary":"手动小跨度摘要：前两轮已完成初始化。"}',
      },
    ]
    const prunedMock = {
      messages: [],
      stats: meta.compression,
      shouldAutoCompress: true,
      suggestedCompressRange: { startSeq: 1, endSeq: 12 },
    }
    expect(
      needsAsyncTurnAutoCompression({ pruned: prunedMock, loopToolCalls: manualSmallCall, aborted: false }),
    ).toBe(true)

    const summarizedRanges: string[] = []
    await finalizeTurnCompression({
      hostId: DEVICE_HOST_ID,
      scope: DEVICE_HOST_SCOPE,
      store,
      memoryStore: new HierarchicalMemoryStore(root),
      now: () => new Date('2026-12-31T02:05:00.000Z'),
      listManagedProjects: () => [],
      latestBoard: { scope: DEVICE_HOST_SCOPE, generatedAt: '2026-12-31T02:05:00.000Z', activeTasks: [], pendingDecisions: [], enabledCronsCount: 0 },
      route: MAIN_ROUTE,
      summaryRoute: DREAM_ROUTE,
      pruned: prunedMock,
      exposedToolSchemas: [],
      softBudgetTokens: 48_000,
      hardBudgetTokens: 80_000,
      priorMemory: '',
      loopToolCalls: manualSmallCall,
      aborted: false,
      signal: new AbortController().signal,
      streamImpl: async (route, req) => {
        summarizedRanges.push(`${route.model}:${req.messages[0]?.role === 'user' ? req.messages[0].content.slice(0, 30) : ''}`)
        return {
          text: '自动补齐剩余溢出区间 [5..12] 的阶段语义摘要结论。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 80, outputTokens: 25 },
        }
      },
    })
    expect(summarizedRanges).toHaveLength(1)
    expect(summarizedRanges[0]).toContain(DREAM_ROUTE.model)
    expect(summarizedRanges[0]).toContain('seq:5-12')
    expect(store.readCompressions(DEVICE_HOST_ID).map(s => [s.startSeq, s.endSeq])).toEqual([
      [1, 4],
      [5, 12],
    ])
  })

  it('generates Shadow Pre-Summary without mutating hot compressions.json and consumes it atomically in 0ms', async () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-31T01:00:00.000Z')
    appendTurnEntries(store, meta, 6, 140)

    let shadowCalls = 0
    const shadowCtrl = new HostShadowSummaryController({ isCancelled: () => false })
    const scheduled = shadowCtrl.schedule({
      hostId: DEVICE_HOST_ID,
      startSeq: 1,
      endSeq: 8,
      expectedContextStartSeq: 0,
      route: DREAM_ROUTE,
      store,
      now: () => new Date('2026-12-31T02:00:00.000Z'),
      streamImpl: async route => {
        shadowCalls += 1
        expect(route.model).toBe(DREAM_ROUTE.model)
        return {
          text: 'Shadow 预摘要：前四轮已完成架构评审、数据库迁移与接口联调。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 35 },
        }
      },
    })
    expect(scheduled).toBe(true)
    await shadowCtrl.waitForIdle()
    expect(shadowCalls).toBe(1)
    // 绝不触碰热前缀 compressions.json
    expect(store.readCompressions(DEVICE_HOST_ID)).toEqual([])
    const shadows = store.readShadowSummaries(DEVICE_HOST_ID)
    expect(shadows).toHaveLength(1)
    expect(shadows[0]?.summary).toContain('Shadow 预摘要')

    // 触发原子消费：0 次额外 LLM 调用，直接原子落盘并递增 shadowSummaryHits
    let finalizeLlmCalls = 0
    await finalizeTurnCompression({
      hostId: DEVICE_HOST_ID,
      scope: DEVICE_HOST_SCOPE,
      store,
      memoryStore: new HierarchicalMemoryStore(root),
      now: () => new Date('2026-12-31T02:06:00.000Z'),
      listManagedProjects: () => [],
      latestBoard: { scope: DEVICE_HOST_SCOPE, generatedAt: '2026-12-31T02:06:00.000Z', activeTasks: [], pendingDecisions: [], enabledCronsCount: 0 },
      route: MAIN_ROUTE,
      summaryRoute: DREAM_ROUTE,
      pruned: {
        messages: [],
        stats: meta.compression,
        shouldAutoCompress: true,
        suggestedCompressRange: { startSeq: 1, endSeq: 8 },
      },
      exposedToolSchemas: [],
      softBudgetTokens: 48_000,
      hardBudgetTokens: 80_000,
      priorMemory: '',
      loopToolCalls: [],
      aborted: false,
      signal: new AbortController().signal,
      streamImpl: async () => {
        finalizeLlmCalls += 1
        return { text: 'should not be called', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    })
    expect(finalizeLlmCalls).toBe(0)
    expect(store.readCompressions(DEVICE_HOST_ID)[0]?.summary).toContain('Shadow 预摘要')
    expect(store.readShadowSummaries(DEVICE_HOST_ID)).toEqual([])
    expect(store.readCacheDiagnostics(DEVICE_HOST_ID)?.shadowSummaryHits).toBe(1)

    // 24h 有效期验证：3h48m 内仍有效命中，>24h 自动作废
    expect(DEFAULT_SHADOW_SUMMARY_MAX_AGE_MS).toBe(24 * 60 * 60_000)
    const entries = store.readTranscriptRange(DEVICE_HOST_ID, 1, 8)
    const fp = computeShadowRangeFingerprint(entries, 1, 8)
    const staleList = [
      { startSeq: 1, endSeq: 8, contextStartSeq: 0, summary: 'old', createdAt: '2026-12-30T00:00:00.000Z', source: 'llm' as const, fingerprint: fp },
    ]
    expect(
      findMatchingShadowSummary(staleList, {
        startSeq: 1, endSeq: 8, contextStartSeq: 0, entries,
        nowMs: Date.parse('2026-12-30T03:48:00.000Z'),
      }),
    ).toBeDefined()
    expect(
      findMatchingShadowSummary(staleList, {
        startSeq: 1, endSeq: 8, contextStartSeq: 0, entries,
        nowMs: Date.parse('2026-12-31T01:00:00.000Z'),
      }),
    ).toBeUndefined()
    expect(
      pruneStaleShadowSummaries(staleList, {
        contextStartSeq: 0, existingSpans: [], nowMs: Date.parse('2026-12-31T01:00:00.000Z'),
      }),
    ).toEqual([])
  })

  it('injects stable sanitized OpenAI prompt_cache_key and streams search_history via scanTranscriptReverse without readAllTranscript', async () => {
    // 1. OpenAI prompt_cache_key 稳定、脱敏、不同 hostId 隔离
    const key1 = deriveOpenAiPromptCacheKey('project:/Users/alice/secret-repo')
    const key2 = deriveOpenAiPromptCacheKey('project:/Users/alice/secret-repo')
    const keyOther = deriveOpenAiPromptCacheKey('device:self')
    expect(key1).toBe(key2)
    expect(key1).not.toBe(keyOther)
    expect(key1).toMatch(/^sh-hc-[a-f0-9]{24}$/)
    expect(key1).not.toContain('alice')
    expect(key1).not.toContain('secret-repo')

    const reqBase: LlmStreamRequest = {
      systemPrefix: 'SYS',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      hostId: 'device:self',
    }
    const payload = buildOpenAiPayload(DREAM_ROUTE, reqBase)
    expect(payload.prompt_cache_key).toBe(keyOther)
    const payloadWithoutHost = buildOpenAiPayload(DREAM_ROUTE, {
      systemPrefix: 'SYS',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    })
    expect(payloadWithoutHost.prompt_cache_key).toBeUndefined()

    // 2. search_history 走逆向分块流式检索，彻底不调用 store.readAllTranscript
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const scope: HostAgentScope = DEVICE_HOST_SCOPE
    const meta = store.ensureMeta(scope, '2026-12-31T01:00:00.000Z')
    for (let i = 1; i <= 30; i += 1) {
      store.appendTranscriptEntry(meta, {
        at: `2026-12-31T01:00:${String(i).padStart(2, '0')}.000Z`,
        kind: 'user',
        text: i === 3 ? '关键排障：Redis 集群脑裂与哨兵主从切换失败 ERR_SENTINEL_QUORUM' : `常规对话记录 #${i} ${'填充文本'.repeat(20)}`,
      })
    }
    // 小 chunkBytes=256 强制跨块切分仍精确召回
    const transcriptFile = resolve(store.dirFor(DEVICE_HOST_ID), 'transcript.jsonl')
    const directHits = searchTranscriptFileSnippets(transcriptFile, 'ERR_SENTINEL_QUORUM', {
      limit: 5,
      chunkBytes: 256,
    })
    expect(directHits).toHaveLength(1)
    expect(directHits[0]?.seq).toBe(3)
    expect(directHits[0]?.snippet).toContain('ERR_SENTINEL_QUORUM')

    // 空 query 尾读早停
    const tailHits = searchTranscriptFileSnippets(transcriptFile, '', { limit: 3, chunkBytes: 256 })
    expect(tailHits.map(h => h.seq)).toEqual([28, 29, 30])

    const readAllSpy = vi.spyOn(store, 'readAllTranscript')
    const tools = buildHostControlTools(scope, store, {} as HostToolsBackend)
    const searchTool = tools.find(t => t.name === 'search_history')!
    const out = await searchTool.execute(
      { query: '哨兵主从切换 ERR_SENTINEL_QUORUM', limit: 5 },
      { hostId: DEVICE_HOST_ID, scope, origin: 'user', signal: new AbortController().signal },
    )
    expect(out.isError).toBeUndefined()
    expect(out.text).toContain('ERR_SENTINEL_QUORUM')
    expect(readAllSpy).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'exact match', targetEnd: 8, shadowEnd: 8, ageMs: 3 * 60 * 60_000 + 48 * 60_000, expectedKind: 'exact' as const, expectedEnd: 8 },
    { name: 'aligned >=50% coverage commits strictly shadow.endSeq', targetEnd: 12, shadowEnd: 8, ageMs: 3 * 60 * 60_000 + 48 * 60_000, expectedKind: 'aligned' as const, expectedEnd: 8 },
    { name: 'aligned <50% coverage rejected', targetEnd: 12, shadowEnd: 4, ageMs: 10 * 60_000, expectedKind: undefined, expectedEnd: undefined },
    { name: 'expired >24h rejected', targetEnd: 8, shadowEnd: 8, ageMs: 25 * 60 * 60_000, expectedKind: undefined, expectedEnd: undefined },
  ])('2A/2B Shadow prefix-align & 24h TTL: $name', async ({ targetEnd, shadowEnd, ageMs, expectedKind, expectedEnd }) => {
    const entries = makeTurnEntries(6, 120) // seq 1..12
    const createdMs = Date.parse('2026-12-31T01:00:00.000Z')
    const nowMs = createdMs + ageMs
    const shadow = {
      startSeq: 1,
      endSeq: shadowEnd,
      contextStartSeq: 0,
      summary: `Shadow [1..${shadowEnd}] 阶段结论`,
      createdAt: new Date(createdMs).toISOString(),
      source: 'llm' as const,
      fingerprint: computeShadowRangeFingerprint(entries, 1, shadowEnd),
    }
    const found = findReusableShadowSummary([shadow], {
      startSeq: 1, endSeq: targetEnd, contextStartSeq: 0, entries, nowMs, allowPrefixAlign: true,
    })
    expect(found?.matchKind).toBe(expectedKind)
    expect(found?.entry.endSeq).toBe(expectedEnd)

    if (expectedKind !== undefined) {
      let llmCalls = 0
      const res = await summarizeRangePreferShadow({
        entries, startSeq: 1, endSeq: targetEnd, contextStartSeq: 0, existingShadows: [shadow],
        nowIso: new Date(nowMs).toISOString(), nowMs, allowPrefixAlign: true, route: DREAM_ROUTE,
        streamImpl: async () => { llmCalls += 1; return { text: 'unused', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } },
      })
      expect(llmCalls).toBe(0)
      expect(res.fromShadow).toBe(true)
      expect(res.shadowMatchKind).toBe(expectedKind)
      expect(res.span.endSeq).toBe(expectedEnd)
    }
  })

  it('1A: pre-turn 0ms aligned Shadow switch warms compressed prefix; cold turn without Shadow preserves warm cache post-turn', async () => {
    // 场景 ①：冷轮到达且存在前缀对齐 Shadow -> Step-1 前 0ms 原子落盘（0 摘要 LLM），直接以压缩前缀预热缓存
    const root1 = makeRoot()
    let clockMs = Date.parse('2026-12-31T05:00:00.000Z')
    const seenStep1Msgs: LlmStreamRequest[] = []
    let dreamCalls = 0
    const route50k: ResolvedHostLlmRoute = { ...MAIN_ROUTE, contextWindow: 50_000 } // soft=22500, hard=36000, warmHighWater=30600
    const emptySnapshot = extractCompactLiveBoardSnapshot({
      scope: DEVICE_HOST_SCOPE, generatedAt: new Date(clockMs).toISOString(),
      activeTasks: [], pendingDecisions: [], enabledCronsCount: 0,
    })
    const manager1 = new HostAgentManager({
      brokerRoot: root1, getChat: () => null, listManagedProjects: () => [], listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: route50k }),
      resolveDreamLlmRoute: () => ({ ok: true, route: DREAM_ROUTE }),
      publishEvent: () => true, now: () => new Date(clockMs),
      idleCompression: { enabled: false },
      streamImpl: async (route, req) => {
        if (route.model === DREAM_ROUTE.model) {
          dreamCalls += 1
          return { text: 'unused dream', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 10 } }
        }
        seenStep1Msgs.push(req)
        return { text: '收到，继续处理。', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 500, cacheReadTokens: 12_000, outputTokens: 20 } }
      },
    })
    try {
      const meta = manager1.store.ensureMeta(DEVICE_HOST_SCOPE, new Date(clockMs).toISOString())
      appendTurnEntries(manager1.store, meta, 6, 900) // seq 1..12 (~25k > soft=22.5k 且 < warmHighWater=30.6k)
      const entries = manager1.store.readTranscriptRange(DEVICE_HOST_ID, 1, 8)
      // 模拟热窗旧基线 WireTurn（seq 1..2）+ 后续增量 WireTurn（seq 7..8）以及 3h48m 前生成的 Shadow [1..6]（覆盖 [1..8] 的 75% >= 50%）
      manager1.store.appendWireTurn(DEVICE_HOST_ID, {
        turnSeq: 1, endSeq: 2, epoch: 1, at: new Date(clockMs - 4 * 3600_000).toISOString(), isBaseline: true,
        messages: [{ role: 'user', content: 'old baseline ' + '历史上下文。'.repeat(120) }, { role: 'assistant', text: 'ok ' + '答复。'.repeat(120), toolCalls: [] }],
        boardSnapshot: emptySnapshot,
      })
      manager1.store.appendWireTurn(DEVICE_HOST_ID, {
        turnSeq: 7, endSeq: 8, epoch: 1, at: new Date(clockMs - 3 * 3600_000).toISOString(), isBaseline: false,
        messages: [{ role: 'user', content: 'delta turn ' + '增量上下文。'.repeat(120) }, { role: 'assistant', text: 'ok ' + '增量答复。'.repeat(120), toolCalls: [] }],
        boardSnapshot: emptySnapshot,
      })
      manager1.store.writeShadowSummaries(DEVICE_HOST_ID, [{
        startSeq: 1, endSeq: 6, contextStartSeq: 0,
        summary: 'PRE_TURN_ALIGNED_SHADOW_SUMMARY',
        createdAt: new Date(clockMs - (3 * 3600_000 + 48 * 60_000)).toISOString(),
        source: 'llm',
        fingerprint: computeShadowRangeFingerprint(entries, 1, 6),
      }])
      // 上次 LLM 调用在 10min 前 -> 冷轮
      manager1.store.recordCacheUsage(DEVICE_HOST_ID, {
        inputTokens: 500, cacheReadTokens: 12_000, routeProtocol: 'anthropic-messages',
        at: new Date(clockMs - 10 * 60_000).toISOString(),
      })

      const turnRes = await manager1.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '冷轮回来继续推进')
      expect(turnRes.ok).toBe(true)
      expect(dreamCalls).toBe(0)
      expect(JSON.stringify(seenStep1Msgs[0]?.messages)).toContain('PRE_TURN_ALIGNED_SHADOW_SUMMARY')
      expect(manager1.store.readCompressions(DEVICE_HOST_ID)).toEqual([
        expect.objectContaining({ startSeq: 1, endSeq: 6, summary: 'PRE_TURN_ALIGNED_SHADOW_SUMMARY' }),
      ])
      // 旧基线（seq 1..2）被压缩移出而 seq 7..8 保留无基线 -> 本轮自动补齐新 isBaseline 且 epoch 递增至 2
      const latestWire = manager1.store.readWireJournal(DEVICE_HOST_ID).at(-1)
      expect(latestWire?.isBaseline).toBe(true)
      expect(latestWire?.epoch).toBe(2)
      const diag = manager1.store.readCacheDiagnostics(DEVICE_HOST_ID)
      expect(diag?.shadowSummaryHits).toBe(1)
      expect(diag?.shadowSummaryAlignedHits).toBe(1)
    } finally {
      manager1.stop()
    }

    // 场景 ②：冷轮无就绪 Shadow 且轮后 < warmHighWaterTokens -> 轮后不立即压缩，保住热缓存并转后台 Shadow
    const root2 = makeRoot()
    let clock2 = Date.parse('2026-12-31T06:00:00.000Z')
    const mainReqs: LlmStreamRequest[] = []
    let shadowGenCalls = 0
    const manager2 = new HostAgentManager({
      brokerRoot: root2, getChat: () => null, listManagedProjects: () => [], listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: route50k }),
      resolveDreamLlmRoute: () => ({ ok: true, route: DREAM_ROUTE }),
      publishEvent: () => true, now: () => new Date(clock2),
      idleCompression: { enabled: false },
      streamImpl: async (route, req) => {
        if (route.model === DREAM_ROUTE.model) {
          shadowGenCalls += 1
          return { text: '后台预生成 Shadow 摘要：已完成前序多轮技术排查、状态梳理与阶段结论沉淀。', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } }
        }
        mainReqs.push(req)
        return { text: '冷轮回答完毕。', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 600, cacheReadTokens: 28_000, outputTokens: 25 } }
      },
    })
    try {
      const meta = manager2.store.ensureMeta(DEVICE_HOST_SCOPE, new Date(clock2).toISOString())
      appendTurnEntries(manager2.store, meta, 6, 850) // ~25k tokens：> soft(22.5k) 且 < warmHighWater(30.6k)
      manager2.store.recordCacheUsage(DEVICE_HOST_ID, {
        inputTokens: 500, cacheReadTokens: 25_000, routeProtocol: 'anthropic-messages',
        at: new Date(clock2 - 10 * 60_000).toISOString(),
      })

      const res1 = await manager2.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '冷轮首问')
      expect(res1.ok).toBe(true)
      // 轮后基于刷新后的 postDiagnostics 判定已进入热窗且 < warmHighWater -> 不改写 compressions.json，转后台 Shadow
      expect(manager2.store.readCompressions(DEVICE_HOST_ID)).toEqual([])
      await new Promise(r => setTimeout(r, 40))
      expect(shadowGenCalls).toBe(1)
      expect(manager2.store.readShadowSummaries(DEVICE_HOST_ID)).toHaveLength(1)

      // 30s 后紧邻追问：前缀未被轮后压缩破坏，完整保持 append-only 热前缀
      clock2 += 30_000
      const res2 = await manager2.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '紧邻追问')
      expect(res2.ok).toBe(true)
      expect(manager2.store.readCompressions(DEVICE_HOST_ID)).toEqual([])
      const firstPrefix = JSON.stringify(mainReqs[0]!.messages.slice(0, -1))
      const secondPrefix = JSON.stringify(mainReqs[1]!.messages.slice(0, mainReqs[0]!.messages.length - 1))
      expect(secondPrefix).toBe(firstPrefix)
    } finally {
      manager2.stop()
    }
  })

  it('1B: aligns enforceLoopStepBudget with tokenCalibrationFactor and handles hard_budget bounded wait & timeout safety', async () => {
    // 1. enforceLoopStepBudget 接入 tokenCalibrationFactor=1.25 后，校准后总估算严格 <= hardBudgetTokens
    const factor = 1.25
    const fixedTokens = applyTokenCalibration(200, factor)
    const working: LlmStreamRequest['messages'][number][] = [
      { role: 'user', content: '请检查日志' },
      { role: 'assistant', text: '', toolCalls: [{ callId: 'c1', name: 'read_log', input: {}, rawInputJson: '{}' }] },
      { role: 'user_tool_results', results: [{ callId: 'c1', name: 'read_log', content: '详细中文排查日志记录。'.repeat(120) }] },
    ]
    const newMsgs = working.slice(1)
    enforceLoopStepBudget(working, fixedTokens, 1_500, 0, newMsgs, factor)
    const calibratedTotal =
      fixedTokens + working.reduce((s, m) => s + applyTokenCalibration(estimateLlmMessageTokens(m), factor), 0)
    expect(calibratedTotal).toBeLessThanOrEqual(1_500)

    // 2. HostPostTurnCompressionController: hard_budget 不被 cancelIfNormal 误杀，新轮次有界等待完成后落盘；超时立即取消且禁延迟写盘
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-31T01:00:00.000Z')
    appendTurnEntries(store, meta, 6, 120)
    let releaseSummary!: () => void
    const summaryGate = new Promise<void>(r => { releaseSummary = r })
    let busy = false
    const ctrl = new HostPostTurnCompressionController({
      isCancelled: priority => priority !== 'hard_budget' && busy,
    })
    const makeTask = (priority: 'normal' | 'hard_budget', gate: Promise<void>) => ({
      priority,
      expectedContextStartSeq: 0,
      emit: () => undefined,
      buildSummary: async () => ({}) as never,
      input: {
        hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, store, memoryStore: new HierarchicalMemoryStore(root),
        now: () => new Date('2026-12-31T01:10:00.000Z'), listManagedProjects: () => [],
        latestBoard: { scope: DEVICE_HOST_SCOPE, generatedAt: '2026-12-31T01:10:00.000Z', activeTasks: [], pendingDecisions: [], enabledCronsCount: 0 },
        route: MAIN_ROUTE, summaryRoute: DREAM_ROUTE,
        pruned: { messages: [], stats: meta.compression, shouldAutoCompress: true, suggestedCompressRange: { startSeq: 1, endSeq: 8 } },
        exposedToolSchemas: [], softBudgetTokens: 64_000, hardBudgetTokens: 100_000,
        priorMemory: '', loopToolCalls: [], aborted: false,
        streamImpl: async () => {
          await gate
          return { text: 'HARD_BUDGET_SUMMARY_COMMITTED', toolCalls: [], stopReason: 'end_turn' as const, usage: { inputTokens: 60, outputTokens: 20 } }
        },
      },
    })

    // 2a. hard_budget 在新消息进入（busy=true + cancelIfNormal）后仍继续，且 waitForPriorityOrCancel 等待完成落盘
    ctrl.schedule(makeTask('hard_budget', summaryGate))
    busy = true
    ctrl.cancelIfNormal()
    expect(ctrl.isRunning()).toBe(true)
    setTimeout(() => releaseSummary(), 15)
    await ctrl.waitForPriorityOrCancel(2_000)
    expect(store.readCompressions(DEVICE_HOST_ID)[0]?.summary).toBe('HARD_BUDGET_SUMMARY_COMMITTED')

    // 2b. 超时后立即 cancel 并唤醒，即使慢摘要后续返回也绝不延迟写盘
    store.writeCompressions(DEVICE_HOST_ID, [])
    let releaseSlow!: () => void
    const slowGate = new Promise<void>(r => { releaseSlow = r })
    ctrl.schedule(makeTask('hard_budget', slowGate))
    const t0 = Date.now()
    await ctrl.waitForPriorityOrCancel(30)
    expect(Date.now() - t0).toBeLessThan(400)
    releaseSlow()
    await ctrl.waitForIdle()
    expect(store.readCompressions(DEVICE_HOST_ID)).toEqual([])
  })

  it('monotonically preserves totalPrunedToolResults and shadowSummaryAlignedHits across cache diagnostics & compression pruning', () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const now1 = '2026-12-31T08:00:00.000Z'
    const now2 = '2026-12-31T08:01:00.000Z'
    // 1. promptTokens > 0 与 promptTokens <= 0 双分支均单调累计且保留 shadowSummaryAlignedHits
    store.recordShadowSummaryHit(DEVICE_HOST_ID, now1, 2, 1)
    let diag = store.recordCacheUsage(DEVICE_HOST_ID, {
      inputTokens: 1_000, cacheReadTokens: 9_000, routeProtocol: 'anthropic-messages',
      at: now1, prunedToolResults: 3,
    })
    expect(diag.totalPrunedToolResults).toBe(3)
    expect(diag.shadowSummaryHits).toBe(2)
    expect(diag.shadowSummaryAlignedHits).toBe(1)

    diag = updateHostCacheDiagnostics(diag, { inputTokens: 0, cacheReadTokens: 0, at: now2, prunedToolResults: 2 })
    expect(diag.totalPrunedToolResults).toBe(5)
    expect(diag.shadowSummaryAlignedHits).toBe(1)

    diag = recordHostShadowSummaryHit(diag, now2, 1, 1)
    const summary = summarizeHostCacheDiagnostics(diag)
    expect(summary?.totalPrunedToolResults).toBe(5)
    expect(summary?.shadowSummaryHits).toBe(3)
    expect(summary?.shadowSummaryAlignedHits).toBe(2)

    // 2. Shadow schedule 防抖：已有覆盖 >=50% 且尾漂移 <6 条时跳过重复 LLM 生成
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, now1)
    appendTurnEntries(store, meta, 6, 100) // seq 1..12
    const entries = store.readTranscriptRange(DEVICE_HOST_ID, 1, 10)
    store.writeShadowSummaries(DEVICE_HOST_ID, [{
      startSeq: 1, endSeq: 8, contextStartSeq: 0, summary: 'existing shadow',
      createdAt: now1, source: 'llm', fingerprint: computeShadowRangeFingerprint(entries, 1, 8),
    }])
    const shadowCtrl = new HostShadowSummaryController({ isCancelled: () => false })
    const scheduled = shadowCtrl.schedule({
      hostId: DEVICE_HOST_ID, startSeq: 1, endSeq: 10, expectedContextStartSeq: 0,
      route: DREAM_ROUTE, store, now: () => new Date(now2),
      streamImpl: async () => { throw new Error('should be debounced') },
    })
    expect(scheduled).toBe(false)
  })
})
