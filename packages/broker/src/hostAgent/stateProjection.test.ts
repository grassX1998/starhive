import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { HostAgentStateBoard } from '@starhive/protocol'

import { collectSessionTelemetry } from '../sessionReview/collector.js'
import { BrokerDiagRingBuffer } from '../sessionReview/diagBuffer.js'
import { computeContextBudgets } from './contextPruner.js'
import { buildDeviceHostSummary } from './managerHelpers.js'
import { buildLayer0SystemPrefix, renderLayer2LiveStateBoard } from './stateProjection.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, HostAgentStore } from './store.js'
import {
  HOST_ZERO_CACHE_SOFT_BUDGET_CAP_TOKENS,
  isZeroCacheDegraded,
  readTranscriptTailPage,
  updateHostCacheDiagnostics,
  type ArchiveDigestRecord,
} from './storeHelpers.js'
import { useTempRoots } from './testFixtures.js'
import { recordHostCacheUsageAndAlert } from './turnCompression.js'

const makeRoot = useTempRoots('starhive-host-state-proj-')

function makeBoard(): HostAgentStateBoard {
  return {
    generatedAt: '2026-12-11T08:00:00.000Z',
    scope: { kind: 'device' },
    activeTasks: [],
    pendingDecisions: [],
    pendingProposalsCount: 0,
    enabledCronsCount: 0,
  }
}

