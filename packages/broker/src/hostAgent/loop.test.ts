import { describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { runHostAgentLoop } from './loop.js'
import type {
  HostSteerDrainResult,
  HostSteerSegment,
  HostToolDefinition,
  LlmMessage,
  LlmStreamResponse,
} from './types.js'

const TEST_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-key',
}

describe('runHostAgentLoop', () => {
  it('executes multi-step tool loop and accumulates usage in user turns', async () => {
    let step = 0
    const responses: LlmStreamResponse[] = [
      {
        text: '先查一下任务列表。',
        toolCalls: [
          { callId: 'c1', name: 'list_tasks', input: {}, rawInputJson: '{}' },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 400, outputTokens: 20, cacheReadTokens: 200 },
      },
      {
        text: '当前有 1 个运行中任务：修复鉴权。',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 500, outputTokens: 30, cacheReadTokens: 350 },
      },
    ]

    const tools: HostToolDefinition[] = [
      {
        name: 'list_tasks',
        description: 'list tasks',
        inputSchema: { type: 'object' },
        allowInEventTurn: true,
        resultKind: 'snapshot',
        execute: async () => ({ text: '[{"chatId":"t1","title":"修复鉴权"}]' }),
      },
    ]

    const result = await runHostAgentLoop({
      hostId: 'project:test',
      scope: { kind: 'project', projectPath: '/repo/demo' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '进度如何？' }],
      tools,
      signal: new AbortController().signal,
      streamImpl: async (_route, req) => {
        const res = responses[step++]!
        if (res.text) req.onTextDelta?.(res.text)
        return res
      },
    })

    expect(result.aborted).toBe(false)
    expect(result.steps).toBe(2)
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0]?.isError).toBeUndefined()
    expect(result.text).toContain('修复鉴权')
    expect(result.usage).toEqual({
      inputTokens: 900,
      outputTokens: 50,
      cacheReadTokens: 550,
      steps: 2,
      lastInputTokens: 850,
      durationMs: expect.any(Number),
    })
  })

  it('blocks user-only mutation tools when origin is event even if model attempts them', async () => {
    let createExecuted = false
    let exposedToolNames: string[] = []
    let callIdx = 0

    const tools: HostToolDefinition[] = [
      {
        name: 'list_tasks',
        description: 'read only',
        inputSchema: { type: 'object' },
        allowInEventTurn: true,
        resultKind: 'snapshot',
        execute: async () => ({ text: '[]' }),
      },
      {
        name: 'approve_proposal',
        description: 'mutate',
        inputSchema: { type: 'object' },
        allowInEventTurn: false,
        resultKind: 'mutation',
        execute: async () => {
          createExecuted = true
          return { text: 'approved' }
        },
      },
    ]

    const result = await runHostAgentLoop({
      hostId: 'project:test',
      scope: { kind: 'project', projectPath: '/repo/demo' },
      origin: 'event',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '[Event] proposal.created' }],
      tools,
      signal: new AbortController().signal,
      streamImpl: async (_route, req) => {
        exposedToolNames = req.tools.map(t => t.name)
        callIdx += 1
        if (callIdx === 1) {
          return {
            text: '',
            toolCalls: [
              { callId: 'c1', name: 'approve_proposal', input: { proposalId: 'p1' }, rawInputJson: '{"proposalId":"p1"}' },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 100, outputTokens: 10 },
          }
        }
        return {
          text: '已向用户汇报，等待确认。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 15 },
        }
      },
    })

    // 为稳住 Prompt Cache 前缀，event Turn 保持与 user Turn 一致的工具列表，权限由执行层强制拦截
    expect(exposedToolNames).toEqual(['list_tasks', 'approve_proposal'])
    expect(createExecuted).toBe(false)
    expect(result.toolCalls[0]?.isError).toBe(true)
    expect(result.toolCalls[0]?.outputText).toContain('权限拒绝')
  })

  it('stops cleanly when AbortSignal fires', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: controller.signal,
      streamImpl: async () => {
        throw new Error('should not be called')
      },
    })
    expect(result.aborted).toBe(true)
    expect(result.steps).toBe(0)
  })

  it('preserves strict tool_use/tool_result pairing when aborted mid-tool-batch', async () => {
    const controller = new AbortController()
    const tools: HostToolDefinition[] = [
      {
        name: 't1',
        description: 'first tool',
        inputSchema: { type: 'object' },
        allowInEventTurn: true,
        resultKind: 'snapshot',
        execute: async () => {
          controller.abort()
          return { text: 'ok1' }
        },
      },
      {
        name: 't2',
        description: 'second tool',
        inputSchema: { type: 'object' },
        allowInEventTurn: true,
        resultKind: 'snapshot',
        execute: async () => ({ text: 'should not run' }),
      },
    ]

    const result = await runHostAgentLoop({
      hostId: 'project:test',
      scope: { kind: 'project', projectPath: '/repo/demo' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: 'go' }],
      tools,
      signal: controller.signal,
      streamImpl: async () => ({
        text: '',
        toolCalls: [
          { callId: 'c1', name: 't1', input: {}, rawInputJson: '{}' },
          { callId: 'c2', name: 't2', input: {}, rawInputJson: '{}' },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 100, outputTokens: 20 },
      }),
    })

    expect(result.aborted).toBe(true)
    expect(result.newMessages).toHaveLength(2)
    expect(result.newMessages[0]?.role).toBe('assistant')
    expect(result.newMessages[1]?.role).toBe('user_tool_results')
    if (result.newMessages[1]?.role === 'user_tool_results') {
      expect(result.newMessages[1].results.map(r => r.callId)).toEqual(['c1', 'c2'])
      expect(result.newMessages[1].results[1]?.isError).toBe(true)
    }
  })

  it('prevents callId collisions across multi-step tool calls when upstream omits or repeats callId', async () => {
    let step = 0
    const tools: HostToolDefinition[] = [
      {
        name: 'list_tasks',
        description: 'list',
        inputSchema: { type: 'object' },
        allowInEventTurn: true,
        resultKind: 'snapshot',
        execute: async () => ({ text: '[]' }),
      },
    ]

    const result = await runHostAgentLoop({
      hostId: 'project:test',
      scope: { kind: 'project', projectPath: '/repo/demo' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: 'check twice' }],
      tools,
      signal: new AbortController().signal,
      streamImpl: async () => {
        step += 1
        if (step <= 2) {
          return {
            text: '',
            toolCalls: [
              { callId: '', name: 'list_tasks', input: {}, rawInputJson: '{}' },
              { callId: 'call_0', name: 'list_tasks', input: {}, rawInputJson: '{}' },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 50, outputTokens: 10 },
          }
        }
        return {
          text: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 50, outputTokens: 10 },
        }
      },
    })

    const ids = result.toolCalls.map(c => c.callId)
    expect(ids).toHaveLength(4)
    expect(new Set(ids).size).toBe(4)
    expect(ids[0]).toBe('call_s1_0')
    expect(ids[2]).toBe('call_s2_0')
  })
})

