import { describe, expect, it } from 'vitest'

import {
  MAX_HOST_AGENT_MODELS,
  hostAgentListResponseSchema,
  type EffectiveAgentConfig,
} from '@starhive/protocol'

import { listHostLlmModels, resolveDreamLlmRoute, resolveHostLlmRoute } from './hostLlmRoute.js'

function baseConfig(overrides: Partial<EffectiveAgentConfig> = {}): EffectiveAgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-12-02T00:00:00.000Z',
    deviceId: 'dev-1',
    instructions: { text: '' },
    engines: {
      agy: { enabled: false, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
    },
    skills: [],
    mcp: [],
    providers: [
      {
        id: 'other',
        name: 'Other Provider',
        baseUrl: 'https://other.example',
        keySecret: { secretId: 'other-key' },
        protocols: ['openai-chat'],
        models: [{ id: 'gpt-4o-mini', contextWindow: 128_000 }],
      },
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'https://magpie.example',
        keySecret: { secretId: 'magpie-key' },
        protocols: ['anthropic-messages', 'openai-chat'],
        models: [
          { id: 'group/main', label: 'Main Router', contextWindow: 200_000 },
          { id: 'group/fast', label: 'Fast Router', contextWindow: 128_000 },
        ],
      },
    ],
    ...overrides,
  }
}

