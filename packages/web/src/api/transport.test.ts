import {
  agentConfigGetResponseSchema,
  agentConfigSecretPutResponseSchema,
  botDefinitionSchema,
  deviceListResponseSchema,
  webProxyHealthResponseSchema,
  webProxyTargetsResponseSchema,
} from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { ApiError, ApiTransport } from './transport'

function transportWithJson(body: unknown, status = 200): ApiTransport {
  return new ApiTransport({
    fetchImpl: () =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      ),
  })
}

describe('ApiTransport forward-compatible response parsing', () => {
  it('accepts unknown nested fields in DeviceSummary, AgentConfig, BotAttentionPolicy and web proxy DTOs', async () => {
    const devicesRes = await transportWithJson({
      extraTopField: 'ignored',
      devices: [
        {
          deviceId: 'dev-1',
          hostname: 'alpha',
          os: 'linux',
          arch: 'x64',
          version: '0.99.0',
          status: 'online',
          lastSeenAt: '2026-12-28T10:00:00.000Z',
          futureDeviceFlag: true,
          metrics: {
            cpuLoad: { load1: 0.5, load5: 0.4, load15: 0.3, futureLoad: 0.1 },
            mem: { totalBytes: 2048, usedBytes: 512, futureMem: 1 },
            disk: { totalBytes: 10000, usedBytes: 2000 },
            uptimeSec: 3600,
            futureMetric: 42,
          },
          tailnet: { ip: '100.64.0.2', name: 'alpha.ts.net', futureNetField: 'ok' },
        },
      ],
    }).request('GET', '/api/devices', deviceListResponseSchema)
    expect(devicesRes.devices[0]?.deviceId).toBe('dev-1')
    expect((devicesRes.devices[0] as Record<string, unknown>).futureDeviceFlag).toBeUndefined()

    const agentCfgRes = await transportWithJson({
      config: {
        rev: 3,
        updatedAt: '2026-12-28T10:00:00.000Z',
        futureConfigSection: { enabled: true },
        providers: [
          {
            id: 'magpie',
            name: 'magpie',
            baseUrl: 'http://10.0.0.1:3425',
            keySecret: { secretId: 'model.key', futureKeyMeta: 'x' },
            futureProviderOption: 123,
          },
        ],
        instructions: { text: '', futureHint: 'x' },
        skills: [],
        mcp: [],
        engines: {
          agy: { enabled: true, authMode: 'subscription', futureEngineFlag: true },
          codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'main', futureEngineFlag: true },
          dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
        },
        deviceOverrides: {},
      },
      secrets: { 'model.key': { set: true, updatedAt: '2026-12-28T10:00:00.000Z' } },
      devices: { 'dev-1': { appliedRev: 3, futureDeviceStatus: 'synced' } },
    }).request('GET', '/api/agent-config', agentConfigGetResponseSchema)
    expect(agentCfgRes.config.rev).toBe(3)
    expect(agentCfgRes.secrets['model.key']?.set).toBe(true)

    const botRes = await transportWithJson({
      id: 'bot:ops-1',
      kind: 'scenario',
      name: 'Ops Bot',
      hostDeviceId: 'dev-1',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      attentionPolicy: {
        notifyMinSeverity: 'high',
        autoHandleRoutine: true,
        futurePolicyFlag: 'allow',
        quietHours: {
          start: '23:00',
          end: '07:00',
          timezone: 'Asia/Shanghai',
          futureQuietMode: 'mute',
        },
      },
    }).request('GET', '/api/bots/bot:ops-1', botDefinitionSchema)
    expect(botRes.attentionPolicy.quietHours?.timezone).toBe('Asia/Shanghai')

    const proxyTargets = await transportWithJson({
      futureMeta: true,
      targets: [
        {
          id: 'dsh-main',
          label: 'DSH',
          kind: 'dsh',
          mountPath: '/proxy/dsh-main/',
          autoAuth: true,
          futureProxyCap: 'ws-v2',
        },
      ],
    }).request('GET', '/api/proxy/targets', webProxyTargetsResponseSchema)
    expect(proxyTargets.targets[0]?.id).toBe('dsh-main')

    const proxyHealth = webProxyHealthResponseSchema.parse({
      id: 'dsh-main',
      online: true,
      latencyMs: 12,
      checkedAt: '2026-12-28T10:00:00.000Z',
      futureDiagnostic: 'ok',
    })
    expect(proxyHealth.online).toBe(true)
  })

  it('keeps strict validation on sensitive secret status responses to prevent leaking extra fields', async () => {
    const leakedAgentConfig = transportWithJson({
      config: {
        rev: 1,
        updatedAt: '2026-12-28T10:00:00.000Z',
        model: {
          name: 'magpie',
          baseUrl: 'http://10.0.0.1:3425',
          keySecret: { secretId: 'model.key' },
          defaultModels: { codex: 'main' },
        },
        instructions: { text: '' },
        skills: [],
        mcp: [],
        agents: [],
        engines: { codex: { enabled: true }, dsh: { enabled: true } },
        deviceOverrides: {},
      },
      secrets: { 'model.key': { set: true, value: 'PLAINTEXT-LEAK' } },
      devices: {},
    })
    await expect(
      leakedAgentConfig.request('GET', '/api/agent-config', agentConfigGetResponseSchema),
    ).rejects.toMatchObject({ code: 'PROTOCOL_UNSUPPORTED' })

    const leakedPutSecret = transportWithJson({
      set: true,
      updatedAt: '2026-12-28T10:00:00.000Z',
      value: 'PLAINTEXT-LEAK',
    })
    await expect(
      leakedPutSecret.request('PUT', '/api/agent-config/secrets/model.key', agentConfigSecretPutResponseSchema),
    ).rejects.toBeInstanceOf(ApiError)
  })
})
