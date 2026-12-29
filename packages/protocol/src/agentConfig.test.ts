import { describe, expect, it } from 'vitest'

import {
  ENGINE_COMPAT_REASONS,
  MAX_AGENT_BLOB_CHUNK_BYTES,
  MAX_AGENT_INLINE_CONTENT_BYTES,
  MAX_AGENT_SKILL_FILE_BYTES,
  MAX_EFFECTIVE_INSTRUCTIONS,
  MAX_TEXT_FRAME_BYTES,
  agentConfigAppliedBodySchema,
  agentConfigApplyBodySchema,
  agentConfigApplyFrameBytes,
  agentConfigBlobGetBodySchema,
  agentConfigImportSelectionSchema,
  agentConfigModelTestResponseSchema,
  agentConfigScanBlobGetBodySchema,
  agentConfigSchema,
  agentConfigValueSchema,
  buildAgentConfigApplyFrame,
  buildImportScanResponse,
  collectSecretRefs,
  deviceOverrideSchema,
  effectiveAgentConfigSchema,
  encodedFrameBytes,
  engineCompat,
  engineUseSchema,
  hasAgentConfigV6,
  hasAgentConfigV7,
  importScanSchema,
  instructionsSchema,
  mcpServerSchema,
  mergePreservedAgentConfigUnknownFields,
  modelEntrySchema,
  parseStoredAgentConfig,
  resolveAgentConfig,
  secretRefSchema,
  skillFileSchema,
  skillSchema,
  validateAgentConfig,
  type AgentConfig,
  type ImportScan,
  type McpServer,
  type Skill,
} from './index.js'

const at = '2026-11-21T00:00:00.000Z'
const sha = 'a'.repeat(64)

const allItemEngines = {
  agy: { enabled: true },
  codex: { enabled: true },
  dsh: { enabled: true },
}

const skill: Skill = {
  id: 'commit-zh',
  name: 'commit-zh',
  description: '中文提交信息',
  body: '# commit-zh',
  files: [{ path: 'scripts/a.mjs', size: 10, sha256: sha, executable: true }],
  engines: allItemEngines,
}

const mcpStdio: McpServer = {
  id: 'codex',
  name: 'codex',
  transport: {
    type: 'stdio',
    command: 'codex',
    args: ['mcp-server'],
    env: { TOKEN: { secret: { secretId: 'magpie-key' } } },
  },
  engines: allItemEngines,
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    rev: 3,
    updatedAt: at,
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'main' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'main' },
    },
    engineUpdate: {
      autoUpdate: true,
      dshChannel: 'latest',
    },
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'http://192.0.2.23:3425',
        keySecret: { secretId: 'magpie-key' },
        protocols: ['anthropic-messages', 'openai-responses', 'openai-chat'],
        models: [{ id: 'main', label: 'Main', contextWindow: 200000 }],
      },
    ],
    instructions: { text: '全局指令' },
    skills: [skill],
    mcp: [mcpStdio],
    deviceOverrides: {},
    ...overrides,
  }
}

