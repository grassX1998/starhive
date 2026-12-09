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
  effectiveEngineAuthOf,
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
  modelServiceSchema,
  parseStoredAgentConfig,
  preserveAgentConfigV3OnLegacyPut,
  preserveAgentConfigV4OnLegacyPut,
  preserveAgentConfigV6OnLegacyPut,
  preserveAgentConfigV7OnLegacyPut,
  preserveSystemEnginesOnLegacyPut,
  projectAgentConfigModelTestResponseWithoutV6,
  projectAgentConfigWithoutModels,
  projectAgentConfigWithoutSystemEngines,
  projectAgentConfigWithoutV3,
  projectAgentConfigWithoutV4,
  projectAgentConfigWithoutV5,
  projectAgentConfigWithoutV6,
  projectAgentConfigWithoutV7,
  projectEffectiveAgentConfigForNegotiated,
  projectEffectiveAgentConfigWithoutModels,
  projectEffectiveAgentConfigWithoutV3,
  projectEffectiveAgentConfigWithoutV6,
  projectEffectiveAgentConfigWithoutV7,
  resolveAgentConfig,
  secretRefSchema,
  skillFileSchema,
  skillSchema,
  subagentSchema,
  syncLegacyModelFromProviders,
  validateAgentConfig,
  type AgentConfig,
  type ImportScan,
  type McpServer,
  type Skill,
  type Subagent,
} from './index.js'

const at = '2026-11-21T00:00:00.000Z'
const sha = 'a'.repeat(64)

const allEngines = {
  claude: { enabled: true },
  codex: { enabled: true },
  opencode: { enabled: true },
}

const skill: Skill = {
  id: 'commit-zh',
  name: 'commit-zh',
  description: '中文提交信息',
  body: '# commit-zh',
  files: [{ path: 'scripts/a.mjs', size: 10, sha256: sha, executable: true }],
  engines: allEngines,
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
  engines: allEngines,
}

const agentAll: Subagent = {
  id: 'debugger',
  name: 'debugger',
  description: '根因诊断',
  prompt: '只做职责范围内的事',
  tools: 'all',
  engines: allEngines,
}

const agentLimited: Subagent = {
  id: 'explorer',
  name: 'explorer',
  description: '检索',
  prompt: '只读',
  tools: ['read', 'search'],
  engines: allEngines,
}

const model = {
  name: 'magpie',
  baseUrl: 'http://192.0.2.23:3425',
  keySecret: { secretId: 'magpie-key' },
  defaultModels: { claude: 'main', codex: 'main', opencode: 'main' },
}

const instructions = {
  text: '全局指令',
  byEngine: {
    claude: { append: 'Claude 追加' },
    codex: { append: 'Codex 追加' },
  },
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    rev: 3,
    updatedAt: at,
    model,
    instructions,
    skills: [skill],
    mcp: [mcpStdio],
    agents: [agentAll, agentLimited],
    engines: allEngines,
    deviceOverrides: {},
    ...overrides,
  }
}

const userId = '__global__'

describe('Agent 配置 schema 正反例', () => {
  it('SecretRef 与 Value 只允许引用/字面量，明文密钥无处可放', () => {
    expect(secretRefSchema.safeParse({ secretId: 'magpie-key' }).success).toBe(true)
    expect(secretRefSchema.safeParse({ secretId: '' }).success).toBe(false)
    expect(secretRefSchema.safeParse({ secretId: 'k', value: 'plain' }).success).toBe(false)

    expect(agentConfigValueSchema.safeParse({ literal: 'plain' }).success).toBe(true)
    expect(agentConfigValueSchema.safeParse({ secret: { secretId: 'k' } }).success).toBe(true)
    expect(agentConfigValueSchema.safeParse({ secret: 'k' }).success).toBe(false)
    expect(agentConfigValueSchema.safeParse({ literal: 1 }).success).toBe(false)
    expect(agentConfigValueSchema.safeParse({ literal: 'a', secret: { secretId: 'k' } }).success).toBe(
      false,
    )
  })

  it('EngineUse / ModelService / Instructions / 大内容 blob', () => {
    expect(engineUseSchema.safeParse({ enabled: true }).success).toBe(true)
    expect(engineUseSchema.safeParse({ confirmed: true }).success).toBe(false)

    expect(modelServiceSchema.safeParse(model).success).toBe(true)
    expect(modelServiceSchema.safeParse({ ...model, baseUrl: 'not a url' }).success).toBe(false)
    expect(modelServiceSchema.safeParse({ ...model, keySecret: 'plain' }).success).toBe(false)

    expect(instructionsSchema.safeParse(instructions).success).toBe(true)
    // 超过 64 KiB 的正文必须写成 blob 引用。
    expect(
      instructionsSchema.safeParse({
        text: 'x'.repeat(MAX_AGENT_INLINE_CONTENT_BYTES + 1),
      }).success,
    ).toBe(false)
    expect(instructionsSchema.safeParse({ text: { blob: sha, size: 200 * 1024 } }).success).toBe(
      true,
    )
    expect(instructionsSchema.safeParse({ text: { blob: sha } }).success).toBe(false)
  })

  it('Skill / MCP 判别联合 / Subagent', () => {
    expect(skillSchema.safeParse(skill).success).toBe(true)
    expect(
      skillSchema.safeParse({
        ...skill,
        files: [{ path: '../escape', size: 1, sha256: sha, executable: false }],
      }).success,
    ).toBe(false)

    // B6：SkillFile.size 上限 5 MiB；agentConfig 与 importScan 两个入口都拒绝 5 MiB+1。
    const maxFile = { path: 'scripts/a.mjs', size: MAX_AGENT_SKILL_FILE_BYTES, sha256: sha, executable: true }
    expect(skillFileSchema.safeParse(maxFile).success).toBe(true)
    expect(
      skillFileSchema.safeParse({ ...maxFile, size: MAX_AGENT_SKILL_FILE_BYTES + 1 }).success,
    ).toBe(false)
    expect(
      skillSchema.safeParse({ ...skill, files: [{ ...maxFile, size: MAX_AGENT_SKILL_FILE_BYTES + 1 }] })
        .success,
    ).toBe(false)
    expect(
      importScanSchema.safeParse({
        scanId: 'scan-1',
        skills: [
          {
            id: 's',
            name: 's',
            description: '',
            body: 'body',
            files: [{ ...maxFile, size: MAX_AGENT_SKILL_FILE_BYTES + 1 }],
          },
        ],
        agents: [],
        mcp: [],
        plugins: [],
        hooks: [],
      }).success,
    ).toBe(false)

    expect(mcpServerSchema.safeParse(mcpStdio).success).toBe(true)
    const http: McpServer = {
      id: 'wolai',
      name: 'wolai',
      transport: {
        type: 'http',
        url: 'https://mcp.example/mcp',
        headers: { Authorization: { secret: { secretId: 'wolai-token' } } },
      },
      engines: allEngines,
    }
    const sse: McpServer = {
      id: 'legacy',
      name: 'legacy',
      transport: { type: 'sse', url: 'https://mcp.example/sse' },
      engines: allEngines,
    }
    expect(mcpServerSchema.safeParse(http).success).toBe(true)
    expect(mcpServerSchema.safeParse(sse).success).toBe(true)
    expect(
      mcpServerSchema.safeParse({ ...mcpStdio, transport: { type: 'stdio' } }).success,
    ).toBe(false)
    expect(
      mcpServerSchema.safeParse({
        ...http,
        transport: { type: 'http', url: 'https://x', command: 'codex' },
      }).success,
    ).toBe(false)
    expect(
      mcpServerSchema.safeParse({ ...http, transport: { type: 'ws', url: 'https://x' } }).success,
    ).toBe(false)

    expect(subagentSchema.safeParse(agentLimited).success).toBe(true)
    expect(subagentSchema.safeParse({ ...agentAll, tools: 'some' }).success).toBe(false)
    expect(subagentSchema.safeParse({ ...agentAll, prompt: '' }).success).toBe(true)
  })

  it('设备覆盖按 itemKey 类型严格校验：未知键、null、明文都被拒', () => {
    const base = makeConfig({
      deviceOverrides: {
        'dev-1': {
          model: { mode: 'custom', fields: { keySecret: { secretId: 'k' } } },
          instructions: { mode: 'custom', fields: { text: 'x', operation: 'append' } },
          'skill:commit-zh': { mode: 'custom', fields: { name: '本地名称' } },
          'mcp:codex': {
            mode: 'custom',
            fields: { transport: { type: 'http', url: 'https://mcp.example/mcp' } },
          },
          'agent:debugger': { mode: 'custom', fields: { modelByEngine: { codex: 'flash' } } },
        },
      },
    })
    expect(agentConfigSchema.safeParse(base).success).toBe(true)

    const badOverrides: unknown[] = [
      { model: { mode: 'custom', fields: { keySecret: 'plain' } } },
      { model: { mode: 'custom', fields: { keySecret: { literal: 'plain' } } } },
      { 'mcp:codex': { mode: 'custom', fields: { env: { TOKEN: { plain: 'x' } } } } },
      { 'mcp:codex': { mode: 'custom', fields: { headers: { A: 'plain' } } } },
      { 'skill:commit-zh': { mode: 'custom', fields: { __sentinel: 'plain' } } },
      { 'skill:commit-zh': { mode: 'custom', fields: { name: null } } },
      { 'not-a-key': { mode: 'off' } },
    ]
    for (const overrides of badOverrides) {
      expect(
        agentConfigSchema.safeParse({
          ...base,
          deviceOverrides: { 'dev-1': overrides },
        }).success,
      ).toBe(false)
    }

    expect(deviceOverrideSchema.safeParse({ mode: 'disabled' }).success).toBe(false)
  })

  it('AgentConfig 顶层正反例', () => {
    expect(agentConfigSchema.safeParse(makeConfig()).success).toBe(true)
    expect(agentConfigSchema.safeParse({ ...makeConfig(), rev: -1 }).success).toBe(false)
    expect(agentConfigSchema.safeParse({ ...makeConfig(), extra: true }).success).toBe(false)
  })
})

