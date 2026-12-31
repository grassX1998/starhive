import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { HostAgentScope, HostAgentTranscriptEntry } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { HostLlmError } from './llmClient.js'
import {
  buildPrunedLlmMessages,
  computeContextBudgets,
  estimateLlmMessageTokens,
  estimateTokens,
  estimateToolsTokens,
} from './contextPruner.js'
import {
  extractKeyToolArgs,
  readTranscriptHistory,
  searchTranscriptHistory,
  searchTranscriptHistorySnippets,
} from './historyRecall.js'
import { runHostAgentLoop } from './loop.js'
import { HostAgentManager } from './manager.js'
import {
  buildDeterministicSpanSummary,
  findUncoveredSeqRanges,
  mergeCompressionSpan,
  summarizeSpanWithLlm,
} from './spanSummarizer.js'
import {
  DEFAULT_HARD_BUDGET_TOKENS,
  DEFAULT_SOFT_BUDGET_TOKENS,
  DEVICE_HOST_ID,
  DEVICE_HOST_SCOPE,
  HostAgentStore,
  resolveAdaptiveSoftBudgetTokens,
} from './store.js'
import { readTranscriptTailPage, updateHostCacheDiagnostics } from './storeHelpers.js'
import { extractCompactLiveBoardSnapshot } from './stateDelta.js'
import { finalizeTurnCompression, selectManualCompressTargetEndSeq } from './turnCompression.js'
import { useTempRoots } from './testFixtures.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import type { HostToolDefinition, LlmStreamRequest, LlmStreamResponse } from './types.js'
import { HierarchicalMemoryStore } from '../memory/index.js'

const makeRoot = useTempRoots('starhive-host-comp-')

const BASE_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-magpie',
  contextWindow: 128_000,
}