describe('极简 AgentConfig schema 正反例', () => {
  it('SecretRef 与 Value 只允许引用/字面量，明文密钥无处可放', () => {
    expect(secretRefSchema.safeParse({ secretId: 'magpie-key' }).success).toBe(true)
    expect(secretRefSchema.safeParse({ secretId: '' }).success).toBe(false)
    expect(secretRefSchema.safeParse({ secretId: 'k', value: 'plain' }).success).toBe(false)

    expect(agentConfigValueSchema.safeParse({ literal: 'plain' }).success).toBe(true)
    expect(agentConfigValueSchema.safeParse({ secret: { secretId: 'k' } }).success).toBe(true)
    expect(agentConfigValueSchema.safeParse({ secret: 'k' }).success).toBe(false)
    expect(agentConfigValueSchema.safeParse({ literal: 1 }).success).toBe(false)
  })

  it('EngineUse / Instructions / 大内容 blob / 精简 modelEntry', () => {
    expect(engineUseSchema.safeParse({ enabled: true }).success).toBe(true)
    expect(engineUseSchema.safeParse({ confirmed: true }).success).toBe(false)

    expect(instructionsSchema.safeParse({ text: '全局指令' }).success).toBe(true)
    expect(
      instructionsSchema.safeParse({ text: '全局指令', byEngine: { codex: { append: 'x' } } }).success,
    ).toBe(false)
    expect(
      instructionsSchema.safeParse({
        text: 'x'.repeat(MAX_AGENT_INLINE_CONTENT_BYTES + 1),
      }).success,
    ).toBe(false)
    expect(instructionsSchema.safeParse({ text: { blob: sha, size: 200 * 1024 } }).success).toBe(true)

    expect(modelEntrySchema.safeParse({ id: 'm', label: 'M', contextWindow: 128000 }).success).toBe(true)
    expect(modelEntrySchema.safeParse({ id: 'm', efforts: ['low'] }).success).toBe(false)
    expect(modelEntrySchema.safeParse({ id: 'm', thinking: true }).success).toBe(false)
    expect(modelEntrySchema.safeParse({ id: 'm', protocols: ['openai-chat'] }).success).toBe(false)
  })

  it('Skill / MCP 判别联合与附件上限', () => {
    expect(skillSchema.safeParse(skill).success).toBe(true)
    expect(skillSchema.safeParse({ ...skill, onlyDevice: 'dev-1' }).success).toBe(false)
    expect(
      skillSchema.safeParse({
        ...skill,
        files: [{ path: '../escape', size: 1, sha256: sha, executable: false }],
      }).success,
    ).toBe(false)

    const maxFile = { path: 'scripts/a.mjs', size: MAX_AGENT_SKILL_FILE_BYTES, sha256: sha, executable: true }
    expect(skillFileSchema.safeParse(maxFile).success).toBe(true)
    expect(
      skillFileSchema.safeParse({ ...maxFile, size: MAX_AGENT_SKILL_FILE_BYTES + 1 }).success,
    ).toBe(false)

    expect(mcpServerSchema.safeParse(mcpStdio).success).toBe(true)
    expect(
      mcpServerSchema.safeParse({ ...mcpStdio, transport: { type: 'ws', url: 'https://x' } }).success,
    ).toBe(false)
  })

  it('设备覆盖按 itemKey 严格校验：支持 instructions / engine:* / skill:* / mcp:*', () => {
    const valid = makeConfig({
      deviceOverrides: {
        'dev-1': {
          instructions: { mode: 'custom', fields: { text: '追加', operation: 'append' } },
          'engine:agy': { mode: 'custom', fields: { enabled: false } },
          'engine:codex': { mode: 'custom', fields: { authMode: 'subscription' } },
          'skill:commit-zh': { mode: 'custom', fields: { name: '本地名称' } },
          'mcp:codex': {
            mode: 'custom',
            fields: { transport: { type: 'http', url: 'https://mcp.example/mcp' } },
          },
        },
      },
    })
    expect(agentConfigSchema.safeParse(valid).success).toBe(true)

    expect(
      agentConfigSchema.safeParse(
        makeConfig({
          deviceOverrides: {
            'dev-1': { 'engine:agy': { mode: 'custom', fields: { authMode: 'provider' } } },
          },
        }),
      ).success,
    ).toBe(false)
    expect(
      agentConfigSchema.safeParse(
        makeConfig({
          deviceOverrides: {
            'dev-1': { model: { mode: 'custom', fields: {} } },
          },
        }),
      ).success,
    ).toBe(false)
    expect(deviceOverrideSchema.safeParse({ mode: 'bad' }).success).toBe(false)
  })

  it('resolveAgentConfig 解析设备覆盖、onlyDevices、模式切换隔离与指令上限校验', () => {
    const cfg = makeConfig({
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'subscription', defaultModel: 'gpt-5.3-codex' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
      },
      skills: [
        skill,
        { ...skill, id: 'dev-only', onlyDevices: ['dev-1'] },
      ],
      deviceOverrides: {
        'dev-1': {
          'engine:dsh': { mode: 'custom', fields: { authMode: 'subscription' } },
          'engine:codex': { mode: 'custom', fields: { authMode: 'provider', providerId: 'magpie' } },
          instructions: { mode: 'custom', fields: { text: '本地补充', operation: 'append' } },
        },
        'dev-2': {
          'engine:agy': { mode: 'off' },
        },
      },
    })
    expect(validateAgentConfig(cfg)).toEqual({ ok: true })

    const eff1 = resolveAgentConfig(cfg, 'dev-1')
    expect(effectiveAgentConfigSchema.safeParse(eff1).success).toBe(true)
    expect(eff1.engines.dsh).toEqual({ enabled: true, authMode: 'subscription' })
    expect(eff1.engines.codex).toEqual({ enabled: true, authMode: 'provider', providerId: 'magpie' })
    expect(eff1.instructions.text).toBe('全局指令\n\n本地补充')
    expect(eff1.skills.map(s => s.id)).toEqual(['commit-zh', 'dev-only'])

    const eff2 = resolveAgentConfig(cfg, 'dev-2')
    expect(eff2.engines.agy.enabled).toBe(false)
    expect(eff2.skills.map(s => s.id)).toEqual(['commit-zh'])

    const hugeInstructions = makeConfig({
      instructions: { text: { blob: sha, size: MAX_EFFECTIVE_INSTRUCTIONS + 1 } },
    })
    expect(validateAgentConfig(hugeInstructions).ok).toBe(false)
  })

  it('compat 校验与 apply/scan 构帧预算、secret 引用校验', () => {
    const sseMcp: McpServer = {
      id: 'sse',
      name: 'sse',
      transport: { type: 'sse', url: 'https://mcp.example/sse' },
      engines: allItemEngines,
    }
    expect(engineCompat('mcp', sseMcp, 'codex')).toEqual({
      level: 'off',
      reasons: [ENGINE_COMPAT_REASONS.codexMcpSse],
    })
    expect(engineCompat('mcp', sseMcp, 'dsh')).toEqual({
      level: 'off',
      reasons: [ENGINE_COMPAT_REASONS.dshMcpSse],
    })

    const effective = resolveAgentConfig(makeConfig(), 'dev-1')
    expect(collectSecretRefs(effective)).toEqual(['magpie-key'])
    const applyBody = { deliveryId: 'd-1', config: effective, secrets: { 'magpie-key': 'sk-1' } }
    expect(agentConfigApplyBodySchema.safeParse(applyBody).success).toBe(true)
    expect(
      agentConfigApplyBodySchema.safeParse({
        deliveryId: 'd-1',
        config: effective,
        secrets: { unused: 'sk' },
      }).success,
    ).toBe(false)
    expect(agentConfigApplyFrameBytes(applyBody)).toBeLessThan(MAX_TEXT_FRAME_BYTES)

    const bigText = 'A'.repeat(MAX_AGENT_INLINE_CONTENT_BYTES)
    const bigConfig = resolveAgentConfig(
      makeConfig({
        instructions: { text: bigText },
        skills: Array.from({ length: 6 }, (_, i) => ({ ...skill, id: `s-${i}`, body: bigText })),
      }),
      'dev-1',
    )
    const built = buildAgentConfigApplyFrame({
      id: 1,
      body: { deliveryId: 'd-2', config: bigConfig, secrets: {} },
      blobify: text => ({ blob: sha, size: Buffer.byteLength(text, 'utf8') }),
    })
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(encodedFrameBytes(built.frame)).toBeLessThanOrEqual(MAX_TEXT_FRAME_BYTES)
    }

    const scan: ImportScan = {
      scanId: 'scan-1',
      skills: [],
      mcp: [],
      agents: [],
      plugins: [],
      hooks: [],
    }
    expect(importScanSchema.safeParse(scan).success).toBe(true)
    expect(
      buildImportScanResponse({
        id: 2,
        scan,
        blobify: text => ({ blob: sha, size: Buffer.byteLength(text, 'utf8') }),
      }).ok,
    ).toBe(true)
    expect(agentConfigImportSelectionSchema.safeParse({ instructions: true }).success).toBe(true)
    expect(agentConfigAppliedBodySchema.safeParse({ deliveryId: 'd', rev: 1, ok: true }).success).toBe(true)
    expect(
      agentConfigBlobGetBodySchema.safeParse({ sha256: sha, offset: 0, length: MAX_AGENT_BLOB_CHUNK_BYTES }).success,
    ).toBe(true)
    expect(
      agentConfigScanBlobGetBodySchema.safeParse({ scanId: 's', sha256: sha, offset: 0, length: 16 }).success,
    ).toBe(true)
  })

  it('Provider 代理配置、分协议 modelTest 响应与 HostAgent defaultModel/dreamModel', () => {
    expect(hasAgentConfigV6(['agentConfig.v6'])).toBe(true)
    expect(hasAgentConfigV7(['agentConfig.v7'])).toBe(true)
    const cfg = makeConfig({
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'https://relay.example.com',
          keySecret: { secretId: 'magpie-key' },
          proxyMode: 'proxy',
          proxyUrl: 'http://100.64.0.2:10808',
        },
      ],
      hostAgent: {
        defaultModel: { providerId: 'magpie', model: 'group/neon' },
        dreamModel: { providerId: 'magpie', model: 'group/flash' },
      },
    })
    expect(agentConfigSchema.safeParse(cfg).success).toBe(true)
    const effective = resolveAgentConfig(cfg, 'dev-1')
    expect(effective.hostAgent).toEqual({
      defaultModel: { providerId: 'magpie', model: 'group/neon' },
      dreamModel: { providerId: 'magpie', model: 'group/flash' },
    })

    expect(
      agentConfigModelTestResponseSchema.safeParse({
        ok: true,
        latencyMs: 95,
        checks: [{ protocol: 'openai-chat', model: 'ds-chat', ok: true, status: 200, latencyMs: 95 }],
      }).success,
    ).toBe(true)
  })
})

