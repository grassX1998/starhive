import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  RESERVED_SKILL_ENV_KEYS,
  RESERVED_SKILL_ENV_PREFIXES,
  agentConfigSchema,
  collectAllAgentConfigSecretRefs,
  collectSecretRefs,
  hasAgentConfigV6,
  hasAgentConfigV8,
  isSkillSubscribedOnDevice,
  isValidSkillEnvKey,
  mergeSkillEnv,
  mergeSkillRepoSyncResult,
  preserveAgentConfigV6OnLegacyPut,
  preserveAgentConfigV8OnLegacyPut,
  projectAgentConfigWithoutV6,
  projectAgentConfigWithoutV8,
  projectEffectiveAgentConfigWithoutV6,
  projectEffectiveAgentConfigWithoutV8,
  resolveAgentConfig,
  validateAgentConfig,
  validateSkillEnvKey,
  type AgentConfig,
  type EngineUseMap,
} from './index.js'

const ENGINES_ALL: EngineUseMap = {
  claude: { enabled: true },
  codex: { enabled: true },
  opencode: { enabled: true },
  agy: { enabled: true },
}

function makeBaseConfig(): AgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-04-01T00:00:00.000Z',
    model: {
      name: 'Default',
      baseUrl: 'https://api.example.com',
      keySecret: { secretId: 'model.key' },
      defaultModels: { claude: 'main' },
    },
    instructions: { text: 'Base instructions' },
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

