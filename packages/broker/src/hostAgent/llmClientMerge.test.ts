import { describe, expect, it } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { streamHostLlm } from './llmClient.js'

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('buildAnthropicMessages user-turn merging', () => {
  it('tool_result 后紧跟插话文本时合并为同一条 user 消息的 content 块数组', async () => {
    const captured: Array<{ messages: Array<{ role: string; content: unknown }> }> = []
    const mockFetch: typeof fetch = async (_url, init) => {
      captured.push(JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> })
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      ])
    }
    const route: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/main',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: 'sk-test-anthropic-key',
    }

    await streamHostLlm(
      route,
      {
        systemPrefix: 'SYS',
        messages: [
          { role: 'user', content: '开始' },
          { role: 'assistant', text: '', toolCalls: [{ callId: 't1', name: 'x', input: {}, rawInputJson: '{}' }] },
          { role: 'user_tool_results', results: [{ callId: 't1', name: 'x', content: 'ok' }] },
          { role: 'user', content: '插话' },
        ],
        tools: [],
      },
      mockFetch,
    )

    const msgs = captured[0]!.messages
    expect(msgs).toHaveLength(3)
    expect(msgs[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
        { type: 'text', text: '插话' },
      ],
    })
  })
})
