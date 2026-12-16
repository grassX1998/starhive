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
          models: { opencode: [{ id: 'm1', protocols: ['anthropic-messages'] }] },
        },
        {
          id: 'bad-js',
          name: 'Bad JS',
          baseUrl: 'javascript:alert(1)',
          keySecret: { secretId: 'bad-js-key' },
          protocols: ['openai-chat'],
          models: { opencode: [{ id: 'm2', protocols: ['openai-chat'] }] },
        },
        {
          id: 'ok-query',
          name: 'OK Query',
          baseUrl: 'https://proxy.example/custom/?api-version=2025',
          keySecret: { secretId: 'ok-query-key' },
          protocols: ['openai-chat'],
          models: { opencode: [{ id: 'm3', protocols: ['openai-chat'] }] },
        },
      ],
    })

    const rFile = resolveHostLlmRoute(cfg, secrets, { providerId: 'bad-file', model: 'm1' })
    expect(rFile.ok).toBe(false)
    const rJs = resolveHostLlmRoute(cfg, secrets, { providerId: 'bad-js', model: 'm2' })
    expect(rJs.ok).toBe(false)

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
      engineAuth: {
        claude: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
      },
      hostAgent: {
        defaultModel: { providerId: 'magpie', model: 'group/fast' },
      },
    })

    // 未显式选择（空对象或 undefined）时优先走全局 hostAgent.defaultModel，不影响 Claude 的 group/main
    const autoResolved = resolveHostLlmRoute(cfg, secrets, {})
    expect(autoResolved.ok).toBe(true)
    if (autoResolved.ok) {
      expect(autoResolved.route.providerId).toBe('magpie')
      expect(autoResolved.route.model).toBe('group/fast')
      expect(autoResolved.route.protocol).toBe('openai-chat')
    }

    // 单个 Host Agent 显式选择覆盖全局默认
    const explicitResolved = resolveHostLlmRoute(cfg, secrets, {
      providerId: 'other',
      model: 'gpt-4o-mini',
    })
    expect(explicitResolved.ok).toBe(true)
    if (explicitResolved.ok) {
      expect(explicitResolved.route.providerId).toBe('other')
      expect(explicitResolved.route.model).toBe('gpt-4o-mini')
    }

    // 全局默认指向已失效 Provider 时平滑回退到可用 Provider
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

  it('listHostLlmModels 截断至 512 以通过协议校验，默认路由自动跳过仅支持 openai-responses 的 Provider', () => {
    const manyModels = Array.from({ length: 600 }, (_, i) => ({
      id: `model-${i}`,
      protocols: ['openai-chat' as const],
    }))
    const cfg = baseConfig({
      model: {
        name: 'CodexOnly',
        baseUrl: 'https://codex-only.example.com',
        keySecret: { secretId: 'k-codex' },
        defaultModels: { codex: 'gpt-5-codex' },
      },
      providers: [
        {
          id: 'codex-only',
          name: 'CodexOnly',
          baseUrl: 'https://codex-only.example.com',
          protocols: ['openai-responses'],
          models: { codex: [{ id: 'gpt-5-codex', protocols: ['openai-responses'] }] },
          keySecret: { secretId: 'k-codex' },
        },
        {
          id: 'fallback-chat',
          name: 'FallbackChat',
          baseUrl: 'https://chat.example.com',
          protocols: ['openai-chat'],
          models: { opencode: manyModels },
          keySecret: { secretId: 'k-chat' },
        },
      ],
      engineAuth: {
        claude: { mode: 'subscription' },
        codex: { mode: 'provider', providerId: 'codex-only', defaultModel: 'gpt-5-codex' },
        opencode: { mode: 'provider', providerId: 'fallback-chat', defaultModel: 'model-0' },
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

  it('resolveDreamLlmRoute defaults to agent route, prefers global dreamModelSelection override, and falls back when override is invalid', () => {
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
          models: {
            claude: [
              { id: 'group/main', protocols: ['anthropic-messages'] },
              { id: 'group/fast-dream', protocols: ['anthropic-messages'] },
            ],
          },
        },
        {
          id: 'alt',
          name: 'Alt',
          baseUrl: 'https://alt.example.com',
          keySecret: { secretId: 'k-alt' },
          models: {
            opencode: [{ id: 'gpt-4o-mini', protocols: ['openai-chat'] }],
          },
        },
      ],
    })

    // 1. 未配置 dreamModelSelection 时默认复用当前 Agent 显式路由
    const defaultDream = resolveDreamLlmRoute(base, secrets, { providerId: 'alt', model: 'gpt-4o-mini' })
    expect(defaultDream.ok).toBe(true)
    if (defaultDream.ok) {
      expect(defaultDream.route.providerId).toBe('alt')
      expect(defaultDream.route.model).toBe('gpt-4o-mini')
    }

    // 2. 配置全局 dreamModelSelection 后优先走低成本 Dream 模型覆盖项
    const withOverride = baseConfig({
      ...base,
      hostAgent: {
        dreamModelSelection: { providerId: 'magpie', model: 'group/fast-dream' },
      },
    })
    const overrideDream = resolveDreamLlmRoute(withOverride, secrets, { providerId: 'alt', model: 'gpt-4o-mini' })
    expect(overrideDream.ok).toBe(true)
    if (overrideDream.ok) {
      expect(overrideDream.route.providerId).toBe('magpie')
      expect(overrideDream.route.model).toBe('group/fast-dream')
    }

    // 3. 覆盖项指向失效 Provider 时平滑回退复用当前 Agent 自身模型路由
    const brokenOverride = baseConfig({
      ...base,
      hostAgent: {
        dreamModelSelection: { providerId: 'missing-provider', model: 'cheap-model' },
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
