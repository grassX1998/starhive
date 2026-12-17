import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { EffectiveAgentConfig } from '@starhive/protocol'

import { DSH_PATCH_FILENAME, dshBrokerPlugin, probeDshAuth } from './dsh.js'
import { providerEnvKey, resolveProviderBaseUrl } from './shared/helpers.js'

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function makeConfig(overrides: Partial<EffectiveAgentConfig> = {}): EffectiveAgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-12-17T00:00:00.000Z',
    deviceId: 'dev-1',
    model: {
      name: 'magpie',
      baseUrl: 'https://magpie.example',
      keySecret: { secretId: 'sec-magpie' },
      defaultModels: { dsh: 'group/ds' },
    },
    providers: [
      {
        id: 'magpie',
        name: 'Magpie',
        baseUrl: 'https://magpie.example',
        openaiBaseUrl: 'https://magpie.example/v1',
        keySecret: { secretId: 'sec-magpie' },
        protocols: ['openai-chat', 'anthropic-messages'],
        models: {
          dsh: [
            { id: 'group/ds', label: 'DeepSeek', contextWindow: 128000 },
            { id: 'group/ds-r1', label: 'DeepSeek R1' },
          ],
        },
      },
    ],
    engineAuth: {
      dsh: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/ds' },
    },
    instructions: {
      text: 'Base instructions',
      byEngine: { dsh: { append: 'DSH specific rules' } },
    },
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
      dsh: { enabled: true },
    },
    skills: [
      {
        id: 'sk-1',
        name: 'my-skill',
        description: 'Sample skill',
        body: 'Skill body',
        files: [],
        engines: {
          claude: { enabled: false },
          codex: { enabled: false },
          opencode: { enabled: false },
          dsh: { enabled: true },
        },
        env: {
          CUSTOM_TOKEN: { secret: { secretId: 'sec-skill' } },
        },
      },
    ],
    mcp: [],
    agents: [],
    ...overrides,
  }
}

describe('dshBrokerPlugin', () => {
  it('renders Cordis starhive.patch.yml using apiKeyEnv without ever writing plaintext secrets to disk', () => {
    const secretKey = 'sk-test-secret-never-write-to-disk'
    const skillSecret = 'tok-skill-secret-value'
    const secrets = (id: string) =>
      id === 'sec-magpie' ? secretKey : id === 'sec-skill' ? skillSecret : undefined

    const rendered = dshBrokerPlugin.renderConfig!({
      config: makeConfig(),
      blobs: new Map(),
      secrets,
      configDir: '/tmp/rev-1/dsh',
    })

    expect(rendered.engine).toBe('dsh')
    expect(rendered.model).toBe('group/ds')
    expect(rendered.env.MAGPIE_API_KEY).toBe(secretKey)
    expect(rendered.env.CUSTOM_TOKEN).toBe(skillSecret)

    const patchFile = rendered.files.find(file => file.path === DSH_PATCH_FILENAME)
    expect(patchFile).toBeDefined()
    const yaml = patchFile!.data.toString('utf8')
    expect(yaml).toContain('"@deepseek-ai/dsh-llm-pi-ai":')
    expect(yaml).toContain('api: "openai-completions"')
    expect(yaml).toContain('apiKeyEnv: "MAGPIE_API_KEY"')
    expect(yaml).toContain('baseURL: "https://magpie.example/v1"')
    expect(yaml).toContain('id: "group/ds"')
    expect(yaml).toContain('contextWindow: 128000')
    expect(yaml).toContain('"@deepseek-ai/dsh-agent-default-model":')
    expect(yaml).toContain('provider: "magpie"')
    expect(yaml).toContain('model: "group/ds"')

    for (const file of rendered.files) {
      const content = file.data.toString('utf8')
      expect(content).not.toContain(secretKey)
      expect(content).not.toContain(skillSecret)
    }

    const instructionsFile = rendered.files.find(file => file.path === 'instructions.md')
    expect(instructionsFile?.data.toString('utf8')).toContain('Base instructions')
    expect(instructionsFile?.data.toString('utf8')).toContain('DSH specific rules')
    expect(rendered.files.some(file => file.path === 'skills/my-skill/SKILL.md')).toBe(true)
  })

  it('uses anthropic-messages protocol and STARHIVE_PROVIDER_KEY_<ID> for anthropic-only custom provider', () => {
    const provider = {
      id: 'acme-claude',
      name: 'Acme',
      baseUrl: 'https://acme.example',
      anthropicBaseUrl: 'https://acme.example/anthropic',
      keySecret: { secretId: 'sec-acme' },
      protocols: ['anthropic-messages' as const],
      models: { dsh: [{ id: 'claude-sonnet' }] },
    }
    expect(providerEnvKey('acme-claude', 'dsh')).toBe('STARHIVE_PROVIDER_KEY_ACME_CLAUDE')
    expect(resolveProviderBaseUrl(provider, 'dsh')).toBe('https://acme.example/anthropic')

    const rendered = dshBrokerPlugin.renderConfig!({
      config: makeConfig({
        providers: [provider],
        engineAuth: {
          dsh: { mode: 'provider', providerId: 'acme-claude', defaultModel: 'claude-sonnet' },
        },
      }),
      blobs: new Map(),
      secrets: id => (id === 'sec-acme' ? 'sk-test-acme-key' : undefined),
      configDir: '/tmp/rev-1/dsh',
    })

    expect(rendered.env.STARHIVE_PROVIDER_KEY_ACME_CLAUDE).toBe('sk-test-acme-key')
    const yaml = rendered.files.find(file => file.path === DSH_PATCH_FILENAME)!.data.toString('utf8')
    expect(yaml).toContain('api: "anthropic-messages"')
    expect(yaml).toContain('apiKeyEnv: "STARHIVE_PROVIDER_KEY_ACME_CLAUDE"')
    expect(yaml).toContain('baseURL: "https://acme.example/anthropic"')
    expect(yaml).not.toContain('sk-test-acme-key')
  })

  it('omits starhive.patch.yml in subscription mode when no defaultModel is set', () => {
    const rendered = dshBrokerPlugin.renderConfig!({
      config: makeConfig({
        engineAuth: { dsh: { mode: 'subscription' } },
      }),
      blobs: new Map(),
      secrets: () => undefined,
      configDir: '/tmp/rev-1/dsh',
    })

    expect(rendered.files.find(file => file.path === DSH_PATCH_FILENAME)).toBeUndefined()
  })

  it('probeDshAuth checks $DSH_HOME credential existence without leaking secret contents', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'starhive-dsh-home-'))
    temps.push(dshHome)

    expect(await probeDshAuth('/unused-home', { DSH_HOME: dshHome })).toEqual({ loggedIn: false })

    const rawSecret = 'super-secret-token-never-returned'
    await writeFile(join(dshHome, 'auth.json'), JSON.stringify({ token: rawSecret }), 'utf8')
    const status = await probeDshAuth('/unused-home', { DSH_HOME: dshHome })
    expect(status.loggedIn).toBe(true)
    expect(status.source).toBe('dsh-home')
    expect(JSON.stringify(status)).not.toContain(rawSecret)
  })
})
