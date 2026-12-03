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
    model: {
      name: 'magpie',
      baseUrl,
      keySecret: { secretId: 'magpie-key' },
      defaultModels: { claude: 'group/main', codex: 'codex/gpt-6.2-sol' },
    },
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl,
        keySecret: { secretId: 'magpie-key' },
        protocols: ['anthropic-messages', 'openai-responses'],
      },
    ],
    engineAuth: {
      claude: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
      codex: { mode: 'provider', providerId: 'magpie', defaultModel: 'codex/gpt-6.2-sol' },
      opencode: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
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
})