describe('validateAgentConfig', () => {
  it('合法配置通过；哨兵明文注入真实字段会被拒绝', () => {
    const config = makeConfig()
    expect(validateAgentConfig(config)).toEqual({ ok: true })

    const sentinel = 'SENTINEL_PLAINTEXT_MUST_NOT_LEAK'
    const withSecret = makeConfig({
      deviceOverrides: {
        'dev-1': {
          model: { mode: 'custom', fields: { keySecret: { literal: sentinel } } },
        },
      },
    })
    const result = validateAgentConfig(withSecret)
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain(sentinel)

    const withEnv = makeConfig({
      deviceOverrides: {
        'dev-1': {
          'mcp:codex': {
            mode: 'custom',
            fields: { env: { TOKEN: { plain: sentinel } } },
          },
        },
      },
    })
    expect(validateAgentConfig(withEnv).ok).toBe(false)

    const withHeader = makeConfig({
      mcp: [
        {
          ...mcpStdio,
          transport: {
            type: 'http',
            url: 'https://mcp.example/mcp',
            headers: { Authorization: { literal: sentinel } },
          },
        },
      ],
      deviceOverrides: {
        'dev-1': {
          'mcp:codex': {
            mode: 'custom',
            fields: { transport: { type: 'http', url: 'https://x', headers: { A: 'plain' } } },
          },
        },
      },
    })
    expect(validateAgentConfig(withHeader).ok).toBe(false)
  })

  it('合并后的单引擎指令超过 256 KiB 时拒绝', () => {
    const config = makeConfig({
      instructions: {
        text: { blob: sha, size: MAX_EFFECTIVE_INSTRUCTIONS },
        byEngine: { claude: { append: { blob: sha, size: 1 } } },
      },
    })
    const result = validateAgentConfig(config)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.some(error => error.path.endsWith('instructions.claude'))).toBe(true)
    }
  })
})

describe('engineCompat', () => {
  it('Codex 子代理带工具限制 → confirm', () => {
    expect(engineCompat('agent', agentLimited, 'codex')).toEqual({
      level: 'confirm',
      reasons: [ENGINE_COMPAT_REASONS.codexAgentTools],
    })
    expect(engineCompat('agent', agentAll, 'codex')).toEqual({ level: 'full', reasons: [] })
  })

  it('Claude 的 stdio MCP 带 cwd → partial', () => {
    const mcp = { ...mcpStdio, transport: { ...mcpStdio.transport, cwd: '/home/user/work' } }
    expect(engineCompat('mcp', mcp, 'claude')).toEqual({
      level: 'partial',
      reasons: [ENGINE_COMPAT_REASONS.claudeMcpCwd],
    })
  })

  it('Codex / OpenCode 的 MCP 使用 SSE → off', () => {
    const sse: McpServer = {
      id: 'legacy',
      name: 'legacy',
      transport: { type: 'sse', url: 'https://mcp.example/sse' },
      engines: allEngines,
    }
    expect(engineCompat('mcp', sse, 'codex')).toEqual({
      level: 'off',
      reasons: [ENGINE_COMPAT_REASONS.codexMcpSse],
    })
    expect(engineCompat('mcp', sse, 'opencode')).toEqual({
      level: 'off',
      reasons: [ENGINE_COMPAT_REASONS.opencodeMcpSse],
    })
    expect(engineCompat('mcp', sse, 'claude')).toEqual({ level: 'full', reasons: [] })
  })

  it('Codex 的 http MCP 带非密钥 header → full', () => {
    const http: McpServer = {
      id: 'remote',
      name: 'remote',
      transport: {
        type: 'http',
        url: 'https://mcp.example/mcp',
        headers: { 'X-Trace': { literal: 'on' } },
      },
      engines: allEngines,
    }
    expect(engineCompat('mcp', http, 'codex')).toEqual({ level: 'full', reasons: [] })
  })
})

