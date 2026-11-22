import { FEATURE_HEADER, type AgentConfig } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { ApiClient, ApiError } from './client'

function validConfig(): AgentConfig {
  return {
    rev: 3,
    updatedAt: '2026-11-21T10:00:00.000Z',
    model: {
      name: 'magpie',
      baseUrl: 'http://10.0.0.1:3425',
      keySecret: { secretId: 'model.key' },
      defaultModels: { claude: 'main' },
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
    deviceOverrides: {},
  }
}

interface Captured {
  url: string
  init: RequestInit | undefined
}

function fakeFetch(
  responder: (url: string, init: RequestInit | undefined) => { status: number; body: unknown },
): { fetchImpl: (url: string, init?: RequestInit) => Promise<Response>; calls: Captured[] } {
  const calls: Captured[] = []
  return {
    calls,
    fetchImpl: (url, init) => {
      calls.push({ url, init })
      const result = responder(url, init)
      return Promise.resolve(
        new Response(JSON.stringify(result.body), {
          status: result.status,
          headers: { 'content-type': 'application/json' },
        }),
      )
    },
  }
}

describe('Agent 配置 REST 客户端', () => {
  it('GET /api/agent-config 带上特性头和凭据', async () => {
    const config = validConfig()
    const fake = fakeFetch(() => ({
      status: 200,
      body: { config, secrets: { 'model.key': { set: true } }, devices: { 'd-1': { appliedRev: 3 } } },
    }))
    const client = new ApiClient({ fetchImpl: fake.fetchImpl })
    const response = await client.getAgentConfig()
    expect(response.config.rev).toBe(3)
    expect(fake.calls[0]?.url).toBe('/api/agent-config')
    const headers = fake.calls[0]?.init?.headers as Record<string, string>
    expect(headers[FEATURE_HEADER]).toContain('agentConfig.v1')
    expect(headers[FEATURE_HEADER]).toContain('agentConfig.v2')
    expect(headers[FEATURE_HEADER]).toContain('engines.v1')
    expect(headers[FEATURE_HEADER]).toContain('engines.v2')
    expect(fake.calls[0]?.init?.credentials).toBe('include')
  })

  it('PUT 版本冲突抛 409 ApiError', async () => {
    const fake = fakeFetch(() => ({ status: 409, body: { error: 'CONFLICT', rev: 4 } }))
    const client = new ApiClient({ fetchImpl: fake.fetchImpl })
    await expect(
      client.putAgentConfig({ rev: 3, config: validConfig() }),
    ).rejects.toMatchObject({ status: 409 })
    const headers = fake.calls[0]?.init?.headers as Record<string, string>
    expect(headers['content-type']).toBe('application/json')
  })

  it('密钥只写：PUT / DELETE 不回显原文', async () => {
    const fake = fakeFetch((url, init) =>
      init?.method === 'DELETE'
        ? { status: 200, body: { set: false } }
        : { status: 200, body: { set: true, updatedAt: '2026-11-21T10:00:00.000Z' } },
    )
    const client = new ApiClient({ fetchImpl: fake.fetchImpl })
    const saved = await client.putAgentConfigSecret('model.key', 's3cret')
    expect(saved.set).toBe(true)
    expect(fake.calls[0]?.url).toBe('/api/agent-config/secrets/model.key')
    expect(JSON.parse(String(fake.calls[0]?.init?.body))).toEqual({ value: 's3cret' })
    const removed = await client.deleteAgentConfigSecret('model.key')
    expect(removed.set).toBe(false)
    expect(fake.calls[1]?.init?.method).toBe('DELETE')
  })

  it('导入 scan / apply 与设备引擎策略、ensure', async () => {
    const fake = fakeFetch(url => {
      if (url === '/api/agent-config/import/scan') {
        return {
          status: 200,
          body: {
            scanId: 'scan-1',
            skills: [],
            mcp: [],
            agents: [],
            plugins: [],
            hooks: [],
          },
        }
      }
      if (url === '/api/agent-config/import/apply') return { status: 200, body: { ok: true } }
      if (url.endsWith('/engines')) {
        return {
          status: 200,
          body: {
            policy: 'auto',
            engines: {
              claude: { status: 'ready', activeVersion: '2.1.330' },
              codex: { status: 'missing' },
              opencode: { status: 'failed', error: '网络超时' },
            },
          },
        }
      }
      if (url.endsWith('/engines/policy')) return { status: 200, body: { policy: 'off' } }
      if (url.endsWith('/engines/codex/ensure')) {
        return { status: 200, body: { engine: 'codex', version: '0.162.1' } }
      }
      return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'missing' } } }
    })
    const client = new ApiClient({ fetchImpl: fake.fetchImpl })

    const scan = await client.scanAgentConfigImport({ deviceId: 'd-1' })
    expect(scan.scanId).toBe('scan-1')
    await client.applyAgentConfigImport({
      scanId: scan.scanId,
      selection: { model: true },
      scope: 'global',
      expectedRev: 3,
    })
    const engines = await client.getDeviceEngines('d-1')
    expect(engines.policy).toBe('auto')
    expect((await client.updateDeviceEnginePolicy('d-1', 'off')).policy).toBe('off')
    expect((await client.ensureDeviceEngine('d-1', 'codex')).version).toBe('0.162.1')

    expect(fake.calls.some(call => call.url === '/api/devices/d-1/engines')).toBe(true)
    expect(fake.calls.some(call => call.url === '/api/devices/d-1/engines/policy')).toBe(true)
  })

  it('非 JSON 错误体也能给出状态码', async () => {
    const client = new ApiClient({
      fetchImpl: (_url, _init) =>
        Promise.resolve(new Response('bad gateway', { status: 502 })),
    })
    const error = await client.getAgentConfig().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(502)
  })
})
