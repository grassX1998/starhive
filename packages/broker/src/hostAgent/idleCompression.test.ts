import { resolve } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { BrokerEvtBody, HostAgentScope, HostAgentTranscriptEntry } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { HierarchicalMemoryStore } from '../memory/index.js'
import {
  HostIdleCompressor,
  replaceMergedSpanGroup,
  selectAdjacentMicroSpanGroups,
  selectColdMetaCompressionGroup,
  selectDeterministicUpgradeSpans,
  selectIdleCompressionRanges,
} from './idleCompression.js'
import { buildDeterministicMetaSpanSummary, summarizeMetaSpansWithLlm } from './metaSpanSummarizer.js'
import { HostAgentManager } from './manager.js'
import { extractCompactLiveBoardSnapshot } from './stateDelta.js'
import { DEVICE_HOST_ID, HostAgentStore } from './store.js'
import { useTempRoots } from './testFixtures.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

const makeRoot = useTempRoots('starhive-host-idle-comp-')

const BASE_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-magpie',
  contextWindow: 128_000,
}

function makeTurnEntries(userTurns: number, bodyLen = 200): HostAgentTranscriptEntry[] {
  const entries: HostAgentTranscriptEntry[] = []
  const pad = '技术上下文细节'.repeat(Math.ceil(bodyLen / 7)).slice(0, bodyLen)
  let seq = 1
  for (let i = 1; i <= userTurns; i += 1) {
    const mm = String(i).padStart(2, '0')
    entries.push({
      seq: seq++,
      at: `2026-12-09T01:${mm}:00.000Z`,
      kind: 'user',
      text: `第 ${i} 轮需求：${pad}`,
    })
    entries.push({
      seq: seq++,
      at: `2026-12-09T01:${mm}:05.000Z`,
      kind: 'assistant',
      text: `第 ${i} 轮结论：${pad}`,
      origin: 'user',
    })
  }
  return entries
}

