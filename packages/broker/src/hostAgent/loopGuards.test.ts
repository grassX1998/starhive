import { describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { runHostAgentLoop } from './loop.js'
import {
  accumulateStepUsage,
  appendSoftLimitReminder,
  canonicalizeJson,
  computeEffectiveTokens,
  enforceLoopStepBudget,
  HOST_AGENT_EVENT_MAX_DURATION_MS_ENV,
  HOST_AGENT_EVENT_MAX_EFFECTIVE_TOKENS_ENV,
  HOST_AGENT_EVENT_MAX_STEPS_ENV,
  HOST_AGENT_MAX_STEPS_ENV,
  HOST_AGENT_USER_MAX_DURATION_MS_ENV,
  HOST_AGENT_USER_MAX_EFFECTIVE_TOKENS_ENV,
  HOST_AGENT_USER_MAX_STEPS_ENV,
  isEmptyToolOutput,
  resolveHostAgentMaxSteps,
  resolveHostAgentTurnBudget,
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
    ['budget_exceeded', false, '耗时或有效 Token 预算上限'],
    ['loop_broken', false, '重复调用'],
    ['max_tokens', false, '输出长度上限'],
    ['empty_fallback', false, '未返回正文内容'],
    ['normal', true, '已中止'],
  ] as const)('resolveTurnFallbackText(%s, %s) 返回准确兜底文案', (kind, aborted, expected) => {
    const text = resolveTurnFallbackText(kind, aborted)
    expect(text).toContain(expected)
    expect(text).not.toBe('（已完成）')
  })

  it.each([
    ['user', {}, 50],
    ['event', {}, 20],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '' }, 50],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '   ' }, 20],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: 'abc' }, 50],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '15.5' }, 20],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '20px' }, 50],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '25' }, 25],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '16' }, 16],
    ['user', { [HOST_AGENT_USER_MAX_STEPS_ENV]: '75', [HOST_AGENT_MAX_STEPS_ENV]: '25' }, 75],
    ['event', { [HOST_AGENT_EVENT_MAX_STEPS_ENV]: '30', [HOST_AGENT_MAX_STEPS_ENV]: '25' }, 30],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '4' }, 4],
    ['user', { [HOST_AGENT_USER_MAX_STEPS_ENV]: '100' }, 100],
    ['user', { [HOST_AGENT_MAX_STEPS_ENV]: '3' }, 4],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '0' }, 4],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '-5' }, 4],
    ['user', { [HOST_AGENT_USER_MAX_STEPS_ENV]: '120' }, 100],
    ['event', { [HOST_AGENT_MAX_STEPS_ENV]: '999' }, 100],
  ] as const)(
    'resolveHostAgentMaxSteps(%s, %j) => %d',
    (origin, env, expected) => {
      expect(resolveHostAgentMaxSteps(origin, env)).toBe(expected)
    },
  )

  it('resolveHostAgentTurnBudget 解析 user/event 默认预算与环境变量覆盖', () => {
    const userDefault = resolveHostAgentTurnBudget('user', {})
    expect(userDefault).toEqual({
      maxSteps: 50,
      maxDurationMs: 300_000,
      durationSoftRemainingMs: 45_000,
      maxEffectiveTokens: 400_000,
      maxOutputTokens: 48_000,
    })
    const eventDefault = resolveHostAgentTurnBudget('event', {})
    expect(eventDefault).toEqual({
      maxSteps: 20,
      maxDurationMs: 120_000,
      durationSoftRemainingMs: 25_000,
      maxEffectiveTokens: 200_000,
      maxOutputTokens: 20_000,
    })
    const overridden = resolveHostAgentTurnBudget('user', {
      [HOST_AGENT_USER_MAX_DURATION_MS_ENV]: '180000',
      [HOST_AGENT_USER_MAX_EFFECTIVE_TOKENS_ENV]: '300000',
    })
    expect(overridden.maxDurationMs).toBe(180_000)
    expect(overridden.maxEffectiveTokens).toBe(300_000)
    const eventOverridden = resolveHostAgentTurnBudget('event', {
      [HOST_AGENT_EVENT_MAX_DURATION_MS_ENV]: '60000',
      [HOST_AGENT_EVENT_MAX_EFFECTIVE_TOKENS_ENV]: '80000',
    })
    expect(eventOverridden.maxDurationMs).toBe(60_000)
    expect(eventOverridden.maxEffectiveTokens).toBe(80_000)
  })

  it('computeEffectiveTokens 按协议准确扣减 cacheReadTokens，避免高缓存命中误杀', () => {
    // Anthropic: inputTokens 本身不含 cacheReadTokens
    expect(
      computeEffectiveTokens(
        { inputTokens: 10_000, cacheReadTokens: 400_000, cacheWriteTokens: 5_000, outputTokens: 2_000 },
        'anthropic-messages',
      ),
    ).toBe(17_000)
    // OpenAI / Gemini: inputTokens 包含 cacheReadTokens，需扣减
    expect(
      computeEffectiveTokens(
        { inputTokens: 410_000, cacheReadTokens: 400_000, outputTokens: 2_000 },
        'openai-chat',
      ),
    ).toBe(12_000)
  })

  it('isEmptyToolOutput 保守识别空结果且不误杀正常内容', () => {
    expect(isEmptyToolOutput('')).toBe(true)
    expect(isEmptyToolOutput('[]')).toBe(true)
    expect(isEmptyToolOutput('{"items":[],"total":0}')).toBe(true)
    expect(isEmptyToolOutput('未找到匹配记录')).toBe(true)
    expect(isEmptyToolOutput('{"items":["a"],"total":1}')).toBe(false)
    expect(isEmptyToolOutput('任务已完成，共修改 3 个文件')).toBe(false)
  })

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

    // 第 4 步正常带工具探测，第 5 步保留 toolSchemas 并设置 toolChoiceNone=true 禁调工具（稳住 Prompt Cache 前缀）
    expect(requests[3]!.tools.map(t => t.name)).toEqual(['check'])
    const finalReq = requests[4]!
    expect(finalReq.tools.map(t => t.name)).toEqual(['check'])
    expect(finalReq.toolChoiceNone).toBe(true)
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

  it('未传 maxSteps 时按 origin 分级默认（user=50、event=20）执行上限', async () => {
    const runWithOrigin = async (origin: 'user' | 'event') => {
      let step = 0
      return await runHostAgentLoop({
        hostId: 'device:self',
        scope: { kind: 'device' },
        origin,
        route: TEST_ROUTE,
        systemPrefix: 'SYS',
        initialMessages: [{ role: 'user', content: 'run' }],
        tools: [
          makeReadTool('check_a', async input => ({ text: `ok-a-${String(input.id)}` })),
          makeReadTool('check_b', async input => ({ text: `ok-b-${String(input.id)}` })),
        ],
        signal: new AbortController().signal,
        streamImpl: async (_route, req) => {
          step += 1
          if (req.tools.length > 0 && req.toolChoiceNone !== true) {
            return toolUseResponse(`c${step}`, step % 2 === 0 ? 'check_a' : 'check_b', { id: step })
          }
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
    const prevUserEnv = process.env[HOST_AGENT_USER_MAX_STEPS_ENV]
    const prevEventEnv = process.env[HOST_AGENT_EVENT_MAX_STEPS_ENV]
    delete process.env[HOST_AGENT_MAX_STEPS_ENV]
    delete process.env[HOST_AGENT_USER_MAX_STEPS_ENV]
    delete process.env[HOST_AGENT_EVENT_MAX_STEPS_ENV]
    try {
      const userRes = await runWithOrigin('user')
      const eventRes = await runWithOrigin('event')
      expect(userRes.stopKind).toBe('max_steps')
      expect(userRes.toolCalls).toHaveLength(50)
      expect(userRes.steps).toBe(52)
      expect(eventRes.stopKind).toBe('max_steps')
      expect(eventRes.toolCalls).toHaveLength(20)
      expect(eventRes.steps).toBe(22)
    } finally {
      if (prevEnv === undefined) delete process.env[HOST_AGENT_MAX_STEPS_ENV]
      else process.env[HOST_AGENT_MAX_STEPS_ENV] = prevEnv
      if (prevUserEnv === undefined) delete process.env[HOST_AGENT_USER_MAX_STEPS_ENV]
      else process.env[HOST_AGENT_USER_MAX_STEPS_ENV] = prevUserEnv
      if (prevEventEnv === undefined) delete process.env[HOST_AGENT_EVENT_MAX_STEPS_ENV]
      else process.env[HOST_AGENT_EVENT_MAX_STEPS_ENV] = prevEventEnv
    }
  })

  it('同参重复调用连续第 2 次拦截提醒，连续拦截 >= 2 次提前熔断并进入无工具收尾步', async () => {
    const exec = vi.fn(async () => ({ text: 'same-data' }))
    let step = 0
    const seenToolChoices: Array<{ count: number; none: boolean }> = []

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
        seenToolChoices.push({ count: req.tools.length, none: req.toolChoiceNone === true })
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
    expect(seenToolChoices).toEqual([
      { count: 1, none: false },
      { count: 1, none: false },
      { count: 1, none: false },
      { count: 1, none: true },
    ])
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
        expect(req.tools.map(t => t.name)).toEqual(['probe'])
        expect(req.toolChoiceNone).toBe(true)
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
        expect(req.tools.map(t => t.name)).toEqual(['noop'])
        expect(req.toolChoiceNone).toBe(true)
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

  it('整轮墙钟耗时预算：临近阈值注入软提醒，超限后 Grace Step 仍调工具时触发 budget_exceeded 无工具收尾', async () => {
    let clock = 1_000
    let step = 0
    const requests: LlmStreamRequest[] = []
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '深度排查' }],
      tools: [
        makeReadTool('a', async () => {
          clock += 260_000
          return { text: 'part-a' }
        }),
        makeReadTool('b', async () => {
          clock += 50_000
          return { text: 'part-b' }
        }),
      ],
      signal: new AbortController().signal,
      nowMs: () => clock,
      budget: { maxDurationMs: 300_000, durationSoftRemainingMs: 45_000 },
      streamImpl: async (_route, req) => {
        requests.push({ ...req, messages: [...req.messages] })
        step += 1
        if (step === 1) return toolUseResponse('c1', 'a', { i: 1 })
        if (step === 2) return toolUseResponse('c2', 'b', { i: 2 })
        if (step === 3) {
          // Grace Step 保留完整 toolSchemas，若仍企图调工具则拦截并进入无工具收尾
          expect(req.tools.map(t => t.name)).toEqual(['a', 'b'])
          return toolUseResponse('c3', 'a', { i: 3 })
        }
        expect(req.tools.map(t => t.name)).toEqual(['a', 'b'])
        expect(req.toolChoiceNone).toBe(true)
        return {
          text: '耗时预算收尾总结。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 200, outputTokens: 40 },
        }
      },
    })

    expect(res.stopKind).toBe('budget_exceeded')
    expect(res.stopDetail).toContain('最大耗时预算')
    expect(res.usage.durationMs).toBe(310_000)
    expect(res.toolCalls).toHaveLength(2)
    expect(res.text).toBe('耗时预算收尾总结。')
    // 第 1 步后已耗时 260s（剩余 40s <= 45s），应向第 2 步注入软提醒
    const step2ToolResult = requests[1]!.messages.find(m => m.role === 'user_tool_results')
    expect(
      step2ToolResult?.role === 'user_tool_results' &&
        step2ToolResult.results[0]?.content.includes('距离耗时预算上限仅剩约'),
    ).toBe(true)
  })

  it('累计有效 Token 预算：高缓存命中不误杀，80% 软提醒，超限后 Grace Step 仍调工具时 budget_exceeded 收尾', async () => {
    let step = 0
    const requests: LlmStreamRequest[] = []
    const openaiRoute: ResolvedHostLlmRoute = { ...TEST_ROUTE, protocol: 'openai-chat' }
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: openaiRoute,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '分析全部日志' }],
      tools: [
        makeReadTool('t1', async () => ({ text: 'ok1' })),
        makeReadTool('t2', async () => ({ text: 'ok2' })),
      ],
      signal: new AbortController().signal,
      budget: { maxEffectiveTokens: 100_000, maxOutputTokens: 48_000 },
      streamImpl: async (_route, req) => {
        requests.push({ ...req, messages: [...req.messages] })
        step += 1
        if (step === 1) {
          // 总输入 500k，但 490k 为缓存命中，有效仅 11k（远未达 80%）
          return {
            ...toolUseResponse('c1', 't1', { n: 1 }),
            usage: { inputTokens: 500_000, cacheReadTokens: 490_000, outputTokens: 1_000 },
          }
        }
        if (step === 2) {
          // 累计有效达到 85k（85% >= 80% 触发软提醒）
          return {
            ...toolUseResponse('c2', 't2', { n: 2 }),
            usage: { inputTokens: 73_000, cacheReadTokens: 0, outputTokens: 1_000 },
          }
        }
        if (step === 3) {
          // 累计有效突破 100k -> 退出主循环进入 Grace Step
          return {
            ...toolUseResponse('c3', 't1', { n: 3 }),
            usage: { inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 2_000 },
          }
        }
        if (step === 4) {
          // Grace Step 保留完整 toolSchemas；模型仍企图调工具 -> 拦截并标记 budget_exceeded
          expect(req.tools.map(t => t.name)).toEqual(['t1', 't2'])
          return toolUseResponse('c4', 't2', { n: 4 })
        }
        expect(req.tools.map(t => t.name)).toEqual(['t1', 't2'])
        expect(req.toolChoiceNone).toBe(true)
        return {
          text: '有效 Token 超限收尾。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 500, outputTokens: 50 },
        }
      },
    })

    expect(res.stopKind).toBe('budget_exceeded')
    expect(res.stopDetail).toContain('有效 Token 预算上限')
    expect(res.toolCalls).toHaveLength(3)
    expect(res.text).toBe('有效 Token 超限收尾。')
    // 第 1 步高缓存命中不应触发软提醒
    const step2Results = requests[1]!.messages.find(m => m.role === 'user_tool_results')
    expect(
      step2Results?.role === 'user_tool_results' &&
        step2Results.results[0]?.content.includes('有效 Token'),
    ).toBe(false)
    // 第 2 步达到 85% 应注入软提醒
    const step3ToolResults = requests[2]!.messages.filter(m => m.role === 'user_tool_results')
    const lastStep2Result = step3ToolResults[step3ToolResults.length - 1]
    expect(
      lastStep2Result?.role === 'user_tool_results' &&
        lastStep2Result.results[0]?.content.includes('有效 Token / 输出消耗已达预算'),
    ).toBe(true)
  })

  it('首步冷启动 effective_tokens 超限不硬截断，仅注入软提醒并允许继续消费工具结果', async () => {
    const { logger, warn } = makeLogger()
    let step = 0
    const requests: LlmStreamRequest[] = []
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'event',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '后台同步' }],
      tools: [makeReadTool('check', async () => ({ text: 'synced-ok' }))],
      signal: new AbortController().signal,
      budget: { maxEffectiveTokens: 100_000 },
      logger,
      streamImpl: async (_route, req) => {
        requests.push({ ...req, messages: [...req.messages] })
        step += 1
        if (step === 1) {
          // 首步冷启动：cacheWriteTokens=130k 直接突破 100k，但不应硬截断
          return {
            ...toolUseResponse('c1', 'check', { id: 1 }),
            usage: { inputTokens: 10_000, cacheWriteTokens: 130_000, outputTokens: 3_000 },
          }
        }
        // Step 2 仍携带完整 toolSchemas（保住 Step 1 刚写入的 Prompt Cache）
        expect(req.tools.map(t => t.name)).toEqual(['check'])
        return {
          text: '已完成后台同步检查。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 500, cacheReadTokens: 140_000, outputTokens: 200 },
        }
      },
    })

    expect(res.stopKind).toBe('normal')
    expect(res.stopDetail).toBeUndefined()
    expect(res.steps).toBe(2)
    expect(res.text).toBe('已完成后台同步检查。')
    expect(warn).not.toHaveBeenCalled()
    // 第 1 步超标时仅注入软提醒，不注入强制收尾指令
    const step2ToolResult = requests[1]!.messages.find(m => m.role === 'user_tool_results')
    expect(
      step2ToolResult?.role === 'user_tool_results' &&
        step2ToolResult.results[0]?.content.includes('首步冷启动有效 Token 已达预算上限'),
    ).toBe(true)
    expect(
      requests[1]!.messages.some(m => m.role === 'user' && m.content.includes('【系统收尾指令】')),
    ).toBe(false)
  })

  it.each(['effective_tokens', 'duration'] as const)(
    '预算超限（%s）后进入保留 toolSchemas 的 Grace Step，模型自然收尾时标记 normal 不误挂拦截条',
    async exceedMode => {
      const { logger, warn } = makeLogger()
      let clock = 1_000
      let step = 0
      const requests: LlmStreamRequest[] = []
      const res = await runHostAgentLoop({
        hostId: 'device:self',
        scope: { kind: 'device' },
        origin: 'event',
        route: TEST_ROUTE,
        systemPrefix: 'SYS',
        initialMessages: [{ role: 'user', content: '巡检状态' }],
        tools: [
          makeReadTool('probe', async input => {
            if (exceedMode === 'duration') clock += 70_000
            return { text: `ok-${String(input.n)}` }
          }),
        ],
        signal: new AbortController().signal,
        nowMs: () => clock,
        budget: { maxEffectiveTokens: 100_000, maxDurationMs: 120_000, durationSoftRemainingMs: 25_000 },
        logger,
        streamImpl: async (_route, req) => {
          requests.push({ ...req, messages: [...req.messages] })
          step += 1
          if (step <= 2) {
            return {
              ...toolUseResponse(`c${step}`, 'probe', { n: step }),
              usage:
                exceedMode === 'effective_tokens'
                  ? { inputTokens: 60_000, outputTokens: 1_000 }
                  : { inputTokens: 1_000, outputTokens: 100 },
            }
          }
          // Step 3 为 Grace Step：保留 toolSchemas、无强制收尾提示，模型直接自然收尾
          expect(req.tools.map(t => t.name)).toEqual(['probe'])
          expect(
            req.messages.some(m => m.role === 'user' && m.content.includes('【系统收尾指令】')),
          ).toBe(false)
          return {
            text: '巡检完毕，无异常。',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 300, cacheReadTokens: 100_000, outputTokens: 60 },
          }
        },
      })

      expect(res.stopKind).toBe('normal')
      expect(res.stopDetail).toBeUndefined()
      expect(res.steps).toBe(3)
      expect(res.text).toBe('巡检完毕，无异常。')
      expect(warn).not.toHaveBeenCalled()
    },
  )

  it('换参高频同工具停滞检测：无进展 event 连续 4 步软提醒、6 步触发 Grace Step（继续调工具才熔断为 loop_broken）', async () => {
    const { logger, warn } = makeLogger()
    let step = 0
    const requests: LlmStreamRequest[] = []
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'event',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '轮询详情' }],
      tools: [makeReadTool('get_task_detail', async input => ({ text: `chunk-${String(input.offset)}` }))],
      signal: new AbortController().signal,
      maxSteps: 20,
      logger,
      streamImpl: async (_route, req) => {
        requests.push({ ...req, messages: [...req.messages] })
        step += 1
        if (step <= 6) {
          return toolUseResponse(`c${step}`, 'get_task_detail', { offset: step * 100 })
        }
        if (step === 7) {
          // Grace Step 保留完整 toolSchemas，但模型仍企图调工具 -> 拦截并进入无工具收尾
          expect(req.tools.map(t => t.name)).toEqual(['get_task_detail'])
          return toolUseResponse('c7', 'get_task_detail', { offset: 700 })
        }
        expect(req.tools.map(t => t.name)).toEqual(['get_task_detail'])
        expect(req.toolChoiceNone).toBe(true)
        return {
          text: '换参同工具停滞已收敛。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 200, outputTokens: 30 },
        }
      },
    })

    expect(res.stopKind).toBe('loop_broken')
    expect(res.stopDetail).toContain('连续 6 步仅调用工具 "get_task_detail"')
    expect(res.toolCalls).toHaveLength(6)
    expect(res.steps).toBe(8)
    // 第 4 步后（传给第 5 步）应注入软提醒（含并行分页建议）
    const step5ToolMsgs = requests[4]!.messages.filter(m => m.role === 'user_tool_results')
    const step4Result = step5ToolMsgs[step5ToolMsgs.length - 1]
    expect(
      step4Result?.role === 'user_tool_results' &&
        step4Result.results[0]?.content.includes('连续 4 步仅调用工具 "get_task_detail"') &&
        step4Result.results[0]?.content.includes('nextParallelOffsets'),
    ).toBe(true)
    expect(warn).toHaveBeenCalledWith(
      'HostAgent 轮次非正常收尾诊断',
      expect.objectContaining({ breakReason: 'same_tool_stall', progressSteps: 0 }),
    )
  })

  it('same_tool_stall 触发 Grace Step 后模型自然收尾标记 normal 且保住 toolSchemas', async () => {
    const { logger, warn } = makeLogger()
    let step = 0
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'event',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '检索历史' }],
      tools: [makeReadTool('search_history', async input => ({ text: `hit-${String(input.query)}` }))],
      signal: new AbortController().signal,
      maxSteps: 20,
      logger,
      streamImpl: async (_route, req) => {
        step += 1
        if (step <= 6) {
          return toolUseResponse(`s${step}`, 'search_history', { query: `kw-${step}` })
        }
        // Step 7 Grace Step 仍保留 toolSchemas，模型自然收尾
        expect(req.tools.map(t => t.name)).toEqual(['search_history'])
        return {
          text: '已基于 6 次检索结果总结完毕。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 200, outputTokens: 40 },
        }
      },
    })

    expect(res.stopKind).toBe('normal')
    expect(res.stopDetail).toBeUndefined()
    expect(res.steps).toBe(7)
    expect(warn).not.toHaveBeenCalled()
  })

  it('Progress-Aware 停滞检测：get_task_detail 严格递增分页放宽至 event 8 软 / 12 断，非进展与写工具维持严格阈值', async () => {
    const { logger, warn } = makeLogger()
    let step = 0
    const requests: LlmStreamRequest[] = []
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'event',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '分页读取长报告' }],
      tools: [
        makeReadTool('get_task_detail', async input => ({
          text: `page-${String(input.chatId)}-${String(input.textOffset)}`,
        })),
      ],
      signal: new AbortController().signal,
      maxSteps: 20,
      logger,
      streamImpl: async (_route, req) => {
        requests.push({ ...req, messages: [...req.messages] })
        step += 1
        if (step <= 12) {
          return toolUseResponse(`p${step}`, 'get_task_detail', {
            chatId: 'chat-long-1',
            textOffset: (step - 1) * 1_000,
          })
        }
        if (step === 13) {
          // 12 步进展触顶进入 Grace Step，仍试图继续调用工具 -> 触发 loop_broken
          expect(req.tools.map(t => t.name)).toEqual(['get_task_detail'])
          return toolUseResponse('p13', 'get_task_detail', { chatId: 'chat-long-1', textOffset: 12_000 })
        }
        expect(req.tools.map(t => t.name)).toEqual(['get_task_detail'])
        expect(req.toolChoiceNone).toBe(true)
        return {
          text: '已达分页上限并汇总。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 300, outputTokens: 40 },
        }
      },
    })

    expect(res.stopKind).toBe('loop_broken')
    expect(res.toolCalls).toHaveLength(12)
    // 第 4 步不应有软提醒，第 8 步才出现进展型软提醒
    const step5Msgs = requests[4]!.messages.filter(m => m.role === 'user_tool_results')
    const step4Res = step5Msgs[step5Msgs.length - 1]
    expect(
      step4Res?.role === 'user_tool_results' && step4Res.results[0]?.content.includes('[系统提醒'),
    ).toBe(false)
    const step9Msgs = requests[8]!.messages.filter(m => m.role === 'user_tool_results')
    const step8Res = step9Msgs[step9Msgs.length - 1]
    expect(
      step8Res?.role === 'user_tool_results' &&
        step8Res.results[0]?.content.includes('连续 8 步仅调用工具 "get_task_detail"'),
    ).toBe(true)
    expect(warn).toHaveBeenCalledWith(
      'HostAgent 轮次非正常收尾诊断',
      expect.objectContaining({ breakReason: 'same_tool_stall', progressSteps: 12 }),
    )
  })

  it('Progress-Aware 停滞检测：未读新实体巡检（memory_read）与 read_history 区间推进放宽至 8 步以上正常收敛', async () => {
    let step = 0
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'event',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '巡检记忆条目' }],
      tools: [makeReadTool('memory_read', async input => ({ text: `mem-${String(input.uri)}` }))],
      signal: new AbortController().signal,
      maxSteps: 20,
      streamImpl: async () => {
        step += 1
        if (step <= 7) {
          return toolUseResponse(`m${step}`, 'memory_read', { uri: `global/topic-${step}` })
        }
        return {
          text: '已读取 7 份记忆并完成汇总。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 200, outputTokens: 30 },
        }
      },
    })
    expect(res.stopKind).toBe('normal')
    expect(res.toolCalls).toHaveLength(7)
  })

  it('单实体累计读取字符数护栏：MAX_TOOL_OUTPUT_CHARS=8_000 截断超长输出，且 event 45,000 软提醒、90,000 触发 Grace Step 受控收尾', async () => {
    let step = 0
    const requests: LlmStreamRequest[] = []
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'event',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '读取超长输出' }],
      tools: [
        makeReadTool('get_task_detail', async input => ({
          text: `P${String(input.textOffset)}_${'X'.repeat(15_000)}`,
        })),
      ],
      signal: new AbortController().signal,
      maxSteps: 20,
      streamImpl: async (_route, req) => {
        requests.push({ ...req, messages: [...req.messages] })
        step += 1
        if (step <= 12) {
          return toolUseResponse(`b${step}`, 'get_task_detail', {
            chatId: 'chat-giant',
            textOffset: (step - 1) * 10_000,
          })
        }
        // 第 12 步累计超 90,000 字符 -> 触发 Grace Step，模型自然收尾
        expect(req.tools.map(t => t.name)).toEqual(['get_task_detail'])
        return {
          text: '已基于前 90k 字符总结核心结论。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 500, outputTokens: 60 },
        }
      },
    })

    expect(res.stopKind).toBe('normal')
    expect(res.toolCalls).toHaveLength(12)
    // 验证 MAX_TOOL_OUTPUT_CHARS=8_000 截断 15,000+ 字符返回并附带总长度提示
    expect(res.toolCalls[0]?.outputText?.length).toBeLessThanOrEqual(8_000)
    expect(res.toolCalls[0]?.outputText).toContain('…[已截断，总长度 15003 字符]')
    // 第 6 步累计 >= 45,000 字符应注入单实体字符软提醒
    const step7Msgs = requests[6]!.messages.filter(m => m.role === 'user_tool_results')
    const step6Res = step7Msgs[step7Msgs.length - 1]
    expect(
      step6Res?.role === 'user_tool_results' &&
        step6Res.results[0]?.content.includes('累计读取约'),
    ).toBe(true)
  })

  it('连续空结果停滞检测：event 连续 2 步软提醒、4 步熔断为 loop_broken', async () => {
    let step = 0
    const requests: LlmStreamRequest[] = []
    const res = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'event',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '搜索不存在内容' }],
      tools: [
        makeReadTool('search_a', async () => ({ text: '[]' })),
        makeReadTool('search_b', async () => ({ text: '{"matches":[]}' })),
      ],
      signal: new AbortController().signal,
      maxSteps: 20,
      streamImpl: async (_route, req) => {
        requests.push({ ...req, messages: [...req.messages] })
        step += 1
        if (step <= 4) {
          return toolUseResponse(`e${step}`, step % 2 === 0 ? 'search_a' : 'search_b', { q: `k${step}` })
        }
        expect(req.tools.map(t => t.name)).toEqual(['search_a', 'search_b'])
        expect(req.toolChoiceNone).toBe(true)
        return {
          text: '未检索到匹配结果，已停止。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 150, outputTokens: 25 },
        }
      },
    })

    expect(res.stopKind).toBe('loop_broken')
    expect(res.stopDetail).toContain('连续 4 步工具查询均返回空结果')
    expect(res.steps).toBe(5)
    const step3ToolMsgs = requests[2]!.messages.filter(m => m.role === 'user_tool_results')
    const step2Result = step3ToolMsgs[step3ToolMsgs.length - 1]
    expect(
      step2Result?.role === 'user_tool_results' &&
        step2Result.results[0]?.content.includes('连续 2 步工具查询返回空结果'),
    ).toBe(true)
  })

  it('enforceLoopStepBudget 优先截断尚未入缓的最新工具输出并同步 newMessages，必要时同步压缩早期步', () => {
    const earlyToolText = '早期已入缓工具输出：' + '中'.repeat(400)
    const latestGiantText = '当前步尚未入缓巨型输出：' + '文'.repeat(3_000)
    const step1Assist = { role: 'assistant' as const, text: '', toolCalls: [{ callId: 'c1', name: 't1', input: {}, rawInputJson: '{}' }] }
    const step1Res = { role: 'user_tool_results' as const, results: [{ callId: 'c1', name: 't1', content: earlyToolText }] }
    const step2Assist = { role: 'assistant' as const, text: '', toolCalls: [{ callId: 'c2', name: 't2', input: {}, rawInputJson: '{}' }] }
    const step2Res = { role: 'user_tool_results' as const, results: [{ callId: 'c2', name: 't2', content: latestGiantText }] }

    const tail = { role: 'user' as const, content: '本轮输入' }
    const newMessages = [step1Assist, step1Res, step2Assist, step2Res]
    const workingMessages = [tail, ...newMessages]

    // 场景 1：仅截断最新未入缓步骤即可满足硬水位 -> 早期已入缓步骤字节恒定，且 newMessages 与 workingMessages 同步一致
    const tailIdx1 = enforceLoopStepBudget(workingMessages, 200, 1_800, 0, newMessages)
    expect(tailIdx1).toBe(0)
    expect(workingMessages[2]).toEqual(step1Res)
    expect(newMessages[1]).toEqual(step1Res)
    expect(workingMessages[4]).toEqual(newMessages[3])
    expect(newMessages[3]?.role === 'user_tool_results' && newMessages[3].results[0]?.content).toContain(
      '工具输出因单轮预算上限已截断',
    )

    // 场景 2：极严硬水位下不得不压缩早期步 -> newMessages 同步压缩，绝不残留未裁剪巨型结果落盘
    const newMessages2 = [step1Assist, { ...step1Res }, step2Assist, { ...step2Res }]
    const workingMessages2 = [tail, ...newMessages2]
    enforceLoopStepBudget(workingMessages2, 200, 800, 0, newMessages2)
    expect(workingMessages2.slice(1)).toEqual(newMessages2)
    expect(newMessages2[1]?.role === 'user_tool_results' && newMessages2[1].results[0]?.content).toContain(
      '同轮早期工具输出已为单轮预算压缩',
    )
  })
})
