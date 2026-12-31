import { describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { HostLlmError, streamHostLlm } from './llmClient.js'

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('streamHostLlm', () => {
  it('streams Anthropic SSE text, tool_use JSON fragments, prompt cache headers and usage', async () => {
    const captured: { body?: Record<string, unknown>; headers: Record<string, string> } = {
      headers: {},
    }

    const mockFetch: typeof fetch = async (_url, init) => {
      captured.body = JSON.parse(String(init?.body)) as Record<string, unknown>
      captured.headers = Object.fromEntries(new Headers(init?.headers).entries())
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1200,"cache_read_input_tokens":900,"cache_creation_input_tokens":100}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"正在查询"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"任务状态"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"list_tasks","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"status\\":"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"active\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":45}}\n\n',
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
    const deltas: string[] = []
    const res = await streamHostLlm(
      route,
      {
        systemPrefix: 'SYSTEM_PREFIX',
        messages: [{ role: 'user', content: '查一下状态' }],
        tools: [
          {
            name: 'list_tasks',
            description: '列出任务',
            inputSchema: { type: 'object', properties: { status: { type: 'string' } } },
          },
        ],
        onTextDelta: d => deltas.push(d),
      },
      mockFetch,
    )

    expect(captured.headers['x-api-key']).toBe('sk-test-anthropic-key')
    expect(captured.body?.system).toEqual([
      { type: 'text', text: 'SYSTEM_PREFIX', cache_control: { type: 'ephemeral' } },
    ])
    expect(deltas).toEqual(['正在查询', '任务状态'])
    expect(res.text).toBe('正在查询任务状态')
    expect(res.stopReason).toBe('tool_use')
    expect(res.toolCalls).toEqual([
      {
        callId: 'toolu_1',
        name: 'list_tasks',
        input: { status: 'active' },
        rawInputJson: '{"status":"active"}',
      },
    ])
    expect(res.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 45,
      cacheReadTokens: 900,
      cacheWriteTokens: 100,
    })
  })

  it('streams OpenAI-Chat SSE text, fragmented tool_calls and usage', async () => {
    const mockFetch: typeof fetch = async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"好的，"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"马上看"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"list_","arguments":"{\\"filter\\":"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"tasks","arguments":"\\"blocked\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":300}}}\n\n',
        'data: [DONE]\n\n',
      ])

    const route: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/fast',
      protocol: 'openai-chat',
      endpointUrl: 'https://magpie.example/v1/chat/completions',
      apiKey: 'sk-test-openai-key',
    }
    const res = await streamHostLlm(
      route,
      {
        systemPrefix: 'SYSTEM',
        messages: [{ role: 'user', content: '谁卡住了' }],
        tools: [{ name: 'list_tasks', description: '列出任务', inputSchema: { type: 'object' } }],
      },
      mockFetch,
    )

    expect(res.text).toBe('好的，马上看')
    expect(res.stopReason).toBe('tool_use')
    expect(res.toolCalls).toEqual([
      {
        callId: 'call_1',
        name: 'list_tasks',
        input: { filter: 'blocked' },
        rawInputJson: '{"filter":"blocked"}',
      },
    ])
    expect(res.usage).toEqual({
      inputTokens: 500,
      outputTokens: 20,
      cacheReadTokens: 300,
    })
  })

  it('redacts API key from HTTP error messages', async () => {
    const secret = 'sk-test-mock-canary-999'
    const mockFetch: typeof fetch = async () =>
      new Response(`invalid token ${secret}`, { status: 401 })

    const route: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/main',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: secret,
    }

    await expect(
      streamHostLlm(
        route,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        mockFetch,
      ),
    ).rejects.toThrow(HostLlmError)

    try {
      await streamHostLlm(
        route,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        mockFetch,
      )
    } catch (error) {
      const msg = (error as Error).message
      expect(msg).not.toContain(secret)
      expect(msg).toContain('[redacted]')
    }
  })

  it('handles Anthropic null input, trailing SSE frame without newline, and OpenAI in-stream error frames', async () => {
    const anthropicFetch: typeof fetch = async () =>
      sseResponse([
        'data: null\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"","name":"list_tasks","input":null}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}',
      ])
    const routeAnthropic: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/main',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: 'sk-test-key',
    }
    const res = await streamHostLlm(
      routeAnthropic,
      { systemPrefix: '', messages: [{ role: 'user', content: 'hi' }], tools: [] },
      anthropicFetch,
    )
    expect(res.toolCalls[0]?.callId).toBe('call_0')
    expect(res.usage.outputTokens).toBe(12)

    const openaiErrFetch: typeof fetch = async () =>
      sseResponse(['data: {"error":{"message":"upstream quota exceeded sk-test-key"}}\n\n'])
    const routeOpenAi: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/fast',
      protocol: 'openai-chat',
      endpointUrl: 'https://magpie.example/v1/chat/completions',
      apiKey: 'sk-test-key',
    }
    await expect(
      streamHostLlm(
        routeOpenAi,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        openaiErrFetch,
      ),
    ).rejects.toThrow(/upstream quota exceeded \[redacted\]/)
  })

  it('rejects premature EOF, unclosed tool_use, and truncated JSON without executing malformed tools', async () => {
    const routeAnthropic: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/main',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: 'sk-test-key',
    }
    const routeOpenAi: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/fast',
      protocol: 'openai-chat',
      endpointUrl: 'https://magpie.example/v1/chat/completions',
      apiKey: 'sk-test-key',
    }

    // 1. Anthropic stream drops before message_stop / stop_reason
    await expect(
      streamHostLlm(
        routeAnthropic,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        async () =>
          sseResponse([
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"half"}}\n\n',
          ]),
      ),
    ).rejects.toThrow(HostLlmError)

    // 2. Anthropic unclosed tool_use block
    await expect(
      streamHostLlm(
        routeAnthropic,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        async () =>
          sseResponse([
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu1","name":"create_task","input":{}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"title\\":\\"cut"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
          ]),
      ),
    ).rejects.toThrow(/未闭合/)

    // 3. OpenAI premature EOF without finish_reason or [DONE]
    await expect(
      streamHostLlm(
        routeOpenAi,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        async () => sseResponse(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']),
      ),
    ).rejects.toThrow(HostLlmError)

    // 4. OpenAI truncated tool JSON arguments even with [DONE]
    await expect(
      streamHostLlm(
        routeOpenAi,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        async () =>
          sseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"list_tasks","arguments":"{\\"bad"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ]),
      ),
    ).rejects.toThrow(/不是合法 JSON/)
  })

  it('passes redirect:error, rejects non-http URLs, and falls back empty OpenAI assistant content to (no output)', async () => {
    const capturedInits: Array<{ redirect?: string; body: Record<string, unknown> }> = []
    const captureFetch: typeof fetch = async (_url, init) => {
      capturedInits.push({
        ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      })
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ])
    }

    const openaiRoute: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/fast',
      protocol: 'openai-chat',
      endpointUrl: 'https://magpie.example/v1/chat/completions',
      apiKey: 'sk-test-key',
    }
    await streamHostLlm(
      openaiRoute,
      {
        systemPrefix: 'SYS',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', text: '', toolCalls: [] },
          { role: 'user', content: 'next' },
        ],
        tools: [],
      },
      captureFetch,
    )
    expect(capturedInits[0]?.redirect).toBe('error')
    const msgs = capturedInits[0]?.body.messages as Array<{ role: string; content: unknown }>
    const emptyAssistant = msgs.find(m => m.role === 'assistant')
    expect(emptyAssistant?.content).toBe('(no output)')

    await expect(
      streamHostLlm(
        { ...openaiRoute, endpointUrl: 'file:///etc/passwd' },
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        captureFetch,
      ),
    ).rejects.toThrow(HostLlmError)
  })

  it('sends multimodal image blocks and captures streaming reasoning for Anthropic and OpenAI', async () => {
    const capturedBodies: Record<string, unknown>[] = []
    const anthropicRoute: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'claude-sonnet',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: 'sk-test-anthropic',
    }
    const anthropicReasoning: string[] = []
    const anthropicRes = await streamHostLlm(
      anthropicRoute,
      {
        systemPrefix: 'SYS',
        messages: [
          {
            role: 'user',
            content: '请看截图中的报错',
            images: [{ mimeType: 'image/png', base64Data: 'iVBORw0KGgo=' }],
          },
        ],
        tools: [],
        onReasoningDelta: d => anthropicReasoning.push(d),
      },
      async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return sseResponse([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先分析截图中"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"的堆栈信息"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"已定位问题"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
        ])
      },
    )

    expect(anthropicReasoning).toEqual(['先分析截图中', '的堆栈信息'])
    expect(anthropicRes.reasoning).toBe('先分析截图中的堆栈信息')
    expect(anthropicRes.text).toBe('已定位问题')
    const anthropicUserContent = (
      capturedBodies[0]?.messages as Array<{ content: unknown }>
    )[0]?.content as Array<Record<string, unknown>>
    expect(anthropicUserContent).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
      },
      { type: 'text', text: '请看截图中的报错' },
    ])

    const openaiRoute: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'o3-mini',
      protocol: 'openai-chat',
      endpointUrl: 'https://magpie.example/v1/chat/completions',
      apiKey: 'sk-test-openai',
    }
    const openaiReasoning: string[] = []
    const openaiRes = await streamHostLlm(
      openaiRoute,
      {
        systemPrefix: 'SYS',
        messages: [
          {
            role: 'user',
            content: '',
            images: [{ mimeType: 'image/jpeg', base64Data: '/9j/4AAQ' }],
          },
        ],
        tools: [],
        onReasoningDelta: d => openaiReasoning.push(d),
      },
      async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"识别图片内容"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"这是一张 UI 截图"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      },
    )

    expect(openaiReasoning).toEqual(['识别图片内容'])
    expect(openaiRes.reasoning).toBe('识别图片内容')
    expect(openaiRes.text).toBe('这是一张 UI 截图')
    const openaiUserContent = (
      capturedBodies[1]?.messages as Array<{ role: string; content: unknown }>
    ).find(m => m.role === 'user')?.content as Array<Record<string, unknown>>
    expect(openaiUserContent).toEqual([
      {
        type: 'image_url',
        image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' },
      },
    ])
  })

  it('aborts hanging SSE stream immediately even when underlying fetch/stream ignores AbortSignal', async () => {
    let streamCancelled = false
    const hangingFetch: typeof fetch = async () => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
            ),
          )
          // 刻意不关闭且不监听 signal，模拟上游 SSE 长连接卡死
        },
        cancel() {
          streamCancelled = true
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }

    const route: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/neon',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: 'sk-test-abort',
    }
    const ctrl = new AbortController()
    const startedAt = Date.now()
    const timer = setTimeout(() => ctrl.abort(), 40)
    try {
      await expect(
        streamHostLlm(
          route,
          {
            systemPrefix: 'SYS',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
            signal: ctrl.signal,
            timeoutMs: 30_000,
          },
          hangingFetch,
        ),
      ).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      clearTimeout(timer)
    }
    expect(Date.now() - startedAt).toBeLessThan(1500)
    expect(streamCancelled).toBe(true)
  })

  it('enforces timeoutMs immediately even when fetch never resolves headers', async () => {
    const neverResolvingFetch: typeof fetch = () => new Promise<Response>(() => undefined)
    const route: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/neon',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: 'sk-test-timeout',
    }
    const ctrl = new AbortController()
    const startedAt = Date.now()
    await expect(
      streamHostLlm(
        route,
        {
          systemPrefix: 'SYS',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          signal: ctrl.signal,
          timeoutMs: 60,
        },
        neverResolvingFetch,
      ),
    ).rejects.toThrow(/超时/)
    expect(Date.now() - startedAt).toBeLessThan(1500)
  })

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
        { type: 'text', text: '插话', cache_control: { type: 'ephemeral' } },
      ],
    })
  })

  it('places Anthropic 4th ephemeral cache_control breakpoint on last message (including tool_result) for multi-turn history only', async () => {
    const captured: Array<{ messages: Array<{ role: string; content: unknown }> }> = []
    const mockFetch: typeof fetch = async (_url, init) => {
      captured.push(JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> })
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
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

    // 1. 单条消息（如独立摘要）不加消息级 cache_control
    await streamHostLlm(
      route,
      { systemPrefix: 'SYS', messages: [{ role: 'user', content: '单轮摘要' }], tools: [] },
      mockFetch,
    )
    expect(captured[0]!.messages).toEqual([{ role: 'user', content: '单轮摘要' }])

    // 2. 多轮历史：第 4 断点落于末条消息（out[out.length - 1]），确保本轮动态输入/工具结果跨步命中缓存
    await streamHostLlm(
      route,
      {
        systemPrefix: 'SYS',
        messages: [
          { role: 'user', content: '历史问题' },
          { role: 'assistant', text: '历史回复', toolCalls: [] },
          { role: 'user', content: '本轮动态状态板与新提问' },
        ],
        tools: [],
      },
      mockFetch,
    )
    expect(captured[1]!.messages).toEqual([
      { role: 'user', content: '历史问题' },
      { role: 'assistant', content: [{ type: 'text', text: '历史回复' }] },
      {
        role: 'user',
        content: [{ type: 'text', text: '本轮动态状态板与新提问', cache_control: { type: 'ephemeral' } }],
      },
    ])

    // 3. 含压缩段标记 + 末条为 user_tool_results：在压缩段末尾与末条 tool_result 最后一 block 分别落断点
    await streamHostLlm(
      route,
      {
        systemPrefix: 'SYS',
        messages: [
          { role: 'user', content: '[历史阶段折叠 seq:1-10] 阶段一摘要' },
          { role: 'assistant', text: '已记录阶段一摘要', toolCalls: [], cacheBreakpoint: true },
          { role: 'user', content: '活跃窗口提问' },
          { role: 'assistant', text: '', toolCalls: [{ callId: 'c1', name: 'list_tasks', input: {}, rawInputJson: '{}' }] },
          {
            role: 'user_tool_results',
            results: [
              { callId: 'c1', name: 'list_tasks', content: 'result-1' },
              { callId: 'c2', name: 'get_task_detail', content: 'result-2' },
            ],
          },
        ],
        tools: [],
      },
      mockFetch,
    )
    expect(captured[2]!.messages).toEqual([
      { role: 'user', content: '[历史阶段折叠 seq:1-10] 阶段一摘要' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '已记录阶段一摘要', cache_control: { type: 'ephemeral' } }],
      },
      { role: 'user', content: '活跃窗口提问' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'c1', name: 'list_tasks', input: {} }],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'c1', content: 'result-1' },
          { type: 'tool_result', tool_use_id: 'c2', content: 'result-2', cache_control: { type: 'ephemeral' } },
        ],
      },
    ])
  })

  it('preserves message_start usage when Anthropic message_delta reports zero input_tokens and supports toolChoiceNone on both protocols', async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    const tools = [{ name: 'list_tasks', description: 'list', inputSchema: { type: 'object' } }]
    const anthropicRoute: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/main',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: 'sk-ant-key',
    }
    const antRes = await streamHostLlm(
      anthropicRoute,
      { systemPrefix: 'SYS', messages: [{ role: 'user', content: '总结' }], tools, toolChoiceNone: true },
      async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1500,"cache_read_input_tokens":900,"cache_creation_input_tokens":120}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"总结正文"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":0,"output_tokens":55,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}\n\n',
        ])
      },
    )
    expect(capturedBodies[0]?.tool_choice).toEqual({ type: 'none' })
    expect((capturedBodies[0]?.tools as unknown[]).length).toBe(1)
    expect(antRes.usage).toEqual({
      inputTokens: 1500,
      outputTokens: 55,
      cacheReadTokens: 900,
      cacheWriteTokens: 120,
    })

    const openaiRoute: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/fast',
      protocol: 'openai-chat',
      endpointUrl: 'https://magpie.example/v1/chat/completions',
      apiKey: 'sk-oai-key',
    }
    await streamHostLlm(
      openaiRoute,
      { systemPrefix: 'SYS', messages: [{ role: 'user', content: '总结' }], tools, toolChoiceNone: true },
      async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"总结"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      },
    )
    expect(capturedBodies[1]?.tool_choice).toBe('none')
    expect((capturedBodies[1]?.tools as unknown[]).length).toBe(1)
  })

  it.each([
    ['prompt_tokens_details.cached_tokens', { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 700 }, cached_tokens: 500 }, 700],
    ['prompt_cache_hit_tokens', { prompt_tokens: 1000, completion_tokens: 20, prompt_cache_hit_tokens: 600, cached_tokens: 500 }, 600],
    ['usage.cached_tokens', { prompt_tokens: 1000, completion_tokens: 20, cached_tokens: 500, cache_read_input_tokens: 400 }, 500],
    ['usage.cache_read_input_tokens', { prompt_tokens: 1000, completion_tokens: 20, cache_read_input_tokens: 400 }, 400],
  ])('openai-chat 缓存命中字段兜底解析（%s）', async (_label, usagePayload, expectedCached) => {
    const mockFetch: typeof fetch = async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        `data: {"choices":[],"usage":${JSON.stringify(usagePayload)}}\n\n`,
        'data: [DONE]\n\n',
      ])
    const route: ResolvedHostLlmRoute = {
      providerId: 'openai-compat',
      providerName: 'OpenAI Compat',
      model: 'gpt-compat',
      protocol: 'openai-chat',
      endpointUrl: 'https://compat.example/v1/chat/completions',
      apiKey: 'sk-test-compat',
    }
    const res = await streamHostLlm(
      route,
      { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
      mockFetch,
    )
    expect(res.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 20,
      cacheReadTokens: expectedCached,
    })
  })

  it('显式声明双协议 tool_choice: auto、支持 omitToolCacheControl 逃生，并采集 SSE responseModel/responseId 与诊断响应头', async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    const capturedHeaders: Array<Record<string, string>> = []
    const tools = [
      { name: 'list_tasks', description: 'list', inputSchema: { type: 'object' } },
      { name: 'get_task_detail', description: 'detail', inputSchema: { type: 'object' } },
    ]

    const anthropicRoute: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/main',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: 'sk-ant-key',
    }
    const anthropicFetch: typeof fetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      capturedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()))
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder()
          controller.enqueue(
            enc.encode(
              'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ant_1","model":"claude-3-7-sonnet","usage":{"input_tokens":10}}}\n\n',
            ),
          )
          controller.enqueue(
            enc.encode(
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
            ),
          )
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-request-id': 'gw-ant-req-1',
          'set-cookie': 'secret=1',
        },
      })
    }

    // 1. 常规 Anthropic 请求：显式 tool_choice={type:'auto'}，末尾工具带 cache_control
    const antRes1 = await streamHostLlm(
      anthropicRoute,
      {
        systemPrefix: 'SYS',
        messages: [{ role: 'user', content: 'hi' }],
        tools,
        clientRequestId: 'sh_ant_1',
      },
      anthropicFetch,
    )
    expect(capturedBodies[0]?.tool_choice).toEqual({ type: 'auto' })
    const antTools1 = capturedBodies[0]?.tools as Array<Record<string, unknown>>
    expect(antTools1[0]?.cache_control).toBeUndefined()
    expect(antTools1[1]?.cache_control).toEqual({ type: 'ephemeral' })
    expect(capturedHeaders[0]?.['x-client-request-id']).toBe('sh_ant_1')
    expect(antRes1.responseMeta).toEqual({
      clientRequestId: 'sh_ant_1',
      responseModel: 'claude-3-7-sonnet',
      responseId: 'msg_ant_1',
      diagnosticHeaders: { 'x-request-id': 'gw-ant-req-1' },
    })

    // 2. 末次重试逃生 omitToolCacheControl=true：省略 tool-level cache_control
    await streamHostLlm(
      anthropicRoute,
      {
        systemPrefix: 'SYS',
        messages: [{ role: 'user', content: 'hi' }],
        tools,
        omitToolCacheControl: true,
        clientRequestId: 'sh_ant_2',
      },
      anthropicFetch,
    )
    const antTools2 = capturedBodies[1]?.tools as Array<Record<string, unknown>>
    expect(antTools2[0]?.cache_control).toBeUndefined()
    expect(antTools2[1]?.cache_control).toBeUndefined()
    expect(capturedBodies[1]?.tool_choice).toEqual({ type: 'auto' })

    // 3. OpenAI Chat 请求：显式 tool_choice='auto'，采集 chunk model & id
    const openaiRoute: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/fast',
      protocol: 'openai-chat',
      endpointUrl: 'https://magpie.example/v1/chat/completions',
      apiKey: 'sk-oai-key',
    }
    const oaiRes = await streamHostLlm(
      openaiRoute,
      {
        systemPrefix: 'SYS',
        messages: [{ role: 'user', content: 'hi' }],
        tools,
        clientRequestId: 'sh_oai_1',
      },
      async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder()
            controller.enqueue(
              enc.encode(
                'data: {"id":"chatcmpl-88","model":"gpt-4o-2025","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              ),
            )
            controller.close()
          },
        })
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'x-provider-backend': 'azure-east',
          },
        })
      },
    )
    expect(capturedBodies[2]?.tool_choice).toBe('auto')
    expect(oaiRes.responseMeta).toEqual({
      clientRequestId: 'sh_oai_1',
      responseModel: 'gpt-4o-2025',
      responseId: 'chatcmpl-88',
      diagnosticHeaders: { 'x-provider-backend': 'azure-east' },
    })

    // 4. tools 为空时不发送 tool_choice
    await streamHostLlm(
      openaiRoute,
      { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
      async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      },
    )
    expect(capturedBodies[3]?.tool_choice).toBeUndefined()
  })

  it.each(['anthropic-messages', 'openai-chat'] as const)(
    '读流期触发 idle_timeout（%s）：还原真实超时错误而非流提前中断，并记录完整诊断字段',
    async protocol => {
      const warns: string[] = []
      const logger: Logger = {
        debug: () => {},
        info: () => {},
        warn: (msg: string) => {
          warns.push(msg)
        },
        error: () => {},
      }
      const route: ResolvedHostLlmRoute = {
        providerId: 'magpie',
        providerName: 'magpie',
        model: 'group/bot-agent',
        protocol,
        endpointUrl:
          protocol === 'anthropic-messages'
            ? 'https://magpie.example/v1/messages'
            : 'https://magpie.example/v1/chat/completions',
        apiKey: 'sk-test-idle',
      }
      const encoder = new TextEncoder()
      const hangingAfterStartFetch: typeof fetch = async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (protocol === 'anthropic-messages') {
              controller.enqueue(
                encoder.encode(
                  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_hang","model":"gemini-4-neon","usage":{"input_tokens":100}}}\n\n',
                ),
              )
              controller.enqueue(
                encoder.encode(
                  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"深度思考中"}}\n\n',
                ),
              )
            } else {
              controller.enqueue(
                encoder.encode(
                  'data: {"id":"chatcmpl_hang","model":"gemini-4-neon","choices":[{"delta":{"reasoning_content":"深度思考中"}}]}\n\n',
                ),
              )
            }
            // 不再发送后续帧且不关闭流，等待触发 idle_timeout
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }

      let caught: unknown
      try {
        await streamHostLlm(
          route,
          {
            systemPrefix: 'SYS',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
            idleTimeoutMs: 60,
            totalTimeoutMs: 5_000,
            origin: 'user',
            logger,
          },
          hangingAfterStartFetch,
        )
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(HostLlmError)
      const llmErr = caught as HostLlmError
      expect(llmErr.code).toBe('idle_timeout')
      expect(llmErr.retryable).toBe(true)
      expect(llmErr.message).toMatch(/空闲超时/)
      expect(llmErr.message).not.toMatch(/流提前中断/)

      const diagLine = warns.find(w => w.includes('"reason":"llm_stream_error"'))
      expect(diagLine).toBeDefined()
      const diag = JSON.parse(diagLine!.slice(diagLine!.indexOf('{'))) as Record<string, unknown>
      expect(diag.guardTimedOut).toBe(true)
      expect(diag.abortSource).toBe('idle_timeout')
      expect(diag.receivedBytes).toBeGreaterThan(0)
      expect(diag.receivedFrames).toBeGreaterThanOrEqual(1)
      expect(diag.reasoningChars).toBe(5)
      expect(diag.textChars).toBe(0)
      expect(diag.activeToolsCount).toBe(0)
      expect(typeof diag.elapsedMs).toBe('number')
      expect(typeof diag.firstFrameMs).toBe('number')
      expect(typeof diag.lastFrameAgeMs).toBe('number')
      expect(String(diag.errorMessage)).toMatch(/空闲超时/)
    },
  )

  it('三段式默认超时：持续收到 thinking_delta 与 SSE 心跳跨越 120s 正常完成；长思考超 600s 触发 total_timeout 且不可重试；长耗时静默超 120s 触发不可重试 idle_timeout', async () => {
    vi.useFakeTimers()
    try {
      const encoder = new TextEncoder()
      const route: ResolvedHostLlmRoute = {
        providerId: 'magpie',
        providerName: 'magpie',
        model: 'group/bot-agent',
        protocol: 'anthropic-messages',
        endpointUrl: 'https://magpie.example/v1/messages',
        apiKey: 'sk-test-long-think',
      }

      // 1) 持续每 40s 下发 thinking_delta / SSE 注释心跳，总耗时 220s（> 原 120s 上限）后正常完成
      let ctrl1!: ReadableStreamDefaultController<Uint8Array>
      const longOkPromise = streamHostLlm(
        route,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                ctrl1 = controller
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      )
      await vi.advanceTimersByTimeAsync(1_000)
      ctrl1.enqueue(
        encoder.encode(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":50}}}\n\n',
        ),
      )
      for (let i = 0; i < 5; i += 1) {
        await vi.advanceTimersByTimeAsync(40_000)
        ctrl1.enqueue(
          encoder.encode(
            i % 2 === 0
              ? 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"想"}}\n\n'
              : ': keep-alive heartbeat\n\n',
          ),
        )
      }
      await vi.advanceTimersByTimeAsync(20_000)
      ctrl1.enqueue(
        encoder.encode(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"长思考结论"}}\n\n',
        ),
      )
      ctrl1.enqueue(
        encoder.encode(
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        ),
      )
      ctrl1.close()
      const longOk = await longOkPromise
      expect(longOk.text).toBe('长思考结论')
      expect(longOk.reasoning).toBe('想想想')

      // 2) 持续心跳直到撞满 600s 总上限 -> 抛出 total_timeout 且 retryable=false
      let ctrl2!: ReadableStreamDefaultController<Uint8Array>
      const totalPromise = streamHostLlm(
        route,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                ctrl2 = controller
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      )
      const totalSettled = totalPromise.catch(err => err)
      await vi.advanceTimersByTimeAsync(1_000)
      ctrl2.enqueue(
        encoder.encode(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":50}}}\n\n',
        ),
      )
      for (let t = 0; t < 12; t += 1) {
        await vi.advanceTimersByTimeAsync(50_000)
        try {
          ctrl2.enqueue(encoder.encode(': ping\n\n'))
        } catch {
          // 已超时关闭流
        }
      }
      const totalErr = (await totalSettled) as HostLlmError
      expect(totalErr).toBeInstanceOf(HostLlmError)
      expect(totalErr.code).toBe('total_timeout')
      expect(totalErr.retryable).toBe(false)
      expect(totalErr.message).toMatch(/总耗时超时/)

      // 3) 持续思考 90s 后静默超 120s（总耗时 210s >= 180s）-> 抛出 idle_timeout 且 retryable=false
      let ctrl3!: ReadableStreamDefaultController<Uint8Array>
      const longIdlePromise = streamHostLlm(
        route,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                ctrl3 = controller
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      )
      const longIdleSettled = longIdlePromise.catch(err => err)
      await vi.advanceTimersByTimeAsync(1_000)
      ctrl3.enqueue(
        encoder.encode(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_3","usage":{"input_tokens":50}}}\n\n',
        ),
      )
      await vi.advanceTimersByTimeAsync(90_000)
      ctrl3.enqueue(
        encoder.encode(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"继续"}}\n\n',
        ),
      )
      await vi.advanceTimersByTimeAsync(121_000)
      const longIdleErr = (await longIdleSettled) as HostLlmError
      expect(longIdleErr).toBeInstanceOf(HostLlmError)
      expect(longIdleErr.code).toBe('idle_timeout')
      expect(longIdleErr.retryable).toBe(false)
      expect(longIdleErr.message).toMatch(/空闲超时/)
    } finally {
      vi.useRealTimers()
    }
  })

  it('上游真实提前 EOF 时诊断日志标记 guardTimedOut=false 与 abortSource=upstream_eof', async () => {
    const warns: string[] = []
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: (msg: string) => {
        warns.push(msg)
      },
      error: () => {},
    }
    const route: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/bot-agent',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://magpie.example/v1/messages',
      apiKey: 'sk-test-eof',
    }
    await expect(
      streamHostLlm(
        route,
        { systemPrefix: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [], logger },
        async () =>
          sseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_eof","usage":{"input_tokens":10}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu1","name":"list_tasks","input":{}}}\n\n',
          ]),
      ),
    ).rejects.toMatchObject({ code: 'upstream_eof', retryable: true })

    const diagLine = warns.find(w => w.includes('"reason":"llm_stream_error"'))
    expect(diagLine).toBeDefined()
    const diag = JSON.parse(diagLine!.slice(diagLine!.indexOf('{'))) as Record<string, unknown>
    expect(diag.guardTimedOut).toBe(false)
    expect(diag.abortSource).toBe('upstream_eof')
    expect(diag.activeToolsCount).toBe(1)
    expect(diag.receivedFrames).toBe(2)
  })
})
