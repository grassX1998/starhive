import { createServer, type Server } from 'node:http'

import type { EffectiveAgentConfig } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { runModelConnectivityTest } from './modelTest.js'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.close(() => resolve())
        }),
    ),
  )
})

function startServer(
  handler: (req: { url: string; body: string; headers: Record<string, string | string[] | undefined> }) => {
    status: number
    body: string
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const result = handler({
          url: req.url ?? '/',
          body: Buffer.concat(chunks).toString('utf8'),
          headers: req.headers,
        })
        res.writeHead(result.status, { 'content-type': 'application/json' })
        res.end(result.body)
      })
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      servers.push(server)
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        reject(new Error('unexpected server address'))
        return
      }
      resolve(`http://127.0.0.1:${addr.port}`)
    })
  })
}

function makeEffectiveConfig(baseUrl: string, extra?: Partial<EffectiveAgentConfig>): EffectiveAgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-12-03T00:00:00.000Z',
    deviceId: 'dev-1',
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl,
        keySecret: { secretId: 'magpie-key' },
        protocols: ['anthropic-messages', 'openai-responses'],
      },
    ],
    instructions: { text: '' },
    skills: [],
    mcp: [],
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'codex/gpt-6.2-sol' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
    },
    ...extra,
  }
}

describe('runModelConnectivityTest', () => {
  it('tests all enabled protocols and surfaces partial failure on OpenAI Responses 503', async () => {
    const seen: Array<{ url: string; model: string }> = []
    const baseUrl = await startServer(({ url, body }) => {
      const parsed = JSON.parse(body) as { model: string }
      seen.push({ url, model: parsed.model })
      if (url === '/v1/messages') {
        return { status: 200, body: '{"id":"msg_1"}' }
      }
      return { status: 503, body: 'Service Unavailable' }
    })

    const result = await runModelConnectivityTest({
      config: makeEffectiveConfig(baseUrl),
      secrets: new Map([['magpie-key', 'SECRET-TOKEN']]),
      now: () => Date.now(),
      timeoutMs: 5000,
    })

    expect(result.ok).toBe(false)
    expect(result.kind).toBe('network')
    expect(result.message).toContain('OpenAI Responses (Codex)')
    expect(result.message).toContain('503')
    expect(result.checks).toHaveLength(2)
    expect(result.checks?.find(c => c.protocol === 'anthropic-messages')?.ok).toBe(true)
    expect(result.checks?.find(c => c.protocol === 'openai-responses')).toMatchObject({
      ok: false,
      status: 503,
      kind: 'network',
      model: 'codex/gpt-6.2-sol',
    })
    expect(seen).toEqual(
      expect.arrayContaining([
        { url: '/v1/messages', model: 'group/main' },
        { url: '/v1/responses', model: 'codex/gpt-6.2-sol' },
      ]),
    )
    expect(JSON.stringify(result)).not.toContain('SECRET-TOKEN')
  })

  it('routes through explicit HTTP proxy when proxyMode is proxy', async () => {
    const proxiedUrls: string[] = []
    const proxyUrl = await startServer(({ url }) => {
      proxiedUrls.push(url)
      return { status: 200, body: '{"id":"resp_ok"}' }
    })

    const config = makeEffectiveConfig('http://10.0.0.40:3425', {
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'http://10.0.0.40:3425',
          keySecret: { secretId: 'magpie-key' },
          protocols: ['openai-responses'],
          proxyMode: 'proxy',
          proxyUrl,
        },
      ],
    })

    const result = await runModelConnectivityTest({
      config,
      secrets: new Map([['magpie-key', 'SECRET-TOKEN']]),
      now: () => Date.now(),
      timeoutMs: 5000,
    })

    expect(result.ok).toBe(true)
    expect(proxiedUrls).toEqual(['http://10.0.0.40:3425/v1/responses'])
  })

  it('支持带查询串 URL、防大响应 OOM、脱敏环境变量代理密码且识别非法代理协议', async () => {
    let seenUrl = ''
    const baseUrl = await startServer(req => {
      seenUrl = req.url
      return { status: 500, body: 'X'.repeat(512 * 1024) }
    })

    const cfg: EffectiveAgentConfig = {
      deviceId: 'dev-1',
      rev: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      providers: [
        {
          id: 'p1',
          name: 'Local',
          baseUrl: `${baseUrl}/v1/messages?api-version=2025`,
          protocols: ['anthropic-messages'],
          models: [{ id: 'claude-sonnet' }],
          keySecret: { secretId: 'k1' },
        },
      ],
      instructions: { text: '' },
      skills: [],
      mcp: [],
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'subscription' },
        dsh: { enabled: true, authMode: 'subscription' },
      },
    }

    const res = await runModelConnectivityTest({
      config: cfg,
      secrets: new Map([['k1', 'sk-test']]),
      now: () => Date.now(),
      timeoutMs: 5000,
    })
    expect(res.ok).toBe(false)
    expect(seenUrl).toBe('/v1/messages?api-version=2025')
    expect((res.message ?? '').length).toBeLessThan(1000)

    const envLeakRes = await runModelConnectivityTest({
      config: {
        ...cfg,
        providers: [
          {
            id: 'p1',
            name: 'Public',
            baseUrl: 'https://api.example.com',
            protocols: ['anthropic-messages'],
            models: [{ id: 'claude-sonnet' }],
            proxyMode: 'proxy',
            keySecret: { secretId: 'k1' },
          },
        ],
      },
      secrets: new Map([['k1', 'sk-test']]),
      env: { HTTPS_PROXY: 'ftp://proxyUser:EnvSecret999@proxy.invalid:21' },
      now: () => Date.now(),
      timeoutMs: 2000,
    })
    expect(envLeakRes.ok).toBe(false)
    expect(envLeakRes.message).not.toContain('EnvSecret999')
    expect(envLeakRes.message).not.toContain('proxyUser')
  })

  it('probeToolContract=true 覆盖 anthropic-messages 与 openai-chat：强制 1-Tool 探针成功与静默退化纯文本判定', async () => {
    const capturedProbes: Array<{ url: string; body: Record<string, unknown> }> = []
    let mode: 'healthy' | 'degraded' = 'healthy'

    const baseUrl = await startServer(({ url, body }) => {
      const parsed = JSON.parse(body) as Record<string, unknown>
      if (parsed.tools !== undefined) {
        capturedProbes.push({ url, body: parsed })
        if (url === '/v1/messages') {
          return mode === 'healthy'
            ? {
                status: 200,
                body: JSON.stringify({
                  id: 'msg_probe',
                  model: 'claude-3-7-sonnet',
                  stop_reason: 'tool_use',
                  content: [{ type: 'tool_use', id: 'tu_1', name: 'ping_tool_contract', input: {} }],
                }),
              }
            : {
                status: 200,
                body: JSON.stringify({
                  id: 'msg_degraded',
                  model: 'claude-fallback-text',
                  stop_reason: 'end_turn',
                  content: [{ type: 'text', text: 'I cannot call tools.' }],
                }),
              }
        }
        return mode === 'healthy'
          ? {
              status: 200,
              body: JSON.stringify({
                id: 'chatcmpl_probe',
                model: 'gpt-4o-mini',
                choices: [
                  {
                    finish_reason: 'tool_calls',
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [
                        {
                          id: 'call_1',
                          type: 'function',
                          function: { name: 'ping_tool_contract', arguments: '{}' },
                        },
                      ],
                    },
                  },
                ],
              }),
            }
          : {
              status: 200,
              body: JSON.stringify({
                id: 'chatcmpl_degraded',
                model: 'gpt-text-only',
                choices: [
                  {
                    finish_reason: 'stop',
                    message: { role: 'assistant', content: 'pong' },
                  },
                ],
              }),
            }
      }
      return { status: 200, body: '{"id":"ping_ok"}' }
    })

    const cfg = makeEffectiveConfig(baseUrl, {
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl,
          keySecret: { secretId: 'magpie-key' },
          protocols: ['anthropic-messages', 'openai-chat'],
        },
      ],
    })

    // 1. 双协议 1-Tool 探针均正常返回 tool_use / tool_calls
    const healthyRes = await runModelConnectivityTest({
      config: cfg,
      secrets: new Map([['magpie-key', 'SECRET-TOKEN']]),
      probeToolContract: true,
      now: () => Date.now(),
      timeoutMs: 5000,
    })
    expect(healthyRes.ok).toBe(true)
    expect(healthyRes.checks).toHaveLength(2)
    expect(healthyRes.checks?.find(c => c.protocol === 'anthropic-messages')?.toolContract).toMatchObject({
      ok: true,
      status: 200,
      responseModel: 'claude-3-7-sonnet',
    })
    expect(healthyRes.checks?.find(c => c.protocol === 'openai-chat')?.toolContract).toMatchObject({
      ok: true,
      status: 200,
      responseModel: 'gpt-4o-mini',
    })

    // 校验强制 1-Tool 声明与 tool_choice
    const antProbe = capturedProbes.find(p => p.url === '/v1/messages')?.body
    expect(antProbe?.tool_choice).toEqual({ type: 'tool', name: 'ping_tool_contract' })
    expect(antProbe?.tools).toEqual([
      expect.objectContaining({
        name: 'ping_tool_contract',
        input_schema: { type: 'object', properties: {} },
      }),
    ])
    const oaiProbe = capturedProbes.find(p => p.url === '/v1/chat/completions')?.body
    expect(oaiProbe?.tool_choice).toEqual({
      type: 'function',
      function: { name: 'ping_tool_contract' },
    })
    expect(oaiProbe?.tools).toEqual([
      expect.objectContaining({
        type: 'function',
        function: expect.objectContaining({
          name: 'ping_tool_contract',
          parameters: { type: 'object', properties: {} },
        }),
      }),
    ])

    // 2. 上游网关静默丢弃 tools 退化为纯文本 end_turn / stop 时准确判败
    mode = 'degraded'
    const degradedRes = await runModelConnectivityTest({
      config: cfg,
      secrets: new Map([['magpie-key', 'SECRET-TOKEN']]),
      probeToolContract: true,
      now: () => Date.now(),
      timeoutMs: 5000,
    })
    expect(degradedRes.ok).toBe(false)
    expect(degradedRes.kind).toBe('engine')
    const antFail = degradedRes.checks?.find(c => c.protocol === 'anthropic-messages')
    expect(antFail?.ok).toBe(false)
    expect(antFail?.toolContract?.ok).toBe(false)
    expect(antFail?.toolContract?.responseModel).toBe('claude-fallback-text')
    expect(antFail?.message).toContain('stop_reason=end_turn')
    const oaiFail = degradedRes.checks?.find(c => c.protocol === 'openai-chat')
    expect(oaiFail?.ok).toBe(false)
    expect(oaiFail?.toolContract?.ok).toBe(false)
    expect(oaiFail?.toolContract?.responseModel).toBe('gpt-text-only')
    expect(oaiFail?.message).toContain('finish_reason=stop')
  })
})
