import { describe, expect, it } from 'vitest'

import {
  AGENT_PLUGINS,
  BROKER_FEATURES,
  DEFAULT_AGY_BASE_MODEL,
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_MODEL_LABEL,
  ENGINE_NAMES,
  MANAGED_AGENT_PLUGINS,
  STARHIVE_AGENT_CRON_CONFIG_SKILL,
  STARHIVE_AGENT_CRON_CONFIG_SKILL_ID,
  STARHIVE_SUDO_OPS_SKILL,
  STARHIVE_SUDO_OPS_SKILL_ID,
  STARHIVE_NODE_GOVERNANCE_SKILL,
  STARHIVE_NODE_GOVERNANCE_SKILL_ID,
  STARHIVE_PLAN_SKILL,
  STARHIVE_PROMPT_SLIMMING_SKILL,
  STARHIVE_PROMPT_SLIMMING_SKILL_ID,
  STARHIVE_TAILNET_OPS_SKILL,
  STARHIVE_TAILNET_OPS_SKILL_ID,
  STARHIVE_TASK_DELIVERY_SKILL,
  SYSTEM_AGENT_PLUGINS,
  SYSTEM_SKILLS,
  agentConfigSchema,
  getAgentPlugin,
  getSystemSkill,
  hasAgentConfigV4,
  isBuiltinSkillEnabledInEffective,
  isDefaultAutoUpdateEngine,
  isEngineAutoUpdateEnabled,
  resolveEngineAutoUpdateDistTag,
  pluginCompat,
  renderSystemSkillBrief,
  resolveAgentConfig,
  systemSkillsFingerprintData,
  validateAgentConfig,
  type AgentConfig,
} from './index.js'

function baseConfig(): AgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-11-26T00:00:00.000Z',
    model: {
      name: 'magpie',
      baseUrl: 'https://example.invalid',
      keySecret: { secretId: 'model.key' },
      defaultModels: { claude: 'group/main', codex: 'codex/main', opencode: 'group/main' },
    },
    instructions: {
      text: 'Unified AGENTS.md body',
      byEngine: {
        claude: { append: 'Claude extra' },
        agy: { append: 'Agy extra' },
      },
    },
    skills: [],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    deviceOverrides: {
      'dev-1': {
        'builtinSkill:starhive-plan': {
          mode: 'custom',
          fields: {
            enabled: true,
            engines: { codex: { enabled: false } },
          },
        },
      },
      'dev-2': {
        'builtinSkill:starhive-cross-task': { mode: 'off' },
      },
    },
    builtinSkills: {
      'starhive-plan': {
        enabled: true,
        engines: { agy: { enabled: false } },
      },
      'starhive-task-delivery': {
        enabled: false,
      },
    },
    engineAutoUpdate: {
      enabled: true,
      checkIntervalMin: 180,
      byEngine: {
        agy: { enabled: false },
      },
    },
  }
}

