import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { AGENT_PLUGINS, SYSTEM_SKILLS } from '@starhive/protocol'

import {
  DEFAULT_SKILLS_BUDGET,
  evaluateSystemSkillsBudget,
} from './check-skills-budget.mjs'
import { loadBrokerPromptBudgets } from './lib/system-skills.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function makeSkill(overrides = {}) {
  return {
    id: 'starhive-demo',
    name: 'starhive-demo',
    description: '示例内置 Skill 的简短触发描述，用于测试预算门禁。',
    body: '# starhive-demo\n\n## 1. 规则\n\n- 保持精简。',
    renderBrief: () => '',
    ...overrides,
  }
}

describe('check-skills-budget', () => {
  it('passes for all repository SYSTEM_SKILLS, AGENTS.md, task MCP schemas, and CORE_RULES_PROMPT', async () => {
    const agentsMdText = readFileSync(resolve(REPO_ROOT, 'AGENTS.md'), 'utf8')
    const brokerBudgets = await loadBrokerPromptBudgets(REPO_ROOT)
    const result = evaluateSystemSkillsBudget(SYSTEM_SKILLS, AGENT_PLUGINS, {
      agentsMdText,
      taskMcpExecuteTools: brokerBudgets.taskMcpExecuteTools,
      taskMcpPlanTools: brokerBudgets.taskMcpPlanTools,
      coreRulesPrompt: brokerBudgets.coreRulesPrompt,
    })
    expect(result.ok).toBe(true)
    expect(result.violations).toEqual([])
    expect(result.skills).toHaveLength(SYSTEM_SKILLS.length)
    expect(result.taskMcp?.executeCount).toBe(10)
    expect(result.taskMcp?.planCount).toBe(15)
    expect(result.taskMcp?.executeTokens).toBeLessThan(result.taskMcp?.planTokens)
    expect(result.coreRulesPrompt?.tokens).toBeGreaterThan(0)
  })

  it.each([
    {
      name: 'description exceeds token budget',
      skill: makeSkill({ id: 'starhive-plan', name: 'starhive-plan', description: '长描述'.repeat(80) }),
      expectedMetric: 'descriptionTokens',
      expectedFragments: ['starhive-plan', 'description 超预算', `上限 ${DEFAULT_SKILLS_BUDGET.maxDescriptionTokens} tokens`],
    },
    {
      name: 'body exceeds token budget',
      skill: makeSkill({ id: 'starhive-plan', name: 'starhive-plan', body: `# starhive-plan\n\n${'正文膨胀内容。'.repeat(400)}` }),
      expectedMetric: 'bodyTokens',
      expectedFragments: ['starhive-plan', 'body 超预算', `上限 ${DEFAULT_SKILLS_BUDGET.maxBodyTokens} tokens`],
    },
    {
      name: 'body exceeds line budget',
      skill: makeSkill({
        id: 'starhive-plan',
        name: 'starhive-plan',
        body: ['# starhive-plan', ...Array.from({ length: 130 }, (_, i) => `- line ${i}`)].join('\n'),
      }),
      expectedMetric: 'bodyLines',
      expectedFragments: ['starhive-plan', 'body 行数超预算', `上限 ${DEFAULT_SKILLS_BUDGET.maxBodyLines} 行`],
    },
    {
      name: 'non-allowlisted skill emits non-empty brief (zero-brief guard)',
      skill: makeSkill({
        id: 'starhive-ops-new',
        name: 'starhive-ops-new',
        renderBrief: () => '不应注入常驻提示词',
      }),
      expectedMetric: 'zeroBriefPolicy',
      expectedFragments: ['starhive-ops-new', '违背零常驻 Brief 约定', '上限 0 tokens'],
    },
    {
      name: 'allowlisted skill brief exceeds per-skill limit',
      skill: makeSkill({
        id: 'starhive-plan',
        name: 'starhive-plan',
        renderBrief: () => '常驻引导过度膨胀。'.repeat(40),
      }),
      expectedMetric: 'skillBriefTokens',
      expectedFragments: ['starhive-plan', 'brief 超预算', `上限 ${DEFAULT_SKILLS_BUDGET.maxSkillBriefTokens} tokens`],
    },
  ])('reports actionable violation when $name', ({ skill, expectedMetric, expectedFragments }) => {
    const result = evaluateSystemSkillsBudget([skill], [AGENT_PLUGINS[0]])
    expect(result.ok).toBe(false)
    const match = result.violations.find(v => v.metric === expectedMetric)
    expect(match).toBeDefined()
    for (const fragment of expectedFragments) {
      expect(match.message).toContain(fragment)
    }
  })

  it('flags per-plugin global/task brief totals and AGENTS.md bloat', () => {
    const plugin = AGENT_PLUGINS[0]
    const heavyPlan = makeSkill({
      id: 'starhive-plan',
      name: 'starhive-plan',
      renderBrief: () => '高密度常驻引导。'.repeat(45),
    })
    const heavyTask = makeSkill({
      id: 'starhive-task-delivery',
      name: 'starhive-task-delivery',
      sessionScope: 'task',
      renderBrief: () => '任务交付常驻引导。'.repeat(30),
    })

    const result = evaluateSystemSkillsBudget([heavyPlan, heavyTask], [plugin], {
      agentsMdText: '核心提示词膨胀内容。'.repeat(300),
    })

    expect(result.ok).toBe(false)
    const metrics = new Set(result.violations.map(v => v.metric))
    expect(metrics.has('globalBriefTokensPerPlugin')).toBe(true)
    expect(metrics.has('taskBriefTokensPerPlugin')).toBe(true)
    expect(metrics.has('agentsMdTokens')).toBe(true)
  })

  it('flags bloated starhive-tasks MCP schemas and CORE_RULES_PROMPT', () => {
    const bloatedTool = { name: 'bloated', description: '冗长工具描述。'.repeat(600), inputSchema: {} }
    const result = evaluateSystemSkillsBudget([makeSkill()], [AGENT_PLUGINS[0]], {
      taskMcpExecuteTools: [bloatedTool],
      taskMcpPlanTools: [bloatedTool, bloatedTool, bloatedTool],
      coreRulesPrompt: '过度膨胀的核心准则。'.repeat(400),
    })
    expect(result.ok).toBe(false)
    const metrics = new Set(result.violations.map(v => v.metric))
    expect(metrics.has('taskMcpExecuteSchemaTokens')).toBe(true)
    expect(metrics.has('taskMcpPlanSchemaTokens')).toBe(true)
    expect(metrics.has('coreRulesPromptTokens')).toBe(true)
  })
})
