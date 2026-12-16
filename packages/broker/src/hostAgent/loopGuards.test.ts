import { describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { runHostAgentLoop } from './loop.js'
import {
  accumulateStepUsage,
  canonicalizeJson,
  resolveTurnFallbackText,
} from './loopGuards.js'
import type { HostToolDefinition, LlmStreamRequest, LlmStreamResponse } from './types.js'

const TEST_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'mock',
  providerName: 'Mock',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://mock.local/v1/messages',
  apiKey: 'sk-test',
  model: 'claude-mock',
  contextWindow: 128_000,
}

function makeReadTool(
  name: string,
  handler: (input: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>,
): HostToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object' },
    resultKind: 'snapshot',
    allowInEventTurn: true,
    execute: handler,
  }
}

function makeLogger(): { logger: Logger; warn: ReturnType<typeof vi.fn> } {
  const warn = vi.fn()
  const noop = vi.fn()
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn,
    error: noop,
  }
  return { logger, warn }
}

function toolUseResponse(
  callId: string,
  name: string,
  input: Record<string, unknown>,
): LlmStreamResponse {
  return {
    text: '',
    toolCalls: [{ callId, name, input, rawInputJson: JSON.stringify(input) }],
    stopReason: 'tool_use',
    usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 100 },
  }
}

describe('loopGuards 纯函数契约', () => {
  it('canonicalizeJson 忽略对象键顺序并对嵌套结构保持稳定', () => {
    expect(canonicalizeJson({ b: 2, a: { y: 1, x: 2 } })).toBe(
      canonicalizeJson({ a: { x: 2, y: 1 }, b: 2 }),
    )
    expect(canonicalizeJson({ a: [1, 2] })).not.toBe(canonicalizeJson({ a: [2, 1] }))
  })

  it.each([
    ['max_steps', false, '最大步数上限'],
    ['loop_broken', false, '重复调用或连续工具报错'],
    ['max_tokens', false, '输出长度上限'],
    ['empty_fallback', false, '未返回正文内容'],
    ['normal', true, '已中止'],
  ] as const)('resolveTurnFallbackText(%s, %s) 返回准确兜底文案', (kind, aborted, expected) => {
    const text = resolveTurnFallbackText(kind, aborted)
    expect(text).toContain(expected)
    expect(text).not.toBe('（已完成）')
  })

  it('accumulateStepUsage 按协议区分末步上下文水位并累计步数', () => {
    const anthropicTotal = { inputTokens: 0, outputTokens: 0 }
    accumulateStepUsage(
      anthropicTotal,
      { inputTokens: 100, outputTokens: 20, cacheReadTokens: 400, cacheWriteTokens: 50 },
      'anthropic-messages',
    )
    accumulateStepUsage(
      anthropicTotal,
      { inputTokens: 150, outputTokens: 30, cacheReadTokens: 600 },
      'anthropic-messages',
    )
    expect(anthropicTotal).toEqual({
      inputTokens: 250,
      outputTokens: 50,
      cacheReadTokens: 1000,
      cacheWriteTokens: 50,
      steps: 2,
      lastInputTokens: 750,
    })

    const openaiTotal = { inputTokens: 0, outputTokens: 0 }
    accumulateStepUsage(
      openaiTotal,
      { inputTokens: 800, outputTokens: 40, cacheReadTokens: 500 },
      'openai-chat',
    )
    expect(openaiTotal).toEqual({
      inputTokens: 800,
      outputTokens: 40,
      cacheReadTokens: 500,
      steps: 1,
      lastInputTokens: 800,
    })
  })
})

