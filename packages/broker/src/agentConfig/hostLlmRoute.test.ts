import { describe, expect, it } from 'vitest'

import type { EffectiveAgentConfig } from '@starhive/protocol'

import { listHostLlmModels, resolveHostLlmRoute } from './hostLlmRoute.js'

function baseConfig(overrides: Partial<EffectiveAgentConfig> = {}): EffectiveAgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-12-02T00:00:00.000Z',
    deviceId: 'dev-1',
    model: null,
    instructions: { text: '' },
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
      agy: { enabled: false },
    },
    skills: [],
    mcp: [],
    agents: [],
    providers: [
      {
        id: 'other',
        name: 'Other Provider',
        baseUrl: 'https://other.example',
        keySecret: { secretId: 'other-key' },
        protocols: ['openai-chat'],
        models: {
          opencode: [{ id: 'gpt-4o-mini', protocols: ['openai-chat'], contextWindow: 128_000 }],
        },
      },
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'https://magpie.example',
        anthropicBaseUrl: 'https://magpie.example/anthropic',
        openaiBaseUrl: 'https://magpie.example/openai/v1',
        keySecret: { secretId: 'magpie-key' },
        protocols: ['anthropic-messages', 'openai-chat'],
        models: {
          opencode: [
            {
              id: 'group/main',
              label: 'Main Router',
              protocols: ['anthropic-messages'],
              contextWindow: 200_000,
            },
            {
              id: 'group/fast',
              label: 'Fast Router',
              protocols: ['openai-chat'],
              contextWindow: 128_000,
            },
          ],
        },
      },
    ],
    ...overrides,
  }
}

describe('hostLlmRoute', () => {
  it('prefers magpie provider by default and routes anthropic-messages vs openai-chat by model protocol', () => {
    const secrets = new Map<string, string>([
      ['magpie-key', 'sk-test-magpie-key'],
      ['other-key', 'sk-test-other-key'],
    ])
    const defaultResolved = resolveHostLlmRoute(baseConfig(), secrets)
    expect(defaultResolved.ok).toBe(true)
    if (defaultResolved.ok) {
      expect(defaultResolved.route.providerId).toBe('magpie')
      expect(defaultResolved.route.model).toBe('group/main')
      expect(defaultResolved.route.protocol).toBe('anthropic-messages')
      expect(defaultResolved.route.endpointUrl).toBe('https://magpie.example/anthropic/v1/messages')
      expect(defaultResolved.route.apiKey).toBe('sk-test-magpie-key')
    }

    const fastResolved = resolveHostLlmRoute(baseConfig(), secrets, {
      providerId: 'magpie',
      model: 'group/fast',
    })
    expect(fastResolved.ok).toBe(true)
    if (fastResolved.ok) {
      expect(fastResolved.route.protocol).toBe('openai-chat')
      expect(fastResolved.route.endpointUrl).toBe('https://magpie.example/openai/v1/chat/completions')
    }
  })

  it('lists models with magpie prioritized and hides providers missing secrets', () => {
    const secrets = new Map<string, string>([['magpie-key', 'sk-test-magpie-key']])
    const models = listHostLlmModels(baseConfig(), secrets)
    expect(models.map(item => `${item.providerId}:${item.model}:${item.protocol}`)).toEqual([
      'magpie:group/main:anthropic-messages',
      'magpie:group/fast:openai-chat',
    ])
  })

  it('returns descriptive failure when secret or config is missing', () => {
    const res = resolveHostLlmRoute(baseConfig(), new Map(), { providerId: 'magpie' })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toContain('缺少有效的 API Key')
    }
  })

  it('avoids duplicate /v1/v1/messages, rejects responses-only models, and resolves provider by model id', () => {
    const secrets = new Map<string, string>([
      ['magpie-key', 'sk-test-magpie-key'],
      ['other-key', 'sk-test-other-key'],
    ])
    const cfg = baseConfig({
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'https://magpie.example/v1',
          keySecret: { secretId: 'magpie-key' },
          protocols: ['anthropic-messages', 'openai-responses'],
          models: {
            opencode: [
              { id: 'group/claude', protocols: ['anthropic-messages'] },
              { id: 'group/responses-only', protocols: ['openai-responses'] },
            ],
          },
        },
        {
          id: 'other',
          name: 'Other',
          baseUrl: 'https://other.example',
          keySecret: { secretId: 'other-key' },
          protocols: ['openai-chat'],
          models: {
            opencode: [{ id: 'gpt-4o-mini', protocols: ['openai-chat'] }],
          },
        },
      ],
    })

    const r1 = resolveHostLlmRoute(cfg, secrets, { providerId: 'magpie', model: 'group/claude' })
    expect(r1.ok).toBe(true)
    if (r1.ok) expect(r1.route.endpointUrl).toBe('https://magpie.example/v1/messages')

    const r2 = resolveHostLlmRoute(cfg, secrets, {
      providerId: 'magpie',
      model: 'group/responses-only',
    })
    expect(r2.ok).toBe(false)

    const r3 = resolveHostLlmRoute(cfg, secrets, { model: 'gpt-4o-mini' })
    expect(r3.ok).toBe(true)
    if (r3.ok) expect(r3.route.providerId).toBe('other')

    const catalog = listHostLlmModels(cfg, secrets)
    expect(catalog.map(m => m.model)).toEqual(['group/claude', 'gpt-4o-mini'])
  })
})