describe('旧 NS2 配置无损归一化迁移单测矩阵（parseStoredAgentConfig）', () => {
  it('完整迁移旧 v1~v8 配置：合并 systemEngines/engines/engineAuth、拍平 provider.models、归一 onlyDevice/engineUpdate/dreamModel', () => {
    const legacyRaw = {
      rev: 12,
      updatedAt: at,
      model: {
        name: 'Magpie',
        baseUrl: 'https://legacy.example.com',
        keySecret: { secretId: 'model-key' },
        defaultModels: { codex: 'gpt-5', dsh: 'ds-chat', opencode: 'oc-1' },
      },
      providers: [
        {
          id: 'magpie',
          name: 'Magpie',
          baseUrl: 'https://magpie.example.com',
          anthropicBaseUrl: 'https://magpie.example.com/anthropic',
          openaiBaseUrl: 'https://magpie.example.com/v1',
          keySecret: { secretId: 'provider-magpie' },
          protocols: ['anthropic-messages', 'openai-chat', 'openai-responses'],
          models: {
            dsh: [
              { id: 'deepseek-v3', label: 'DeepSeek V3', efforts: ['low', 'high'], thinking: true, contextWindow: 128000 },
              { id: 'shared-model', label: 'Shared (DSH)', protocols: ['openai-chat'] },
            ],
            codex: [
              { id: 'shared-model', label: 'Shared (Codex)', variants: ['fast'] },
              { id: 'gpt-5', contextWindow: 200000, pricing: { inputPer1M: 1.25, outputPer1M: 10 } },
            ],
            opencode: [{ id: 'oc-only', variants: ['high'] }],
            omo: [{ id: 'omo-only' }],
          },
        },
      ],
      engines: {
        codex: { enabled: true },
        dsh: { enabled: false },
        opencode: { enabled: true },
        omo: { enabled: true },
      },
      systemEngines: {
        agy: {
          enabled: true,
          devices: { 'dev-1': { enabled: false } },
        },
      },
      engineAuth: {
        codex: { mode: 'subscription', defaultModel: 'gpt-5.4' },
        dsh: { mode: 'provider', providerId: 'magpie', defaultModel: 'deepseek-v3' },
        opencode: { mode: 'provider', providerId: 'magpie' },
      },
      engineVersions: {
        codex: { version: '0.172.0', entries: {} },
      },
      builtinSkills: {
        'starhive-plan': { enabled: true, engines: { agy: { enabled: false } } },
      },
      engineAutoUpdate: {
        enabled: true,
        checkIntervalMin: 180,
        byEngine: { dsh: { enabled: true, distTag: 'next' }, agy: { enabled: true } },
      },
      opencode: { smallModel: 'flash', permissionMode: 'auto' },
      hostAgent: {
        defaultModel: { providerId: 'magpie', model: 'deepseek-v3' },
        dreamModelSelection: { providerId: 'magpie', model: 'deepseek-mini' },
      },
      instructions: {
        text: '全局规则',
        byEngine: { codex: { append: 'Codex 专属' }, agy: { append: 'Agy 专属' } },
      },
      skills: [
        {
          id: 'sk-1',
          name: 'sk-1',
          description: 'desc',
          body: 'body',
          files: [],
          engines: { codex: { enabled: true }, opencode: { enabled: true } },
          onlyDevice: 'dev-a',
          onlyDevices: ['dev-b'],
        },
      ],
      mcp: [
        {
          id: 'mcp-1',
          name: 'mcp-1',
          transport: { type: 'stdio', command: 'node' },
          engines: { codex: { enabled: true }, dsh: { enabled: true }, omo: { enabled: true } },
          onlyDevice: 'dev-a',
        },
      ],
      agents: [
        {
          id: 'sub-1',
          name: 'sub-1',
          description: 'legacy subagent',
          prompt: 'hello',
          tools: 'all',
          engines: { codex: { enabled: true } },
        },
      ],
      skillSources: [
        {
          id: 'src-1',
          name: 'Team',
          url: 'https://github.com/org/skills.git',
          defaultEngines: { codex: { enabled: true }, opencode: { enabled: true } },
        },
      ],
      deviceOverrides: {
        'dev-1': {
          model: { mode: 'custom', fields: { name: 'override' } },
          'agent:sub-1': { mode: 'off' },
          'builtinSkill:starhive-plan': { mode: 'off' },
          'engineAuth:codex': { mode: 'custom', fields: { mode: 'provider', providerId: 'magpie', enabled: false } },
          'engineAuth:opencode': { mode: 'off' },
          'skill:sk-1': {
            mode: 'custom',
            fields: {
              engines: { codex: { enabled: false }, opencode: { enabled: false } },
              env: { KEEP: { literal: '1' }, MASKED: null },
            },
          },
        },
      },
    }

    expect(agentConfigSchema.safeParse(legacyRaw).success).toBe(false)
    const parsed = parseStoredAgentConfig(legacyRaw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    // 旧字段全部无损归一或静默清理，不标记为未知扩展字段
    expect(parsed.hasUnknownFields).toBe(false)
    expect(agentConfigSchema.safeParse(parsed.config).success).toBe(true)

    // 1. engines 对称合并
    expect(parsed.config.engines).toEqual({
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'subscription', defaultModel: 'gpt-5.4' },
      dsh: { enabled: false, authMode: 'provider', providerId: 'magpie', defaultModel: 'deepseek-v3' },
    })

    // 2. provider.models 去重拍平，去掉 anthropicBaseUrl / openaiBaseUrl / efforts / thinking / variants / protocols
    expect(parsed.config.providers).toEqual([
      {
        id: 'magpie',
        name: 'Magpie',
        baseUrl: 'https://magpie.example.com',
        keySecret: { secretId: 'provider-magpie' },
        protocols: ['anthropic-messages', 'openai-chat', 'openai-responses'],
        models: [
          { id: 'deepseek-v3', label: 'DeepSeek V3', contextWindow: 128000 },
          { id: 'shared-model', label: 'Shared (DSH)' },
          { id: 'gpt-5', contextWindow: 200000, pricing: { inputPer1M: 1.25, outputPer1M: 10 } },
          { id: 'oc-only' },
          { id: 'omo-only' },
        ],
      },
    ])

    // 3. engineUpdate / hostAgent / instructions
    expect(parsed.config.engineUpdate).toEqual({ autoUpdate: true, dshChannel: 'next' })
    expect(parsed.config.hostAgent).toEqual({
      defaultModel: { providerId: 'magpie', model: 'deepseek-v3' },
      dreamModel: { providerId: 'magpie', model: 'deepseek-mini' },
    })
    expect(parsed.config.instructions).toEqual({ text: '全局规则' })

    // 4. onlyDevice -> onlyDevices
    expect(parsed.config.skills[0]?.onlyDevices).toEqual(['dev-b', 'dev-a'])
    expect(parsed.config.mcp[0]?.onlyDevices).toEqual(['dev-a'])

    // 5. deviceOverrides 迁移
    expect(parsed.config.deviceOverrides['dev-1']).toEqual({
      'engine:agy': { mode: 'custom', fields: { enabled: false } },
      'engine:codex': {
        mode: 'custom',
        fields: { authMode: 'provider', providerId: 'magpie', enabled: false },
      },
      'skill:sk-1': {
        mode: 'custom',
        fields: {
          engines: { codex: { enabled: false } },
          env: { KEEP: { literal: '1' } },
        },
      },
    })

    // 6. 写回合并不会复活任何已删旧字段
    const merged = mergePreservedAgentConfigUnknownFields(parsed.config, legacyRaw)
    for (const removedKey of [
      'model',
      'systemEngines',
      'engineAuth',
      'engineVersions',
      'builtinSkills',
      'agents',
      'opencode',
      'engineAutoUpdate',
    ]) {
      expect(merged[removedKey]).toBeUndefined()
    }
  })

  it('无 providers 的旧 v1 单 model 配置自动派生 providers[0] 与 engines 默认模型', () => {
    const v1Raw = {
      rev: 2,
      updatedAt: at,
      model: {
        name: 'My Relay',
        baseUrl: 'https://relay.example.com',
        keySecret: { secretId: 'model' },
        defaultModels: { codex: 'gpt-5', dsh: 'ds-chat' },
        models: { codex: [{ id: 'gpt-5' }], dsh: [{ id: 'ds-chat' }] },
      },
      instructions: { text: '' },
      skills: [],
      mcp: [],
      agents: [],
      engines: { codex: { enabled: true } },
      deviceOverrides: {},
    }
    const parsed = parseStoredAgentConfig(v1Raw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.config.providers).toEqual([
      {
        id: 'my-relay',
        name: 'My Relay',
        baseUrl: 'https://relay.example.com',
        keySecret: { secretId: 'model' },
        models: [{ id: 'ds-chat' }, { id: 'gpt-5' }],
      },
    ])
    expect(parsed.config.engines).toEqual({
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'my-relay', defaultModel: 'gpt-5' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'my-relay', defaultModel: 'ds-chat' },
    })
  })

  it('前向兼容未知未来字段且按 id 保留不复活已删字段；损坏载荷返回 ok=false', () => {
    const base = makeConfig({
      rev: 5,
      providers: [
        { id: 'p1', name: 'P1', baseUrl: 'https://p1.example.com', keySecret: { secretId: 'k1' } },
        { id: 'p2', name: 'P2', baseUrl: 'https://p2.example.com', keySecret: { secretId: 'k2' } },
      ],
      hostAgent: { defaultModel: { providerId: 'p1', model: 'm1' } },
      deviceOverrides: {
        'dev-1': { 'skill:commit-zh': { mode: 'custom', fields: { name: 'Override S1' } } },
      },
    })

    const futureRaw = {
      ...base,
      futureTopLevel: { enabled: true, version: 8 },
      hostAgent: { ...base.hostAgent, futureHostFlag: 'beta' },
      providers: [
        { ...base.providers![0]!, futureTimeoutMs: 12_000 },
        { ...base.providers![1]!, futureRegion: 'ap-east' },
      ],
      deviceOverrides: {
        'dev-1': {
          'skill:commit-zh': { mode: 'custom', fields: { name: 'Override S1', futureField: 42 } },
          'futureKind:item1': { mode: 'off', futureExtra: true },
        },
      },
    }

    expect(agentConfigSchema.safeParse(futureRaw).success).toBe(false)
    const parsed = parseStoredAgentConfig(futureRaw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.hasUnknownFields).toBe(true)

    const { hostAgent: _deletedHostAgent, ...withoutHostAgent } = parsed.config
    const updated: AgentConfig = {
      ...withoutHostAgent,
      rev: 6,
      providers: [parsed.config.providers![1]!, parsed.config.providers![0]!],
    }
    const merged = mergePreservedAgentConfigUnknownFields(updated, futureRaw)
    expect(merged['futureTopLevel']).toEqual({ enabled: true, version: 8 })
    expect(merged['hostAgent']).toBeUndefined()
    const mergedProviders = merged['providers'] as Array<Record<string, unknown>>
    expect(mergedProviders[0]?.['futureRegion']).toBe('ap-east')
    expect(mergedProviders[1]?.['futureTimeoutMs']).toBe(12_000)

    expect(parseStoredAgentConfig({ ...base, rev: 'broken' }).ok).toBe(false)
    expect(parseStoredAgentConfig(null).ok).toBe(false)
  })
})
