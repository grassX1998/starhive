import { describe, expect, it } from 'vitest'

import { AGENT_PLUGINS, ENGINE_NAMES, type EffectiveAgentConfig } from '@starhive/protocol'

import {
  BROKER_AGENT_PLUGINS,
  getBrokerAgentPlugin,
} from './index.js'

function makeEffectiveConfig(overrides?: Partial<EffectiveAgentConfig>): EffectiveAgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-11-26T00:00:00.000Z',
    deviceId: 'dev-1',
    model: {
      name: 'magpie',
      baseUrl: 'https://example.invalid',
      keySecret: { secretId: 'model.key' },
      defaultModels: { claude: 'group/main', codex: 'codex/main', opencode: 'group/main' },
    },
    instructions: {
      text: 'Unified AGENTS.md core',
      byEngine: {
        claude: { append: 'Claude plugin extra' },
        agy: { append: 'Agy plugin extra' },
      },
    },
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    skills: [],
    mcp: [],
    agents: [],
    ...overrides,
  }
}

describe('broker agentPlugins', () => {
  it('registers one broker plugin per protocol agent plugin', () => {
    expect(BROKER_AGENT_PLUGINS.map(p => p.descriptor.id)).toEqual(AGENT_PLUGINS.map(p => p.id))
    for (const id of ENGINE_NAMES) {
      expect(getBrokerAgentPlugin(id).descriptor.id).toBe(id)
    }
  })

  it('applies unified AGENTS.md + per-plugin append + builtinSkills toggles across managed and system plugins', () => {
    const config = makeEffectiveConfig({
      builtinSkills: {
        'starhive-plan': {
          enabled: true,
          engines: { claude: false },
        },
        'starhive-task-delivery': {
          enabled: false,
          engines: {},
        },
      },
    })

    const claude = getBrokerAgentPlugin('claude').renderConfig!({
      config,
      blobs: new Map(),
      secrets: () => 'sk-test',
      configDir: '/tmp/claude',
    })
    const claudeMd = claude.files.find(f => f.path === 'CLAUDE.md')?.data.toString('utf8') ?? ''
    expect(claudeMd).toContain('Unified AGENTS.md core')
    expect(claudeMd).toContain('Claude plugin extra')
    expect(claudeMd).not.toContain('starhive-plan')
    expect(claudeMd).toContain('starhive-cross-task')
    expect(claudeMd).not.toContain('starhive-prompt-slimming')
    expect(claudeMd).not.toContain('starhive-tailnet-ops')
    expect(claudeMd).not.toContain('starhive-task-delivery')
    expect(claude.files.some(f => f.path === 'skills/starhive-plan/SKILL.md')).toBe(false)
    expect(claude.files.some(f => f.path === 'skills/starhive-cross-task/SKILL.md')).toBe(true)
    expect(claude.files.some(f => f.path === 'skills/starhive-prompt-slimming/SKILL.md')).toBe(true)
    expect(claude.files.some(f => f.path === 'skills/starhive-tailnet-ops/SKILL.md')).toBe(true)
    expect(claude.files.some(f => f.path === 'skills/starhive-node-governance/SKILL.md')).toBe(true)
    expect(claude.files.some(f => f.path === 'skills/starhive-agent-cron-config/SKILL.md')).toBe(true)
    expect(claude.files.some(f => f.path === 'skills/starhive-task-delivery/SKILL.md')).toBe(false)

    const agyInstructions = getBrokerAgentPlugin('agy').renderRuntimeInstructions!(config, new Map())
    expect(agyInstructions).toContain('Unified AGENTS.md core')
    expect(agyInstructions).toContain('Agy plugin extra')
    expect(agyInstructions).toContain('brain/<conversation-id>/')
    expect(agyInstructions).toContain('starhive-cross-task')
    expect(agyInstructions).not.toContain('starhive-prompt-slimming')
    expect(agyInstructions).not.toContain('starhive-tailnet-ops')
    expect(agyInstructions).not.toContain('starhive-task-delivery')
  })
})