describe('runHostAgentLoop steer drain', () => {
  const USAGE = { inputTokens: 1, outputTokens: 1 }
  const toolCall = (): LlmStreamResponse => ({
    text: '',
    toolCalls: [{ callId: 'c1', name: 'noop', input: {}, rawInputJson: '{}' }],
    stopReason: 'tool_use',
    usage: USAGE,
  })
  const endText = (text: string): LlmStreamResponse => ({
    text,
    toolCalls: [],
    stopReason: 'end_turn',
    usage: USAGE,
  })
  const drained = (texts: string[]): HostSteerDrainResult => ({ texts, segmented: texts.length > 0 })
  const baseOptions = (overrides: Partial<Parameters<typeof runHostAgentLoop>[0]>) => ({
    hostId: 'project:test',
    scope: { kind: 'project' as const, projectPath: '/repo/demo' },
    origin: 'user' as const,
    route: TEST_ROUTE,
    systemPrefix: 'SYS',
    initialMessages: [{ role: 'user' as const, content: '开始' }],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
  })

  it('工具批次之后排水插话，作为 user 消息追加到下一次模型调用', async () => {
    const responses: LlmStreamResponse[] = [toolCall(), endText('完成')]
    const pending: HostSteerDrainResult[] = [drained(['插话A']), drained([])]
    const drain = vi.fn(() => pending.shift() ?? drained([]))
    const seen: LlmMessage[][] = []
    let step = 0

    const result = await runHostAgentLoop(
      baseOptions({
        drainSteerMessages: drain,
        streamImpl: async (_route, req) => {
          seen.push([...req.messages])
          return responses[step++]!
        },
      }),
    )

    expect(result.steps).toBe(2)
    expect(drain).toHaveBeenCalledTimes(2)
    expect(seen[1]![seen[1]!.length - 1]).toEqual({ role: 'user', content: '插话A' })
  })

  it('模型无工具调用即将结束时若有插话则继续下一步', async () => {
    const responses: LlmStreamResponse[] = [endText('先说一句'), endText('补充完成')]
    const pending: HostSteerDrainResult[] = [drained(['追加问题']), drained([])]
    const seen: LlmMessage[][] = []
    let step = 0

    const result = await runHostAgentLoop(
      baseOptions({
        drainSteerMessages: () => pending.shift() ?? drained([]),
        streamImpl: async (_route, req) => {
          seen.push([...req.messages])
          return responses[step++]!
        },
      }),
    )

    expect(result.steps).toBe(2)
    expect(result.text).toContain('先说一句')
    expect(seen[1]![seen[1]!.length - 1]).toEqual({ role: 'user', content: '追加问题' })
  })

  it('drain 回调收到当前段内容；插话之后的输出成为尾段，完整文本保持不变', async () => {
    const responses: LlmStreamResponse[] = [endText('第一段'), endText('第二段')]
    const segments: HostSteerSegment[] = []
    const pending: HostSteerDrainResult[] = [drained(['追问']), drained([])]
    let step = 0

    const result = await runHostAgentLoop(
      baseOptions({
        drainSteerMessages: segment => {
          segments.push(segment)
          return pending.shift() ?? drained([])
        },
        streamImpl: async () => responses[step++]!,
      }),
    )

    expect(segments[0]).toEqual({ text: '第一段', toolCalls: [] })
    expect(result.text).toBe('第一段\n\n第二段')
    expect(result.tailText).toBe('第二段')
    expect(result.tailToolCalls).toEqual([])
  })

  it('已中止时不再 drain 插话', async () => {
    const controller = new AbortController()
    const drain = vi.fn(() => drained(['不应被消费']))

    const result = await runHostAgentLoop(
      baseOptions({
        signal: controller.signal,
        drainSteerMessages: drain,
        streamImpl: async () => {
          controller.abort()
          return endText('done')
        },
      }),
    )

    expect(result.aborted).toBe(true)
    expect(drain).not.toHaveBeenCalled()
  })

  it('maxSteps 用尽时不调用 drain；正常纯文本收尾保持 normal，超额调工具才强制无工具收尾', async () => {
    const drain = vi.fn(() => drained(['不应被消费']))
    let normalStep = 0
    const normalToolResult = await runHostAgentLoop(
      baseOptions({
        maxSteps: 1,
        drainSteerMessages: drain,
        streamImpl: async () => {
          normalStep += 1
          if (normalStep === 1) return toolCall()
          return endText('正常收尾')
        },
      }),
    )
    expect(normalToolResult.steps).toBe(2)
    expect(normalToolResult.stopKind).toBe('normal')
    expect(normalToolResult.text).toBe('正常收尾')

    let cappedStep = 0
    const cappedToolResult = await runHostAgentLoop(
      baseOptions({
        maxSteps: 1,
        drainSteerMessages: drain,
        streamImpl: async (_route, req) => {
          cappedStep += 1
          if (cappedStep <= 2) return toolCall()
          expect(req.tools).toEqual([])
          return endText('阶段性总结')
        },
      }),
    )
    expect(cappedToolResult.steps).toBe(3)
    expect(cappedToolResult.stopKind).toBe('max_steps')
    expect(cappedToolResult.text).toBe('阶段性总结')

    const textResult = await runHostAgentLoop(
      baseOptions({ maxSteps: 1, drainSteerMessages: drain, streamImpl: async () => endText('done') }),
    )
    expect(textResult.steps).toBe(1)
    expect(textResult.stopKind).toBe('normal')
    expect(drain).not.toHaveBeenCalled()
  })
})

