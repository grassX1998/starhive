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
    expect(claudeMd).not.toContain('starhive-cross-task')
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
    expect(agyInstructions).not.toContain('starhive-cross-task')
    expect(agyInstructions).not.toContain('starhive-prompt-slimming')
    expect(agyInstructions).not.toContain('starhive-tailnet-ops')
    expect(agyInstructions).not.toContain('starhive-task-delivery')
  })

  it('avoids inlining agy subagent prompts and gates starhive-task-delivery brief to PR-capable Task sessions', async () => {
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

    const agyConfigDir = '/tmp/rev/agy'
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

    const codex = getBrokerAgentPlugin('codex').renderConfig!({
      config,
      blobs: new Map(),
      secrets: () => 'sk-test',
      configDir: '/tmp/codex',
    })
    const codexMd = codex.files.find(f => f.path === 'instructions.md')?.data.toString('utf8') ?? ''
    expect(codexMd).not.toContain('starhive-task-delivery')

    const taskBrief = renderTaskScopedSkillBriefs('agy', config)
    expect(taskBrief).toContain('starhive-task-delivery')
    // 非 Task 会话与 local-merge / none Task 均不注入 PR delivery brief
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
    // 远端 Worktree Task 会话按条件注入
    expect(
      composeAgyInstructions(
        agyRuntimeMd,
        undefined,
        { STARHIVE_TASK_MODE: '1', STARHIVE_TASK_BRANCH: 'feat/x', STARHIVE_TASK_BASE_BRANCH: 'main' },
        taskBrief,
      ),
    ).toContain('starhive-task-delivery')
    // 配置停用或未提供 taskDeliveryBrief 时均不被硬渲染绕过
    const disabledBrief = renderTaskScopedSkillBriefs('agy', {
      builtinSkills: { 'starhive-task-delivery': { enabled: false, engines: {} } },
    })
    expect(disabledBrief).toBe('')
    for (const brief of [disabledBrief, undefined]) {
      expect(
        composeAgyInstructions(
          agyRuntimeMd,
          undefined,
          { STARHIVE_TASK_MODE: '1', STARHIVE_TASK_BRANCH: 'feat/x', STARHIVE_TASK_BASE_BRANCH: 'main' },
          brief,
        ),
      ).not.toContain('starhive-task-delivery')
    }
  })

  it.each([
    { label: 'default/execute detached readonly worktree', intent: undefined },
    { label: 'execute detached readonly worktree', intent: 'execute' },
    { label: 'explore detached readonly worktree', intent: 'explore' },
    { label: 'plan detached readonly worktree', intent: 'plan' },
  ])(
    'injects detached readonly guard without mislabeling as non-git for $label',
    async ({ intent }) => {
      const { composeAgyInstructions } = await import('../chat/adapters/agy/helpers.js')
      const prompt = composeAgyInstructions(
        undefined,
        undefined,
        {
          STARHIVE_TASK_MODE: '1',
          ...(intent !== undefined ? { STARHIVE_TASK_INTENT: intent } : {}),
          STARHIVE_TASK_WORKSPACE_MODE: 'worktree',
          STARHIVE_TASK_VCS: 'git-remote',
          STARHIVE_TASK_DELIVERY_MODE: 'none',
          STARHIVE_TASK_DETACHED_READONLY: '1',
          STARHIVE_TASK_BASE_BRANCH: 'master',
          STARHIVE_TASK_BASE_COMMIT: 'abcdef1234567890',
        },
        'SHOULD NOT APPEAR',
      )
      expect(prompt).toContain('只读快照工作区')
      expect(prompt).toContain('master@abcdef12')
      expect(prompt).toContain('请勿修改代码')
      expect(prompt).not.toContain('非 Git 主目录 Task')
      expect(prompt).not.toContain('SHOULD NOT APPEAR')
    },
  )
})
