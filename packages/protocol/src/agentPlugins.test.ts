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
  isEngineAutoUpdateEnabled,
  pluginCompat,
  preserveAgentConfigV4OnLegacyPut,
  projectAgentConfigWithoutV4,
  projectEffectiveAgentConfigWithoutV4,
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
    expect(MANAGED_AGENT_PLUGINS.map(p => p.id)).toEqual(['claude', 'codex', 'opencode'])
    expect(SYSTEM_AGENT_PLUGINS.map(p => p.id)).toEqual(['agy'])

    for (const id of ENGINE_NAMES) {
      const plugin = getAgentPlugin(id)
      expect(plugin.id).toBe(id)
      expect(plugin.label.length).toBeGreaterThan(0)
      expect(plugin.lifecycle.kind).toBe('managed')
      expect(plugin.lifecycle.binary.length).toBeGreaterThan(0)
      expect(plugin.lifecycle.defaultLock['linux-x64'].version.length).toBeGreaterThan(0)
      expect(plugin.capabilities.instructions.supportsPerAgentAppend).toBe(true)
    }

    expect(getAgentPlugin('opencode').capabilities.extensions).toContain('opencode-plugins')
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

    expect(isEngineAutoUpdateEnabled(cfg, 'claude')).toBe(true)
    expect(isEngineAutoUpdateEnabled(cfg, 'agy')).toBe(false)
  })

  it('projects away v4 fields for legacy peers and preserves them on legacy PUT', () => {
    const stored = baseConfig()
    const projected = projectAgentConfigWithoutV4(stored)
    expect(projected.builtinSkills).toBeUndefined()
    expect(projected.engineAutoUpdate).toBeUndefined()
    expect(projected.instructions.byEngine?.agy).toBeUndefined()
    expect(projected.instructions.byEngine?.claude).toEqual({ append: 'Claude extra' })
    expect(projected.deviceOverrides['dev-1']).toBeUndefined()

    const eff = resolveAgentConfig(stored, 'dev-1')
    const projectedEff = projectEffectiveAgentConfigWithoutV4(eff)
    expect(projectedEff.builtinSkills).toBeUndefined()
    expect(projectedEff.instructions.byEngine?.agy).toBeUndefined()

    const restored = preserveAgentConfigV4OnLegacyPut(projected, stored)
    expect(restored.builtinSkills).toEqual(stored.builtinSkills)
    expect(restored.engineAutoUpdate).toEqual(stored.engineAutoUpdate)
    expect(restored.instructions.byEngine?.agy).toEqual({ append: 'Agy extra' })
    expect(restored.deviceOverrides['dev-1']?.['builtinSkill:starhive-plan']).toBeDefined()
  })
})