describe('runHostAgentLoop 同一步纯只读工具并发与写操作串行回退', () => {
  it('纯只读工具并发执行受上限 4 约束且结果严格按原 tool_use 顺序保序返回', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const completionOrder: string[] = []
    let step = 0

    const readTool: HostToolDefinition = {
      name: 'get_task_detail',
      description: 'read detail',
      inputSchema: { type: 'object' },
      allowInEventTurn: true,
      resultKind: 'detail',
      execute: async input => {
        const id = String(input.id)
        const delayMs = Number(input.delayMs)
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, delayMs))
        inFlight -= 1
        completionOrder.push(id)
        return { text: `detail-${id}` }
      },
    }

    const calls = [
      { callId: 'c0', name: 'get_task_detail', input: { id: '0', delayMs: 40 }, rawInputJson: '{"id":"0"}' },
      { callId: 'c1', name: 'get_task_detail', input: { id: '1', delayMs: 10 }, rawInputJson: '{"id":"1"}' },
      { callId: 'c2', name: 'get_task_detail', input: { id: '2', delayMs: 30 }, rawInputJson: '{"id":"2"}' },
      { callId: 'c3', name: 'get_task_detail', input: { id: '3', delayMs: 5 }, rawInputJson: '{"id":"3"}' },
      { callId: 'c4', name: 'get_task_detail', input: { id: '4', delayMs: 15 }, rawInputJson: '{"id":"4"}' },
      { callId: 'c5', name: 'get_task_detail', input: { id: '5', delayMs: 5 }, rawInputJson: '{"id":"5"}' },
    ]

    const result = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '并行读取 6 个任务' }],
      tools: [readTool],
      signal: new AbortController().signal,
      streamImpl: async () => {
        step += 1
        if (step === 1) {
          return { text: '', toolCalls: calls, stopReason: 'tool_use', usage: { inputTokens: 100, outputTokens: 20 } }
        }
        return { text: '全部读取完成', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 20 } }
      },
    })

    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    // 较快任务先完成，但落盘与返回给模型的 tool_result 严格保持原始顺序
    expect(completionOrder[0]).not.toBe('0')
    expect(result.toolCalls.map(c => c.callId)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5'])
    expect(result.toolCalls.map(c => c.outputText)).toEqual([
      'detail-0', 'detail-1', 'detail-2', 'detail-3', 'detail-4', 'detail-5',
    ])
    const toolResultMsg = result.newMessages.find(m => m.role === 'user_tool_results')
    expect(toolResultMsg?.role === 'user_tool_results' && toolResultMsg.results.map(r => r.callId)).toEqual([
      'c0', 'c1', 'c2', 'c3', 'c4', 'c5',
    ])
  })

  it('同一步含任何写/变更操作时回退严格串行执行', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const order: string[] = []
    let step = 0

    const readTool: HostToolDefinition = {
      name: 'list_tasks',
      description: 'read',
      inputSchema: { type: 'object' },
      allowInEventTurn: true,
      resultKind: 'snapshot',
      execute: async () => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 20))
        order.push('read')
        inFlight -= 1
        return { text: '["t1"]' }
      },
    }
    const writeTool: HostToolDefinition = {
      name: 'archive_task',
      description: 'write',
      inputSchema: { type: 'object' },
      allowInEventTurn: true,
      resultKind: 'safe_mutation',
      execute: async () => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 5))
        order.push('write')
        inFlight -= 1
        return { text: 'archived' }
      },
    }

    const result = await runHostAgentLoop({
      hostId: 'device:self',
      scope: { kind: 'device' },
      origin: 'user',
      route: TEST_ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '查并归档' }],
      tools: [readTool, writeTool],
      signal: new AbortController().signal,
      streamImpl: async () => {
        step += 1
        if (step === 1) {
          return {
            text: '',
            toolCalls: [
              { callId: 'c1', name: 'list_tasks', input: {}, rawInputJson: '{}' },
              { callId: 'c2', name: 'archive_task', input: { chatId: 't1' }, rawInputJson: '{"chatId":"t1"}' },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 100, outputTokens: 20 },
          }
        }
        return { text: '已串行完成', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 10 } }
      },
    })

    expect(maxInFlight).toBe(1)
    expect(order).toEqual(['read', 'write'])
    expect(result.toolCalls.map(c => c.callId)).toEqual(['c1', 'c2'])
  })
})