describe('agentConfig.v6 protocol schemas, resolution & compatibility', () => {
  it('advertises agentConfig.v8 feature flag and enforces env key format & reserved blacklist', () => {
    expect(BROKER_FEATURES).toContain('agentConfig.v6')
    expect(BROKER_FEATURES).toContain('agentConfig.v8')
    expect(hasAgentConfigV6(['agentConfig.v6'])).toBe(true)
    expect(hasAgentConfigV6(['agentConfig.v5'])).toBe(false)
    expect(hasAgentConfigV8(['agentConfig.v8'])).toBe(true)
    expect(hasAgentConfigV8(['agentConfig.v6', 'agentConfig.v7'])).toBe(false)

    expect(isValidSkillEnvKey('MY_SERVICE_URL')).toBe(true)
    expect(isValidSkillEnvKey('_INTERNAL_FLAG_2')).toBe(true)
    expect(validateSkillEnvKey('lowercase_key')).toEqual({ ok: false, reason: 'format' })
    expect(validateSkillEnvKey('123_BAD')).toEqual({ ok: false, reason: 'format' })
    expect(validateSkillEnvKey('BAD-DASH')).toEqual({ ok: false, reason: 'format' })

    for (const reserved of RESERVED_SKILL_ENV_KEYS) {
      expect(validateSkillEnvKey(reserved)).toEqual({ ok: false, reason: 'reserved' })
    }
    for (const prefix of RESERVED_SKILL_ENV_PREFIXES) {
      expect(validateSkillEnvKey(`${prefix}FOO`)).toEqual({ ok: false, reason: 'reserved' })
    }

    const cfgWithReserved: AgentConfig = {
      ...makeBaseConfig(),
      skills: [
        {
          id: 'sk-1',
          name: 'sk-1',
          description: 'desc',
          body: 'body',
          files: [],
          engines: ENGINES_ALL,
          env: { ANTHROPIC_API_KEY: { literal: 'forbidden' } },
        },
      ],
    }
    expect(agentConfigSchema.safeParse(cfgWithReserved).success).toBe(false)

    const cfgWithReservedOverride: AgentConfig = {
      ...makeBaseConfig(),
      skills: [
        {
          id: 'sk-1',
          name: 'sk-1',
          description: 'desc',
          body: 'body',
          files: [],
          engines: ENGINES_ALL,
        },
      ],
      deviceOverrides: {
        'dev-a': {
          'skill:sk-1': {
            mode: 'custom',
            fields: { env: { PATH: { literal: '/tmp' } } },
          },
        },
      },
    }
    expect(agentConfigSchema.safeParse(cfgWithReservedOverride).success).toBe(false)
  })

  it('resolves repo source devices, skill onlyDevice/onlyDevices, and key-level env merge & null masking', () => {
    const cfg: AgentConfig = {
      ...makeBaseConfig(),
      skillSources: [
        {
          id: 'src-sub',
          name: 'Sub Source',
          url: 'https://git.example.com/team/skills.git',
          defaultEngines: ENGINES_ALL,
          devices: ['dev-a', 'dev-b'],
          syncDeviceId: 'dev-a',
        },
        {
          id: 'src-paused',
          name: 'Paused Source',
          url: 'https://git.example.com/team/paused.git',
          defaultEngines: ENGINES_ALL,
          devices: [],
        },
      ],
      skills: [
        {
          id: 'sk-repo',
          name: 'sk-repo',
          description: 'from repo',
          body: 'repo body',
          files: [],
          engines: ENGINES_ALL,
          source: { sourceId: 'src-sub', relDir: 'sk-repo' },
          onlyDevices: ['dev-a'],
          env: {
            API_BASE: { literal: 'https://global.example.com' },
            API_TOKEN: { secret: { secretId: 'skill.sk-repo.token' } },
            REMOVE_ME: { literal: 'yes' },
          },
        },
        {
          id: 'sk-paused',
          name: 'sk-paused',
          description: 'paused',
          body: 'paused body',
          files: [],
          engines: ENGINES_ALL,
          source: { sourceId: 'src-paused', relDir: 'sk-paused' },
          env: { PAUSED_SECRET: { secret: { secretId: 'skill.paused.secret' } } },
        },
        {
          id: 'sk-union',
          name: 'sk-union',
          description: 'legacy onlyDevice + onlyDevices',
          body: 'union body',
          files: [],
          engines: ENGINES_ALL,
          onlyDevice: 'dev-a',
          onlyDevices: ['dev-b'],
        },
      ],
      deviceOverrides: {
        'dev-a': {
          'skill:sk-repo': {
            mode: 'custom',
            fields: {
              env: {
                API_BASE: { literal: 'https://dev-a.example.com' },
                REMOVE_ME: null,
                LOCAL_ONLY: { secret: { secretId: 'skill.sk-repo.dev-a.extra' } },
              },
            },
          },
        },
        'dev-b': {
          'skill:sk-union': { mode: 'off' },
        },
      },
    }

    expect(validateAgentConfig(cfg)).toEqual({ ok: true })
    expect(isSkillSubscribedOnDevice(cfg, cfg.skills[0]!, 'dev-a')).toBe(true)
    expect(isSkillSubscribedOnDevice(cfg, cfg.skills[0]!, 'dev-b')).toBe(false)
    expect(isSkillSubscribedOnDevice(cfg, cfg.skills[1]!, 'dev-a')).toBe(false)

    const effA = resolveAgentConfig(cfg, 'dev-a')
    expect(effA.skills.map(s => s.id)).toEqual(['sk-repo', 'sk-union'])
    expect(effA.skills[0]?.env).toEqual({
      API_BASE: { literal: 'https://dev-a.example.com' },
      API_TOKEN: { secret: { secretId: 'skill.sk-repo.token' } },
      LOCAL_ONLY: { secret: { secretId: 'skill.sk-repo.dev-a.extra' } },
    })

    // dev-a 收到 sk-repo 密钥与本机新增密钥，绝不收到已暂停 sk-paused 的密钥
    expect(collectSecretRefs(effA)).toEqual([
      'model.key',
      'skill.sk-repo.dev-a.extra',
      'skill.sk-repo.token',
    ])

    // dev-b 未订阅 sk-repo 且关闭了 sk-union：绝不拿到任何 Skill 密钥
    const effB = resolveAgentConfig(cfg, 'dev-b')
    expect(effB.skills).toEqual([])
    expect(collectSecretRefs(effB)).toEqual(['model.key'])

    // dev-c 不在任何源或 onlyDevices 中
    const effC = resolveAgentConfig(cfg, 'dev-c')
    expect(effC.skills).toEqual([])
    expect(collectSecretRefs(effC)).toEqual(['model.key'])

    // 全量秘密引用收集覆盖全局 Skill env、暂停 Skill env 与设备覆写 env
    expect(collectAllAgentConfigSecretRefs(cfg)).toEqual([
      'model.key',
      'skill.paused.secret',
      'skill.sk-repo.dev-a.extra',
      'skill.sk-repo.token',
    ])

    // 当全部全局键都被屏蔽且无新增键时，env 字段彻底省略（不留空对象）
    expect(mergeSkillEnv({ FOO: { literal: '1' } }, { FOO: null })).toBeUndefined()
  })

  it('preserves engines, onlyDevice, onlyDevices, env and deviceOverrides across repo sync updates', () => {
    const cfg: AgentConfig = {
      ...makeBaseConfig(),
      skillSources: [
        {
          id: 'team',
          name: 'Team Repo',
          url: 'https://git.example.com/team/skills.git',
          defaultEngines: ENGINES_ALL,
          devices: ['dev-a'],
        },
      ],
      skills: [
        {
          id: 'repo-team-alpha',
          name: 'alpha',
          description: 'old desc',
          body: 'old body',
          files: [],
          engines: { ...ENGINES_ALL, codex: { enabled: false } },
          onlyDevice: 'dev-a',
          onlyDevices: ['dev-a', 'dev-b'],
          env: { SERVICE_HOST: { literal: 'svc.internal' } },
          source: { sourceId: 'team', relDir: 'alpha', commit: '11111111' },
        },
        {
          id: 'repo-team-removed',
          name: 'removed',
          description: 'to be removed',
          body: 'gone',
          files: [],
          engines: ENGINES_ALL,
          source: { sourceId: 'team', relDir: 'removed', commit: '11111111' },
        },
      ],
      deviceOverrides: {
        'dev-a': {
          'skill:repo-team-alpha': {
            mode: 'custom',
            fields: { env: { SERVICE_HOST: { literal: 'local.internal' } } },
          },
          'skill:repo-team-removed': { mode: 'off' },
        },
      },
    }

    const res = mergeSkillRepoSyncResult(
      cfg,
      'team',
      [
        {
          relDir: 'alpha',
          name: 'alpha',
          description: 'new desc',
          body: 'new body',
          files: [],
        },
      ],
      {
        commit: '22222222',
        syncedAt: '2026-04-02T00:00:00.000Z',
        syncedByDeviceId: 'dev-a',
      },
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.updated).toBe(1)
    expect(res.removed).toBe(1)
    const updated = res.nextConfig.skills.find(s => s.id === 'repo-team-alpha')!
    expect(updated.description).toBe('new desc')
    expect(updated.engines.codex.enabled).toBe(false)
    expect(updated.onlyDevice).toBe('dev-a')
    expect(updated.onlyDevices).toEqual(['dev-a', 'dev-b'])
    expect(updated.env).toEqual({ SERVICE_HOST: { literal: 'svc.internal' } })
    expect(res.nextConfig.deviceOverrides['dev-a']?.['skill:repo-team-alpha']).toEqual({
      mode: 'custom',
      fields: { env: { SERVICE_HOST: { literal: 'local.internal' } } },
    })
    expect(res.nextConfig.deviceOverrides['dev-a']?.['skill:repo-team-removed']).toBeUndefined()
    expect(res.nextConfig.skillSources?.[0]?.lastSync?.syncedByDeviceId).toBe('dev-a')
  })

  it('projects and preserves all v6 fields cleanly and keeps v5 serialization byte-identical when unused', () => {
    const v5Cfg: AgentConfig = {
      ...makeBaseConfig(),
      skillSources: [
        {
          id: 'src-1',
          name: 'Source 1',
          url: 'https://git.example.com/team/skills.git',
          defaultEngines: ENGINES_ALL,
        },
      ],
      skills: [
        {
          id: 'sk-plain',
          name: 'sk-plain',
          description: 'plain',
          body: 'hello',
          files: [],
          engines: ENGINES_ALL,
        },
      ],
    }
    const serializedV5 = JSON.stringify(v5Cfg)
    expect(serializedV5).not.toContain('onlyDevices')
    expect(serializedV5).not.toContain('"env"')
    expect(serializedV5).not.toContain('syncDeviceId')
    expect(serializedV5).not.toContain('"devices"')
    expect(projectAgentConfigWithoutV6(v5Cfg)).toBe(v5Cfg)
    expect(projectAgentConfigWithoutV8(v5Cfg)).toBe(v5Cfg)

    const v8Cfg: AgentConfig = {
      ...v5Cfg,
      providers: [
        {
          id: 'p1',
          name: 'P1',
          baseUrl: 'https://api.example.com',
          keySecret: { secretId: 'p1.key' },
          proxyMode: 'proxy',
          proxyUrl: 'http://127.0.0.1:8080',
        },
      ],
      skillSources: [
        {
          id: 'src-1',
          name: 'Source 1',
          url: 'https://git.example.com/team/skills.git',
          defaultEngines: ENGINES_ALL,
          devices: ['dev-a'],
          syncDeviceId: 'dev-a',
          lastSync: {
            commit: 'abcd1234',
            syncedAt: '2026-04-01T00:00:00.000Z',
            skillIds: ['sk-plain'],
            syncedByDeviceId: 'dev-a',
          },
        },
      ],
      skills: [
        {
          id: 'sk-plain',
          name: 'sk-plain',
          description: 'plain',
          body: 'hello',
          files: [],
          engines: ENGINES_ALL,
          onlyDevices: ['dev-a'],
          env: { MY_VAR: { literal: 'val' } },
        },
      ],
      deviceOverrides: {
        'dev-a': {
          'skill:sk-plain': {
            mode: 'custom',
            fields: {
              description: 'override desc',
              env: { MY_VAR: { literal: 'override' } },
            },
          },
        },
      },
    }

    // 1. 仅支持 v6/v7 但未支持 v8 的旧客户端（如 0.36.x）：保留 Provider proxy，剥离 Skill v8 字段并在 PUT 时无损保留
    const projectedWithoutV8 = projectAgentConfigWithoutV8(v8Cfg)
    expect(projectedWithoutV8.providers?.[0]?.proxyMode).toBe('proxy')
    expect(projectedWithoutV8.skillSources?.[0]?.devices).toBeUndefined()
    expect(projectedWithoutV8.skillSources?.[0]?.syncDeviceId).toBeUndefined()
    expect(projectedWithoutV8.skillSources?.[0]?.lastSync?.syncedByDeviceId).toBeUndefined()
    expect(projectedWithoutV8.skills[0]?.onlyDevices).toBeUndefined()
    expect(projectedWithoutV8.skills[0]?.env).toBeUndefined()
    expect(
      projectedWithoutV8.deviceOverrides['dev-a']?.['skill:sk-plain']?.fields?.env,
    ).toBeUndefined()
    expect(
      projectedWithoutV8.deviceOverrides['dev-a']?.['skill:sk-plain']?.fields?.description,
    ).toBe('override desc')
    expect(preserveAgentConfigV8OnLegacyPut(projectedWithoutV8, v8Cfg)).toEqual(v8Cfg)

    // 2. 同时未支持 v6 与 v8 的旧客户端（如 v5）：剥离 Provider proxy + Skill v8 字段并在 PUT 时双层保留
    const projectedWithoutV6AndV8 = projectAgentConfigWithoutV8(
      projectAgentConfigWithoutV6(v8Cfg),
    )
    expect(projectedWithoutV6AndV8.providers?.[0]?.proxyMode).toBeUndefined()
    expect(projectedWithoutV6AndV8.skillSources?.[0]?.devices).toBeUndefined()
    const preservedBoth = preserveAgentConfigV8OnLegacyPut(
      preserveAgentConfigV6OnLegacyPut(projectedWithoutV6AndV8, v8Cfg),
      v8Cfg,
    )
    expect(preservedBoth).toEqual(v8Cfg)

    const eff = resolveAgentConfig(v8Cfg, 'dev-a')
    const projectedBrokerV6 = projectEffectiveAgentConfigWithoutV6(eff)
    expect(projectedBrokerV6.providers?.[0]?.proxyMode).toBeUndefined()
    expect(projectedBrokerV6.skills[0]?.onlyDevices).toEqual(['dev-a'])
    const projectedBrokerV8 = projectEffectiveAgentConfigWithoutV8(projectedBrokerV6)
    expect(projectedBrokerV8.skills[0]?.onlyDevices).toBeUndefined()
    expect(projectedBrokerV8.skills[0]?.env).toBeUndefined()
  })
})
