import { describe, expect, it } from 'vitest'

import { AGENT_PLUGINS, ENGINE_NAMES, type EffectiveAgentConfig } from '@starhive/protocol'

import { BROKER_AGENT_PLUGINS, getBrokerAgentPlugin } from './index.js'

function makeEffectiveConfig(overrides?: Partial<EffectiveAgentConfig>): EffectiveAgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-11-26T00:00:00.000Z',
    deviceId: 'dev-1',
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'https://example.invalid',
        keySecret: { secretId: 'model.key' },
      },
    ],
    instructions: {
      text: 'Unified AGENTS.md core',
    },
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'codex/main' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
    },
    skills: [],
    mcp: [],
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

  it('applies unified AGENTS.md and automatically injects builtin system skills across all 3 engines', () => {
    const config = makeEffectiveConfig()

    const codex = getBrokerAgentPlugin('codex').renderConfig!({
      config,
      blobs: new Map(),
      secrets: () => 'sk-test',
      configDir: '/tmp/codex',
    })
    const codexMd = codex.files.find(f => f.path === 'instructions.md')?.data.toString('utf8') ?? ''
    expect(codexMd).toContain('Unified AGENTS.md core')
    expect(codexMd).toContain('starhive-plan')
    expect(codexMd).not.toContain('starhive-cross-task')
    expect(codexMd).not.toContain('starhive-task-delivery')
    expect(codex.files.some(f => f.path === 'skills/starhive-plan/SKILL.md')).toBe(true)
    expect(codex.files.some(f => f.path === 'skills/starhive-cross-task/SKILL.md')).toBe(true)
    expect(codex.files.some(f => f.path === 'skills/starhive-task-delivery/SKILL.md')).toBe(true)

    const agyInstructions = getBrokerAgentPlugin('agy').renderRuntimeInstructions!(config, new Map())
    expect(agyInstructions).toContain('Unified AGENTS.md core')
    expect(agyInstructions).toContain('brain/<conversation-id>/')
    expect(agyInstructions).not.toContain('starhive-task-delivery')
  })

  it('gates starhive-task-delivery brief to PR-capable Task sessions', async () => {
    const { composeAgyInstructions } = await import('../chat/adapters/agy/helpers.js')
    const { renderTaskScopedSkillBriefs } = await import('./shared/instructionsAndSkills.js')

    const config = makeEffectiveConfig()
    const agyRuntimeMd = getBrokerAgentPlugin('agy').renderRuntimeInstructions!(
      config,
      new Map(),
      '/tmp/rev/agy',
    )
    expect(agyRuntimeMd).not.toContain('starhive-task-delivery')

    const taskBrief = renderTaskScopedSkillBriefs('agy')
    expect(taskBrief).toContain('starhive-task-delivery')
    expect(composeAgyInstructions(agyRuntimeMd, undefined, {}, taskBrief)).not.toContain(
      'starhive-task-delivery',
    )
    expect(
      composeAgyInstructions(
        agyRuntimeMd,
        undefined,
        { STARHIVE_TASK_MODE: '1', STARHIVE_TASK_DELIVERY_MODE: 'local-merge' },
        taskBrief,
      ),
    ).not.toContain('starhive-task-delivery')
    expect(
      composeAgyInstructions(
        agyRuntimeMd,
        undefined,
        { STARHIVE_TASK_MODE: '1', STARHIVE_TASK_BRANCH: 'feat/x', STARHIVE_TASK_BASE_BRANCH: 'main' },
        taskBrief,
      ),
    ).toContain('starhive-task-delivery')
  })
})
