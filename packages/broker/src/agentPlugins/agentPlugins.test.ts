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
    expect(claudeMd).not.toContain('starhive-task-delivery')
    expect(claude.files.some(f => f.path === 'skills/starhive-plan/SKILL.md')).toBe(false)
    expect(claude.files.some(f => f.path === 'skills/starhive-cross-task/SKILL.md')).toBe(true)
    expect(claude.files.some(f => f.path === 'skills/starhive-task-delivery/SKILL.md')).toBe(false)

    const agyInstructions = getBrokerAgentPlugin('agy').renderRuntimeInstructions!(config, new Map())
    expect(agyInstructions).toContain('Unified AGENTS.md core')
    expect(agyInstructions).toContain('Agy plugin extra')
    expect(agyInstructions).toContain('brain/<conversation-id>/')
    expect(agyInstructions).toContain('starhive-cross-task')
    expect(agyInstructions).not.toContain('starhive-task-delivery')
  })

  it('eliminates duplicate AGENTS.md for Codex/Agy, avoids inlining subagent prompts, and gates delivery brief to Task sessions', async () => {
    const { composeAgyInstructions } = await import('../chat/adapters/agy/helpers.js')
    const { renderTaskScopedSkillBriefs } = await import('./shared/instructionsAndSkills.js')

    const config = makeEffectiveConfig({
      agents: [
        {
          id: 'agent-1',
          name: 'reviewer',
          description: 'Code review specialist',
          tools: ['read_file', 'grep_search'],
          prompt: 'SECRET_SUBAGENT_SYSTEM_PROMPT_SHOULD_NOT_INLINE',
          engines: {
            claude: { enabled: true },
            codex: { enabled: true },
            opencode: { enabled: true },
            agy: { enabled: true },
          },
        },
      ],
    })

    // Codex：仅写 instructions.md，不写冗余 AGENTS.md，且常驻指令不含 starhive-task-delivery
    const codex = getBrokerAgentPlugin('codex').renderConfig!({
      config,
      blobs: new Map(),
      secrets: () => 'sk-test',
      configDir: '/tmp/codex',
    })
    expect(codex.files.some(f => f.path === 'instructions.md')).toBe(true)
    expect(codex.files.some(f => f.path === 'AGENTS.md')).toBe(false)
    const codexMd = codex.files.find(f => f.path === 'instructions.md')?.data.toString('utf8') ?? ''
    expect(codexMd).not.toContain('starhive-task-delivery')

    // Agy：additionalDirectories 根目录不写 AGENTS.md，仅写 .agents/skills 与 agents/<name>.md
    const agyConfigDir = '/tmp/rev/agy'
    const agyRendered = getBrokerAgentPlugin('agy').renderConfig!({
      config,
      blobs: new Map(),
      secrets: () => 'sk-test',
      configDir: agyConfigDir,
    })
    expect(agyRendered.files.some(f => f.path === 'AGENTS.md')).toBe(false)
    expect(agyRendered.files.some(f => f.path === 'agents/reviewer.md')).toBe(true)

    // Agy 运行时指令：带 configDir 路径指引、name/description/tools，不内联 subagent prompt 正文
    const agyRuntimeMd = getBrokerAgentPlugin('agy').renderRuntimeInstructions!(
      config,
      new Map(),
      agyConfigDir,
    )
    expect(agyRuntimeMd).toContain('**reviewer**')
    expect(agyRuntimeMd).toContain('Code review specialist')
    expect(agyRuntimeMd).toContain('read_file, grep_search')
    expect(agyRuntimeMd).toContain(`${agyConfigDir}/agents/reviewer.md`)
    expect(agyRuntimeMd).not.toContain('SECRET_SUBAGENT_SYSTEM_PROMPT_SHOULD_NOT_INLINE')
    expect(agyRuntimeMd).not.toContain('starhive-task-delivery')

    // 非 Task 会话不注入 delivery brief；STARHIVE_TASK_MODE=1 会话按条件注入
    const taskBrief = renderTaskScopedSkillBriefs('agy', config)
    expect(taskBrief).toContain('starhive-task-delivery')
    expect(composeAgyInstructions(agyRuntimeMd, undefined, {}, taskBrief)).not.toContain(
      'starhive-task-delivery',
    )
    expect(
      composeAgyInstructions(
        agyRuntimeMd,
        undefined,
        { STARHIVE_TASK_MODE: '1', STARHIVE_TASK_BRANCH: 'feat/x', STARHIVE_TASK_BASE_BRANCH: 'main' },
        taskBrief,
      ),
    ).toContain('starhive-task-delivery')
    // 配置停用 starhive-task-delivery 时返回空串且不注入
    const disabledBrief = renderTaskScopedSkillBriefs('agy', {
      builtinSkills: { 'starhive-task-delivery': { enabled: false, engines: {} } },
    })
    expect(disabledBrief).toBe('')
    expect(
      composeAgyInstructions(
        agyRuntimeMd,
        undefined,
        { STARHIVE_TASK_MODE: '1', STARHIVE_TASK_BRANCH: 'feat/x', STARHIVE_TASK_BASE_BRANCH: 'main' },
        disabledBrief,
      ),
    ).not.toContain('starhive-task-delivery')
  })
})