describe('hostLlmRoute', () => {
  it('prefers magpie provider by default and routes anthropic-messages vs openai-chat by provider protocol', () => {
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
      expect(defaultResolved.route.endpointUrl).toBe('https://magpie.example/v1/messages')
      expect(defaultResolved.route.apiKey).toBe('sk-test-magpie-key')
    }

    const otherResolved = resolveHostLlmRoute(baseConfig(), secrets, {
      providerId: 'other',
      model: 'gpt-4o-mini',
    })
    expect(otherResolved.ok).toBe(true)
    if (otherResolved.ok) {
      expect(otherResolved.route.protocol).toBe('openai-chat')
      expect(otherResolved.route.endpointUrl).toBe('https://other.example/v1/chat/completions')
    }
  })

  it('lists flattened provider models with magpie prioritized and hides providers missing secrets', () => {
    const secrets = new Map<string, string>([['magpie-key', 'sk-test-magpie-key']])
    const models = listHostLlmModels(baseConfig(), secrets)
    expect(models.map(item => `${item.providerId}:${item.model}:${item.protocol}`)).toEqual([
      'magpie:group/main:anthropic-messages',
      'magpie:group/fast:anthropic-messages',
    ])
  })

  it('returns descriptive failure when secret or config is missing', () => {
    const res = resolveHostLlmRoute(baseConfig(), new Map(), { providerId: 'magpie' })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toContain('缺少有效的 API Key')
    }
  })

  it('avoids duplicate /v1/v1/messages, rejects responses-only providers, and resolves provider by model id', () => {
    const secrets = new Map<string, string>([
      ['magpie-key', 'sk-test-magpie-key'],
      ['other-key', 'sk-test-other-key'],
      ['codex-key', 'sk-test-codex-key'],
    ])
    const cfg = baseConfig({
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'https://magpie.example/v1',
          keySecret: { secretId: 'magpie-key' },
          protocols: ['anthropic-messages'],
          models: [{ id: 'group/claude' }],
        },
        {
          id: 'codex-only',
          name: 'Codex Only',
          baseUrl: 'https://codex.example/v1',
          keySecret: { secretId: 'codex-key' },
          protocols: ['openai-responses'],
          models: [{ id: 'group/responses-only' }],
        },
        {
          id: 'other',
          name: 'Other',
          baseUrl: 'https://other.example',
          keySecret: { secretId: 'other-key' },
          protocols: ['openai-chat'],
          models: [{ id: 'gpt-4o-mini' }],
        },
      ],
    })

    const r1 = resolveHostLlmRoute(cfg, secrets, { providerId: 'magpie', model: 'group/claude' })
    expect(r1.ok).toBe(true)
    if (r1.ok) expect(r1.route.endpointUrl).toBe('https://magpie.example/v1/messages')

    const r2 = resolveHostLlmRoute(cfg, secrets, {
      providerId: 'codex-only',
      model: 'group/responses-only',
    })
    expect(r2.ok).toBe(false)

    const r3 = resolveHostLlmRoute(cfg, secrets, { model: 'gpt-4o-mini' })
    expect(r3.ok).toBe(true)
    if (r3.ok) expect(r3.route.providerId).toBe('other')

    const catalog = listHostLlmModels(cfg, secrets)
    expect(catalog.map(m => m.model)).toEqual(['group/claude', 'gpt-4o-mini'])
  })

  it('rejects non-http(s) or malformed endpoint URLs and preserves query strings safely', () => {
    const secrets = new Map<string, string>([
      ['bad-file-key', 'sk-test-1'],
      ['bad-js-key', 'sk-test-2'],
      ['ok-query-key', 'sk-test-3'],
    ])
    const cfg = baseConfig({
      providers: [
        {
          id: 'bad-file',
          name: 'Bad File',
          baseUrl: 'file:///etc/passwd',
          keySecret: { secretId: 'bad-file-key' },
          protocols: ['anthropic-messages'],
          models: [{ id: 'm1' }],
        },
        {
          id: 'bad-js',
          name: 'Bad JS',
          baseUrl: 'javascript:alert(1)',
          keySecret: { secretId: 'bad-js-key' },
          protocols: ['openai-chat'],
          models: [{ id: 'm2' }],
        },
        {
          id: 'ok-query',
          name: 'OK Query',
          baseUrl: 'https://proxy.example/custom/?api-version=2025',
          keySecret: { secretId: 'ok-query-key' },
          protocols: ['openai-chat'],
          models: [{ id: 'm3' }],
        },
      ],
    })

    expect(resolveHostLlmRoute(cfg, secrets, { providerId: 'bad-file', model: 'm1' }).ok).toBe(false)
    expect(resolveHostLlmRoute(cfg, secrets, { providerId: 'bad-js', model: 'm2' }).ok).toBe(false)

    const rOk = resolveHostLlmRoute(cfg, secrets, { providerId: 'ok-query', model: 'm3' })
    expect(rOk.ok).toBe(true)
    if (rOk.ok) {
      expect(rOk.route.endpointUrl).toBe(
        'https://proxy.example/custom/v1/chat/completions?api-version=2025',
      )
    }

    expect(listHostLlmModels(cfg, secrets).map(m => m.providerId)).toEqual(['ok-query'])
  })

  it('prefers global hostAgent.defaultModel when per-agent selection is empty, while keeping explicit selection higher priority', () => {
    const secrets = new Map<string, string>([
      ['magpie-key', 'sk-test-magpie-key'],
      ['other-key', 'sk-test-other-key'],
    ])
    const cfg = baseConfig({
      hostAgent: {
        defaultModel: { providerId: 'magpie', model: 'group/fast' },
      },
    })

    const autoResolved = resolveHostLlmRoute(cfg, secrets, {})
    expect(autoResolved.ok).toBe(true)
    if (autoResolved.ok) {
      expect(autoResolved.route.providerId).toBe('magpie')
      expect(autoResolved.route.model).toBe('group/fast')
    }

    const explicitResolved = resolveHostLlmRoute(cfg, secrets, {
      providerId: 'other',
      model: 'gpt-4o-mini',
    })
    expect(explicitResolved.ok).toBe(true)
    if (explicitResolved.ok) {
      expect(explicitResolved.route.providerId).toBe('other')
      expect(explicitResolved.route.model).toBe('gpt-4o-mini')
    }

    const staleCfg = baseConfig({
      hostAgent: {
        defaultModel: { providerId: 'removed-provider', model: 'group/neon' },
      },
    })
    const fallbackResolved = resolveHostLlmRoute(staleCfg, secrets, {})
    expect(fallbackResolved.ok).toBe(true)
    if (fallbackResolved.ok) {
      expect(fallbackResolved.route.providerId).toBe('magpie')
      expect(fallbackResolved.route.model).toBe('group/main')
    }
  })

  it('listHostLlmModels 截断至 512 以通过协议校验，默认路由自动跳过仅支持 openai-responses 的 Provider 并覆盖 dsh', () => {
    const manyModels = Array.from({ length: 600 }, (_, i) => ({
      id: `model-${i}`,
    }))
    const cfg = baseConfig({
      providers: [
        {
          id: 'codex-only',
          name: 'CodexOnly',
          baseUrl: 'https://codex-only.example.com',
          protocols: ['openai-responses'],
          models: [{ id: 'gpt-5-codex' }],
          keySecret: { secretId: 'k-codex' },
        },
        {
          id: 'fallback-chat',
          name: 'FallbackChat',
          baseUrl: 'https://chat.example.com',
          protocols: ['openai-chat'],
          models: manyModels,
          keySecret: { secretId: 'k-chat' },
        },
      ],
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'provider', providerId: 'codex-only', defaultModel: 'gpt-5-codex' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'fallback-chat', defaultModel: 'model-0' },
      },
    })
    const secrets = new Map([
      ['k-codex', 'sk-codex'],
      ['k-chat', 'sk-chat'],
    ])
    const listed = listHostLlmModels(cfg, secrets)
    expect(listed.length).toBe(MAX_HOST_AGENT_MODELS)
    expect(hostAgentListResponseSchema.safeParse({ agents: [], models: listed }).success).toBe(true)

    const resolved = resolveHostLlmRoute(cfg, secrets)
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.route.providerId).toBe('fallback-chat')
      expect(resolved.route.model).toBe('model-0')
    }
  })

  it('resolveDreamLlmRoute defaults to agent route, prefers global dreamModel override, and falls back when override is invalid', () => {
    const secrets = new Map([
      ['k-magpie', 'sk-magpie'],
      ['k-alt', 'sk-alt'],
    ])
    const base = baseConfig({
      providers: [
        {
          id: 'magpie',
          name: 'Magpie',
          baseUrl: 'https://magpie.example.com',
          keySecret: { secretId: 'k-magpie' },
          models: [{ id: 'group/main' }, { id: 'group/fast-dream' }],
        },
        {
          id: 'alt',
          name: 'Alt',
          baseUrl: 'https://alt.example.com',
          keySecret: { secretId: 'k-alt' },
          protocols: ['openai-chat'],
          models: [{ id: 'gpt-4o-mini' }],
        },
      ],
    })

    const defaultDream = resolveDreamLlmRoute(base, secrets, { providerId: 'alt', model: 'gpt-4o-mini' })
    expect(defaultDream.ok).toBe(true)
    if (defaultDream.ok) {
      expect(defaultDream.route.providerId).toBe('alt')
      expect(defaultDream.route.model).toBe('gpt-4o-mini')
    }

    const withOverride = baseConfig({
      ...base,
      hostAgent: {
        dreamModel: { providerId: 'magpie', model: 'group/fast-dream' },
      },
    })
    const overrideDream = resolveDreamLlmRoute(withOverride, secrets, { providerId: 'alt', model: 'gpt-4o-mini' })
    expect(overrideDream.ok).toBe(true)
    if (overrideDream.ok) {
      expect(overrideDream.route.providerId).toBe('magpie')
      expect(overrideDream.route.model).toBe('group/fast-dream')
    }

    const brokenOverride = baseConfig({
      ...base,
      hostAgent: {
        dreamModel: { providerId: 'missing-provider', model: 'cheap-model' },
      },
    })
    const fallbackDream = resolveDreamLlmRoute(brokenOverride, secrets, { providerId: 'alt', model: 'gpt-4o-mini' })
    expect(fallbackDream.ok).toBe(true)
    if (fallbackDream.ok) {
      expect(fallbackDream.route.providerId).toBe('alt')
      expect(fallbackDream.route.model).toBe('gpt-4o-mini')
    }
  })
})
