import { describe, expect, it, vi } from 'vitest'

import {
  resolveAgentConfig,
  type AgentConfig,
  type BrokerRequestFrame,
  type EffectiveAgentConfig,
} from '@starhive/protocol'

import { silentLogger } from '../log.js'
import { dispatchBrokerRequest } from './router.js'

type RouterContext = Parameters<typeof dispatchBrokerRequest>[1]

function makeFullConfig(): AgentConfig {
  return {
    rev: 2,
    updatedAt: '2026-06-01T00:00:00.000Z',
    model: {
      name: 'Primary',
      baseUrl: 'https://api.example.com',
      keySecret: { secretId: 'k1' },
      defaultModels: { claude: 'claude-4' },
      models: {
        claude: [
          {
            id: 'claude-4',
            pricing: { inputPer1M: 3, outputPer1M: 15 },
            protocols: ['anthropic-messages'],
          },
        ],
      },
    },
    instructions: {
      text: 'global',
      byEngine: {
        claude: { append: 'c' },
        agy: { append: 'a' },
      },
    },
    skills: [
      {
        id: 's1',
        name: 'S1',
        description: 'desc',
        body: 'body',
        files: [],
        engines: {
          claude: { enabled: true },
          codex: { enabled: true },
          opencode: { enabled: true },
          agy: { enabled: true },
        },
        source: { sourceId: 'repo1', relDir: 'skills/s1' },
      },
    ],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
      agy: { enabled: true },
    },
    deviceOverrides: {},
    systemEngines: { agy: { enabled: true } },
    providers: [
      {
        id: 'p1',
        name: 'Primary',
        baseUrl: 'https://api.example.com',
        keySecret: { secretId: 'k1' },
        proxyMode: 'proxy',
        proxyUrl: 'http://127.0.0.1:7890',
      },
    ],
    engineAuth: { claude: { mode: 'provider', providerId: 'p1', defaultModel: 'claude-4' } },
    opencode: { permissionMode: 'auto' },
    builtinSkills: { 'starhive-plan': { enabled: false } },
    hostAgent: { defaultModel: { providerId: 'p1', model: 'claude-4' } },
  }
}

describe('dispatchBrokerRequest agentConfig.apply projection chain (P2-2)', () => {
  it('projects out unnegotiated v3~v7 and engines.v2 fields before applying on legacy connections', async () => {
    const appliedConfigs: EffectiveAgentConfig[] = []
    const applyMock = vi.fn(async (body: { config: EffectiveAgentConfig }) => {
      appliedConfigs.push(body.config)
      return { ok: true as const, rev: body.config.rev }
    })

    const negotiated = ['agentConfig.v1', 'agentConfig.v2'] as const
    const ctx = {
      negotiated,
      hasFeature: (feature: string) => (negotiated as readonly string[]).includes(feature),
      requireFeature: (feature: string) => {
        if (!(negotiated as readonly string[]).includes(feature)) {
          throw new Error(`missing ${feature}`)
        }
      },
      requireAgentConfig: () => ({ apply: applyMock }),
      sendEvent: vi.fn(),
      logger: silentLogger,
    } as unknown as RouterContext

    const effective = resolveAgentConfig(makeFullConfig(), 'dev-1')
    const frame: BrokerRequestFrame = {
      t: 'req',
      id: 'apply-1',
      op: 'agentConfig.apply',
      body: { deliveryId: 'del-1', config: effective, secrets: {} },
    }

    await dispatchBrokerRequest(frame, ctx)
    await new Promise(resolve => setImmediate(resolve))

    expect(applyMock).toHaveBeenCalledTimes(1)
    const received = appliedConfigs[0]!
    expect(received.model?.models?.claude?.[0]?.pricing).toBeUndefined()
    expect(received.model?.models?.claude?.[0]?.protocols).toBeUndefined()
    expect(received.providers).toBeUndefined()
    expect(received.engineAuth).toBeUndefined()
    expect(received.opencode).toBeUndefined()
    expect(received.systemEngines).toBeUndefined()
    expect(received.builtinSkills).toBeUndefined()
    expect(received.hostAgent).toBeUndefined()
    expect(received.instructions.byEngine?.agy).toBeUndefined()
    expect(received.engines.agy).toBeUndefined()
    expect(received.skills[0]?.engines.agy).toBeUndefined()
    expect(received.skills[0]?.source).toBeUndefined()
  })

  it('emits failed agentConfig.applied event when agentConfig.apply rejects asynchronously', async () => {
    const sendEvent = vi.fn()
    const applyMock = vi.fn(async () => {
      throw new Error('disk full during apply')
    })

    const negotiated = ['agentConfig.v1'] as const
    const ctx = {
      negotiated,
      hasFeature: (feature: string) => (negotiated as readonly string[]).includes(feature),
      requireFeature: (feature: string) => {
        if (!(negotiated as readonly string[]).includes(feature)) {
          throw new Error(`missing ${feature}`)
        }
      },
      requireAgentConfig: () => ({ apply: applyMock }),
      sendEvent,
      logger: silentLogger,
    } as unknown as RouterContext

    const effective = resolveAgentConfig(makeFullConfig(), 'dev-1')
    const frame: BrokerRequestFrame = {
      t: 'req',
      id: 'apply-fail-1',
      op: 'agentConfig.apply',
      body: { deliveryId: 'del-fail-1', config: effective, secrets: {} },
    }

    await dispatchBrokerRequest(frame, ctx)
    await vi.waitFor(() => expect(sendEvent).toHaveBeenCalledTimes(1))

    expect(sendEvent).toHaveBeenCalledWith('agentConfig.applied', {
      deliveryId: 'del-fail-1',
      rev: effective.rev,
      ok: false,
      error: { kind: 'internal', message: 'disk full during apply' },
    })
  })
})