function makeIdleCompressorDeps(
  store: HostAgentStore,
  streamImpl: NonNullable<ConstructorParameters<typeof HostIdleCompressor>[0]['streamImpl']>,
  extra?: Partial<ConstructorParameters<typeof HostIdleCompressor>[0]>,
): ConstructorParameters<typeof HostIdleCompressor>[0] {
  return {
    store,
    memoryStore: new HierarchicalMemoryStore(resolve(store.baseDir, '../..')),
    taskBridge: {} as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['taskBridge'],
    buildStateBoard: async () => ({
      scope: { kind: 'device' },
      generatedAt: '2026-12-14T02:00:00.000Z',
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
    }),
    listManagedProjects: () => [],
    listCrons: () => [],
    resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
    now: () => new Date('2026-12-14T02:00:00.000Z'),
    ensureMeta: () => store.ensureMeta({ kind: 'device' }, '2026-12-14T01:00:00.000Z'),
    emit: () => undefined,
    buildSummary: async m => ({
      hostId: m.hostId,
      scope: { kind: 'device' },
      title: m.title,
      turnState: 'idle',
      modelSelection: m.modelSelection,
      activeTasksCount: 0,
      pendingDecisionsCount: 0,
      enabledCronsCount: 0,
      compression: m.compression,
      lastSeq: m.lastSeq,
      updatedAt: m.updatedAt,
    }),
    isStopped: () => false,
    isDraining: () => false,
    isBusy: () => false,
    streamImpl,
    ...extra,
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}

describe('selectIdleCompressionRanges', () => {
  it.each([
    {
      name: 'skips when entries <= keepTailEntries',
      entries: makeTurnEntries(2, 100),
      spans: [],
      opts: { minEntries: 4, minTokens: 100, keepTailEntries: 4, keepTailUserTurns: 2 },
      eligible: false,
      expectedRanges: [],
    },
    {
      name: 'skips when uncovered entries below minEntries',
      entries: makeTurnEntries(4, 300),
      spans: [],
      opts: { minEntries: 6, minTokens: 100, keepTailEntries: 4, keepTailUserTurns: 2 },
      eligible: false,
      expectedRanges: [],
    },
    {
      name: 'skips when estimated tokens below minTokens',
      entries: makeTurnEntries(6, 20),
      spans: [],
      opts: { minEntries: 6, minTokens: 5_000, keepTailEntries: 4, keepTailUserTurns: 2 },
      eligible: false,
      expectedRanges: [],
    },
    {
      name: 'selects uncovered prefix while preserving last 2 user turns and tail entries',
      entries: makeTurnEntries(6, 400),
      spans: [],
      opts: { minEntries: 6, minTokens: 1_000, keepTailEntries: 4, keepTailUserTurns: 2 },
      eligible: true,
      expectedRanges: [{ startSeq: 1, endSeq: 8 }],
    },
    {
      name: 'skips already covered spans and only returns uncovered gaps',
      entries: makeTurnEntries(7, 400),
      spans: [{ startSeq: 1, endSeq: 4, summary: '旧阶段摘要', createdAt: '2026-12-09T01:00:00.000Z' }],
      opts: { minEntries: 6, minTokens: 1_000, keepTailEntries: 4, keepTailUserTurns: 2 },
      eligible: true,
      expectedRanges: [{ startSeq: 5, endSeq: 10 }],
    },
  ])('$name', ({ entries, spans, opts, eligible, expectedRanges }) => {
    const res = selectIdleCompressionRanges(entries, spans, opts)
    expect(res.eligible).toBe(eligible)
    expect(res.ranges).toEqual(expectedRanges)
  })
})

describe('HostAgentManager idle post-TTL context compression', () => {
  it('silently compresses uncovered history after idle window without changing turnState or re-spinning', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-idle' }
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-09T01:00:00.000Z')
    // 预置 5 轮较长历史（seq 1..10），再执行 1 轮真实对话（seq 11..12）触发 idle 调度
    for (const entry of makeTurnEntries(5, 350)) {
      store.appendTranscriptEntry(meta, entry)
    }

    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    let summarizeCalls = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-idle'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      idleCompression: {
        idleAfterMs: 40,
        minEntries: 6,
        minTokens: 500,
        keepTailEntries: 4,
        keepTailUserTurns: 2,
      },
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        if (req.systemPrefix.includes('历史上下文压缩器')) {
          summarizeCalls += 1
          return {
            text: '空闲压缩摘要：前四轮已完成接口联调与配置核对，无未决阻塞。',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 200, outputTokens: 30 },
          }
        }
        return {
          text: '收到，继续跟进最新任务。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 300, outputTokens: 20 },
        }
      },
    })

    try {
      const turnRes = await manager.sendUserMessageAndWait(scope, '看一下当前最新状态')
      expect(turnRes.ok).toBe(true)

      const eventsBeforeIdle = events.length
      await waitForCondition(() =>
        events.slice(eventsBeforeIdle).some(e => e.event.type === 'summary_updated'),
      )

      const spans = store.readCompressions(DEVICE_HOST_ID)
      expect(spans).toHaveLength(1)
      expect(spans[0]!.startSeq).toBe(1)
      expect(spans[0]!.endSeq).toBe(8)
      expect(spans[0]!.summary).toContain('空闲压缩摘要')

      // 空闲压缩期间绝不发出 turn_start / turn_end，仅静默发出 summary_updated 且保持 idle
      const idleEvents = events.slice(eventsBeforeIdle).map(e => e.event.type)
      expect(idleEvents).toContain('summary_updated')
      expect(idleEvents).not.toContain('turn_start')
      expect(idleEvents).not.toContain('turn_end')
      const agent = await manager.getAgent(scope)
      expect(agent.summary.turnState).toBe('idle')
      expect(agent.summary.compression.compressedSpans).toBe(1)

      // 防空转：无新消息时再等待多个窗口也不会重复触发
      await new Promise(resolve => setTimeout(resolve, 120))
      expect(summarizeCalls).toBe(1)
    } finally {
      manager.stop()
    }
  })

  it('aborts in-flight idle compression immediately when a new user message arrives without blocking the turn', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-race' }
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-09T01:00:00.000Z')
    for (const entry of makeTurnEntries(5, 350)) {
      store.appendTranscriptEntry(meta, entry)
    }

    let idleSummarizeStarted = false
    let idleSummarizeAborted = false
    const onSummarize = vi.fn()

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-race'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
      publishEvent: () => true,
      idleCompression: {
        idleAfterMs: 30,
        minEntries: 6,
        minTokens: 500,
        keepTailEntries: 4,
        keepTailUserTurns: 2,
      },
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        if (req.systemPrefix.includes('历史上下文压缩器')) {
          onSummarize()
          idleSummarizeStarted = true
          return await new Promise<LlmStreamResponse>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined
            const onAbort = (): void => {
              if (timer !== undefined) clearTimeout(timer)
              idleSummarizeAborted = true
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            }
            if (req.signal?.aborted) {
              onAbort()
              return
            }
            req.signal?.addEventListener('abort', onAbort, { once: true })
            timer = setTimeout(
              () =>
                resolve({
                  text: '这条过期的空闲摘要绝不应被落盘',
                  toolCalls: [],
                  stopReason: 'end_turn',
                  usage: { inputTokens: 100, outputTokens: 20 },
                }),
              2000,
            )
          })
        }
        return {
          text: '快速回复用户新消息',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 200, outputTokens: 15 },
        }
      },
    })

    try {
      await manager.sendUserMessageAndWait(scope, '第一轮触发空闲定时')
      await waitForCondition(() => idleSummarizeStarted)

      // 在空闲压缩网络请求尚未完成时，用户立即发来新消息：应瞬间取消空闲压缩且零阻塞完成本轮
      const startedAt = Date.now()
      const res = await manager.sendUserMessageAndWait(scope, '立刻中断空闲压缩的新消息')
      const elapsedMs = Date.now() - startedAt

      expect(res.ok).toBe(true)
      expect(res.text).toBe('快速回复用户新消息')
      expect(idleSummarizeAborted).toBe(true)
      expect(elapsedMs).toBeLessThan(1500)
      // 被中断的空闲压缩不得写入过期 span
      expect(store.readCompressions(DEVICE_HOST_ID)).toHaveLength(0)
    } finally {
      manager.stop()
    }
  })

  it('cancels pending idle timer when new user message arrives before TTL window elapses', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-debounce' }
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-09T01:00:00.000Z')
    for (const entry of makeTurnEntries(5, 350)) {
      store.appendTranscriptEntry(meta, entry)
    }

    let summarizeCalls = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-debounce'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
      publishEvent: () => true,
      idleCompression: {
        idleAfterMs: 300,
        minEntries: 6,
        minTokens: 500,
        keepTailEntries: 4,
        keepTailUserTurns: 2,
      },
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        if (req.systemPrefix.includes('历史上下文压缩器')) {
          summarizeCalls += 1
          return {
            text: '防抖后触发的空闲压缩摘要：已完成全部历史阶段收敛。',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 120, outputTokens: 25 },
          }
        }
        return {
          text: '活跃交互回复',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 200, outputTokens: 15 },
        }
      },
    })

    try {
      await manager.sendUserMessageAndWait(scope, '活跃交互 1')
      await new Promise(resolve => setTimeout(resolve, 80))
      // 未满 300ms 再次发消息：应取消上一次定时器，不破坏活跃期缓存
      await manager.sendUserMessageAndWait(scope, '活跃交互 2')
      expect(summarizeCalls).toBe(0)

      await new Promise(resolve => setTimeout(resolve, 80))
      expect(summarizeCalls).toBe(0)

      // 持续空闲超过 300ms 后才触发一次
      await waitForCondition(() => summarizeCalls === 1)
      expect(store.readCompressions(DEVICE_HOST_ID)).toHaveLength(1)
    } finally {
      manager.stop()
    }
  })

  it('never re-arms timer or re-invokes LLM after idle compression when no new interaction arrives (including after restart)', async () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-09T01:00:00.000Z')
    for (const entry of makeTurnEntries(6, 350)) {
      store.appendTranscriptEntry(meta, entry)
    }

    let llmCalls = 0
    const makeCompressor = (): HostIdleCompressor =>
      new HostIdleCompressor(
        {
          store,
          memoryStore: new HierarchicalMemoryStore(root),
          taskBridge: {} as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['taskBridge'],
          buildStateBoard: async () => ({
            scope: { kind: 'device' },
            generatedAt: '2026-12-09T01:10:00.000Z',
            activeTasks: [],
            pendingDecisions: [],
                  enabledCronsCount: 0,
          }),
          ensureMeta: () => store.ensureMeta({ kind: 'device' }, '2026-12-09T01:00:00.000Z'),
          listManagedProjects: () => [],
          listCrons: () => [],
          resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
          now: () => new Date('2026-12-09T01:10:00.000Z'),
          emit: () => undefined,
          buildSummary: async m =>
            ({
              hostId: m.hostId,
              scope: { kind: 'device' },
              title: m.title,
              turnState: 'idle',
              modelSelection: m.modelSelection,
              activeTasksCount: 0,
              pendingDecisionsCount: 0,
                      enabledCronsCount: 0,
              compression: m.compression,
              lastSeq: m.lastSeq,
              updatedAt: m.updatedAt,
            }),
          isStopped: () => false,
          isDraining: () => false,
          isBusy: () => false,
          streamImpl: async () => {
            llmCalls += 1
            return {
              text: '空闲压缩摘要：已完成全部历史阶段收敛，无未决事项。',
              toolCalls: [],
              stopReason: 'end_turn',
              usage: { inputTokens: 150, outputTokens: 25 },
            }
          },
        },
        { idleAfterMs: 25, minEntries: 6, minTokens: 500, keepTailEntries: 4, keepTailUserTurns: 2 },
      )

    const c1 = makeCompressor()
    try {
      // 1. 首次空闲触发一次压缩
      c1.schedule()
      expect(c1.hasPendingTimer()).toBe(true)
      await waitForCondition(() => llmCalls === 1)
      await waitForCondition(() => store.readCompressions(DEVICE_HOST_ID).length === 1)

      // 2. 无新交互时反复调用 schedule()：直接短路，绝不挂载新定时器、绝不重复调用 LLM
      c1.schedule()
      c1.schedule()
      expect(c1.hasPendingTimer()).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(llmCalls).toBe(1)
    } finally {
      c1.stop()
    }

    // 3. 模拟进程重启后新建调度器（内存水位清零），无新消息时即使触发检查也基于已覆盖 seq/门槛短路跳过
    const c2 = makeCompressor()
    try {
      c2.schedule()
      expect(c2.hasPendingTimer()).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(llmCalls).toBe(1)
      // 评估完毕后再次 schedule 也不会再挂载定时器
      c2.schedule()
      expect(c2.hasPendingTimer()).toBe(false)
    } finally {
      c2.stop()
    }
  })

  it('merges adjacent historical micro-spans (<=4 seq) during idle without modifying transcript.jsonl and respects minimum merge threshold', async () => {
    const entries = makeTurnEntries(8, 120) // seq 1..16
    // 仅 2 个连续微碎片：低于最小合并阈值（默认 3），不触发合并
    const twoMicros = [
      { startSeq: 1, endSeq: 3, summary: 'micro-1', createdAt: '2026-12-09T01:00:00.000Z' },
      { startSeq: 4, endSeq: 6, summary: 'micro-2', createdAt: '2026-12-09T01:01:00.000Z' },
    ]
    expect(selectAdjacentMicroSpanGroups(twoMicros, entries)).toEqual([])

    // 中间存在未覆盖 entry（seq 7）：阻断合并，保证不吞掉未压缩区间
    const withGap = [
      { startSeq: 1, endSeq: 3, summary: 'm1', createdAt: '2026-12-09T01:00:00.000Z' },
      { startSeq: 4, endSeq: 6, summary: 'm2', createdAt: '2026-12-09T01:01:00.000Z' },
      { startSeq: 8, endSeq: 10, summary: 'm3', createdAt: '2026-12-09T01:02:00.000Z' },
    ]
    expect(selectAdjacentMicroSpanGroups(withGap, entries)).toEqual([])

    // 3 个连续微碎片 + 1 个正常大段：仅选中连续微碎片组 [1..10]，大段 [11..16] 保持独立
    const mixedSpans = [
      { startSeq: 1, endSeq: 4, summary: 'm1', createdAt: '2026-12-09T01:00:00.000Z' },
      { startSeq: 5, endSeq: 7, summary: 'm2', createdAt: '2026-12-09T01:01:00.000Z' },
      { startSeq: 8, endSeq: 10, summary: 'm3', createdAt: '2026-12-09T01:02:00.000Z' },
      { startSeq: 11, endSeq: 16, summary: 'normal-span', createdAt: '2026-12-09T01:03:00.000Z', source: 'llm' as const },
    ]
    const groups = selectAdjacentMicroSpanGroups(mixedSpans, entries)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ startSeq: 1, endSeq: 10 })

    const replaced = replaceMergedSpanGroup(mixedSpans, {
      startSeq: 1,
      endSeq: 10,
      summary: '合并后的有序摘要 [1..10]',
      createdAt: '2026-12-09T02:00:00.000Z',
    })
    expect(replaced.map(s => [s.startSeq, s.endSeq])).toEqual([
      [1, 10],
      [11, 16],
    ])

    // 端到端验证 HostIdleCompressor 空闲期自动合并微碎片，且原始 transcript.jsonl 字节完全不变
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-09T01:00:00.000Z')
    for (const entry of entries) {
      store.appendTranscriptEntry(meta, entry)
    }
    const transcriptBefore = store.readAllTranscript(DEVICE_HOST_ID)
    store.writeCompressions(DEVICE_HOST_ID, mixedSpans)

    let mergeLlmCalls = 0
    const compressor = new HostIdleCompressor(
      {
        store,
        memoryStore: new HierarchicalMemoryStore(root),
        taskBridge: {} as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['taskBridge'],
        buildStateBoard: async () => ({
          scope: { kind: 'device' },
          generatedAt: '2026-12-09T02:00:00.000Z',
          activeTasks: [],
          pendingDecisions: [],
              enabledCronsCount: 0,
        }),
        ensureMeta: () => store.ensureMeta({ kind: 'device' }, '2026-12-09T01:00:00.000Z'),
        listManagedProjects: () => [],
        listCrons: () => [],
        resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
        now: () => new Date('2026-12-09T02:00:00.000Z'),
        emit: () => undefined,
        buildSummary: async m => ({
          hostId: m.hostId,
          scope: { kind: 'device' },
          title: m.title,
          turnState: 'idle',
          modelSelection: m.modelSelection,
          activeTasksCount: 0,
          pendingDecisionsCount: 0,
              enabledCronsCount: 0,
          compression: m.compression,
          lastSeq: m.lastSeq,
          updatedAt: m.updatedAt,
        }),
        isStopped: () => false,
        isDraining: () => false,
        isBusy: () => false,
        streamImpl: async () => {
          mergeLlmCalls += 1
          return {
            text: '空闲微碎片合并摘要：完整覆盖 seq 1-10 的阶段决策与结论。',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 120, outputTokens: 30 },
          }
        },
      },
      { idleAfterMs: 20, minEntries: 6, minTokens: 500, keepTailEntries: 4, keepTailUserTurns: 2 },
    )

    try {
      compressor.schedule()
      await waitForCondition(() => mergeLlmCalls === 1)
      await waitForCondition(() => store.readCompressions(DEVICE_HOST_ID).length === 2)
      const afterSpans = store.readCompressions(DEVICE_HOST_ID)
      expect(afterSpans.map(s => [s.startSeq, s.endSeq])).toEqual([
        [1, 10],
        [11, 16],
      ])
      // 原始 transcript.jsonl 绝不被改写
      expect(store.readAllTranscript(DEVICE_HOST_ID)).toEqual(transcriptBefore)
    } finally {
      compressor.stop()
    }
  })

  it('absorbs isolated 2-seq micro-span into shorter adjacent span and upgrades historical deterministic spans with idle cap', async () => {
    const entries = makeTurnEntries(15, 60) // seq 1..30
    // 孤立 2-seq 微碎片 [17..18] 两侧分别为较长 [1..16]（16 seq）与较短 [19..24]（6 seq）
    const spansWithOrphan = [
      { startSeq: 1, endSeq: 16, summary: 'det-long', createdAt: '2026-12-14T01:00:00.000Z', source: 'deterministic' as const },
      { startSeq: 17, endSeq: 18, summary: 'micro-2seq', createdAt: '2026-12-14T01:01:00.000Z', source: 'deterministic' as const },
      { startSeq: 19, endSeq: 24, summary: 'det-short', createdAt: '2026-12-14T01:02:00.000Z', source: 'deterministic' as const },
      { startSeq: 25, endSeq: 30, summary: 'det-tail', createdAt: '2026-12-14T01:03:00.000Z', source: 'deterministic' as const },
    ]
    const groups = selectAdjacentMicroSpanGroups(spansWithOrphan, entries)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ startSeq: 17, endSeq: 24 })

    // 限量挑选待升级 deterministic span（排除已被微碎片合并覆盖的 [17..24]，且最多取 1 段）
    const upgrades = selectDeterministicUpgradeSpans(spansWithOrphan, entries, {
      maxCount: 1,
      excludeRanges: groups,
    })
    expect(upgrades.map(s => [s.startSeq, s.endSeq])).toEqual([[25, 30]])

    // 存量无 source 字段的历史截断摘要也可被选中升级，而已有 source: 'llm' 的段被排除
    const legacySpans = [
      { startSeq: 1, endSeq: 10, summary: 'legacy-no-source-old', createdAt: '2026-12-10T01:00:00.000Z' },
      { startSeq: 11, endSeq: 20, summary: 'already-llm', createdAt: '2026-12-10T02:00:00.000Z', source: 'llm' as const },
      { startSeq: 21, endSeq: 30, summary: 'legacy-no-source-new', createdAt: '2026-12-10T03:00:00.000Z' },
    ]
    const legacyUpgrades = selectDeterministicUpgradeSpans(legacySpans, entries, { maxCount: 2 })
    expect(legacyUpgrades.map(s => [s.startSeq, s.endSeq])).toEqual([
      [1, 10],
      [21, 30],
    ])

    // 端到端验证：空闲窗口同时吸收孤立 2-seq 碎片并限量将 1 段 deterministic 摘要升级为 llm
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-14T01:00:00.000Z')
    for (const entry of entries) store.appendTranscriptEntry(meta, entry)
    store.writeCompressions(DEVICE_HOST_ID, spansWithOrphan)

    let llmCalls = 0
    let idleRounds = 0
    let firstRoundSnapshot: Array<[number, number, string | undefined]> = []
    const compressor = new HostIdleCompressor(
      makeIdleCompressorDeps(
        store,
        async () => {
          llmCalls += 1
          return {
            text: `LLM 重摘要升级结果 #${llmCalls}：已完整保留关键任务与结论。`,
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 100, outputTokens: 25 },
          }
        },
        {
          emit: (_hostId, _scope, ev) => {
            if (ev.type !== 'summary_updated') return
            idleRounds += 1
            if (idleRounds === 1) {
              firstRoundSnapshot = store
                .readCompressions(DEVICE_HOST_ID)
                .map(s => [s.startSeq, s.endSeq, s.source])
            }
          },
        },
      ),
      { idleAfterMs: 25, maxDeterministicUpgradesPerIdle: 1 },
    )

    try {
      compressor.schedule()
      await waitForCondition(() => idleRounds === 1)
      expect(firstRoundSnapshot).toEqual([
        [1, 16, 'deterministic'],
        [17, 24, 'llm'],
        [25, 30, 'llm'],
      ])
      // 剩余 [1..16] 会在下一个空闲周期自动续约升级完毕，随后停止调度
      await waitForCondition(() => idleRounds === 2 && !compressor.hasPendingTimer())
      expect(llmCalls).toBe(3)
      expect(
        store.readCompressions(DEVICE_HOST_ID).map(s => [s.startSeq, s.endSeq, s.source]),
      ).toEqual([
        [1, 16, 'llm'],
        [17, 24, 'llm'],
        [25, 30, 'llm'],
      ])
    } finally {
      compressor.stop()
    }
  })

  it('auto-continues in idle batches (2 + 2 + 1) to upgrade all 5 deterministic spans without new messages, then stops', async () => {
    const entries = makeTurnEntries(15, 60) // seq 1..30
    const spans = Array.from({ length: 5 }, (_, idx) => ({
      startSeq: idx * 6 + 1,
      endSeq: idx * 6 + 6,
      summary: `legacy-det-${idx + 1}`,
      createdAt: `2026-12-14T01:0${idx}:00.000Z`,
      source: 'deterministic' as const,
    }))
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-14T01:00:00.000Z')
    for (const entry of entries) store.appendTranscriptEntry(meta, entry)
    store.writeCompressions(DEVICE_HOST_ID, spans)

    let llmCalls = 0
    const upgradedCountsPerRound: number[] = []
    const compressor = new HostIdleCompressor(
      makeIdleCompressorDeps(
        store,
        async () => {
          llmCalls += 1
          return {
            text: `LLM 续约升级摘要 #${llmCalls}：已保留关键结论与待办。`,
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 100, outputTokens: 25 },
          }
        },
        {
          emit: (_hostId, _scope, ev) => {
            if (ev.type !== 'summary_updated') return
            const llmCount = store
              .readCompressions(DEVICE_HOST_ID)
              .filter(s => s.source === 'llm').length
            upgradedCountsPerRound.push(llmCount)
          },
        },
      ),
      { idleAfterMs: 15 },
    )

    try {
      compressor.schedule()
      await waitForCondition(() => upgradedCountsPerRound.length === 3)
      // 默认每轮最多升级 2 个：累计进度应为 2 -> 4 -> 5
      expect(upgradedCountsPerRound).toEqual([2, 4, 5])
      expect(llmCalls).toBe(5)
      expect(store.readCompressions(DEVICE_HOST_ID).every(s => s.source === 'llm')).toBe(true)
      // 全部消化完毕后无残留定时器，且重复 schedule 不会空转
      await waitForCondition(() => !compressor.hasPendingTimer())
      expect(compressor.hasPendingTimer()).toBe(false)
      compressor.schedule()
      expect(compressor.hasPendingTimer()).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(llmCalls).toBe(5)
    } finally {
      compressor.stop()
    }
  })

  it('stops auto-continuation immediately when LLM summarization falls back to deterministic (anti-spin)', async () => {
    const entries = makeTurnEntries(15, 60) // seq 1..30
    const spans = Array.from({ length: 5 }, (_, idx) => ({
      startSeq: idx * 6 + 1,
      endSeq: idx * 6 + 6,
      summary: `legacy-det-${idx + 1}`,
      createdAt: `2026-12-14T01:0${idx}:00.000Z`,
      source: 'deterministic' as const,
    }))
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-14T01:00:00.000Z')
    for (const entry of entries) store.appendTranscriptEntry(meta, entry)
    store.writeCompressions(DEVICE_HOST_ID, spans)

    let llmCalls = 0
    const compressor = new HostIdleCompressor(
      makeIdleCompressorDeps(store, async () => {
        llmCalls += 1
        // 返回空文本使 summarizeSpanWithLlm 降级为 source: 'deterministic'
        return {
          text: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 80, outputTokens: 0 },
        }
      }),
      { idleAfterMs: 15 },
    )

    try {
      compressor.schedule()
      await waitForCondition(() => llmCalls === 2)
      await new Promise(resolve => setTimeout(resolve, 80))
      // 无进展时必须立即停止续约，绝不空转重调度
      expect(llmCalls).toBe(2)
      expect(compressor.hasPendingTimer()).toBe(false)
      expect(store.readCompressions(DEVICE_HOST_ID).every(s => s.source === 'deterministic')).toBe(
        true,
      )
    } finally {
      compressor.stop()
    }
  })

  it('coordinates DCP compression and Dreaming serially without concurrency and aborts Dreaming on cancel()', async () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-14T01:00:00.000Z')
    for (const entry of makeTurnEntries(6, 400)) {
      store.appendTranscriptEntry(meta, entry)
    }

    const timeline: string[] = []
    let activeCount = 0
    let maxConcurrent = 0
    let dreamRouteUsed = ''

    const baseDeps = makeIdleCompressorDeps(store, async (route, req) => {
      activeCount += 1
      maxConcurrent = Math.max(maxConcurrent, activeCount)
      const isDream = req.systemPrefix.includes('Dreaming')
      timeline.push(isDream ? 'dream:start' : 'dcp:start')
      if (isDream) dreamRouteUsed = route.model
      await new Promise(resolve => setTimeout(resolve, 25))
      timeline.push(isDream ? 'dream:end' : 'dcp:end')
      activeCount -= 1
      if (isDream) {
        return {
          text: JSON.stringify({
            noop: false,
            ops: [
              {
                op: 'upsert_topic',
                scope: 'global',
                slug: 'idle-dream-rule',
                title: '空闲巩固规则',
                summary: 'DCP 之后串行巩固',
                origin: 'explicit',
                confidence: 0.95,
                body: '- 确认 DCP 与 Dreaming 严格互斥串行',
              },
            ],
            dreamSummary: '串行巩固完成',
          }),
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 60 },
        }
      }
      return {
        text: '压缩摘要：保留关键结论。',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 40 },
      }
    })

    // 写入显式 inbox 触发快速轨，并配置独立的 Dream 低成本模型覆盖路由
    baseDeps.memoryStore.appendInboxNote(
      { kind: 'global' },
      { content: '记住 DCP 与 Dreaming 必须互斥串行', explicit: true },
    )

    const compressor = new HostIdleCompressor(
      {
        ...baseDeps,
        resolveDreamLlmRoute: () => ({
          ok: true,
          route: {
            providerId: 'cheap',
            providerName: 'Cheap',
            model: 'cheap-dream-model',
            protocol: 'openai-chat',
            endpointUrl: 'https://cheap.example.com/v1/chat/completions',
            apiKey: 'sk-cheap',
            contextWindow: 32_000,
          },
        }),
      },
      {
        idleAfterMs: 10,
        minEntries: 4,
        minTokens: 500,
        dream: {
          enabled: true,
          thresholds: { idleExplicitMs: 15, idlePeriodicMs: 30, explicitCooldownMs: 0 },
        },
      },
    )

    try {
      compressor.schedule()
      expect(compressor.hasPendingDreamTimer()).toBe(true)
      await waitForCondition(() => baseDeps.memoryStore.readTopic({ kind: 'global' }, 'idle-dream-rule') !== null)
      expect(maxConcurrent).toBe(1)
      expect(dreamRouteUsed).toBe('cheap-dream-model')
      expect(timeline).toEqual(['dcp:start', 'dcp:end', 'dream:start', 'dream:end'])

      // 再次验证 cancel() 能立即清理 Dream 定时器
      compressor.schedule()
      expect(compressor.hasPendingDreamTimer()).toBe(true)
      compressor.cancel()
      expect(compressor.hasPendingDreamTimer()).toBe(false)
    } finally {
      compressor.stop()
    }
  })

  it('meta-compresses old cold spans during idle window without mutating transcript.jsonl and keeps legacy spans compatible', async () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-01T00:00:00.000Z')
    // 写入 140 条原始 transcript（14 段 × 10 seq），确保合并后原始记录完好无损
    for (let i = 1; i <= 140; i += 1) {
      store.appendTranscriptEntry(
        meta,
        i % 2 === 1
          ? { at: '2026-12-10T01:00:00.000Z', kind: 'user', text: `原始消息 #${i}` }
          : { at: '2026-12-10T01:00:01.000Z', kind: 'assistant', text: `原始回复 #${i}`, origin: 'user' },
      )
    }
    const existingSpans = Array.from({ length: 14 }, (_, idx) => ({
      startSeq: idx * 10 + 1,
      endSeq: (idx + 1) * 10,
      summary: `历史阶段 ${idx + 1}：已完成核心任务与验证。`,
      createdAt: `2026-12-${String(idx + 1).padStart(2, '0')}T08:00:00.000Z`,
      // 模拟存量无 source 字段与 llm 字段混存
      ...(idx >= 2 ? { source: 'llm' as const } : {}),
    }))
    store.writeCompressions(DEVICE_HOST_ID, existingSpans)
    const priorCompressedAt = '2026-12-14T08:00:00.000Z'
    store.updateMeta({ kind: 'device' }, '2026-12-14T08:00:00.000Z', cur => ({
      ...cur,
      compression: { ...cur.compression, lastCompressedAt: priorCompressedAt },
    }))

    const selected = selectColdMetaCompressionGroup(existingSpans)
    expect(selected).not.toBeNull()
    expect(selected?.startSeq).toBe(1)
    expect(selected?.endSeq).toBe(60)
    expect(selected?.spans).toHaveLength(6)

    const metaPrompts: string[] = []
    const deps = makeIdleCompressorDeps(store, async (_route, req) => {
      const msg = req.messages[0]?.role === 'user' ? req.messages[0].content : ''
      metaPrompts.push(msg)
      return {
        text: '二级冷摘要里程碑 [seq:1-60]：汇总前 6 阶段核心交付与关键决策，无未决阻塞。',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 120, outputTokens: 45 },
      }
    })
    const compressor = new HostIdleCompressor(deps, {
      idleAfterMs: 10,
      minEntries: 100,
      minTokens: 999_999,
      maxDeterministicUpgradesPerIdle: 0,
      dream: { enabled: false },
    })

    try {
      compressor.schedule()
      await waitForCondition(() => store.readCompressions(DEVICE_HOST_ID).length === 9)
      const afterSpans = store.readCompressions(DEVICE_HOST_ID)
      expect(afterSpans).toHaveLength(9)
      expect(afterSpans[0]).toMatchObject({
        startSeq: 1,
        endSeq: 60,
        source: 'llm',
      })
      expect(afterSpans[0]?.summary).toContain('二级冷摘要里程碑 [seq:1-60]')
      // 最近 8 段原样保留
      expect(afterSpans.slice(1).map(s => s.startSeq)).toEqual([61, 71, 81, 91, 101, 111, 121, 131])
      expect(metaPrompts).toHaveLength(1)
      // 仅合并历史冷段时不应覆写 lastCompressedAt，避免吞掉近期 archiveDigests
      expect(store.readMeta(DEVICE_HOST_ID)?.compression.lastCompressedAt).toBe(priorCompressedAt)
      // 原始 transcript.jsonl 完好无损
      expect(store.readAllTranscript(DEVICE_HOST_ID)).toHaveLength(140)
    } finally {
      compressor.stop()
    }
  })

  it('accounts for real wire-journal.jsonl tokens in idle eligibility and meta.compression recalculation', async () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-28T01:00:00.000Z')
    const emptyBoard = extractCompactLiveBoardSnapshot({
      generatedAt: '2026-12-28T01:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
    })

    // 写入 6 轮极短 transcript（仅看 transcript < 1K tokens，旧实现会永不触发空闲压缩）
    // 但每轮在 wire-journal.jsonl 中携带 4K+ tokens 的真实 tool_result
    for (let t = 1; t <= 6; t += 1) {
      const u = store.appendTranscriptEntry(meta, {
        at: '2026-12-28T01:00:00.000Z',
        kind: 'user',
        text: `查任务 ${t}`,
      })
      const a = store.appendTranscriptEntry(meta, {
        at: '2026-12-28T01:00:05.000Z',
        kind: 'assistant',
        text: `已查看 ${t}`,
        origin: 'user',
        toolCalls: [
          {
            callId: `c-${t}`,
            name: 'get_task_detail',
            inputJson: `{"chatId":"t-${t}"}`,
            outputText: '大体积工具输出'.repeat(600),
          },
        ],
      })
      store.appendWireTurn(DEVICE_HOST_ID, {
        turnSeq: u.seq,
        endSeq: a.seq,
        epoch: 1,
        at: '2026-12-28T01:00:05.000Z',
        isBaseline: t === 1,
        boardSnapshot: emptyBoard,
        messages: [
          { role: 'user', content: `查任务 ${t}` },
          {
            role: 'assistant',
            text: '',
            toolCalls: [{ callId: `c-${t}`, name: 'get_task_detail', input: { chatId: `t-${t}` }, rawInputJson: `{"chatId":"t-${t}"}` }],
          },
          {
            role: 'user_tool_results',
            results: [{ callId: `c-${t}`, name: 'get_task_detail', content: '大体积工具输出'.repeat(600) }],
          },
          { role: 'assistant', text: `已查看 ${t}`, toolCalls: [] },
        ],
      })
    }

    const entries = store.readTranscriptSinceSeq(DEVICE_HOST_ID, 0)
    const wireRecords = store.readWireJournal(DEVICE_HOST_ID)

    // 1. 不传入 wireTurns 时仅按截断后的 transcript 估算，低于 6K 门槛
    const withoutWire = selectIdleCompressionRanges(entries, [])
    expect(withoutWire.estimatedTokens).toBeLessThan(6_000)
    expect(withoutWire.eligible).toBe(false)

    // 2. 传入 wireTurns 后准确计入真实未压缩 token，突破 6K 门槛并触发空闲压缩
    const withWire = selectIdleCompressionRanges(entries, [], { wireTurns: wireRecords })
    expect(withWire.estimatedTokens).toBeGreaterThan(20_000)
    expect(withWire.eligible).toBe(true)

    // 3. 执行 HostIdleCompressor 后：前 4 轮被压缩，重算 meta.compression 时保留计入剩余 2 轮活跃 wireTurns 的真实 token
    let compressedCalls = 0
    const compressor = new HostIdleCompressor(
      makeIdleCompressorDeps(store, async () => {
        compressedCalls += 1
        return {
          text: '空闲压缩摘要：前 4 轮任务排查结论已归档。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 40 },
        }
      }),
      { idleAfterMs: 10, dream: { enabled: false } },
    )

    try {
      compressor.schedule()
      await waitForCondition(() => compressedCalls === 1 && store.readCompressions(DEVICE_HOST_ID).length > 0)
      const updatedMeta = store.readMeta(DEVICE_HOST_ID)!
      // 剩余 2 轮（seq 9..12）在 wire-journal 中各含 >6K tokens，重算面板估算必须显著高于纯 transcript 估算（>10K）
      expect(updatedMeta.compression.estimatedTokens).toBeGreaterThan(10_000)
    } finally {
      compressor.stop()
    }
  })

  it('sanitizes credentials and proxyEnv secrets in metaSpanSummarizer and skips cold zone (< activeSpanStartSeq) in HostIdleCompressor', async () => {
    const proxyEnv = { HTTP_PROXY: 'http://user:MetaProxySecret99@proxy.internal:8080' }
    const sensitiveSpans = [
      {
        startSeq: 1,
        endSeq: 10,
        summary: '配置代理 http://user:MetaProxySecret99@proxy.internal:8080 与令牌 ghp_mock_meta_1234567890abcdef',
        createdAt: '2026-12-01T08:00:00.000Z',
        source: 'llm' as const,
      },
      {
        startSeq: 11,
        endSeq: 20,
        summary: '验证 password="MetaTopSecret88" 且记录裸值 MetaProxySecret99，PR#661 已合并',
        createdAt: '2026-12-02T08:00:00.000Z',
        source: 'llm' as const,
      },
    ]

    let capturedReq: LlmStreamRequest | undefined
    const llmRes = await summarizeMetaSpansWithLlm({
      spans: sensitiveSpans,
      route: BASE_ROUTE,
      proxyEnv,
      streamImpl: async (_route, req) => {
        capturedReq = req
        return {
          text: '阶段里程碑：已完成代理配置，回显 ghp_mock_meta_1234567890abcdef 与 MetaProxySecret99，PR#661 已合并。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 80, outputTokens: 30 },
        }
      },
    })
    expect(capturedReq?.systemPrefix).toContain('严禁在摘要中保留任何密码')
    const sentPrompt = capturedReq?.messages[0]?.role === 'user' ? capturedReq.messages[0].content : ''
    for (const secret of ['MetaProxySecret99', 'ghp_mock_meta_1234567890abcdef', 'MetaTopSecret88']) {
      expect(sentPrompt).not.toContain(secret)
      expect(llmRes.summary).not.toContain(secret)
    }
    expect(llmRes.summary).toContain('PR#661')

    const fallbackRes = await summarizeMetaSpansWithLlm({
      spans: sensitiveSpans,
      route: BASE_ROUTE,
      proxyEnv,
      streamImpl: async () => {
        throw new Error('connect failed http://user:MetaProxySecret99@proxy.internal:8080')
      },
    })
    expect(fallbackRes.source).toBe('deterministic')
    expect(fallbackRes.fallbackReason).not.toContain('MetaProxySecret99')
    expect(fallbackRes.summary).not.toContain('MetaProxySecret99')
    expect(fallbackRes.summary).not.toContain('ghp_mock_meta_1234567890abcdef')
    expect(buildDeterministicMetaSpanSummary(sensitiveSpans)).not.toContain('ghp_mock_meta_1234567890abcdef')

    // activeSpanStartSeq > 0 时，二级冷摘要跳过冷锚点前的全部冷段，不空跑 LLM
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-28T01:00:00.000Z')
    for (let i = 1; i <= 140; i += 1) {
      store.appendTranscriptEntry(
        meta,
        i % 2 === 1
          ? { at: '2026-12-28T01:00:00.000Z', kind: 'user', text: `msg ${i}` }
          : { at: '2026-12-28T01:00:01.000Z', kind: 'assistant', text: `reply ${i}`, origin: 'user' },
      )
    }
    const spans14 = Array.from({ length: 14 }, (_, idx) => ({
      startSeq: idx * 10 + 1,
      endSeq: (idx + 1) * 10,
      summary: `阶段 ${idx + 1}：已完成核心交付。`,
      createdAt: `2026-12-${String(idx + 1).padStart(2, '0')}T08:00:00.000Z`,
      source: 'llm' as const,
    }))
    store.writeCompressions(DEVICE_HOST_ID, spans14)
    store.updateMeta({ kind: 'device' }, '2026-12-28T02:00:00.000Z', cur => ({
      ...cur,
      activeSpanStartSeq: 91,
    }))

    let llmCalls = 0
    const compressor = new HostIdleCompressor(
      makeIdleCompressorDeps(store, async () => {
        llmCalls += 1
        return { text: 'should not be called', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 10 } }
      }),
      {
        idleAfterMs: 10,
        minEntries: 100,
        minTokens: 999_999,
        maxDeterministicUpgradesPerIdle: 0,
        dream: { enabled: false },
      },
    )
    try {
      compressor.schedule()
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(llmCalls).toBe(0)
      expect(store.readCompressions(DEVICE_HOST_ID)).toHaveLength(14)
    } finally {
      compressor.stop()
    }
  })
})
