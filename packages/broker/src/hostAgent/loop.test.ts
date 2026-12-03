import { describe, expect, it } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { runHostAgentLoop } from './loop.js'
import type { HostToolDefinition, LlmStreamResponse } from './types.js'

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

    expect(exposedToolNames).toEqual(['list_tasks'])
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
