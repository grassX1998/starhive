import { describe, expect, it, vi } from 'vitest'

import type { BrokerEvtBody, HostAgentScope, HostAgentTranscriptEntry } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import {
  HostIdleCompressor,
  replaceMergedSpanGroup,
  selectAdjacentMicroSpanGroups,
  selectDeterministicUpgradeSpans,
  selectIdleCompressionRanges,
} from './idleCompression.js'
import { HostAgentManager } from './manager.js'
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
            const onAbort = (): void => {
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
            setTimeout(
              () =>
                resolve({
                  text: '这条过期的空闲摘要绝不应被落盘',
                  toolCalls: [],
                  stopReason: 'end_turn',
                  usage: { inputTokens: 100, outputTokens: 20 },
                }),
              500,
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
      expect(elapsedMs).toBeLessThan(350)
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
        idleAfterMs: 120,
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
      await new Promise(resolve => setTimeout(resolve, 60))
      // 未满 120ms 再次发消息：应取消上一次定时器，不破坏活跃期缓存
      await manager.sendUserMessageAndWait(scope, '活跃交互 2')
      expect(summarizeCalls).toBe(0)

      await new Promise(resolve => setTimeout(resolve, 60))
      expect(summarizeCalls).toBe(0)

      // 持续空闲超过 120ms 后才触发一次
      await waitForCondition(() => summarizeCalls === 1)
      expect(store.readCompressions(DEVICE_HOST_ID)).toHaveLength(1)
    } finally {
      manager.stop()
    }
  })

  it('invokes wired onIdleReview callback on HostAgentManager when idle window elapses', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'device' }
    let idleReviewCalls = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
      publishEvent: () => true,
      idleCompression: {
        idleAfterMs: 60,
        minEntries: 50,
        minTokens: 99_999,
      },
      onIdleReview: () => {
        idleReviewCalls += 1
      },
      streamImpl: async (): Promise<LlmStreamResponse> => ({
        text: '已收到，记住了。',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 80, outputTokens: 10 },
      }),
    })

    try {
      await manager.sendUserMessageAndWait(scope, '记住以后发布前先跑 verify')
      await waitForCondition(() => idleReviewCalls === 1)
      expect(idleReviewCalls).toBe(1)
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
          proposals: { list: () => [] } as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['proposals'],
          taskBridge: {} as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['taskBridge'],
          buildStateBoard: async () => ({
            scope: { kind: 'device' },
            generatedAt: '2026-12-09T01:10:00.000Z',
            activeTasks: [],
            pendingDecisions: [],
            pendingProposalsCount: 0,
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
              pendingProposalsCount: 0,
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
        proposals: { list: () => [] } as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['proposals'],
        taskBridge: {} as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['taskBridge'],
        buildStateBoard: async () => ({
          scope: { kind: 'device' },
          generatedAt: '2026-12-09T02:00:00.000Z',
          activeTasks: [],
          pendingDecisions: [],
          pendingProposalsCount: 0,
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
          pendingProposalsCount: 0,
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

  it('wires HostAgentManagerOptions.onIdleReview into HostIdleCompressor and invokes it after idle window', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-review' }
    let idleReviewCalls = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-review'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
      publishEvent: () => true,
      idleCompression: {
        idleAfterMs: 30,
        minEntries: 10,
        minTokens: 50_000,
      },
      onIdleReview: () => {
        idleReviewCalls += 1
      },
      streamImpl: async (): Promise<LlmStreamResponse> => ({
        text: '收到，已记录。',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 10 },
      }),
    })

    try {
      const res = await manager.sendUserMessageAndWait(scope, '记住以后发布前先跑 verify')
      expect(res.ok).toBe(true)
      await waitForCondition(() => idleReviewCalls === 1)
      expect(idleReviewCalls).toBe(1)
    } finally {
      manager.stop()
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
    const compressor = new HostIdleCompressor(
      {
        store,
        proposals: { list: () => [] } as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['proposals'],
        taskBridge: {} as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['taskBridge'],
        buildStateBoard: async () => ({
          scope: { kind: 'device' },
          generatedAt: '2026-12-14T02:00:00.000Z',
          activeTasks: [],
          pendingDecisions: [],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
        }),
        listManagedProjects: () => [],
        listCrons: () => [],
        resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
        now: () => new Date('2026-12-14T02:00:00.000Z'),
        ensureMeta: () => meta,
        emit: () => undefined,
        buildSummary: async m => ({
          hostId: m.hostId,
          scope: { kind: 'device' },
          title: m.title,
          turnState: 'idle',
          modelSelection: m.modelSelection,
          activeTasksCount: 0,
          pendingDecisionsCount: 0,
          pendingProposalsCount: 0,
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
            text: `LLM 重摘要升级结果 #${llmCalls}：已完整保留关键任务与结论。`,
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 100, outputTokens: 25 },
          }
        },
      },
      { idleAfterMs: 80, maxDeterministicUpgradesPerIdle: 1 },
    )

    try {
      compressor.schedule()
      await waitForCondition(() => llmCalls === 2)
      await waitForCondition(() => store.readCompressions(DEVICE_HOST_ID).length === 3)
      const after = store.readCompressions(DEVICE_HOST_ID)
      expect(after.map(s => [s.startSeq, s.endSeq, s.source])).toEqual([
        [1, 16, 'deterministic'],
        [17, 24, 'llm'],
        [25, 30, 'llm'],
      ])
    } finally {
      compressor.stop()
    }
  })

  it('auto-continues idle rounds to drain remaining deterministic spans without new messages, stops spinning on LLM failure, and cancels cleanly', async () => {
    const makeTestCompressor = (
      store: HostAgentStore,
      meta: ReturnType<HostAgentStore['ensureMeta']>,
      streamImpl: NonNullable<ConstructorParameters<typeof HostIdleCompressor>[0]['streamImpl']>,
      idleAfterMs = 20,
    ): HostIdleCompressor =>
      new HostIdleCompressor(
        {
          store,
          proposals: { list: () => [] } as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['proposals'],
          taskBridge: {} as unknown as ConstructorParameters<typeof HostIdleCompressor>[0]['taskBridge'],
          buildStateBoard: async () => ({
            scope: { kind: 'device' },
            generatedAt: '2026-12-15T02:00:00.000Z',
            activeTasks: [],
            pendingDecisions: [],
            pendingProposalsCount: 0,
            enabledCronsCount: 0,
          }),
          listManagedProjects: () => [],
          listCrons: () => [],
          resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
          now: () => new Date('2026-12-15T02:00:00.000Z'),
          ensureMeta: () => meta,
          emit: () => undefined,
          buildSummary: async m => ({
            hostId: m.hostId,
            scope: { kind: 'device' },
            title: m.title,
            turnState: 'idle',
            modelSelection: m.modelSelection,
            activeTasksCount: 0,
            pendingDecisionsCount: 0,
            pendingProposalsCount: 0,
            enabledCronsCount: 0,
            compression: m.compression,
            lastSeq: m.lastSeq,
            updatedAt: m.updatedAt,
          }),
          isStopped: () => false,
          isDraining: () => false,
          isBusy: () => false,
          streamImpl,
        },
        { idleAfterMs, maxDeterministicUpgradesPerIdle: 2 },
      )

    const entries = makeTurnEntries(25, 40) // seq 1..50
    const fiveDeterministicSpans = Array.from({ length: 5 }, (_, i) => ({
      startSeq: i * 10 + 1,
      endSeq: (i + 1) * 10,
      summary: `det-${i + 1}`,
      createdAt: '2026-12-14T01:00:00.000Z',
      source: 'deterministic' as const,
    }))

    // 1. 5 条待升级 span（单轮上限 2 条）：无新消息时自动跨 3 轮排空并停止续约
    const root1 = makeRoot()
    const store1 = new HostAgentStore(root1)
    const meta1 = store1.ensureMeta({ kind: 'device' }, '2026-12-14T01:00:00.000Z')
    for (const entry of entries) store1.appendTranscriptEntry(meta1, entry)
    store1.writeCompressions(DEVICE_HOST_ID, fiveDeterministicSpans)

    let drainCalls = 0
    const drainCompressor = makeTestCompressor(store1, meta1, async () => {
      drainCalls += 1
      return {
        text: `LLM 排空升级 #${drainCalls}：已完整归档阶段结论。`,
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 20 },
      }
    })
    try {
      drainCompressor.schedule()
      await waitForCondition(
        () => store1.readCompressions(DEVICE_HOST_ID).every(s => s.source === 'llm'),
      )
      expect(drainCalls).toBe(5)
      expect(drainCompressor.hasPendingTimer()).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(drainCalls).toBe(5)
    } finally {
      drainCompressor.stop()
    }

    // 2. LLM 持续失败导致本轮无正向升级进展（upgradedSpans.length === 0）：不得无限自续约空转
    const root2 = makeRoot()
    const store2 = new HostAgentStore(root2)
    const meta2 = store2.ensureMeta({ kind: 'device' }, '2026-12-14T01:00:00.000Z')
    for (const entry of entries) store2.appendTranscriptEntry(meta2, entry)
    store2.writeCompressions(DEVICE_HOST_ID, fiveDeterministicSpans)

    let failCalls = 0
    const failCompressor = makeTestCompressor(store2, meta2, async () => {
      failCalls += 1
      throw new Error('upstream timeout')
    })
    try {
      failCompressor.schedule()
      await waitForCondition(() => failCalls === 2)
      await new Promise(resolve => setTimeout(resolve, 70))
      expect(failCalls).toBe(2)
      expect(failCompressor.hasPendingTimer()).toBe(false)
    } finally {
      failCompressor.stop()
    }

    // 3. 续约定时器挂起后调用 cancel() 能干净取消，不再执行下一轮
    const root3 = makeRoot()
    const store3 = new HostAgentStore(root3)
    const meta3 = store3.ensureMeta({ kind: 'device' }, '2026-12-14T01:00:00.000Z')
    for (const entry of entries) store3.appendTranscriptEntry(meta3, entry)
    store3.writeCompressions(DEVICE_HOST_ID, fiveDeterministicSpans)

    let cancelCalls = 0
    const cancelCompressor = makeTestCompressor(
      store3,
      meta3,
      async () => {
        cancelCalls += 1
        return {
          text: `LLM 排空升级 #${cancelCalls}：已完整归档关键任务与阶段结论。`,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20 },
        }
      },
      60,
    )
    try {
      cancelCompressor.schedule()
      await waitForCondition(() => cancelCompressor.hasPendingTimer() && cancelCalls === 2)
      cancelCompressor.cancel()
      expect(cancelCompressor.hasPendingTimer()).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 120))
      expect(cancelCalls).toBe(2)
    } finally {
      cancelCompressor.stop()
    }
  })
})