describe('Host Agent Context Compression, Budget & Recall Optimization', () => {
  it('uses LLM semantic summary first and falls back to improved deterministic summary on failure', async () => {
    const entries: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-07T01:00:00.000Z', kind: 'user', text: '请帮我跟进支付超时修复 PR#88' },
      {
        seq: 2,
        at: '2026-12-07T01:00:05.000Z',
        kind: 'assistant',
        text: '已查看任务详情，CI 全部通过，等待合并。',
        origin: 'user',
        toolCalls: [
          {
            callId: 'c1',
            name: 'get_task_detail',
            inputJson: '{"chatId":"task-pay-88"}',
            outputText: '{"ci":"passed"}',
          },
        ],
      },
    ]

    // 1. LLM 语义摘要成功：兼容 thinking/reasoning 路由（不传 temperature，maxTokens>=2048，timeoutMs>=45_000）
    let capturedReq: LlmStreamRequest | undefined
    const llmRes = await summarizeSpanWithLlm({
      entries,
      startSeq: 1,
      endSeq: 2,
      route: BASE_ROUTE,
      streamImpl: async (_route, req) => {
        capturedReq = req
        return {
          text: '任务 task-pay-88（PR#88 支付超时修复）CI 已通过，待最终合并。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 80, outputTokens: 25 },
        }
      },
    })
    expect(llmRes.source).toBe('llm')
    expect(llmRes.fallbackReason).toBeUndefined()
    expect(llmRes.summary).toContain('PR#88')
    expect(capturedReq?.temperature).toBeUndefined()
    expect(capturedReq?.maxTokens).toBeGreaterThanOrEqual(2048)
    expect(capturedReq?.timeoutMs).toBeGreaterThanOrEqual(45_000)

    // 2. LLM 抛错时自动降级到改进版确定性摘要并记录 fallbackReason
    const fallbackRes = await summarizeSpanWithLlm({
      entries,
      startSeq: 1,
      endSeq: 2,
      route: BASE_ROUTE,
      streamImpl: async () => {
        throw new HostLlmError('HTTP 400: thinking requires default temperature', 400)
      },
    })
    expect(fallbackRes.source).toBe('deterministic')
    expect(fallbackRes.fallbackReason).toContain('HTTP 400')
    expect(fallbackRes.summary).toContain('用户诉求/决策')
    expect(fallbackRes.summary).toContain('get_task_detail(chatId=task-pay-88)')
    expect(fallbackRes.summary).toBe(buildDeterministicSpanSummary(entries, 1, 2))
  })

  it('compressNow only compresses uncovered ranges without overwriting existing high-quality spans', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-a' }
    const llmPrompts: string[] = []

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
      publishEvent: () => true,
      streamImpl: async (_route, req) => {
        const msg = req.messages[0]?.role === 'user' ? req.messages[0].content : ''
        llmPrompts.push(msg)
        return {
          text: 'LLM语义摘要：已完成阶段二联调并确认发布窗口，无未决阻塞。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 30 },
        }
      },
    })

    const meta = manager.store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-07T01:00:00.000Z')
    for (let i = 1; i <= 10; i += 1) {
      const at = `2026-12-07T01:00:${String(i).padStart(2, '0')}.000Z`
      if (i % 2 === 1) {
        manager.store.appendTranscriptEntry(meta, { at, kind: 'user', text: `第 ${i} 条历史消息内容` })
      } else {
        manager.store.appendTranscriptEntry(meta, {
          at,
          kind: 'assistant',
          text: `第 ${i} 条历史消息内容`,
          origin: 'user',
        })
      }
    }
    // 已有高质量分段 [1..3]
    manager.store.writeCompressions(meta.hostId, [
      {
        startSeq: 1,
        endSeq: 3,
        summary: '高质量已有分段一：已锁定架构边界与 PR#10 结论。',
        createdAt: '2026-12-07T01:00:03.000Z',
      },
    ])

    const res = await manager.compressNow(scope)
    const spans = manager.store.readCompressions(meta.hostId)
    expect(spans).toHaveLength(2)
    expect(spans[0]).toMatchObject({
      startSeq: 1,
      endSeq: 3,
      summary: '高质量已有分段一：已锁定架构边界与 PR#10 结论。',
    })
    expect(spans[1]?.startSeq).toBe(4)
    expect(spans[1]?.endSeq).toBe(6)
    expect(spans[1]?.source).toBe('llm')
    expect(spans[1]?.fallbackReason).toBeUndefined()
    expect(spans[1]?.summary).toContain('LLM语义摘要')
    expect(llmPrompts).toHaveLength(1)

    // 持久化 fallback 元数据：若下一次压缩降级为 deterministic，compressions.json 保留 source 与 fallbackReason
    manager.store.writeCompressions(meta.hostId, [
      ...spans,
      { startSeq: 7, endSeq: 8, summary: '降级摘要', createdAt: '2026-12-07T01:00:08.000Z', source: 'deterministic', fallbackReason: 'timeout' },
    ])
    const reloaded = manager.store.readCompressions(meta.hostId)
    expect(reloaded[2]).toMatchObject({ startSeq: 7, endSeq: 8, source: 'deterministic', fallbackReason: 'timeout' })
    expect(llmPrompts[0]).toContain('[seq:4-6]')
    expect(res.compression.compressedSpans).toBe(2)

    // 再次调用 compressNow，目标区间均已覆盖，不再重复调用 LLM
    await manager.compressNow(scope)
    expect(llmPrompts).toHaveLength(1)
    manager.stop()
  })

  it('skips duplicate auto-compression when compress_history succeeded in the same turn and recomputes estimatedTokens', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-a' }
    const smallRoute: ResolvedHostLlmRoute = { ...BASE_ROUTE, contextWindow: 8_000 }
    let llmCalls = 0

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: smallRoute }),
      publishEvent: () => true,
      streamImpl: async () => {
        llmCalls += 1
        if (llmCalls === 1) {
          return {
            text: '',
            toolCalls: [
              {
                callId: 'cmp-1',
                name: 'compress_history',
                input: {
                  startSeq: 1,
                  endSeq: 4,
                  summary: '主动压缩摘要：前两轮已完成需求澄清与任务派发，PR#7 已创建。',
                },
                rawInputJson:
                  '{"startSeq":1,"endSeq":4,"summary":"主动压缩摘要：前两轮已完成需求澄清与任务派发，PR#7 已创建。"}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 500, outputTokens: 40 },
          }
        }
        return {
          text: '已完成主动压缩并同步进展。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 400, outputTokens: 20 },
        }
      },
    })

    const meta = manager.store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-07T01:00:00.000Z')
    for (let i = 1; i <= 6; i += 1) {
      const at = `2026-12-07T01:00:${String(i).padStart(2, '0')}.000Z`
      const text = `超长历史背景第 ${i} 条：` + '中文内容细节说明'.repeat(220)
      if (i % 2 === 1) {
        manager.store.appendTranscriptEntry(meta, { at, kind: 'user', text })
      } else {
        manager.store.appendTranscriptEntry(meta, { at, kind: 'assistant', text, origin: 'user' })
      }
    }

    await manager.sendUserMessageAndWait(scope, '请压缩早期历史并总结')
    // 只调用了 2 次 LLM（step 1 + step 2），没有额外触发第 3 次自动压缩摘要 LLM 调用
    expect(llmCalls).toBe(2)
    const spans = manager.store.readCompressions(meta.hostId)
    expect(spans).toHaveLength(1)
    expect(spans[0]?.summary).toContain('主动压缩摘要')
    const agent = await manager.getAgent(scope)
    // 动态水位按 8000 contextWindow 计算，而不是硬编码 14000/24000
    expect(agent.summary.compression.hardBudgetTokens).toBeLessThan(8_000)
    expect(agent.summary.compression.softBudgetTokens).toBeLessThan(
      agent.summary.compression.hardBudgetTokens,
    )
    manager.stop()
  })

  it('counts ACTIVE_WINDOW_TURNS by user turns only, triggers auto-compress by soft token budget, and keeps prefix cache-stable', () => {
    // 1. 高频 system_event 不会把正常用户对话顶出活跃窗口
    const transcriptWithEvents: HostAgentTranscriptEntry[] = []
    let seq = 0
    for (let i = 1; i <= 3; i += 1) {
      transcriptWithEvents.push({
        seq: ++seq,
        at: '2026-12-07T01:00:00.000Z',
        kind: 'user',
        text: `用户关键决策 #${i}：` + '详细方案说明'.repeat(120),
      })
      transcriptWithEvents.push({
        seq: ++seq,
        at: '2026-12-07T01:00:02.000Z',
        kind: 'assistant',
        text: `已记录决策 #${i}`,
        origin: 'user',
      })
    }
    for (let e = 1; e <= 20; e += 1) {
      transcriptWithEvents.push({
        seq: ++seq,
        at: '2026-12-07T01:01:00.000Z',
        kind: 'system_event',
        source: 'task.status',
        summary: `后台状态事件 #${e}`,
      })
    }

    const lowTokenPruned = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript: transcriptWithEvents,
      compressions: [],
      liveTailMessage: '现在状态如何？',
      softBudgetTokens: 20_000,
      hardBudgetTokens: 32_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    // 未达 Token 软水位，绝不强行永久压缩
    expect(lowTokenPruned.shouldAutoCompress).toBe(false)
    const serialized = JSON.stringify(lowTokenPruned.messages)
    expect(serialized).toContain('用户关键决策 #1')
    expect(serialized).toContain('[seq:1]')

    // 2. 超过 12 轮极短对话但远低于软水位时，不触发自动压缩
    const shortManyTurns: HostAgentTranscriptEntry[] = []
    for (let t = 1; t <= 12; t += 1) {
      shortManyTurns.push({ seq: t * 2 - 1, at: '2026-12-07T01:00:00.000Z', kind: 'user', text: `hi ${t}` })
      shortManyTurns.push({
        seq: t * 2,
        at: '2026-12-07T01:00:01.000Z',
        kind: 'assistant',
        text: `ok ${t}`,
        origin: 'user',
      })
    }
    const shortPruned = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript: shortManyTurns,
      compressions: [],
      liveTailMessage: 'next',
      softBudgetTokens: 14_000,
      hardBudgetTokens: 24_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(shortPruned.shouldAutoCompress).toBe(false)

    // 3. 历史投影保真度（保留关键入参）+ 跨轮前缀字节级稳定（提升 Prompt Cache 命中率）
    const baseHistory: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-07T01:00:00.000Z', kind: 'user', text: '查一下任务和提案' },
      {
        seq: 2,
        at: '2026-12-07T01:00:05.000Z',
        kind: 'assistant',
        text: '查询完成。',
        origin: 'user',
        toolCalls: [
          {
            callId: 'c1',
            name: 'get_task_detail',
            inputJson: '{"chatId":"task-abc-9"}',
            outputText: '{"status":"running","branch":"feat/cache"}',
          },
          {
            callId: 'c2',
            name: 'toggle_cron',
            inputJson: '{"jobId":"cron-42","title":"优化缓存"}',
            outputText: '{"ok":true}',
          },
        ],
      },
      { seq: 3, at: '2026-12-07T01:01:00.000Z', kind: 'system_event', source: 'ci', summary: 'CI 通过' },
    ]
    const turnA = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: baseHistory,
      compressions: [],
      liveTailMessage: '第4轮输入',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const turnB = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: [
        ...baseHistory,
        { seq: 4, at: '2026-12-07T01:02:00.000Z', kind: 'user', text: '第4轮输入' },
        { seq: 5, at: '2026-12-07T01:02:02.000Z', kind: 'assistant', text: '第4轮回复', origin: 'user' },
        { seq: 6, at: '2026-12-07T01:03:00.000Z', kind: 'user', text: '第5轮输入' },
        { seq: 7, at: '2026-12-07T01:03:02.000Z', kind: 'assistant', text: '第5轮回复', origin: 'user' },
      ],
      compressions: [],
      liveTailMessage: '第6轮输入',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    // 验证保留关键入参
    const assistantMsgA = turnA.messages[1]
    expect(assistantMsgA?.role).toBe('assistant')
    if (assistantMsgA?.role === 'assistant') {
      expect(assistantMsgA.text).toContain('get_task_detail(chatId=task-abc-9)')
      expect(assistantMsgA.text).toContain('toggle_cron(jobId=cron-42, title=优化缓存)')
    }
    // 验证前两段历史消息跨 3 轮后字节级恒定
    expect(turnB.messages[0]).toEqual(turnA.messages[0])
    expect(turnB.messages[1]).toEqual(turnA.messages[1])

    // 4. tools Schema 纳入预算与 estimatedTokens
    const sampleTools = [
      {
        name: 'create_task',
        description: '创建隔离 Worktree 任务并派发给引擎执行',
        inputSchema: {
          type: 'object',
          properties: { title: { type: 'string' }, prompt: { type: 'string' } },
        },
      },
    ]
    const withTools = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: baseHistory,
      compressions: [],
      liveTailMessage: 'hello',
      tools: sampleTools,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const withoutTools = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: baseHistory,
      compressions: [],
      liveTailMessage: 'hello',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(withTools.stats.estimatedTokens).toBe(
      withoutTools.stats.estimatedTokens + estimateToolsTokens(sampleTools),
    )
  })

  it('computes dynamic soft/hard budgets from contextWindow and protects multi-step loop budget', async () => {
    expect(computeContextBudgets(undefined)).toEqual({
      softBudgetTokens: DEFAULT_SOFT_BUDGET_TOKENS,
      hardBudgetTokens: DEFAULT_HARD_BUDGET_TOKENS,
    })
    const b32k = computeContextBudgets(32_000)
    const b200k = computeContextBudgets(200_000)
    expect(b32k.softBudgetTokens).toBeLessThan(b32k.hardBudgetTokens)
    expect(b32k.hardBudgetTokens).toBeLessThan(32_000)
    expect(b200k.hardBudgetTokens).toBeGreaterThan(b32k.hardBudgetTokens)

    // 单轮多步循环预算保护：连续 3 步返回超大工具结果时，后续步骤自动收缩早期 tool_result 且保持配对
    let step = 0
    const seenTokenTotals: number[] = []
    const hardBudgetTokens = 1_600
    const tools: HostToolDefinition[] = [
      {
        name: 'get_task_detail',
        description: 'detail',
        inputSchema: { type: 'object' },
        resultKind: 'detail',
        allowInEventTurn: true,
        execute: async () => ({ text: '详细日志输出内容_'.repeat(350) }),
      },
    ]

    const result = await runHostAgentLoop({
      hostId: 'project:demo',
      scope: { kind: 'project', projectPath: '/repo/demo' },
      origin: 'user',
      route: BASE_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [
        { role: 'user', content: '早期历史消息：' + '背景'.repeat(120) },
        { role: 'assistant', text: '收到早期背景', toolCalls: [] },
        { role: 'user', content: '请连续检查 2 个任务详情' },
      ],
      tools,
      hardBudgetTokens,
      signal: new AbortController().signal,
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        step += 1
        const totalTokens =
          estimateTokens(req.systemPrefix) +
          estimateToolsTokens(req.tools) +
          req.messages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0)
        seenTokenTotals.push(totalTokens)
        if (step <= 2) {
          return {
            text: `第 ${step} 步查询`,
            toolCalls: [
              { callId: `c-${step}`, name: 'get_task_detail', input: {}, rawInputJson: '{}' },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 100, outputTokens: 15 },
          }
        }
        return {
          text: '全部检查完毕。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 15 },
        }
      },
    })

    expect(result.aborted).toBe(false)
    expect(result.steps).toBe(3)
    expect(seenTokenTotals[1]!).toBeLessThanOrEqual(hardBudgetTokens + 80)
    expect(seenTokenTotals[2]!).toBeLessThanOrEqual(hardBudgetTokens + 80)
  })

  it('supports read_history, Chinese/OR scored search_history with toolCalls snippets, and duplicate/overlap compress_history checks', async () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-a' }
    const meta = store.ensureMeta(scope, '2026-12-07T01:00:00.000Z')

    store.appendTranscriptEntry(meta, {
      at: '2026-12-07T01:00:01.000Z',
      kind: 'user',
      text: '我们需要排查数据库连接池耗尽的问题',
    })
    store.appendTranscriptEntry(meta, {
      at: '2026-12-07T01:00:02.000Z',
      kind: 'assistant',
      text: '已创建诊断任务，稍后同步结果。',
      origin: 'user',
      toolCalls: [
        {
          callId: 't1',
          name: 'create_task',
          inputJson: '{"title":"修复连接池泄漏","chatId":"task-pool-7"}',
          outputText: '已创建 worktree task-pool-7，错误码 ERR_POOL_EXHAUSTED ' + '填充'.repeat(800),
        },
      ],
    })
    store.appendTranscriptEntry(meta, {
      at: '2026-12-07T01:00:03.000Z',
      kind: 'user',
      text: '另外顺便看一下前端样式打包速度',
    })

    const all = store.readAllTranscript(meta.hostId)

    // 1. 中文子串 + OR 打分 + toolCalls 扫描 + 精简片段
    const cnHits = searchTranscriptHistorySnippets(all, '连接池耗尽', 5)
    expect(cnHits.length).toBeGreaterThanOrEqual(1)
    expect(cnHits[0]?.seq).toBe(1)
    expect(cnHits[0]?.snippet.length).toBeLessThanOrEqual(260)

    const toolHits = searchTranscriptHistorySnippets(all, 'ERR_POOL_EXHAUSTED 不存在的词', 5)
    expect(toolHits).toHaveLength(1)
    expect(toolHits[0]?.seq).toBe(2)
    expect(toolHits[0]?.matchedTools?.[0]).toContain('create_task')
    expect(toolHits[0]?.snippet).toContain('ERR_POOL_EXHAUSTED')
    // 兼容接口 searchTranscriptHistory 也支持 OR 打分
    expect(searchTranscriptHistory(all, '连接池 样式打包', 5).map(e => e.seq)).toEqual([1, 2, 3])

    // 2. read_history 工具直连按区间读取原文 + 截断提示
    const readRes = readTranscriptHistory(all, 1, 3, { maxEntries: 2 })
    expect(readRes.entries.map(e => e.seq)).toEqual([1, 2])
    expect(readRes.truncated).toBe(true)
    expect(readRes.nextStartSeq).toBe(3)

    // 3. compress_history 重复覆盖拒绝 & 部分重叠明确提示 & read_history/search_history 工具调用
    const compressHistory = vi.fn((hostId: string, startSeq: number, endSeq: number, summary: string) => {
      const existing = store.readCompressions(hostId)
      const next = [...existing, { startSeq, endSeq, summary, createdAt: '2026-12-07T01:05:00.000Z' }]
      store.writeCompressions(hostId, next)
      return { spans: next.length }
    })
    const backend = { compressHistory } as unknown as HostToolsBackend
    const tools = buildHostControlTools(scope, store, backend)
    const ctx = {
      hostId: meta.hostId,
      scope,
      origin: 'user' as const,
      signal: new AbortController().signal,
      currentSeq: 8,
    }

    const readTool = tools.find(t => t.name === 'read_history')!
    const readToolOut = await readTool.execute({ startSeq: 1, endSeq: 2 }, ctx)
    expect(readToolOut.isError).toBeUndefined()
    expect(readToolOut.text).toContain('数据库连接池耗尽')

    const searchTool = tools.find(t => t.name === 'search_history')!
    const searchToolOut = await searchTool.execute({ query: 'ERR_POOL_EXHAUSTED' }, ctx)
    expect(searchToolOut.isError).toBeUndefined()
    expect(searchToolOut.text).toContain('ERR_POOL_EXHAUSTED')
    expect(searchToolOut.text.length).toBeLessThan(1_000)

    const compressTool = tools.find(t => t.name === 'compress_history')!
    const firstOk = await compressTool.execute(
      {
        startSeq: 1,
        endSeq: 4,
        summary: '已完成数据库连接池耗尽排查并创建诊断任务 task-pool-7。',
      },
      ctx,
    )
    expect(firstOk.isError).toBeUndefined()

    // 完全覆盖 -> 拒绝重复压缩
    const dupErr = await compressTool.execute(
      {
        startSeq: 1,
        endSeq: 4,
        summary: '重复压缩同一区间，应该被拒绝并返回明确提示。',
      },
      ctx,
    )
    expect(dupErr.isError).toBe(true)
    expect(dupErr.text).toContain('完全覆盖')

    // 部分重叠 -> 返回明确重叠提示
    const overlapRes = await compressTool.execute(
      {
        startSeq: 3,
        endSeq: 6,
        summary: '包含连接池诊断任务 task-pool-7 与前端打包排查需求。',
      },
      ctx,
    )
    expect(overlapRes.isError).toBeUndefined()
    expect(overlapRes.text).toContain('重叠')

    // 工具参数提取 & 未覆盖区间辅助函数 sanity check
    expect(extractKeyToolArgs('{"chatId":"c1","jobId":"j2","extra":{}}')).toBe(
      'chatId=c1, jobId=j2',
    )
    expect(
      findUncoveredSeqRanges(
        all,
        [{ startSeq: 1, endSeq: 1, summary: 's1', createdAt: '2026-12-07T01:00:00.000Z' }],
        3,
      ),
    ).toEqual([{ startSeq: 2, endSeq: 3 }])
  })

  it('tightens softBudgetTokens to 24k-32k on consecutive high-input 0-Cache turns and restores on cache hit', () => {
    const baseSoft = 104_000
    const hard = 160_000
    let diag = updateHostCacheDiagnostics(null, {
      inputTokens: 45_000,
      cacheReadTokens: 0,
      at: '2026-12-14T01:00:00.000Z',
    })
    expect(resolveAdaptiveSoftBudgetTokens(baseSoft, hard, diag)).toBe(baseSoft)

    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 50_000,
      cacheReadTokens: 0,
      at: '2026-12-14T01:01:00.000Z',
    })
    expect(resolveAdaptiveSoftBudgetTokens(baseSoft, hard, diag)).toBe(32_000)

    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 52_000,
      cacheReadTokens: 0,
      at: '2026-12-14T01:02:00.000Z',
    })
    expect(resolveAdaptiveSoftBudgetTokens(baseSoft, hard, diag)).toBe(28_000)
    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 55_000,
      cacheReadTokens: 0,
      at: '2026-12-14T01:03:00.000Z',
    })
    expect(resolveAdaptiveSoftBudgetTokens(baseSoft, hard, diag)).toBe(24_000)

    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 20_000,
      cacheReadTokens: 15_000,
      at: '2026-12-14T01:04:00.000Z',
    })
    expect(resolveAdaptiveSoftBudgetTokens(baseSoft, hard, diag)).toBe(baseSoft)
  })

  it('keeps active compressed spans append-only immutable without rewriting prior headers when new spans append', () => {
    const entries: HostAgentTranscriptEntry[] = Array.from({ length: 14 }, (_, idx) => {
      const seq = idx + 1
      const at = `2026-12-14T01:${String(seq).padStart(2, '0')}:00.000Z`
      return seq % 2 === 1
        ? { seq, at, kind: 'user', text: `第 ${seq} 条用户消息` }
        : { seq, at, kind: 'assistant', text: `第 ${seq} 条助手回复`, origin: 'user' }
    })
    const twoSpans = [
      { startSeq: 1, endSeq: 4, summary: '阶段一：完成网关接入', createdAt: '2026-12-14T01:00:00.000Z' },
      { startSeq: 5, endSeq: 8, summary: '阶段二：完成权限校验', createdAt: '2026-12-14T01:01:00.000Z' },
    ]
    const threeSpans = [
      ...twoSpans,
      { startSeq: 9, endSeq: 10, summary: '阶段三：完成告警收敛', createdAt: '2026-12-14T01:02:00.000Z' },
    ]
    const before = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: entries,
      compressions: twoSpans,
      liveTailMessage: '请汇报当前状态',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const after = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: entries,
      compressions: threeSpans,
      liveTailMessage: '请汇报当前状态',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    // 活跃热压缩段不改写前序首行计数，不生成动态 [历史阶段索引 ... 共 N 段]
    expect(JSON.stringify(after.messages)).not.toContain('[历史阶段索引')
    // 前 2 段（4 条消息，去除随末段移动的 cacheBreakpoint 元数据）内容 100% 字节恒定
    const stripBp = (msgs: typeof before.messages) =>
      msgs.map(m => (m.role === 'user_tool_results' ? m : { ...m, cacheBreakpoint: undefined }))
    expect(stripBp(after.messages.slice(0, 4))).toEqual(stripBp(before.messages.slice(0, 4)))
    expect(after.messages[4]).toEqual({
      role: 'user',
      content: '[历史阶段折叠 seq:9-10] 阶段三：完成告警收敛',
    })
    expect(after.messages[5]).toEqual({
      role: 'assistant',
      text: '已记录。',
      toolCalls: [],
      cacheBreakpoint: true,
    })
  })

  it('reads transcript tail pages identically to full-file scan across chunk boundaries and corrupt lines', () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-14T01:00:00.000Z')
    for (let i = 1; i <= 18; i += 1) {
      const at = `2026-12-14T01:${String(i).padStart(2, '0')}:00.000Z`
      const text = `中文消息🔥第${i}轮_${'内容片段'.repeat(25)}`
      store.appendTranscriptEntry(
        meta,
        i % 2 === 1
          ? { at, kind: 'user', text }
          : { at, kind: 'assistant', text, origin: 'user' },
      )
    }
    const transcriptFile = join(store.dirFor(DEVICE_HOST_ID), 'transcript.jsonl')
    appendFileSync(transcriptFile, '\n{corrupt-json-line\n\n', 'utf8')

    const all = store.readAllTranscript(DEVICE_HOST_ID)
    expect(all).toHaveLength(18)

    const tailSmallChunk = readTranscriptTailPage(transcriptFile, 5, undefined, 300)
    expect(tailSmallChunk).toEqual({ entries: all.slice(-5), hasMore: true })
    expect(store.readTranscriptPage(DEVICE_HOST_ID, { limit: 5 })).toEqual({
      entries: all.slice(-5),
      hasMore: true,
    })

    const beforePage = readTranscriptTailPage(transcriptFile, 4, 10, 300)
    const expectedBefore = all.filter(item => item.seq < 10)
    expect(beforePage).toEqual({
      entries: expectedBefore.slice(-4),
      hasMore: expectedBefore.length > 4,
    })
    expect(store.readTranscriptPage(DEVICE_HOST_ID, { beforeSeq: 10, limit: 4 })).toEqual(beforePage)

    expect(store.readTranscriptPage(DEVICE_HOST_ID, { limit: 50 })).toEqual({
      entries: all,
      hasMore: false,
    })
  })

  it('sanitizes credentials across LLM summary, deterministic fallback, error reason, and mergeCompressionSpan', async () => {
    const secrets = [
      'ghp_mock_test_1234567890abcdef',
      'sk-ant-mock-test-1234567890abcd',
      'ProxyPass123!',
      'TopSecret99',
      'Abc#9876',
      'BareProxyPwd777',
    ]
    const entries: HostAgentTranscriptEntry[] = [
      {
        seq: 1,
        at: '2026-12-23T01:00:00.000Z',
        kind: 'user',
        text: '配置代理 http://proxyuser:ProxyPass123!@proxy.internal:8080，密码 `ProxyPass123!`，代理密码：Abc#9876',
      },
      {
        seq: 2,
        at: '2026-12-23T01:00:05.000Z',
        kind: 'assistant',
        text: '已验证 ghp_mock_test_1234567890abcdef 与 sk-ant-mock-test-1234567890abcd，password="TopSecret99"，密码校验通过、token 消耗 2048、PR#88 / chatId=task-pay-88',
        origin: 'user',
      },
    ]
    const proxyEnv = {
      HTTP_PROXY: 'http://proxyuser:BareProxyPwd777@proxy.internal:8080',
      NO_PROXY: 'localhost,127.0.0.1',
    }

    let capturedReq: LlmStreamRequest | undefined
    const llmRes = await summarizeSpanWithLlm({
      entries,
      startSeq: 1,
      endSeq: 2,
      route: BASE_ROUTE,
      proxyEnv,
      streamImpl: async (_route, req) => {
        capturedReq = req
        return {
          text: '已完成代理配置，密码 `ProxyPass123!`，代理密码：Abc#9876，password="TopSecret99"，Token ghp_mock_test_1234567890abcdef / sk-ant-mock-test-1234567890abcd，裸值 BareProxyPwd777，localhost 可达，密码校验通过，PR#88 / chatId=task-pay-88。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 80, outputTokens: 40 },
        }
      },
    })

    expect(capturedReq?.systemPrefix).toContain('严禁在摘要中保留任何密码')
    const sentPrompt = capturedReq?.messages[0]?.role === 'user' ? capturedReq.messages[0].content : ''
    for (const secret of secrets) {
      expect(sentPrompt).not.toContain(secret)
      expect(llmRes.summary).not.toContain(secret)
    }
    expect(llmRes.source).toBe('llm')
    expect(llmRes.summary).toContain('localhost')
    expect(llmRes.summary).toContain('密码校验通过')
    expect(llmRes.summary).toContain('PR#88 / chatId=task-pay-88')

    // 降级路径与 fallbackReason 脱敏
    const fallbackRes = await summarizeSpanWithLlm({
      entries,
      startSeq: 1,
      endSeq: 2,
      route: BASE_ROUTE,
      proxyEnv,
      streamImpl: async () => {
        throw new Error('connect failed via http://proxyuser:BareProxyPwd777@proxy.internal:8080')
      },
    })
    expect(fallbackRes.source).toBe('deterministic')
    expect(fallbackRes.fallbackReason).not.toContain('BareProxyPwd777')
    for (const secret of secrets) {
      expect(fallbackRes.summary).not.toContain(secret)
      expect(buildDeterministicSpanSummary(entries, 1, 2)).not.toContain(secret)
    }
    expect(fallbackRes.summary).toContain('token 消耗 2048')

    // mergeCompressionSpan 兜底封堵 compress_history / micro_span_concat 旁路写入
    const merged = mergeCompressionSpan([], {
      startSeq: 1,
      endSeq: 2,
      summary: '主动压缩：密码 `ProxyPass123!`，代理密码：Abc#9876，已重置密码，PR#88',
      createdAt: '2026-12-23T01:01:00.000Z',
      fallbackReason: 'proxy error http://u:TopSecret99@proxy:8080',
    })
    expect(merged[0]?.summary).not.toContain('ProxyPass123!')
    expect(merged[0]?.summary).not.toContain('Abc#9876')
    expect(merged[0]?.summary).toContain('已重置密码，PR#88')
    expect(merged[0]?.fallbackReason).not.toContain('TopSecret99')
  })

  it('recomputes estimatedTokens after every turn without compression and advances activeSpanStartSeq on compressNow while preserving history recall', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-a' }
    const longReply = '本轮详尽回复内容：' + '关键架构分析与执行结论'.repeat(160)

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
      publishEvent: () => true,
      streamImpl: async () => ({
        text: longReply,
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 300, outputTokens: 200 },
      }),
    })

    // 1. 未触发压缩的普通轮次结束后，estimatedTokens 立即包含本轮刚落盘的 assistant 回复
    await manager.sendUserMessageAndWait(scope, '简短提问')
    const afterTurn1 = manager.store.readMeta(DEVICE_HOST_ID)!.compression.estimatedTokens
    expect(afterTurn1).toBeGreaterThan(estimateTokens(longReply))

    // 2. 预置 18 段压缩摘要后调用 compressNow，原子推进 activeSpanStartSeq 且保留 transcript 供检索
    const meta = manager.store.readMeta(DEVICE_HOST_ID)!
    const manySpans = Array.from({ length: 18 }, (_, i) => ({
      startSeq: i * 4 + 1,
      endSeq: i * 4 + 4,
      summary: `历史阶段 ${i + 1}：已完成子系统 ${i + 1} 回归测试。`,
      createdAt: '2026-12-28T01:00:00.000Z',
    }))
    manager.store.writeCompressions(meta.hostId, manySpans)
    await manager.compressNow(scope)
    const metaAfter = manager.store.readMeta(DEVICE_HOST_ID)!
    expect(metaAfter.activeSpanStartSeq).toBeGreaterThan(1)
    expect(manager.store.readAllTranscript(DEVICE_HOST_ID).length).toBeGreaterThanOrEqual(2)
    expect(
      searchTranscriptHistory(manager.store.readAllTranscript(DEVICE_HOST_ID), '简短提问'),
    ).toHaveLength(1)
    manager.stop()
  })

  it('aligns manual compressNow to turn boundaries (including 2-turn/4-entry wireTurns), reports compressedCount, preserves overlapping wireTurns, and skips aborted spans', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'device' }
    const emptyBoard = extractCompactLiveBoardSnapshot({
      generatedAt: '2026-12-29T07:00:00.000Z',
      scope,
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
    })

    // 1. 仅 2 轮（4 条记录）大 wireTurn 场景：compressNow 应压缩第 1 轮并返回 compressedCount=1，再次点击返回 0
    const llmCalls: string[] = []
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: BASE_ROUTE }),
      publishEvent: () => true,
      streamImpl: async (_route, req) => {
        llmCalls.push(req.messages[0]?.role === 'user' ? req.messages[0].content : '')
        return {
          text: 'LLM语义摘要：已完成首轮排查并记录结论，第二轮保留活跃上下文。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 80, outputTokens: 24 },
        }
      },
    })
    const meta = manager.store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-29T07:00:00.000Z')
    manager.store.appendTranscriptEntry(meta, { at: '2026-12-29T07:00:01.000Z', kind: 'user', text: '第 1 轮问题' })
    manager.store.appendTranscriptEntry(meta, { at: '2026-12-29T07:00:02.000Z', kind: 'assistant', text: '第 1 轮详细回复', origin: 'user' })
    manager.store.appendTranscriptEntry(meta, { at: '2026-12-29T07:01:01.000Z', kind: 'user', text: '第 2 轮问题' })
    manager.store.appendTranscriptEntry(meta, { at: '2026-12-29T07:01:02.000Z', kind: 'assistant', text: '第 2 轮详细回复', origin: 'user' })
    manager.store.appendWireTurn(DEVICE_HOST_ID, {
      turnSeq: 1,
      endSeq: 2,
      epoch: 1,
      at: '2026-12-29T07:00:02.000Z',
      isBaseline: true,
      boardSnapshot: emptyBoard,
      messages: [
        { role: 'user', content: '第 1 轮问题' },
        { role: 'assistant', text: '第 1 轮详细回复'.repeat(200), toolCalls: [] },
      ],
    })
    manager.store.appendWireTurn(DEVICE_HOST_ID, {
      turnSeq: 3,
      endSeq: 4,
      epoch: 1,
      at: '2026-12-29T07:01:02.000Z',
      isBaseline: false,
      boardSnapshot: emptyBoard,
      messages: [
        { role: 'user', content: '第 2 轮问题' },
        { role: 'assistant', text: '第 2 轮详细回复', toolCalls: [] },
      ],
    })

    const first = await manager.compressNow(scope)
    expect(first.compressedCount).toBe(1)
    expect(manager.store.readCompressions(DEVICE_HOST_ID).map(s => [s.startSeq, s.endSeq])).toEqual([[1, 2]])
    expect(manager.store.readWireJournal(DEVICE_HOST_ID).map(w => [w.turnSeq, w.endSeq])).toEqual([[3, 4]])

    const second = await manager.compressNow(scope)
    expect(second.compressedCount).toBe(0)
    expect(llmCalls).toHaveLength(1)

    // 2. 不劈裂单轮边界（含 system_event + assistant 组合）
    const sixEntries: HostAgentTranscriptEntry[] = [
      { seq: 414, at: '2026-12-29T07:19:00.000Z', kind: 'assistant', text: '旧回复', origin: 'user' },
      { seq: 415, at: '2026-12-29T07:19:10.000Z', kind: 'system_event', source: 'task.done', summary: '事件' },
      { seq: 416, at: '2026-12-29T07:19:20.000Z', kind: 'assistant', text: '事件回复', origin: 'event' },
      { seq: 417, at: '2026-12-29T07:20:00.000Z', kind: 'user', text: '追问' },
      { seq: 418, at: '2026-12-29T07:20:10.000Z', kind: 'assistant', text: '追问回复', origin: 'user' },
      { seq: 419, at: '2026-12-29T07:20:20.000Z', kind: 'system_event', source: 'task.done', summary: '新事件' },
    ]
    const cutSeq = selectManualCompressTargetEndSeq(sixEntries, [], [
      { turnSeq: 415, endSeq: 416, epoch: 7, at: '2026-12-29T07:19:20.000Z', isBaseline: false, boardSnapshot: emptyBoard, messages: [{ role: 'user', content: '事件' }] },
      { turnSeq: 417, endSeq: 418, epoch: 7, at: '2026-12-29T07:20:10.000Z', isBaseline: false, boardSnapshot: emptyBoard, messages: [{ role: 'user', content: '追问' }] },
    ])
    expect(cutSeq).toBe(416)

    // 3. 并发重叠 wireTurn 裁剪：覆盖 [411..413] 时保留重叠基线 [412..414]，全覆盖后再移除
    const store2 = new HostAgentStore(makeRoot())
    store2.appendWireTurn(DEVICE_HOST_ID, {
      turnSeq: 411, endSeq: 413, epoch: 6, at: '2026-12-29T07:18:47.000Z', isBaseline: false, boardSnapshot: emptyBoard,
      messages: [{ role: 'user', content: 'u411' }],
    })
    store2.appendWireTurn(DEVICE_HOST_ID, {
      turnSeq: 412, endSeq: 414, epoch: 7, at: '2026-12-29T07:19:34.000Z', isBaseline: true, boardSnapshot: emptyBoard,
      messages: [{ role: 'user', content: 'u412' }],
    })
    const partialPrune = store2.pruneWireJournalForCompressions(DEVICE_HOST_ID, [
      { startSeq: 411, endSeq: 413, summary: 's1', createdAt: '2026-12-29T07:23:57.000Z' },
    ])
    expect(partialPrune).toEqual({ removed: 1, remaining: 1 })
    expect(store2.readWireJournal(DEVICE_HOST_ID)[0]).toMatchObject({ turnSeq: 412, endSeq: 414, isBaseline: true })
    const fullPrune = store2.pruneWireJournalForCompressions(DEVICE_HOST_ID, [
      { startSeq: 411, endSeq: 413, summary: 's1', createdAt: '2026-12-29T07:23:57.000Z' },
      { startSeq: 414, endSeq: 416, summary: 's2', createdAt: '2026-12-29T07:24:10.000Z' },
    ])
    expect(fullPrune).toEqual({ removed: 1, remaining: 0 })

    // 4. finalizeTurnCompression 遇 AbortSignal 中止时不将 aborted 降级摘要落盘
    const abortCtrl = new AbortController()
    const abortRoot = makeRoot()
    const store3 = new HostAgentStore(abortRoot)
    const meta3 = store3.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-29T07:00:00.000Z')
    store3.appendTranscriptEntry(meta3, { at: '2026-12-29T07:00:01.000Z', kind: 'user', text: '消息 A' })
    store3.appendTranscriptEntry(meta3, { at: '2026-12-29T07:00:02.000Z', kind: 'assistant', text: '回复 A', origin: 'user' })
    await finalizeTurnCompression({
      hostId: DEVICE_HOST_ID,
      scope,
      store: store3,
      memoryStore: new HierarchicalMemoryStore(abortRoot),
      now: () => new Date('2026-12-29T07:05:00.000Z'),
      listManagedProjects: () => [],
      listCrons: () => [],
      latestBoard: { generatedAt: '2026-12-29T07:05:00.000Z', scope, activeTasks: [], pendingDecisions: [], enabledCronsCount: 0 },
      route: BASE_ROUTE,
      pruned: {
        messages: [],
        stats: meta3.compression,
        shouldAutoCompress: true,
        suggestedCompressRange: { startSeq: 1, endSeq: 2 },
      },
      exposedToolSchemas: [],
      softBudgetTokens: DEFAULT_SOFT_BUDGET_TOKENS,
      hardBudgetTokens: DEFAULT_HARD_BUDGET_TOKENS,
      priorMemory: '',
      loopToolCalls: [],
      aborted: false,
      signal: abortCtrl.signal,
      streamImpl: async () => {
        abortCtrl.abort()
        throw new Error('aborted by user')
      },
    })
    expect(store3.readCompressions(DEVICE_HOST_ID)).toEqual([])
    manager.stop()
  })

  it('keeps meta estimatedTokens faithful to active wire-journal in finalizeTurnCompression when pure-event window exceeds soft/hard budgets without persisted compression', async () => {
    const root = makeRoot()
    const scope: HostAgentScope = { kind: 'device' }
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-30T11:00:00.000Z')
    const emptyBoard = extractCompactLiveBoardSnapshot({
      generatedAt: '2026-12-30T11:00:00.000Z',
      scope,
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
    })

    for (let t = 1; t <= 3; t += 1) {
      const eEntry = store.appendTranscriptEntry(meta, {
        at: `2026-12-30T11:0${t}:00.000Z`,
        kind: 'system_event',
        source: 'task.completed',
        summary: `纯事件巡检 #${t}`,
      })
      const aEntry = store.appendTranscriptEntry(meta, {
        at: `2026-12-30T11:0${t}:05.000Z`,
        kind: 'assistant',
        text: `巡检响应 #${t}`,
        origin: 'event',
      })
      store.appendWireTurn(DEVICE_HOST_ID, {
        turnSeq: eEntry.seq,
        endSeq: aEntry.seq,
        epoch: 1,
        at: aEntry.at,
        isBaseline: t === 1,
        boardSnapshot: emptyBoard,
        messages: [
          { role: 'user', content: `【后台事件轮次】纯事件巡检 #${t}` },
          { role: 'assistant', text: '', toolCalls: [{ callId: `ev-${t}`, name: 'get_task_detail', input: { chatId: `t-${t}` }, rawInputJson: `{"chatId":"t-${t}"}` }] },
          { role: 'user_tool_results', results: [{ callId: `ev-${t}`, name: 'get_task_detail', content: `事件${t}详情：${'高密度状态板与任务诊断明细'.repeat(280)}` }] },
          { role: 'assistant', text: `巡检响应 #${t}`, toolCalls: [] },
        ],
      })
    }

    const stats = await finalizeTurnCompression({
      hostId: DEVICE_HOST_ID,
      scope,
      store,
      memoryStore: new HierarchicalMemoryStore(root),
      now: () => new Date('2026-12-30T11:10:00.000Z'),
      listManagedProjects: () => [],
      listCrons: () => [],
      latestBoard: { generatedAt: '2026-12-30T11:10:00.000Z', scope, activeTasks: [], pendingDecisions: [], enabledCronsCount: 0 },
      route: BASE_ROUTE,
      pruned: { messages: [], stats: meta.compression, shouldAutoCompress: false },
      exposedToolSchemas: [],
      softBudgetTokens: 8_000,
      hardBudgetTokens: 12_000,
      priorMemory: '',
      loopToolCalls: [],
      aborted: true,
      signal: new AbortController().signal,
    })

    // 未持久写入 compressions.json，estimatedTokens 必须如实反映全部 3 轮活跃 wireTurns（>18K），绝不因临时折叠或硬水位裁剪骤跌至 <=12K
    expect(store.readCompressions(DEVICE_HOST_ID)).toEqual([])
    expect(stats.estimatedTokens).toBeGreaterThan(18_000)
  })
})
