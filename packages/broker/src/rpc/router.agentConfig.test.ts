import { describe, expect, it, vi } from 'vitest'

import {
  resolveAgentConfig,
  type AgentConfig,
  type BrokerRequestFrame,
} from '@starhive/protocol'

import { silentLogger } from '../log.js'
import { dispatchBrokerRequest } from './router.js'

type RouterContext = Parameters<typeof dispatchBrokerRequest>[1]

function makeFullConfig(): AgentConfig {
  return {
    rev: 2,
    updatedAt: '2026-06-01T00:00:00.000Z',
    instructions: {
      text: 'global',
    },
    skills: [
      {
        id: 's1',
        name: 'S1',
        description: 'desc',
        body: 'body',
        files: [],
        engines: {
          codex: { enabled: true },
          agy: { enabled: true },
        },
        source: { sourceId: 'repo1', relDir: 'skills/s1' },
      },
    ],
    mcp: [],
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'p1' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'p1', defaultModel: 'claude-4' },
    },
    deviceOverrides: {},
    providers: [
      {
        id: 'p1',
        name: 'Primary',
        baseUrl: 'https://api.example.com',
        keySecret: { secretId: 'k1' },
        protocols: ['anthropic-messages'],
        models: [
          {
            id: 'claude-4',
            pricing: { inputPer1M: 3, outputPer1M: 15 },
          },
        ],
        proxyMode: 'proxy',
        proxyUrl: 'http://127.0.0.1:7890',
      },
    ],
    hostAgent: { defaultModel: { providerId: 'p1', model: 'claude-4' } },
  }
}

describe('dispatchBrokerRequest agentConfig.apply', () => {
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