describe('runHostAgentLoop P0/P1/P2 行为契约', () => {
  it('撞 maxSteps 上限时注入软提醒并强制执行无工具收尾步，消费末步 tool_result', async () => {
    const { logger, warn } = makeLogger()
    const requests: LlmStreamRequest[] = []
    let callNum = 0

    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '逐项检查' }],
      tools: [makeReadTool('check', async input => ({ text: `ok-${String(input.id)}` }))],
      signal: new AbortController().signal,
      maxSteps: 3,
      logger,
      streamImpl: async (_route, req) => {
        requests.push({ ...req, messages: [...req.messages] })
        callNum += 1
        if (callNum <= 3) return toolUseResponse(`c${callNum}`, 'check', { id: callNum })
        return {
          text: '已汇总 3 项检查结果。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 500, outputTokens: 60 },
        }
      },
    })

    expect(res.stopKind).toBe('max_steps')
    expect(res.steps).toBe(4)
    expect(res.text).toBe('已汇总 3 项检查结果。')
    expect(res.usage.steps).toBe(4)
    expect(res.usage.lastInputTokens).toBe(500)

    // 第 1 步 (steps === maxSteps - 2 = 1) 的 tool_result 应附加软提醒
    const step2Msgs = requests[1]!.messages
    const firstToolResult = step2Msgs.find(m => m.role === 'user_tool_results')
    expect(firstToolResult?.role === 'user_tool_results' && firstToolResult.results[0]?.content).toContain(
      '系统提醒',
    )

    // 第 4 步（强制收尾步）必须禁用工具，且能看到第 3 步的 tool_result
    const finalReq = requests[3]!
    expect(finalReq.tools).toEqual([])
    expect(
      finalReq.messages.some(
        m => m.role === 'user_tool_results' && m.results.some(r => r.content.includes('ok-3')),
      ),
    ).toBe(true)
    expect(warn).toHaveBeenCalled()
  })

  it('同参重复调用连续第 2 次拦截提醒，连续拦截 >= 2 次提前熔断并进入无工具收尾步', async () => {
    const exec = vi.fn(async () => ({ text: 'same-data' }))
    let step = 0
    const seenToolCounts: number[] = []

    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '查状态' }],
      tools: [makeReadTool('get_status', exec)],
      signal: new AbortController().signal,
      maxSteps: 8,
      streamImpl: async (_route, req) => {
        seenToolCounts.push(req.tools.length)
        step += 1
        if (step === 1) return toolUseResponse('c1', 'get_status', { a: 1, b: 2 })
        if (step === 2) return toolUseResponse('c2', 'get_status', { b: 2, a: 1 })
        if (step === 3) return toolUseResponse('c3', 'get_status', { a: 1, b: 2 })
        return {
          text: '已停止重复查询并汇总。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 300, outputTokens: 40 },
        }
      },
    })

    expect(exec).toHaveBeenCalledTimes(1)
    expect(res.stopKind).toBe('loop_broken')
    expect(res.steps).toBe(4)
    expect(seenToolCounts).toEqual([1, 1, 1, 0])
    expect(res.toolCalls[1]?.isError).toBe(true)
    expect(res.toolCalls[1]?.outputText).toContain('已拦截重复调用')
    expect(res.text).toBe('已停止重复查询并汇总。')
  })

  it('连续 3 步全工具报错提前熔断并执行无工具收尾步', async () => {
    let step = 0
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '查接口' }],
      tools: [makeReadTool('probe', async () => ({ text: 'timeout', isError: true }))],
      signal: new AbortController().signal,
      maxSteps: 10,
      streamImpl: async (_route, req) => {
        step += 1
        if (step <= 3) return toolUseResponse(`e${step}`, 'probe', { n: step })
        expect(req.tools).toEqual([])
        return {
          text: '连续报错已终止。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 200, outputTokens: 30 },
        }
      },
    })

    expect(res.stopKind).toBe('loop_broken')
    expect(res.steps).toBe(4)
    expect(res.text).toBe('连续报错已终止。')
  })

  it('stopReason === max_tokens 触发 1 次无工具续写，仍截断时标记 max_tokens', async () => {
    const { logger, warn } = makeLogger()
    let step = 0
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '写长文' }],
      tools: [makeReadTool('noop', async () => ({ text: 'ok' }))],
      signal: new AbortController().signal,
      logger,
      streamImpl: async (_route, req) => {
        step += 1
        if (step === 1) {
          return {
            text: '前半段内容',
            toolCalls: [],
            stopReason: 'max_tokens',
            usage: { inputTokens: 300, outputTokens: 8192 },
          }
        }
        expect(req.tools).toEqual([])
        return {
          text: '后半段仍被截断',
          toolCalls: [],
          stopReason: 'max_tokens',
          usage: { inputTokens: 600, outputTokens: 8192 },
        }
      },
    })

    expect(res.steps).toBe(2)
    expect(res.stopKind).toBe('max_tokens')
    expect(res.text).toBe('前半段内容\n\n后半段仍被截断')
    expect(warn).toHaveBeenCalled()
  })

  it('自然结束但无正文时标记 empty_fallback', async () => {
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: new AbortController().signal,
      streamImpl: async () => ({
        text: '   ',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 0 },
      }),
    })

    expect(res.stopKind).toBe('empty_fallback')
    expect(res.tailText).toBe('')
  })
})
