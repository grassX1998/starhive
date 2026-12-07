import { describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { runHostAgentLoop } from './loop.js'
import type {
  HostSteerDrainResult,
  HostSteerSegment,
  LlmMessage,
  LlmStreamResponse,
} from './types.js'

const ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-key',
}

const USAGE = { inputTokens: 1, outputTokens: 1 }

function toolCall(): LlmStreamResponse {
  return {
    text: '',
    toolCalls: [{ callId: 'c1', name: 'noop', input: {}, rawInputJson: '{}' }],
    stopReason: 'tool_use',
    usage: USAGE,
  }
}

function endText(text: string): LlmStreamResponse {
  return { text, toolCalls: [], stopReason: 'end_turn', usage: USAGE }
}

function drained(texts: string[]): HostSteerDrainResult {
  return { texts, segmented: texts.length > 0 }
}

function baseOptions(overrides: Partial<Parameters<typeof runHostAgentLoop>[0]>) {
  return {
    hostId: 'project:test',
    scope: { kind: 'project' as const, projectPath: '/repo/demo' },
    origin: 'user' as const,
    route: ROUTE,
    systemPrefix: 'SYS',
    initialMessages: [{ role: 'user' as const, content: '开始' }],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
  }
}

function lastMessage(messages: readonly LlmMessage[]): LlmMessage | undefined {
  return messages[messages.length - 1]
}

describe('runHostAgentLoop steer drain', () => {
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
    expect(lastMessage(seen[1]!)).toEqual({ role: 'user', content: '插话A' })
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
    expect(lastMessage(seen[1]!)).toEqual({ role: 'user', content: '追加问题' })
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

  it('maxSteps 用尽时不调用 drain，避免吞掉插话', async () => {
    const drain = vi.fn(() => drained(['不应被消费']))
    const toolResult = await runHostAgentLoop(
      baseOptions({
        maxSteps: 1,
        drainSteerMessages: drain,
        streamImpl: async () => toolCall(),
      }),
    )
    expect(toolResult.steps).toBe(1)

    const textResult = await runHostAgentLoop(
      baseOptions({
        maxSteps: 1,
        drainSteerMessages: drain,
        streamImpl: async () => endText('done'),
      }),
    )
    expect(textResult.steps).toBe(1)
    expect(drain).not.toHaveBeenCalled()
  })
})