describe('resolveAgentConfig（确定性、单一副本）', () => {
  function engineEnabled(item: { engines: Record<string, { enabled: boolean }> }, engine: string) {
    return item.engines[engine]!.enabled
  }

  it('inherit 继承全局，custom 字段级合并，off 剔除', () => {
    const config = makeConfig({
      deviceOverrides: {
        'dev-1': { 'skill:commit-zh': { mode: 'custom', fields: { name: '本地名称' } } },
        'dev-2': { 'skill:commit-zh': { mode: 'inherit' } },
        'dev-3': { 'skill:commit-zh': { mode: 'off' } },
      },
    })
    expect(resolveAgentConfig(config, 'dev-1').skills[0]!.name).toBe('本地名称')
    expect(resolveAgentConfig(config, 'dev-2').skills[0]).toEqual(skill)
    expect(resolveAgentConfig(config, 'dev-3').skills).toEqual([])
    expect(config.skills[0]!.name).toBe('commit-zh')
  })

  it('onlyDevice 的条目不出现在其他设备上', () => {
    const localSkill: Skill = { ...skill, id: 'local-only', onlyDevice: 'dev-1' }
    const config = makeConfig({ skills: [skill, localSkill] })
    expect(resolveAgentConfig(config, 'dev-1').skills.map(item => item.id)).toEqual([
      'commit-zh',
      'local-only',
    ])
    expect(resolveAgentConfig(config, 'dev-2').skills.map(item => item.id)).toEqual(['commit-zh'])
  })

  it('append 拼接指令，replace 替换指令，结果保持引擎追加', () => {
    const appendConfig = makeConfig({
      deviceOverrides: {
        'dev-1': {
          instructions: { mode: 'custom', fields: { text: '设备追加', operation: 'append' } },
        },
      },
    })
    const appended = resolveAgentConfig(appendConfig, 'dev-1')
    expect(appended.instructions.text).toBe('全局指令\n\n设备追加')
    expect(appended.instructions.byEngine?.claude?.append).toBe('Claude 追加')

    const replaceConfig = makeConfig({
      deviceOverrides: {
        'dev-1': {
          instructions: { mode: 'custom', fields: { text: '只这台', operation: 'replace' } },
        },
      },
    })
    expect(resolveAgentConfig(replaceConfig, 'dev-1').instructions.text).toBe('只这台')
  })

  it('append 后超过内联上限时保留 deviceAppend；合成预算计入分隔符', () => {
    const text = 'a'.repeat(40 * 1024)
    const deviceAppend = 'b'.repeat(40 * 1024)
    const config = makeConfig({
      instructions: { text },
      deviceOverrides: {
        'dev-1': {
          instructions: { mode: 'custom', fields: { text: deviceAppend, operation: 'append' } },
        },
      },
    })
    const effective = resolveAgentConfig(config, 'dev-1')
    // 40 KiB + 2 字节分隔 + 40 KiB > 64 KiB 内联上限：不塞进 text，保留 deviceAppend。
    expect(effective.instructions.text).toBe(text)
    expect(effective.instructions.deviceAppend).toBe(deviceAppend)
    expect(validateAgentConfig(config).ok).toBe(true)
  })

  it('confirm 未确认时该引擎 enabled=false；确认后恢复', () => {
    const unconfirmed = resolveAgentConfig(makeConfig(), 'dev-1')
    const explorer = unconfirmed.agents.find(item => item.id === 'explorer')!
    expect(engineEnabled(explorer, 'codex')).toBe(false)
    expect(engineEnabled(explorer, 'claude')).toBe(true)

    const confirmedConfig = makeConfig({
      agents: [
        agentAll,
        { ...agentLimited, engines: { ...allEngines, codex: { enabled: true, confirmed: true } } },
      ],
    })
    const confirmed = resolveAgentConfig(confirmedConfig, 'dev-1')
    expect(engineEnabled(confirmed.agents.find(item => item.id === 'explorer')!, 'codex')).toBe(true)
  })

  it('兼容为 off 的项只关闭对应引擎（SSE 在 Codex/OpenCode 不可用）', () => {
    const sse: McpServer = {
      id: 'legacy',
      name: 'legacy',
      transport: { type: 'sse', url: 'https://mcp.example/sse' },
      engines: allEngines,
    }
    const effective = resolveAgentConfig(makeConfig({ mcp: [mcpStdio, sse] }), 'dev-1')
    const legacy = effective.mcp.find(item => item.id === 'legacy')!
    expect(engineEnabled(legacy, 'claude')).toBe(true)
    expect(engineEnabled(legacy, 'codex')).toBe(false)
    expect(engineEnabled(legacy, 'opencode')).toBe(false)
  })

  it('设备级 engines 覆盖生效，并按引擎键合并 modelByEngine', () => {
    const config = makeConfig({
      agents: [{ ...agentAll, modelByEngine: { claude: 'main' } }, agentLimited],
      deviceOverrides: {
        'dev-1': {
          'agent:debugger': {
            mode: 'custom',
            fields: {
              engines: { codex: { enabled: false } },
              modelByEngine: { codex: 'flash' },
            },
          },
        },
      },
    })
    const effective = resolveAgentConfig(config, 'dev-1')
    const debuggerAgent = effective.agents.find(item => item.id === 'debugger')!
    expect(engineEnabled(debuggerAgent, 'codex')).toBe(false)
    expect(engineEnabled(debuggerAgent, 'claude')).toBe(true)
    expect(debuggerAgent.modelByEngine).toEqual({ claude: 'main', codex: 'flash' })
  })

  it('输出只含 SecretRef；未知覆盖字段不会泄漏（假哨兵）', () => {
    const sentinel = 'SENTINEL_PLAINTEXT_MUST_NOT_LEAK'
    const config = makeConfig() as AgentConfig & {
      deviceOverrides: Record<string, Record<string, { mode: string; fields?: unknown }>>
    }
    config.deviceOverrides = {
      'dev-1': { 'mcp:codex': { mode: 'custom', fields: { name: '本地', __sentinel: sentinel } } },
    }
    const effective = resolveAgentConfig(config, 'dev-1')
    const serialized = JSON.stringify(effective)
    expect(serialized).not.toContain(sentinel)
    expect(effective.model?.keySecret).toEqual({ secretId: 'magpie-key' })
    const mcp = effective.mcp.find(item => item.id === 'codex')!
    expect(mcp.transport.type).toBe('stdio')
    if (mcp.transport.type === 'stdio') {
      expect(mcp.transport.env?.TOKEN).toEqual({ secret: { secretId: 'magpie-key' } })
    }
  })

  it('确定性：同一输入重复解析结果完全一致', () => {
    const config = makeConfig({
      deviceOverrides: {
        'dev-1': { 'skill:commit-zh': { mode: 'custom', fields: { name: '本地' } } },
      },
    })
    expect(resolveAgentConfig(config, 'dev-1')).toEqual(resolveAgentConfig(config, 'dev-1'))
  })
})

