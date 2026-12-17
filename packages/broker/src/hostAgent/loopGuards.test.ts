import { describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { runHostAgentLoop } from './loop.js'
import {
  accumulateStepUsage,
  appendSoftLimitReminder,
  canonicalizeJson,
  HOST_AGENT_MAX_STEPS_ENV,
  resolveHostAgentMaxSteps,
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

  it.each([
    ['user', {}, 20],
    ['event', {}, 12],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '' }, 20],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '   ' }, 12],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: 'abc' }, 20],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '15.5' }, 12],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '20px' }, 20],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '25' }, 25],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '16' }, 16],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '4' }, 4],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '40' }, 40],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '3' }, 4],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '0' }, 4],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '-5' }, 4],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '41' }, 40],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '999' }, 40],
  ] as const)(
    'resolveHostAgentMaxSteps(%s, %j) => %d',
    (origin, env, expected) => {
      expect(resolveHostAgentMaxSteps(origin, env)).toBe(expected)
    },
  )

  it('appendSoftLimitReminder 在 steps === maxSteps - 2 时提示剩余 2 轮工具额度与后续总结规则', () => {
    const blocks = [{ callId: 'c1', name: 'check', content: 'ok' }]
    appendSoftLimitReminder(blocks, 18, 20)
    expect(blocks[0]?.content).toContain('18/20 轮工具调用')
    expect(blocks[0]?.content).toContain('剩余 2 轮工具调用额度')
    expect(blocks[0]?.content).toContain('直接进入最终总结')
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
  it('恰好第 maxSteps 步调工具后纯文本收尾时保持 normal（无假阳性上限提示）', async () => {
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

    expect(res.stopKind).toBe('normal')
    expect(res.steps).toBe(4)
    expect(res.text).toBe('已汇总 3 项检查结果。')
    expect(res.usage.steps).toBe(4)
    expect(res.usage.lastInputTokens).toBe(500)

    // 第 1 步 (steps === maxSteps - 2 = 1) 的 tool_result 应附加软提醒
    const step2Msgs = requests[1]!.messages
    const firstToolResult = step2Msgs.find(m => m.role === 'user_tool_results')
    expect(firstToolResult?.role === 'user_tool_results' && firstToolResult.results[0]?.content).toContain(
      '剩余 2 轮工具调用额度',
    )

    // 第 4 步（正常消费末步 tool_result）仍携带工具定义、不注入强制总结提示，且能看到第 3 步的 tool_result
    const graceReq = requests[3]!
    expect(graceReq.tools.map(t => t.name)).toEqual(['check'])
    expect(
      graceReq.messages.some(m => m.role === 'user' && m.content.includes('【系统收尾指令】')),
    ).toBe(false)
    expect(
      graceReq.messages.some(
        m => m.role === 'user_tool_results' && m.results.some(r => r.content.includes('ok-3')),
      ),
    ).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it('第 maxSteps+1 步仍试图调工具时拦截超额工具、丢弃未执行消息保持成对并强制无工具收尾为 max_steps', async () => {
    const { logger, warn } = makeLogger()
    const exec = vi.fn(async (input: Record<string, unknown>) => ({ text: `ok-${String(input.id)}` }))
    const requests: LlmStreamRequest[] = []
    let callNum = 0

    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '持续检查' }],
      tools: [makeReadTool('check', exec)],
      signal: new AbortController().signal,
      maxSteps: 3,
      logger,
      streamImpl: async (_route, req) => {
        requests.push({ ...req, messages: [...req.messages] })
        callNum += 1
        if (callNum <= 4) {
          return {
            ...toolUseResponse(`c${callNum}`, 'check', { id: callNum }),
            ...(callNum === 4 ? { text: '我再查一下第 4 项' } : {}),
          }
        }
        return {
          text: '已达上限，以上为前 3 项阶段性总结。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 600, outputTokens: 80 },
        }
      },
    })

    // 仅执行前 3 步工具，第 4 步超额工具绝不执行
    expect(exec).toHaveBeenCalledTimes(3)
    expect(res.toolCalls).toHaveLength(3)
    expect(res.stopKind).toBe('max_steps')
    expect(res.steps).toBe(5)
    expect(res.usage.steps).toBe(5)
    expect(res.text).toBe('已达上限，以上为前 3 项阶段性总结。')

    // 第 4 步正常带工具探测，第 5 步强制禁用工具并注入收尾指令
    expect(requests[3]!.tools.map(t => t.name)).toEqual(['check'])
    const finalReq = requests[4]!
    expect(finalReq.tools).toEqual([])
    expect(
      finalReq.messages.some(m => m.role === 'user' && m.content.includes('最大工具调用步数上限')),
    ).toBe(true)

    // 校验消息历史中 tool_use 与 tool_result 100% 严格成对，不包含被丢弃的第 4 步 c4
    for (let i = 0; i < res.newMessages.length; i += 1) {
      const msg = res.newMessages[i]!
      if (msg.role === 'assistant' && msg.toolCalls.length > 0) {
        const next = res.newMessages[i + 1]
        expect(next?.role).toBe('user_tool_results')
        if (next?.role === 'user_tool_results') {
          expect(next.results.map(r => r.callId)).toEqual(msg.toolCalls.map(c => c.callId))
        }
      }
    }
    expect(
      res.newMessages.some(
        m => m.role === 'assistant' && m.toolCalls.some(c => c.callId === 'c4'),
      ),
    ).toBe(false)
    expect(warn).toHaveBeenCalled()
  })

  it('未传 maxSteps 时按 origin 分级默认（user=20、event=12）执行上限', async () => {
    const runWithOrigin = async (origin: 'user' | 'event') => {
      let step = 0
      return await runHostAgentLoop({
        hostId: 'device:self',
        scope: { kind: 'device' },
        origin,
        route: TEST_ROUTE,
        systemPrefix: 'SYS',
        initialMessages: [{ role: 'user', content: 'run' }],
        tools: [makeReadTool('check', async input => ({ text: `ok-${String(input.id)}` }))],
        signal: new AbortController().signal,
        streamImpl: async (_route, req) => {
          step += 1
          if (req.tools.length > 0) return toolUseResponse(`c${step}`, 'check', { id: step })
          return {
            text: `done-${origin}`,
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 100, outputTokens: 20 },
          }
        },
      })
    }

    const prevEnv = process.env[HOST_AGENT_MAX_STEPS_ENV]
    delete process.env[HOST_AGENT_MAX_STEPS_ENV]
    try {
      const userRes = await runWithOrigin('user')
      const eventRes = await runWithOrigin('event')
      expect(userRes.stopKind).toBe('max_steps')
      expect(userRes.toolCalls).toHaveLength(20)
      expect(userRes.steps).toBe(22)
      expect(eventRes.stopKind).toBe('max_steps')
      expect(eventRes.toolCalls).toHaveLength(12)
      expect(eventRes.steps).toBe(14)
    } finally {
      if (prevEnv === undefined) delete process.env[HOST_AGENT_MAX_STEPS_ENV]
      else process.env[HOST_AGENT_MAX_STEPS_ENV] = prevEnv
    }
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