describe('agentPlugins registry', () => {
  it('registers all known engines with consistent lifecycle metadata', () => {
    expect(AGENT_PLUGINS.map(p => p.id)).toEqual([...ENGINE_NAMES])
    expect(MANAGED_AGENT_PLUGINS.map(p => p.id)).toEqual(['claude', 'codex', 'opencode', 'dsh', 'omo'])
    expect(SYSTEM_AGENT_PLUGINS.map(p => p.id)).toEqual(['agy'])

    for (const id of ENGINE_NAMES) {
      const plugin = getAgentPlugin(id)
      expect(plugin.id).toBe(id)
      expect(plugin.label.length).toBeGreaterThan(0)
      expect(plugin.lifecycle.kind).toBe('managed')
      expect(plugin.lifecycle.binary.length).toBeGreaterThan(0)
      if (id !== 'dsh') {
        expect(plugin.lifecycle.defaultLock?.['linux-x64'].version.length).toBeGreaterThan(0)
      }
      expect(plugin.capabilities.instructions.supportsPerAgentAppend).toBe(true)
    }

    expect(getAgentPlugin('opencode').capabilities.extensions).toContain('opencode-plugins')
    expect(getAgentPlugin('dsh').protocols).toEqual(['openai-chat', 'anthropic-messages'])
    expect(getAgentPlugin('dsh').auth.modes).toEqual(['provider', 'subscription'])
    expect(getAgentPlugin('dsh').capabilities.mcp.delivery).toBe('acp-runtime')
    expect(getAgentPlugin('omo').label).toBe('OmO Native')
    expect(getAgentPlugin('omo').shortLabel).toBe('OmO')
    expect(getAgentPlugin('omo').protocols).toEqual([
      'openai-chat',
      'openai-responses',
      'anthropic-messages',
    ])
    expect(getAgentPlugin('omo').auth.modes).toEqual(['provider', 'subscription'])
    expect(getAgentPlugin('omo').capabilities.mcp.delivery).toBe('file')
    expect(getAgentPlugin('agy').capabilities.skills.supportsUserSkills).toBe(true)
    expect(getAgentPlugin('agy').capabilities.subagents.supported).toBe(true)
    expect(getAgentPlugin('claude').capabilities.subagents.supportsToolRestriction).toBe(true)
    expect(getAgentPlugin('codex').capabilities.subagents.supportsToolRestriction).toBe(false)
    expect(DEFAULT_AGY_BASE_MODEL).toBe('gemini-4-neon')
    expect(DEFAULT_AGY_EFFORT).toBe('medium')
    expect(DEFAULT_AGY_MODEL).toBe('gemini-4-neon-medium')
    expect(DEFAULT_AGY_MODEL_LABEL).toBe('Gemini 4 Neon (Medium)')
  })

  it('delegates compat checks to each plugin descriptor', () => {
    expect(
      pluginCompat('mcp', { transport: { type: 'sse' } }, 'codex').level,
    ).toBe('off')
    expect(
      pluginCompat('mcp', { transport: { type: 'stdio', cwd: '/tmp' } }, 'claude').level,
    ).toBe('partial')
    expect(
      pluginCompat('agent', { tools: ['read'] }, 'codex').level,
    ).toBe('confirm')
    expect(
      pluginCompat('skill', {}, 'agy').level,
    ).toBe('full')
    expect(
      pluginCompat('agent', { tools: ['read'] }, 'agy').level,
    ).toBe('full')
    expect(
      pluginCompat('mcp', { transport: { type: 'sse' } }, 'agy').level,
    ).toBe('off')
    expect(
      pluginCompat('mcp', { transport: { type: 'sse' } }, 'dsh').level,
    ).toBe('off')
    expect(
      pluginCompat('mcp', { transport: { type: 'http' } }, 'dsh').level,
    ).toBe('full')
    expect(
      pluginCompat('mcp', { transport: { type: 'sse' } }, 'omo').level,
    ).toBe('off')
    expect(
      pluginCompat('mcp', { transport: { type: 'http' } }, 'omo').level,
    ).toBe('full')
  })
})

describe('systemSkills pluginized rendering', () => {
  it('renders plugin-adapted briefs without engine-specific fields on definitions', () => {
    const claudePlan = renderSystemSkillBrief(STARHIVE_PLAN_SKILL, 'claude')
    const agyPlan = renderSystemSkillBrief(STARHIVE_PLAN_SKILL, 'agy')
    expect(claudePlan).toContain('内置 skill：`starhive-plan`')
    expect(agyPlan).toContain('brain/<conversation-id>/')
    expect(agyPlan).toContain('update_steps')

    const claudeDelivery = renderSystemSkillBrief(STARHIVE_TASK_DELIVERY_SKILL, 'claude')
    const agyDelivery = renderSystemSkillBrief(STARHIVE_TASK_DELIVERY_SKILL, 'agy')
    expect(claudeDelivery).toContain('原生问题卡')
    expect(agyDelivery).toContain('`ask_question`')

    expect(getSystemSkill(STARHIVE_PROMPT_SLIMMING_SKILL_ID)).toBe(STARHIVE_PROMPT_SLIMMING_SKILL)
    const onDemandSkills = [
      STARHIVE_PROMPT_SLIMMING_SKILL,
      STARHIVE_TAILNET_OPS_SKILL,
      STARHIVE_NODE_GOVERNANCE_SKILL,
      STARHIVE_AGENT_CRON_CONFIG_SKILL,
      STARHIVE_SUDO_OPS_SKILL,
    ]
    for (const skill of onDemandSkills) {
      expect(getSystemSkill(skill.id)).toBe(skill)
      expect(skill.body.trim().split('\n').length).toBeLessThanOrEqual(120)
      for (const engine of ENGINE_NAMES) {
        expect(renderSystemSkillBrief(skill, engine)).toBe('')
      }
    }
    const inlinePlugin = {
      ...getAgentPlugin('claude'),
      builtinSkillAdapter: {
        ...getAgentPlugin('claude').builtinSkillAdapter,
        referenceSkillFile: false,
      },
    }
    expect(renderSystemSkillBrief(STARHIVE_PROMPT_SLIMMING_SKILL, inlinePlugin)).toBe('')

    const fp = systemSkillsFingerprintData()
    expect(fp).toHaveLength(SYSTEM_SKILLS.length)
    for (const id of [
      STARHIVE_PROMPT_SLIMMING_SKILL_ID,
      STARHIVE_TAILNET_OPS_SKILL_ID,
      STARHIVE_NODE_GOVERNANCE_SKILL_ID,
      STARHIVE_AGENT_CRON_CONFIG_SKILL_ID,
      STARHIVE_SUDO_OPS_SKILL_ID,
    ]) {
      expect(fp.some(item => item.id === id)).toBe(true)
    }
    expect(Object.keys(fp[0]!.briefs).sort()).toEqual([...ENGINE_NAMES].sort())
  })
})