describe('blob 与帧预算', () => {
  it('blobGet / scanBlobGet 的块上限与 sha256 校验', () => {
    expect(
      agentConfigBlobGetBodySchema.safeParse({ sha256: sha, offset: 0, length: 1024 }).success,
    ).toBe(true)
    expect(
      agentConfigBlobGetBodySchema.safeParse({
        sha256: sha,
        offset: 0,
        length: MAX_AGENT_BLOB_CHUNK_BYTES + 1,
      }).success,
    ).toBe(false)
    expect(
      agentConfigBlobGetBodySchema.safeParse({ sha256: 'BAD', offset: 0, length: 1 }).success,
    ).toBe(false)
    expect(
      agentConfigScanBlobGetBodySchema.safeParse({
        scanId: 'scan-1',
        sha256: sha,
        offset: 0,
        length: 1,
      }).success,
    ).toBe(true)
  })

  it('apply 清单（两个 180 KiB prompt + 六个 192 KiB Skill）在单帧预算内', () => {
    const blob = (size: number) => ({ blob: sha, size })
    const bigSkills: Skill[] = Array.from({ length: 6 }, (_, index) => ({
      ...skill,
      id: `skill-${index}`,
      body: blob(192 * 1024),
      files: [
        { path: `scripts/${index}.mjs`, size: 192 * 1024, sha256: sha, executable: true },
      ],
    }))
    const bigAgents: Subagent[] = Array.from({ length: 2 }, (_, index) => ({
      ...agentAll,
      id: `agent-${index}`,
      prompt: blob(180 * 1024),
    }))
    const config = makeConfig({
      skills: bigSkills,
      agents: bigAgents,
      mcp: [],
      instructions: { text: blob(180 * 1024) },
    })
    const effective = resolveAgentConfig(config, 'dev-1')
    const body = {
      deliveryId: 'delivery-1',
      config: effective,
      secrets: { 'magpie-key': 'secret-value' },
    }
    expect(agentConfigApplyBodySchema.safeParse(body).success).toBe(true)
    expect(agentConfigApplyFrameBytes(body)).toBeLessThanOrEqual(MAX_TEXT_FRAME_BYTES)
  })

  it('scan 清单同样在单帧预算内', () => {
    const blob = (size: number) => ({ blob: sha, size })
    const scan: ImportScan = {
      scanId: 'scan-1',
      instructions: { text: blob(180 * 1024) },
      skills: Array.from({ length: 6 }, (_, index) => ({
        id: `skill-${index}`,
        name: `skill-${index}`,
        description: 'd',
        body: blob(192 * 1024),
        files: [{ path: `a/${index}.mjs`, size: 192 * 1024, sha256: sha, executable: false }],
      })),
      mcp: [
        {
          id: 'wolai',
          name: 'wolai',
          transport: {
            type: 'http',
            url: 'https://mcp.example/mcp',
            headers: [{ key: 'Authorization', value: { needsSecret: true } }],
          },
        },
      ],
      agents: Array.from({ length: 2 }, (_, index) => ({
        id: `agent-${index}`,
        name: `agent-${index}`,
        description: 'd',
        prompt: blob(180 * 1024),
        tools: 'all',
      })),
      plugins: [],
      hooks: [],
    }
    expect(importScanSchema.safeParse(scan).success).toBe(true)
    expect(encodedFrameBytes({ t: 'res', id: 1, ok: true, body: scan })).toBeLessThanOrEqual(
      MAX_TEXT_FRAME_BYTES,
    )
    const built = buildImportScanResponse({
      id: 1,
      scan,
      blobify: text => ({ blob: sha, size: Buffer.byteLength(text, 'utf8') }),
    })
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(encodedFrameBytes(built.frame)).toBeLessThanOrEqual(MAX_TEXT_FRAME_BYTES)
    }
  })

  it('16 × 64 KiB Skill 内联正文在 apply 构建时转 blob，帧不超预算', () => {
    const inlineBody = 'x'.repeat(MAX_AGENT_INLINE_CONTENT_BYTES)
    const skills: Skill[] = Array.from({ length: 16 }, (_, index) => ({
      ...skill,
      id: `skill-${index}`,
      name: `skill-${index}`,
      body: inlineBody,
      files: [],
    }))
    const config = resolveAgentConfig(makeConfig({ skills, mcp: [] }), 'dev-1')
    const body = { deliveryId: 'delivery-1', config, secrets: {} }
    expect(agentConfigApplyFrameBytes(body)).toBeGreaterThan(MAX_TEXT_FRAME_BYTES)

    const built = buildAgentConfigApplyFrame({
      id: 'apply-1',
      body,
      blobify: text => ({ blob: sha, size: Buffer.byteLength(text, 'utf8') }),
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(encodedFrameBytes(built.frame)).toBeLessThanOrEqual(MAX_TEXT_FRAME_BYTES)
    // 至少一个内联正文被转成 blob 引用（按大小降序转换，够用即停）。
    expect(
      built.frame.body.config.skills.some(item => typeof item.body === 'object'),
    ).toBe(true)
    // 构建器不修改调用方传入的 body。
    expect(typeof body.config.skills[0]?.body).toBe('string')
  })

  it('blob 化后仍超预算时返回 AGENT_CONFIG_TOO_LARGE，不产出超限帧', () => {
    const noisyArgs = Array.from({ length: 256 }, () => 'a'.repeat(4096))
    const mcp: McpServer[] = Array.from({ length: 2 }, (_, index) => ({
      ...mcpStdio,
      id: `mcp-${index}`,
      name: `mcp-${index}`,
      transport: { type: 'stdio', command: 'x', args: noisyArgs },
    }))
    const config = resolveAgentConfig(makeConfig({ mcp, skills: [], agents: [] }), 'dev-1')
    const built = buildAgentConfigApplyFrame({
      id: 'apply-1',
      body: { deliveryId: 'delivery-1', config, secrets: {} },
      blobify: text => ({ blob: sha, size: Buffer.byteLength(text, 'utf8') }),
    })
    expect(built.ok).toBe(false)
    if (built.ok) return
    expect(built.error.code).toBe('AGENT_CONFIG_TOO_LARGE')
  })
})

describe('apply / applied / 导入选择', () => {
  it('apply 带 deliveryId；applied 的错误对象脱敏且结构固定', () => {
    const effective = resolveAgentConfig(makeConfig(), 'dev-1')
    expect(
      agentConfigApplyBodySchema.safeParse({
        deliveryId: 'd-1',
        config: effective,
        secrets: {},
      }).success,
    ).toBe(true)
    expect(
      agentConfigApplyBodySchema.safeParse({ config: effective, secrets: {} }).success,
    ).toBe(false)
    // secrets 必须是配置实际引用集合的子集：多余键拒绝，缺失引用允许。
    expect(
      agentConfigApplyBodySchema.safeParse({
        deliveryId: 'd-1',
        config: effective,
        secrets: { 'not-referenced': 'x' },
      }).success,
    ).toBe(false)
    expect(
      agentConfigApplyBodySchema.safeParse({
        deliveryId: 'd-1',
        config: effective,
        secrets: {},
      }).success,
    ).toBe(true)
    expect(collectSecretRefs(effective)).toEqual(['magpie-key'])

    expect(
      agentConfigAppliedBodySchema.safeParse({
        deliveryId: 'd-1',
        rev: 3,
        ok: false,
        error: { kind: 'auth', message: '模型服务拒绝凭据' },
      }).success,
    ).toBe(true)
    // 失败必须带脱敏错误；成功禁止带错误。
    expect(
      agentConfigAppliedBodySchema.safeParse({ deliveryId: 'd-1', rev: 3, ok: false }).success,
    ).toBe(false)
    expect(
      agentConfigAppliedBodySchema.safeParse({
        deliveryId: 'd-1',
        rev: 3,
        ok: true,
        error: { kind: 'auth', message: 'nope' },
      }).success,
    ).toBe(false)
    expect(
      agentConfigAppliedBodySchema.safeParse({
        deliveryId: 'd-1',
        rev: 3,
        ok: false,
        error: 'plain message',
      }).success,
    ).toBe(false)
  })

  it('导入选择支持 overwrite；普通值 literal、敏感值 needsSecret', () => {
    expect(
      agentConfigImportSelectionSchema.safeParse({
        model: true,
        instructions: true,
        skills: [{ id: 'commit-zh', overwrite: true }],
        mcp: [{ id: 'wolai' }],
        agents: [{ id: 'explorer', overwrite: false }],
      }).success,
    ).toBe(true)
    expect(agentConfigImportSelectionSchema.safeParse({ skills: ['commit-zh'] }).success).toBe(
      false,
    )

    const scan = {
      scanId: 'scan-1',
      skills: [],
      agents: [],
      plugins: [{ name: 'p', skipped: true }],
      hooks: [],
      mcp: [
        {
          id: 'wolai',
          name: 'wolai',
          transport: {
            type: 'http',
            url: 'https://mcp.example/mcp',
            headers: [
              { key: 'X-Trace', value: { literal: 'on' } },
              { key: 'Authorization', value: { needsSecret: true } },
            ],
          },
        },
      ],
    }
    expect(importScanSchema.safeParse(scan).success).toBe(true)
    expect(
      importScanSchema.safeParse({
        ...scan,
        mcp: [
          {
            ...scan.mcp[0],
            transport: {
              type: 'http',
              url: 'https://mcp.example/mcp',
              headers: [{ key: 'Authorization', value: { plain: 'x' } }],
            },
          },
        ],
      }).success,
    ).toBe(false)
  })

  it('有效配置只保留一份条目，用 engines 标志区分', () => {
    const effective = resolveAgentConfig(makeConfig(), 'dev-1')
    expect(effectiveAgentConfigSchema.safeParse(effective).success).toBe(true)
    expect('byEngine' in effective).toBe(false)
    expect(effective.skills).toHaveLength(1)
    expect(effective.skills[0]!.engines.claude.enabled).toBe(true)
  })
})

describe('agentConfig.v2 模型目录（V7）', () => {
  const models = {
    claude: [
      {
        id: 'group/main',
        label: 'main',
        variants: ['fast'],
        efforts: ['low', 'high'],
        thinking: true,
        contextWindow: 200000,
      },
    ],
    codex: [{ id: 'group/main' }],
  }

  it('validates the bounded model catalog and keeps defaultModels as the only default truth', () => {
    expect(modelEntrySchema.safeParse({ id: 'm' }).success).toBe(true)
    expect(modelEntrySchema.safeParse({ id: '' }).success).toBe(false)
    expect(modelEntrySchema.safeParse({ id: 'm', unknown: true }).success).toBe(false)
    expect(modelEntrySchema.safeParse({ id: 'm', contextWindow: 0 }).success).toBe(false)
    expect(
      modelEntrySchema.safeParse({ id: 'm', variants: Array.from({ length: 33 }, () => 'v') }).success,
    ).toBe(false)

    expect(modelServiceSchema.safeParse({ ...model, models }).success).toBe(true)
    expect(
      modelServiceSchema.safeParse({ ...model, models: { claude: [{ id: 'm', label: 1 }] } }).success,
    ).toBe(false)
    expect(modelServiceSchema.safeParse({ ...model, models: { unknown: [{ id: 'm' }] } }).success).toBe(
      false,
    )
  })

  it('forbids overriding the model catalog per device (default models only)', () => {
    const parsed = agentConfigSchema.safeParse(
      makeConfig({
        deviceOverrides: {
          dev1: { model: { mode: 'custom', fields: { models: { claude: [{ id: 'x' }] } } } },
        },
      }),
    )
    expect(parsed.success).toBe(false)

    const allowed = agentConfigSchema.safeParse(
      makeConfig({
        deviceOverrides: {
          dev1: { model: { mode: 'custom', fields: { defaultModels: { claude: 'group/main' } } } },
        },
      }),
    )
    expect(allowed.success).toBe(true)
  })

  it('strips models from AgentConfig / EffectiveAgentConfig without touching defaultModels', () => {
    const config = makeConfig({ model: { ...model, models } })
    const projected = projectAgentConfigWithoutModels(config)
    expect(projected.model.models).toBeUndefined()
    expect(projected.model.defaultModels).toEqual(model.defaultModels)
    // 纯函数：输入不被修改。
    expect(config.model.models).toEqual(models)

    const effective = resolveAgentConfig(config, 'dev1')
    expect(effective.model?.models).toEqual(models)
    const projectedEffective = projectEffectiveAgentConfigWithoutModels(effective)
    expect(projectedEffective.model?.models).toBeUndefined()
    expect(projectedEffective.model?.defaultModels).toEqual(model.defaultModels)
    expect(effective.model?.models).toEqual(models)
  })
})

describe('agentConfig.v3 默认模型与设备模式隔离', () => {
  it('显式 engineAuth 省略 defaultModel 时，effectiveEngineAuthOf 与 syncLegacyModelFromProviders 不再回退 legacy defaultModels', () => {
    const cfg = makeConfig({
      model: {
        ...model,
        defaultModels: { claude: 'group/main', codex: 'group/codex' },
      },
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: model.baseUrl,
          keySecret: model.keySecret,
        },
      ],
      engineAuth: {
        claude: { mode: 'provider', providerId: 'magpie' },
      },
    })

    const auth = effectiveEngineAuthOf(cfg)
    expect(auth.claude).toEqual({ mode: 'provider', providerId: 'magpie' })
    expect(auth.claude.defaultModel).toBeUndefined()
    // 未显式配置 engineAuth.codex 时保持旧兼容回退。
    expect(auth.codex).toEqual({
      mode: 'provider',
      providerId: 'magpie',
      defaultModel: 'group/codex',
    })

    const synced = syncLegacyModelFromProviders(cfg)
    expect(synced.model.defaultModels).toEqual({ codex: 'group/codex' })
  })

  it('设备覆盖切换 mode 与全局不同时，resolveAgentConfig 不继承全局 providerId 与 defaultModel', () => {
    const cfg = makeConfig({
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: model.baseUrl,
          keySecret: model.keySecret,
        },
      ],
      engineAuth: {
        claude: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
        codex: { mode: 'subscription', defaultModel: 'gpt-5.3-codex' },
      },
      deviceOverrides: {
        'dev-1': {
          'engineAuth:claude': { mode: 'custom', fields: { mode: 'subscription' } },
          'engineAuth:codex': {
            mode: 'custom',
            fields: { mode: 'provider', providerId: 'magpie' },
          },
        },
      },
    })

    const effective = resolveAgentConfig(cfg, 'dev-1')
    expect(effective.engineAuth?.claude).toEqual({ mode: 'subscription' })
    expect(effective.engineAuth?.codex).toEqual({ mode: 'provider', providerId: 'magpie' })

    // 同模式未写 defaultModel 时仍继承全局同模式默认值。
    const cfgSameMode = makeConfig({
      providers: cfg.providers,
      engineAuth: cfg.engineAuth,
      deviceOverrides: {
        'dev-1': {
          'engineAuth:claude': { mode: 'custom', fields: { mode: 'provider' } },
        },
      },
    })
    const effectiveSameMode = resolveAgentConfig(cfgSameMode, 'dev-1')
    expect(effectiveSameMode.engineAuth?.claude).toEqual({
      mode: 'provider',
      providerId: 'magpie',
      defaultModel: 'group/main',
    })
  })

  it('protocols 校验与非 v3 投影/保留兼容', () => {
    const cfg = makeConfig({
      model: {
        ...model,
        models: {
          claude: [
            {
              id: 'claude-sonnet',
              protocols: ['anthropic-messages'],
              pricing: { inputPer1M: 3, outputPer1M: 15 },
            },
          ],
        },
      },
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: model.baseUrl,
          keySecret: model.keySecret,
          protocols: ['anthropic-messages', 'openai-responses'],
        },
      ],
    })
    expect(agentConfigSchema.safeParse(cfg).success).toBe(true)

    const projected = projectAgentConfigWithoutV3(cfg)
    expect(projected.providers).toBeUndefined()
    expect(projected.model.models?.claude?.[0]?.pricing).toBeUndefined()
    expect(projected.model.models?.claude?.[0]?.protocols).toBeUndefined()

    const preserved = preserveAgentConfigV3OnLegacyPut(projected, cfg)
    expect(preserved.providers?.[0]?.protocols).toEqual([
      'anthropic-messages',
      'openai-responses',
    ])
    expect(preserved.model.models?.claude?.[0]?.protocols).toEqual(['anthropic-messages'])
    expect(preserved.model.models?.claude?.[0]?.pricing).toEqual({
      inputPer1M: 3,
      outputPer1M: 15,
    })
  })

  it('OpenCode 插件配置（smallModel / permissionMode / omoSlim / dcp）校验、解析与 v3 降级投影保留', () => {
    const cfg = makeConfig({
      opencode: {
        smallModel: 'group/flash',
        permissionMode: 'auto',
        omoSlim: {
          enabled: true,
          version: '3.0.7',
          disabledAgents: ['observer'],
          orchestratorMcps: ['*', '!context7'],
          orchestratorAppend: 'Delegate debugging to @debugger.',
          agentOverrides: {
            debugger: { editDeny: true },
            explorer: { mcps: ['context7', 'gh_grep'] },
          },
        },
        dcp: {
          enabled: true,
          version: 'latest',
          allowSubAgents: true,
          minContextLimit: 80_000,
          maxContextLimit: 180_000,
        },
      },
    })
    expect(agentConfigSchema.safeParse(cfg).success).toBe(true)
    expect(
      agentConfigSchema.safeParse(makeConfig({ opencode: { permissionMode: 'ask' } })).success,
    ).toBe(true)
    expect(
      agentConfigSchema.safeParse(
        makeConfig({ opencode: { permissionMode: 'invalid' as 'auto' } }),
      ).success,
    ).toBe(false)

    const effective = resolveAgentConfig(cfg, 'dev-1')
    expect(effective.opencode).toEqual(cfg.opencode)

    const projectedWeb = projectAgentConfigWithoutV3(cfg)
    expect(projectedWeb.opencode).toBeUndefined()
    const projectedBroker = projectEffectiveAgentConfigWithoutV3(effective)
    expect(projectedBroker.opencode).toBeUndefined()

    const preserved = preserveAgentConfigV3OnLegacyPut(projectedWeb, cfg)
    expect(preserved.opencode).toEqual(cfg.opencode)
  })

  it('preserveAgentConfigV3OnLegacyPut 保留 stored.deviceOverrides 中的 engineAuth:* 覆盖并合并旧端新改动', () => {
    const stored = makeConfig({
      deviceOverrides: {
        'dev-1': {
          'engineAuth:claude': { mode: 'custom', fields: { mode: 'official' } },
          'engineAuth:codex': { mode: 'custom', fields: { mode: 'provider', providerId: 'p1' } },
          'mcp:fs': { mode: 'off' },
        },
        'dev-2': {
          'engineAuth:opencode': { mode: 'custom', fields: { mode: 'official' } },
        },
      },
    })

    // 未协商 v3 的旧客户端 GET 后拿到剥离了 engineAuth:* 的配置
    const projected = projectAgentConfigWithoutV3(stored)
    expect(projected.deviceOverrides['dev-1']?.['engineAuth:claude']).toBeUndefined()
    expect(projected.deviceOverrides['dev-1']?.['mcp:fs']).toEqual({ mode: 'off' })
    expect(projected.deviceOverrides['dev-2']).toBeUndefined()

    // 旧客户端新增/修改了一条非 engineAuth 覆盖后 PUT 回写
    const incoming = {
      ...projected,
      deviceOverrides: {
        ...projected.deviceOverrides,
        'dev-1': {
          ...(projected.deviceOverrides['dev-1'] ?? {}),
          'skill:demo': { mode: 'off' as const },
        },
      },
    }

    const preserved = preserveAgentConfigV3OnLegacyPut(incoming, stored)
    expect(preserved.deviceOverrides['dev-1']).toEqual({
      'mcp:fs': { mode: 'off' },
      'skill:demo': { mode: 'off' },
      'engineAuth:claude': { mode: 'custom', fields: { mode: 'official' } },
      'engineAuth:codex': { mode: 'custom', fields: { mode: 'provider', providerId: 'p1' } },
    })
    expect(preserved.deviceOverrides['dev-2']).toEqual({
      'engineAuth:opencode': { mode: 'custom', fields: { mode: 'official' } },
    })
  })

  it('buildAgentConfigApplyFrame 超出单帧预算时可将 omoSlim.orchestratorAppend 降级为 blob', () => {
    const hugeAppend = 'O'.repeat(64 * 1024)
    const fillerSkills = Array.from({ length: 18 }, (_, idx) => ({
      id: `s-${idx}`,
      name: `skill-${idx}`,
      description: 'filler',
      body: 'S'.repeat(60 * 1024),
      files: [],
      engines: {
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
      },
    }))
    const cfg = makeConfig({
      skills: fillerSkills,
      opencode: {
        omoSlim: {
          enabled: true,
          orchestratorAppend: hugeAppend,
        },
      },
    })
    const effective = resolveAgentConfig(cfg, 'dev-1')
    const built = buildAgentConfigApplyFrame({
      id: 99,
      body: { deliveryId: 'del-omo-blob', config: effective, secrets: { 'model-key': 'k' } },
      blobify: text => ({
        blob: 'a'.repeat(64),
        size: Buffer.byteLength(text, 'utf8'),
      }),
    })
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(typeof built.frame.body.config.opencode?.omoSlim?.orchestratorAppend).toBe('object')
    }
  })

  it('agentConfig.v6 Provider 代理配置校验、向后兼容投影/保留与分协议 modelTest 响应', () => {
    expect(hasAgentConfigV6(['agentConfig.v6'])).toBe(true)
    expect(hasAgentConfigV6(['agentConfig.v5'])).toBe(false)

    const cfg = makeConfig({
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: model.baseUrl,
          keySecret: model.keySecret,
          proxyMode: 'proxy',
          proxyUrl: 'http://100.64.0.2:10808',
        },
        {
          id: 'direct-gw',
          name: 'direct-gw',
          baseUrl: 'https://relay.example.com',
          keySecret: model.keySecret,
          proxyMode: 'direct',
        },
      ],
    })
    expect(agentConfigSchema.safeParse(cfg).success).toBe(true)

    const badProxy = makeConfig({
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: model.baseUrl,
          keySecret: model.keySecret,
          proxyMode: 'proxy',
          proxyUrl: 'ftp://invalid.example',
        },
      ],
    })
    expect(agentConfigSchema.safeParse(badProxy).success).toBe(false)

    const projectedWeb = projectAgentConfigWithoutV6(cfg)
    expect(projectedWeb.providers?.[0]?.proxyMode).toBeUndefined()
    expect(projectedWeb.providers?.[0]?.proxyUrl).toBeUndefined()
    expect(projectedWeb.providers?.[1]?.proxyMode).toBeUndefined()

    const preserved = preserveAgentConfigV6OnLegacyPut(projectedWeb, cfg)
    expect(preserved.providers?.[0]?.proxyMode).toBe('proxy')
    expect(preserved.providers?.[0]?.proxyUrl).toBe('http://100.64.0.2:10808')
    expect(preserved.providers?.[1]?.proxyMode).toBe('direct')

    const effective = resolveAgentConfig(cfg, 'dev-1')
    const projectedBroker = projectEffectiveAgentConfigWithoutV6(effective)
    expect(projectedBroker.providers?.[0]?.proxyMode).toBeUndefined()
    expect(projectedBroker.providers?.[0]?.proxyUrl).toBeUndefined()

    const parsedTest = agentConfigModelTestResponseSchema.safeParse({
      ok: false,
      kind: 'network',
      message: 'OpenAI Responses (codex/gpt-6.2-sol): HTTP 503',
      latencyMs: 180,
      checks: [
        { protocol: 'anthropic-messages', model: 'group/main', ok: true, status: 200, latencyMs: 95 },
        {
          protocol: 'openai-responses',
          model: 'codex/gpt-6.2-sol',
          ok: false,
          status: 503,
          latencyMs: 180,
          kind: 'network',
          message: 'HTTP 503: Service Unavailable',
        },
      ],
    })
    expect(parsedTest.success).toBe(true)
  })

  it('agentConfig.v7 Host Agent 全局默认模型校验、有效配置透传与向后兼容投影/保留', () => {
    expect(hasAgentConfigV7(['agentConfig.v7'])).toBe(true)
    expect(hasAgentConfigV7(['agentConfig.v6'])).toBe(false)

    const cfg = makeConfig({
      hostAgent: {
        defaultModel: { providerId: 'magpie', model: 'group/neon' },
      },
    })
    expect(agentConfigSchema.safeParse(cfg).success).toBe(true)

    const badHostAgent = {
      ...cfg,
      hostAgent: { defaultModel: { providerId: 'magpie', model: 'group/neon', extra: 1 } },
    }
    expect(agentConfigSchema.safeParse(badHostAgent).success).toBe(false)

    const effective = resolveAgentConfig(cfg, 'dev-1')
    expect(effectiveAgentConfigSchema.safeParse(effective).success).toBe(true)
    expect(effective.hostAgent).toEqual({
      defaultModel: { providerId: 'magpie', model: 'group/neon' },
    })

    const projectedWeb = projectAgentConfigWithoutV7(cfg)
    expect(projectedWeb.hostAgent).toBeUndefined()

    const preserved = preserveAgentConfigV7OnLegacyPut(projectedWeb, cfg)
    expect(preserved.hostAgent).toEqual({
      defaultModel: { providerId: 'magpie', model: 'group/neon' },
    })

    const projectedBroker = projectEffectiveAgentConfigWithoutV7(effective)
    expect(projectedBroker.hostAgent).toBeUndefined()
  })

  it('P0-9: parseStoredAgentConfig 前向兼容未知扩展字段且 mergePreservedAgentConfigUnknownFields 按 id 保留不复活已删字段', () => {
    const base = makeConfig({
      rev: 5,
      providers: [
        {
          id: 'p1',
          name: 'P1',
          baseUrl: 'https://p1.example.com',
          keySecret: { secretId: 'k1' },
        },
        {
          id: 'p2',
          name: 'P2',
          baseUrl: 'https://p2.example.com',
          keySecret: { secretId: 'k2' },
        },
      ],
      skills: [
        {
          id: 's1',
          name: 'Skill 1',
          description: 'desc',
          body: 'body',
          files: [],
          engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
        },
      ],
      hostAgent: { defaultModel: { providerId: 'p1', model: 'm1' } },
      deviceOverrides: {
        'dev-1': {
          'skill:s1': { mode: 'custom', fields: { name: 'Override S1' } },
        },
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
          'skill:s1': {
            mode: 'custom',
            fields: { name: 'Override S1', futureField: 42 },
          },
          'futureKind:item1': { mode: 'off', futureExtra: true },
        },
      },
    }

    // 严格 schema 拒绝未知键，持久层前向兼容解析器接受并标记 hasUnknownFields=true
    expect(agentConfigSchema.safeParse(futureRaw).success).toBe(false)
    const parsed = parseStoredAgentConfig(futureRaw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.hasUnknownFields).toBe(true)
    expect(parsed.config.rev).toBe(5)
    expect(parsed.config.providers?.map(p => p.id)).toEqual(['p1', 'p2'])
    expect(agentConfigSchema.safeParse(parsed.config).success).toBe(true)

    // 写回合并：重排 providers、删除 hostAgent（已知可选字段），验证 p1/p2 各自保留未来字段且不复活已删 hostAgent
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
    expect(mergedProviders[0]?.['id']).toBe('p2')
    expect(mergedProviders[0]?.['futureRegion']).toBe('ap-east')
    expect(mergedProviders[1]?.['id']).toBe('p1')
    expect(mergedProviders[1]?.['futureTimeoutMs']).toBe(12_000)
    const mergedOverrides = (merged['deviceOverrides'] as Record<string, Record<string, unknown>>)[
      'dev-1'
    ]
    expect(mergedOverrides?.['futureKind:item1']).toEqual({ mode: 'off', futureExtra: true })
    expect((mergedOverrides?.['skill:s1'] as { fields?: Record<string, unknown> })?.fields?.['futureField']).toBe(
      42,
    )

    // 真正损坏 / 破坏性 schema 变更返回 ok=false
    expect(parseStoredAgentConfig({ ...base, rev: 'broken' }).ok).toBe(false)
    expect(parseStoredAgentConfig(null).ok).toBe(false)
  })

  it('P2-2: preserveAgentConfigV3OnLegacyPut 保留 engineAuth:*，engines.agy 完整投影/保留，broker v2~v7 全链投影', () => {
    const stored = makeConfig({
      engines: {
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
        agy: { enabled: false },
      },
      providers: [
        {
          id: 'p1',
          name: 'P1',
          baseUrl: 'https://p1.example.com',
          keySecret: { secretId: 'k1' },
          proxyMode: 'proxy',
          proxyUrl: 'http://127.0.0.1:7890',
        },
      ],
      engineAuth: { claude: { mode: 'provider', providerId: 'p1', defaultModel: 'claude-4' } },
      opencode: { permissionMode: 'auto' },
      systemEngines: { agy: { enabled: true } },
      builtinSkills: { 'starhive-plan': { enabled: false } },
      hostAgent: { defaultModel: { providerId: 'p1', model: 'claude-4' } },
      skills: [
        {
          id: 's1',
          name: 'S1',
          description: 'd',
          body: 'b',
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
      deviceOverrides: {
        'dev-1': {
          'engineAuth:claude': { mode: 'custom', fields: { mode: 'subscription' } },
          'skill:s1': {
            mode: 'custom',
            fields: { engines: { codex: { enabled: false }, agy: { enabled: false } } },
          },
        },
      },
    })

    // 1. projectAgentConfigWithoutV3 + preserveAgentConfigV3OnLegacyPut 对称保留 engineAuth:*
    const withoutV3 = projectAgentConfigWithoutV3(stored)
    expect(withoutV3.deviceOverrides['dev-1']?.['engineAuth:claude']).toBeUndefined()
    const restoredV3 = preserveAgentConfigV3OnLegacyPut(withoutV3, stored)
    expect(restoredV3.deviceOverrides['dev-1']?.['engineAuth:claude']).toEqual({
      mode: 'custom',
      fields: { mode: 'subscription' },
    })

    // 2. projectAgentConfigWithoutV4 / WithoutSystemEngines 剥离各处 engines.agy，legacy PUT 保留回磁盘
    const withoutV4 = projectAgentConfigWithoutV4(stored)
    expect(withoutV4.engines.agy).toBeUndefined()
    expect(withoutV4.skills[0]?.engines.agy).toBeUndefined()
    expect(
      (withoutV4.deviceOverrides['dev-1']?.['skill:s1']?.fields?.['engines'] as Record<string, unknown>)?.[
        'agy'
      ],
    ).toBeUndefined()

    const restoredV4 = preserveAgentConfigV4OnLegacyPut(withoutV4, stored)
    expect(restoredV4.engines.agy).toEqual({ enabled: false })
    expect(restoredV4.skills[0]?.engines.agy).toEqual({ enabled: true })
    expect(
      (restoredV4.deviceOverrides['dev-1']?.['skill:s1']?.fields?.['engines'] as Record<string, unknown>)?.[
        'agy'
      ],
    ).toEqual({ enabled: false })

    const withoutSys = projectAgentConfigWithoutSystemEngines(stored)
    expect(withoutSys.engines.agy).toBeUndefined()
    expect(withoutSys.skills[0]?.engines.agy).toBeUndefined()
    const restoredSys = preserveSystemEnginesOnLegacyPut(withoutSys, stored, ['dev-1'])
    expect(restoredSys.engines.agy).toEqual({ enabled: false })
    expect(restoredSys.skills[0]?.engines.agy).toEqual({ enabled: true })

    // 3. 经全链投影（仅保留 v1）后不含任何 v3~v7 或 agy 字段
    let legacyWeb = projectAgentConfigWithoutModels(stored)
    legacyWeb = projectAgentConfigWithoutSystemEngines(legacyWeb)
    legacyWeb = projectAgentConfigWithoutV3(legacyWeb)
    legacyWeb = projectAgentConfigWithoutV4(legacyWeb)
    legacyWeb = projectAgentConfigWithoutV5(legacyWeb)
    legacyWeb = projectAgentConfigWithoutV6(legacyWeb)
    legacyWeb = projectAgentConfigWithoutV7(legacyWeb)
    expect(legacyWeb.engines.agy).toBeUndefined()
    expect(legacyWeb.skills[0]?.engines.agy).toBeUndefined()
    expect(legacyWeb.skills[0]?.source).toBeUndefined()
    expect(legacyWeb.hostAgent).toBeUndefined()

    // 4. Broker 侧 projectEffectiveAgentConfigForNegotiated 全链投影
    const effective = resolveAgentConfig(stored, 'dev-1')
    const projV2Only = projectEffectiveAgentConfigForNegotiated(effective, [
      'agentConfig.v1',
      'agentConfig.v2',
    ])
    expect(projV2Only.providers).toBeUndefined()
    expect(projV2Only.engineAuth).toBeUndefined()
    expect(projV2Only.opencode).toBeUndefined()
    expect(projV2Only.systemEngines).toBeUndefined()
    expect(projV2Only.builtinSkills).toBeUndefined()
    expect(projV2Only.hostAgent).toBeUndefined()
    expect(projV2Only.engines.agy).toBeUndefined()
    expect(projV2Only.skills[0]?.engines.agy).toBeUndefined()
    expect(projV2Only.skills[0]?.source).toBeUndefined()

    // 5. modelTest 响应 v6 checks 投影
    const strippedModelTest = projectAgentConfigModelTestResponseWithoutV6({
      ok: true,
      latencyMs: 50,
      checks: [{ protocol: 'anthropic-messages', model: 'm1', ok: true, status: 200, latencyMs: 50 }],
    })
    expect(strippedModelTest.checks).toBeUndefined()
  })
})
