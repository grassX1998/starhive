import { FEATURE_HEADER, type AgentConfig } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { ApiClient, ApiError } from './client'

function validConfig(): AgentConfig {
  return {
    rev: 3,
    updatedAt: '2026-11-21T10:00:00.000Z',
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'http://10.0.0.1:3425',
        keySecret: { secretId: 'model.key' },
      },
    ],
    instructions: { text: '' },
    skills: [],
    mcp: [],
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'main' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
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
    expect(headers[FEATURE_HEADER]).toContain('agentConfig.v3')
    expect(headers[FEATURE_HEADER]).toContain('agentConfig.v4')
    expect(headers[FEATURE_HEADER]).toContain('engines.v1')
    expect(headers[FEATURE_HEADER]).toContain('engines.v2')
    expect(headers[FEATURE_HEADER]).toContain('usage.v1')
    expect(fake.calls[0]?.init?.credentials).toBe('include')
  })

  it('PUT 版本冲突抛 409 ApiError 并保留 code 与 rev', async () => {
    const fake = fakeFetch(() => ({
      status: 409,
      body: { error: { code: 'CONFLICT', message: 'agent config revision conflict (current rev=4)' }, rev: 4 },
    }))
    const client = new ApiClient({ fetchImpl: fake.fetchImpl })
    await expect(
      client.putAgentConfig({ rev: 3, config: validConfig() }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT', rev: 4 })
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
              codex: { status: 'missing' },
              dsh: { status: 'failed', error: '网络超时' },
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

  it('v2 引擎版本检查 / 目标锁定 / 登录探测与用量查询', async () => {
    const fake = fakeFetch((url, init) => {
      if (url === '/api/agent-config/engines/check-updates') {
        return {
          status: 200,
          body: {
            checkedAt: '2026-11-23T12:00:00.000Z',
            engines: [
              { engine: 'agy', lockedVersion: '2.1.330', configuredVersion: '2.1.330', latestVersion: '2.1.400' },
              { engine: 'codex', lockedVersion: '0.162.1', configuredVersion: '0.162.1', latestVersion: '0.162.1' },
              { engine: 'dsh', lockedVersion: '1.2.15', configuredVersion: '1.2.15', error: 'upstream 503' },
            ],
          },
        }
      }
      if (url === '/api/agent-config/engines/versions' && init?.method === 'PUT') {
        return {
          status: 200,
          body: {
            rev: 6,
            updatedAt: '2026-11-23T12:01:00.000Z',
            dispatched: [{ deviceId: 'd-1', engine: 'agy', version: '2.1.400' }],
            engineVersions: {},
          },
        }
      }
      if (url === '/api/devices/d-1/engines/probe-auth' && init?.method === 'POST') {
        return {
          status: 200,
          body: {
            engines: {
              codex: { status: 'ready', activeVersion: '0.162.1', auth: { loggedIn: true } },
              dsh: { status: 'ready', activeVersion: '1.2.15' },
            },
          },
        }
      }
      if (url === '/api/devices/d-1/engines/agy/update' && init?.method === 'POST') {
        return { status: 200, body: { engine: 'agy', accepted: true } }
      }
      if (url === '/api/agent-config/engines/system-update' && init?.method === 'POST') {
        return {
          status: 200,
          body: {
            engine: 'agy',
            dispatched: ['d-1'],
            results: [{ deviceId: 'd-1', hostname: 'alpha', status: 'accepted' }],
          },
        }
      }
      if (url === '/api/agent-config/engines/auto-update' && (init?.method ?? 'GET') === 'GET') {
        return {
          status: 200,
          body: {
            running: false,
            lastCheckedAt: '2026-11-26T10:00:00.000Z',
            items: [
              {
                engine: 'agy',
                effectiveEnabled: true,
                status: 'up-to-date',
                fromVersion: '2.1.330',
                toVersion: '2.1.330',
              },
            ],
          },
        }
      }
      if (url === '/api/agent-config/engines/auto-update/run' && init?.method === 'POST') {
        return {
          status: 200,
          body: {
            checkedAt: '2026-11-26T10:05:00.000Z',
            items: [
              {
                engine: 'agy',
                effectiveEnabled: true,
                status: 'updated',
                fromVersion: '2.1.330',
                toVersion: '2.1.400',
                dispatchedDevices: 1,
              },
            ],
          },
        }
      }
      if (url.startsWith('/api/usage')) {
        return {
          status: 200,
          body: {
            generatedAt: '2026-11-23T12:00:00.000Z',
            range: '7d',
            totals: {
              inputTokens: 1000,
              outputTokens: 500,
              reasoningTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalTokens: 1500,
              providerCostUsd: 1.25,
              subscriptionValueUsd: 0.5,
              chats: 2,
              turns: 4,
            },
            devices: [],
            byEngine: [],
            byModel: [],
          },
        }
      }
      return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'missing' } } }
    })
    const client = new ApiClient({ fetchImpl: fake.fetchImpl })

    const checked = await client.checkEngineUpdates()
    expect(checked.engines[0]?.latestVersion).toBe('2.1.400')
    const putVer = await client.updateEngineVersions({ targets: { codex: '2.1.400' }, applyOnline: true })
    expect(putVer.rev).toBe(6)
    const probed = await client.probeDeviceEngineAuth('d-1')
    expect(probed.engines.codex?.auth?.loggedIn).toBe(true)
    const sysOne = await client.updateDeviceSystemEngine('d-1', 'agy')
    expect(sysOne).toEqual({ engine: 'agy', accepted: true })
    const sysAll = await client.updateSystemEngineAll({ engine: 'agy' })
    expect(sysAll.dispatched).toEqual(['d-1'])
    const autoStatus = await client.getEngineAutoUpdateStatus()
    expect(autoStatus.running).toBe(false)
    expect(autoStatus.items[0]?.engine).toBe('agy')
    const autoRun = await client.runEngineAutoUpdate({ engine: 'agy' })
    expect(autoRun.items[0]?.status).toBe('updated')
    const usage = await client.getUsage({ range: '7d', deviceId: 'd-1', engine: 'agy', authMode: 'provider' })
    expect(usage.totals.providerCostUsd).toBe(1.25)
    expect(fake.calls.some(call => call.url === '/api/usage?range=7d&deviceId=d-1&engine=agy&authMode=provider')).toBe(true)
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
