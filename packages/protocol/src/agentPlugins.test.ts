import { describe, expect, it } from 'vitest'

import {
  AGENT_PLUGINS,
  BROKER_FEATURES,
  DEFAULT_AGY_BASE_MODEL,
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_MODEL_LABEL,
  ENGINE_NAMES,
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
  SYSTEM_SKILLS,
  agentConfigSchema,
  getAgentPlugin,
  getSystemSkill,
  hasAgentConfigV4,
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
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'codex/main' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
    },
    engineUpdate: {
      autoUpdate: true,
      dshChannel: 'latest',
    },
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'https://example.invalid',
        keySecret: { secretId: 'model.key' },
        models: [{ id: 'group/main' }],
      },
    ],
    instructions: {
      text: 'Unified AGENTS.md body',
    },
    skills: [],
    mcp: [],
    deviceOverrides: {},
  }
}

describe('agentPlugins registry', () => {
  it('registers all known engines with consistent lifecycle metadata', () => {
    expect(AGENT_PLUGINS.map(p => p.id)).toEqual([...ENGINE_NAMES])

    for (const id of ENGINE_NAMES) {
      const plugin = getAgentPlugin(id)
      expect(plugin.id).toBe(id)
      expect(plugin.label.length).toBeGreaterThan(0)
      expect(plugin.lifecycle.kind).toBe('managed')
      expect(plugin.lifecycle.binary.length).toBeGreaterThan(0)
      if (id !== 'dsh') {
        expect(plugin.lifecycle.defaultLock?.['linux-x64'].version.length).toBeGreaterThan(0)
      }
    }

    expect(getAgentPlugin('dsh').protocols).toEqual(['openai-chat', 'anthropic-messages'])
    expect(getAgentPlugin('dsh').auth.modes).toEqual(['provider', 'subscription'])
    expect(getAgentPlugin('dsh').capabilities.mcp.delivery).toBe('acp-runtime')
    expect(getAgentPlugin('agy').capabilities.skills.supportsUserSkills).toBe(true)
    expect(DEFAULT_AGY_BASE_MODEL).toBe('gemini-4-neon')
    expect(DEFAULT_AGY_EFFORT).toBe('medium')
    expect(DEFAULT_AGY_MODEL).toBe('gemini-4-neon-medium')
    expect(DEFAULT_AGY_MODEL_LABEL).toBe('Gemini 4 Neon (Medium)')
  })

  it('delegates compat checks to each plugin descriptor', () => {
    expect(pluginCompat('mcp', { transport: { type: 'sse' } }, 'codex').level).toBe('off')
    expect(pluginCompat('skill', {}, 'agy').level).toBe('full')
    expect(pluginCompat('mcp', { transport: { type: 'sse' } }, 'agy').level).toBe('off')
    expect(pluginCompat('mcp', { transport: { type: 'sse' } }, 'dsh').level).toBe('off')
    expect(pluginCompat('mcp', { transport: { type: 'http' } }, 'dsh').level).toBe('full')
  })
})

describe('systemSkills pluginized rendering', () => {
  it('renders plugin-adapted briefs without engine-specific fields on definitions', () => {
    const codexPlan = renderSystemSkillBrief(STARHIVE_PLAN_SKILL, 'codex')
    const agyPlan = renderSystemSkillBrief(STARHIVE_PLAN_SKILL, 'agy')
    expect(codexPlan).toContain('内置 skill：`starhive-plan`')
    expect(agyPlan).toContain('brain/<conversation-id>/')
    expect(agyPlan).toContain('update_steps')

    const codexDelivery = renderSystemSkillBrief(STARHIVE_TASK_DELIVERY_SKILL, 'codex')
    const agyDelivery = renderSystemSkillBrief(STARHIVE_TASK_DELIVERY_SKILL, 'agy')
    expect(codexDelivery).toContain('原生问题卡')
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
      ...getAgentPlugin('codex'),
      builtinSkillAdapter: {
        ...getAgentPlugin('codex').builtinSkillAdapter,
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

describe('极简 engineUpdate 与 dsh 一等支持', () => {
  it('negotiates agentConfig.v4 feature flag', () => {
    expect(BROKER_FEATURES).toContain('agentConfig.v4')
    expect(hasAgentConfigV4(['agentConfig.v4'])).toBe(true)
    expect(hasAgentConfigV4(['agentConfig.v3'])).toBe(false)
  })

  it('resolves simplified engineUpdate autoUpdate and dshChannel', () => {
    const cfg = agentConfigSchema.parse(baseConfig())
    expect(validateAgentConfig(cfg)).toEqual({ ok: true })

    expect(isDefaultAutoUpdateEngine('agy')).toBe(true)
    expect(isDefaultAutoUpdateEngine('dsh')).toBe(true)
    expect(isEngineAutoUpdateEnabled(cfg, 'agy')).toBe(true)
    expect(isEngineAutoUpdateEnabled(cfg, 'dsh')).toBe(true)
    expect(isEngineAutoUpdateEnabled(cfg, 'codex')).toBe(false)
    expect(isEngineAutoUpdateEnabled({ engineUpdate: { autoUpdate: false } }, 'agy')).toBe(false)
    expect(resolveEngineAutoUpdateDistTag(cfg, 'dsh')).toBe('latest')
    expect(
      resolveEngineAutoUpdateDistTag({ engineUpdate: { autoUpdate: true, dshChannel: 'alpha' } }, 'dsh'),
    ).toBe('alpha')
  })

  it('supports dsh first-class engine config and flattened provider models', () => {
    const withDsh = agentConfigSchema.parse({
      ...baseConfig(),
      providers: [
        {
          id: 'magpie',
          name: 'Magpie',
          baseUrl: 'https://magpie.example',
          keySecret: { secretId: 'provider.magpie' },
          protocols: ['openai-chat', 'anthropic-messages'],
          models: [{ id: 'group/ds', label: 'DeepSeek' }],
        },
      ],
      mcp: [
        {
          id: 'sse-mcp',
          name: 'sse-mcp',
          transport: { type: 'sse', url: 'https://mcp.example/sse' },
          engines: {
            codex: { enabled: false },
            dsh: { enabled: true },
          },
        },
      ],
    })
    expect(validateAgentConfig(withDsh)).toEqual({ ok: true })
    const eff = resolveAgentConfig(withDsh, '__global__')
    expect(eff.engines.dsh).toEqual({
      enabled: true,
      authMode: 'provider',
      providerId: 'magpie',
      defaultModel: 'group/main',
    })
    expect(eff.mcp.find(m => m.id === 'sse-mcp')).toBeUndefined()
  })
})