describe('HostAgent stateProjection & prompt cache diagnostics', () => {
  it('keeps buildLayer0SystemPrefix byte-identical after appending new archiveDigests and moves digests to Layer 2 tail', () => {
    const scope = { kind: 'device' as const }
    const memory = '设备级规范：严格遵守 6 包 DAG 边界'
    const projectMemories = {
      '/workspace/starhive': '- 默认引擎 agy\n- 提交前运行 pnpm verify',
    }
    const beforeDigests: ArchiveDigestRecord[] = [
      { at: '2026-12-10T10:00:00.000Z', kind: 'task', refId: 't1', line: '完成基础架构迁移' },
    ]
    const afterDigests: ArchiveDigestRecord[] = [
      ...beforeDigests,
      { at: '2026-12-11T08:00:00.000Z', kind: 'task', refId: 't2', line: '完成缓存前缀稳定性优化' },
      { at: '2026-12-11T09:00:00.000Z', kind: 'proposal', refId: 'p3', line: '采纳空闲微碎片整理提案' },
    ]

    const prefixBefore = buildLayer0SystemPrefix({
      scope,
      memory,
      projectMemories,
    })
    const prefixAfter = buildLayer0SystemPrefix({
      scope,
      memory,
      projectMemories,
    })

    expect(prefixAfter).toBe(prefixBefore)
    expect(prefixAfter).not.toContain('完成缓存前缀稳定性优化')
    expect(prefixAfter).not.toContain('已归档里程碑')

    const layer2 = renderLayer2LiveStateBoard({
      board: makeBoard(),
      pendingProposals: [],
      crons: [],
      archiveDigests: afterDigests,
    })
    expect(layer2).toContain('### 已归档里程碑 (最近 3 条')
    expect(layer2).toContain('[task:t2] 完成缓存前缀稳定性优化')
    expect(layer2).toContain('[proposal:p3] 采纳空闲微碎片整理提案')
  })

  it('records sanitized zero-cache diagnostics when inputTokens crosses threshold with cacheReadTokens=0 and surfaces route hint in SessionReview', () => {
    let diag = updateHostCacheDiagnostics(null, {
      inputTokens: 8_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T01:00:00.000Z',
    })
    expect(diag.zeroCacheAlertCount).toBe(0)

    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 8_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T01:05:00.000Z',
    })
    expect(diag.zeroCacheAlertCount).toBe(0)

    // 第 3 轮累计达到 24,000 inputTokens 且 cacheRead=0 -> 触发脱敏告警计数
    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 8_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T01:10:00.000Z',
    })
    expect(diag.zeroCacheAlertCount).toBe(1)
    expect(diag.consecutiveZeroCacheTurns).toBe(3)
    expect(diag.routeProtocol).toBe('anthropic-messages')

    // 一旦命中缓存，重置连续零命中计数但保留历史告警计数
    const recovered = updateHostCacheDiagnostics(diag, {
      inputTokens: 8_000,
      cacheReadTokens: 6_000,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T01:15:00.000Z',
    })
    expect(recovered.consecutiveZeroCacheTurns).toBe(0)
    expect(recovered.zeroCacheAlertCount).toBe(1)

    // 端到端验证：落盘 cache-diagnostics.json 后，SessionReview 采集中携带脱敏计数并提示排查路由缓存透传
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-11T00:00:00.000Z')
    for (let i = 1; i <= 3; i += 1) {
      const at = `2026-12-11T00:0${i}:00.000Z`
      store.appendTranscriptEntry(meta, {
        at,
        kind: 'assistant',
        text: `第 ${i} 轮答复`,
        origin: 'user',
        usage: { inputTokens: 8_000, outputTokens: 200, cacheReadTokens: 0 },
      })
      store.recordCacheUsage(DEVICE_HOST_ID, {
        inputTokens: 8_000,
        cacheReadTokens: 0,
        routeProtocol: 'anthropic-messages',
        at,
      })
    }

    const batch = collectSessionTelemetry({
      brokerRoot: root,
      now: new Date('2026-12-11T01:00:00.000Z'),
      idleThresholdMs: 5 * 60_000,
    })
    const hostEval = batch.highSignal.find(item => item.digest.sourceKind === 'host_transcript')
    expect(hostEval).toBeDefined()
    const zeroCacheSig = hostEval!.gate.signals.find(s => s.kind === 'zero_cache_hit')
    expect(zeroCacheSig?.detail).toContain('排查 LLM 路由/代理是否正确透传 Prompt Cache')
    expect(
      hostEval!.digest.snippets.some(s =>
        s.includes('cache_diag:zero_cache_alerts=1,streak_turns=3,streak_input=24000,protocol=anthropic-messages'),
      ),
    ).toBe(true)

    // 验证 recordHostCacheUsageAndAlert 达到阈值时向 brokerDiagBuffer 与状态栏写入明确诊断事件
    const alertRoot = makeRoot()
    const alertStore = new HostAgentStore(alertRoot)
    const alertMeta = alertStore.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-11T02:00:00.000Z')
    const diagBuffer = new BrokerDiagRingBuffer()
    const emitted: Array<{ type: string }> = []
    for (let i = 1; i <= 3; i += 1) {
      const res = recordHostCacheUsageAndAlert({
        hostId: DEVICE_HOST_ID,
        scope: DEVICE_HOST_SCOPE,
        meta: alertMeta,
        store: alertStore,
        usage: { inputTokens: 8_000, outputTokens: 150, cacheReadTokens: 0 },
        routeProtocol: 'anthropic-messages',
        at: `2026-12-11T02:0${i}:00.000Z`,
        emit: (_id, _sc, ev) => emitted.push(ev),
        diagBuffer,
      })
      expect(res.alerted).toBe(i === 3)
    }
    const diagDrain = diagBuffer.drainSince(0)
    expect(diagDrain.counts.zero_cache_alert).toBe(1)
    expect(diagDrain.byCode['zero_cache_alert:host_zero_cache_anthropic']).toBe(1)
    const alertEntries = alertStore
      .readAllTranscript(DEVICE_HOST_ID)
      .filter(e => e.kind === 'system_event' && e.source === 'host.zero_cache_alert')
    expect(alertEntries).toHaveLength(1)
    expect(emitted.some(e => e.type === 'entry_appended')).toBe(true)
  })

  it('tightens softBudgetTokens after consecutive 0-cache alerts and exposes low-noise cacheDiagnostics in HostAgentSummary', async () => {
    const baseBudgets = computeContextBudgets(200_000)
    expect(baseBudgets.softBudgetTokens).toBe(80_000)

    let diag = updateHostCacheDiagnostics(null, {
      inputTokens: 12_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T03:01:00.000Z',
    })
    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 12_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T03:02:00.000Z',
    })
    expect(isZeroCacheDegraded(diag)).toBe(false)
    expect(computeContextBudgets(200_000, { cacheDiagnostics: diag }).softBudgetTokens).toBe(80_000)

    // 第 3 轮连续 0-Cache 触发告警：自动收紧软水位至 <= 24_000，硬水位保持不变
    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 12_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T03:03:00.000Z',
    })
    expect(isZeroCacheDegraded(diag)).toBe(true)
    const degradedBudgets = computeContextBudgets(200_000, { cacheDiagnostics: diag })
    expect(degradedBudgets.softBudgetTokens).toBe(HOST_ZERO_CACHE_SOFT_BUDGET_CAP_TOKENS)
    expect(degradedBudgets.hardBudgetTokens).toBe(baseBudgets.hardBudgetTokens)

    // 恢复缓存命中后自动解除降级保护
    const recovered = updateHostCacheDiagnostics(diag, {
      inputTokens: 12_000,
      cacheReadTokens: 6_000,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T03:04:00.000Z',
    })
    expect(isZeroCacheDegraded(recovered)).toBe(false)
    expect(computeContextBudgets(200_000, { cacheDiagnostics: recovered }).softBudgetTokens).toBe(
      80_000,
    )

    // 验证 buildDeviceHostSummary 暴露低噪 cacheDiagnostics 字段
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-11T03:00:00.000Z')
    const deps = {
      store,
      proposals: { list: () => [] } as unknown as Parameters<typeof buildDeviceHostSummary>[0]['proposals'],
      taskBridge: {} as unknown as Parameters<typeof buildDeviceHostSummary>[0]['taskBridge'],
      buildStateBoard: async () => makeBoard(),
      resolveLlmRoute: () => ({ ok: false as const, reason: 'none' }),
      getTurnState: () => 'idle' as const,
    }
    expect((await buildDeviceHostSummary(deps, meta)).cacheDiagnostics).toBeUndefined()

    for (let i = 1; i <= 3; i += 1) {
      store.recordCacheUsage(DEVICE_HOST_ID, {
        inputTokens: 10_000,
        cacheReadTokens: 0,
        routeProtocol: 'anthropic-messages',
        at: `2026-12-11T03:0${i}:00.000Z`,
      })
    }
    expect((await buildDeviceHostSummary(deps, meta)).cacheDiagnostics).toEqual({
      hitRatePct: 0,
      consecutiveZeroCacheTurns: 3,
      zeroCacheDegraded: true,
      zeroCacheAlertCount: 1,
    })
  })

  it('reads transcript tail pages identically to full-file parsing across chunk boundaries, UTF-8 text, and corrupt lines', () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-11T04:00:00.000Z')
    for (let i = 1; i <= 25; i += 1) {
      const at = `2026-12-11T04:${String(i).padStart(2, '0')}:00.000Z`
      const text = `第${i}条多字节中文测试内容🚀：${'校验尾部逆向分块读取一致性'.repeat(8)}`
      store.appendTranscriptEntry(
        meta,
        i % 2 === 1
          ? { at, kind: 'user', text }
          : { at, kind: 'assistant', text, origin: 'user' },
      )
    }
    const transcriptFile = join(store.dirFor(DEVICE_HOST_ID), 'transcript.jsonl')
    appendFileSync(transcriptFile, '\n{broken-json-line\n{"seq":999,"kind":"unknown"}\n\n', 'utf8')

    const all = store.readAllTranscript(DEVICE_HOST_ID)
    expect(all).toHaveLength(25)

    // 强制极小 chunkBytes=1024 验证跨多块拼接与 UTF-8 边界安全
    expect(readTranscriptTailPage(transcriptFile, { limit: 1, chunkBytes: 1024 })).toEqual({
      entries: all.slice(-1),
      hasMore: true,
    })
    expect(readTranscriptTailPage(transcriptFile, { limit: 25, chunkBytes: 1024 })).toEqual({
      entries: all,
      hasMore: false,
    })
    expect(
      readTranscriptTailPage(transcriptFile, { beforeSeq: 10, limit: 4, chunkBytes: 1024 }),
    ).toEqual({
      entries: all.slice(5, 9),
      hasMore: true,
    })
    expect(store.readTranscriptPage(DEVICE_HOST_ID, { limit: 1 })).toEqual({
      entries: all.slice(-1),
      hasMore: true,
    })
    expect(store.readTranscriptPage(DEVICE_HOST_ID, { beforeSeq: 6, limit: 10 })).toEqual({
      entries: all.slice(0, 5),
      hasMore: false,
    })
  })
})