describe('agentConfig.v4 resolution & backward compatibility', () => {
  it('negotiates agentConfig.v4 feature flag', () => {
    expect(BROKER_FEATURES).toContain('agentConfig.v4')
    expect(hasAgentConfigV4(['agentConfig.v4'])).toBe(true)
    expect(hasAgentConfigV4(['agentConfig.v3'])).toBe(false)
  })

  it('resolves builtinSkills globally and per device with defaults enabled', () => {
    const cfg = agentConfigSchema.parse(baseConfig())
    expect(validateAgentConfig(cfg)).toEqual({ ok: true })

    const globalEff = resolveAgentConfig(cfg, '__global__')
    expect(isBuiltinSkillEnabledInEffective(globalEff, 'starhive-plan', 'claude')).toBe(true)
    expect(isBuiltinSkillEnabledInEffective(globalEff, 'starhive-plan', 'agy')).toBe(false)
    expect(isBuiltinSkillEnabledInEffective(globalEff, 'starhive-task-delivery', 'claude')).toBe(false)
    expect(isBuiltinSkillEnabledInEffective(globalEff, 'starhive-cross-task', 'codex')).toBe(true)

    const dev1Eff = resolveAgentConfig(cfg, 'dev-1')
    expect(isBuiltinSkillEnabledInEffective(dev1Eff, 'starhive-plan', 'codex')).toBe(false)
    expect(isBuiltinSkillEnabledInEffective(dev1Eff, 'starhive-plan', 'agy')).toBe(false)

    const dev2Eff = resolveAgentConfig(cfg, 'dev-2')
    expect(isBuiltinSkillEnabledInEffective(dev2Eff, 'starhive-cross-task', 'claude')).toBe(false)

    // 全局开启自动更新且未显式覆盖单引擎时，仅默认纳入声明了 autoUpdateDefault 的插件（agy / omo / dsh）
    expect(isDefaultAutoUpdateEngine('agy')).toBe(true)
    expect(isDefaultAutoUpdateEngine('omo')).toBe(true)
    expect(isDefaultAutoUpdateEngine('dsh')).toBe(true)
    expect(isEngineAutoUpdateEnabled(cfg, 'agy')).toBe(false) // 显式关闭
    expect(isEngineAutoUpdateEnabled(cfg, 'omo')).toBe(true)
    expect(isEngineAutoUpdateEnabled(cfg, 'dsh')).toBe(true)
    expect(isEngineAutoUpdateEnabled(cfg, 'codex')).toBe(false)
    expect(resolveEngineAutoUpdateDistTag(cfg, 'dsh')).toBe('latest')
    expect(
      resolveEngineAutoUpdateDistTag(
        {
          engineAutoUpdate: {
            enabled: true,
            byEngine: { dsh: { distTag: 'alpha' } },
          },
        },
        'dsh',
      ),
    ).toBe('alpha')
  })

  it('supports dsh config fields while staying backward-compatible with configs omitting dsh', () => {
    const withDsh = agentConfigSchema.parse({
      ...baseConfig(),
      model: {
        ...baseConfig().model,
        defaultModels: { claude: 'group/main', dsh: 'group/ds' },
      },
      providers: [
        {
          id: 'magpie',
          name: 'Magpie',
          baseUrl: 'https://magpie.example',
          openaiBaseUrl: 'https://magpie.example/v1',
          keySecret: { secretId: 'provider.magpie' },
          protocols: ['openai-chat', 'anthropic-messages'],
          models: { dsh: [{ id: 'group/ds', label: 'DeepSeek' }] },
        },
      ],
      engineAuth: {
        dsh: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/ds' },
      },
      instructions: {
        text: 'Global rules',
        byEngine: { dsh: { append: 'DSH rules' } },
      },
      mcp: [
        {
          id: 'sse-mcp',
          name: 'sse-mcp',
          transport: { type: 'sse', url: 'https://mcp.example/sse' },
          engines: {
            claude: { enabled: true },
            codex: { enabled: false },
            opencode: { enabled: false },
            dsh: { enabled: true },
          },
        },
      ],
      engines: {
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
        dsh: { enabled: true },
      },
    })
    expect(validateAgentConfig(withDsh)).toEqual({ ok: true })
    const eff = resolveAgentConfig(withDsh, '__global__')
    expect(eff.engineAuth?.dsh).toEqual({
      mode: 'provider',
      providerId: 'magpie',
      defaultModel: 'group/ds',
    })
    // SSE MCP is incompatible with dsh -> disabled in effective config
    expect(eff.mcp[0]?.engines.dsh?.enabled).toBe(false)
  })
})
