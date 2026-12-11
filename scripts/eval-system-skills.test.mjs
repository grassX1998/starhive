import { describe, expect, it } from 'vitest'

import { AGENT_PLUGINS, SYSTEM_SKILLS } from '@starhive/protocol'

import { runSystemSkillsEval } from './eval-system-skills.mjs'

function cloneSkillsWithPatch(targetId, patch) {
  return SYSTEM_SKILLS.map(skill => {
    if (skill.id !== targetId) return skill
    return {
      ...skill,
      ...(typeof patch === 'function' ? patch(skill) : patch),
    }
  })
}

describe('eval-system-skills', () => {
  it('passes all structural and behavioral evals for repository SYSTEM_SKILLS', () => {
    const result = runSystemSkillsEval(SYSTEM_SKILLS, AGENT_PLUGINS)
    expect(result.ok).toBe(true)
    expect(result.failedCases).toBe(0)
    expect(result.totalCases).toBeGreaterThanOrEqual(SYSTEM_SKILLS.length + 8)
  })

  it.each([
    {
      name: 'starhive-task-delivery loses task sessionScope',
      skills: cloneSkillsWithPatch('starhive-task-delivery', { sessionScope: undefined }),
      expectedCaseId: 'task-delivery:scope-and-gating',
      expectedIssue: 'sessionScope 必须为 "task"',
    },
    {
      name: 'starhive-task-delivery drops starhive-task pause guardrail',
      skills: cloneSkillsWithPatch('starhive-task-delivery', s => ({
        body: s.body.replaceAll('starhive-task pause', 'manual-stop'),
      })),
      expectedCaseId: 'task-delivery:two-question-and-autopilot-contract',
      expectedIssue: 'starhive-task pause',
    },
    {
      name: 'starhive-task-delivery brief stops adapting plugin questionToolName',
      skills: cloneSkillsWithPatch('starhive-task-delivery', {
        renderBrief: () => 'STARHIVE_TASK_DELIVERY_PROMPT=1 starhive-task push starhive-task pause local-merge',
      }),
      expectedCaseId: 'task-delivery:plugin-question-tool-adaptation',
      expectedIssue: '`ask_question`',
    },
    {
      name: 'starhive-cross-task drops $STARHIVE_SUBTASK_PARENT anti-recursion rule',
      skills: cloneSkillsWithPatch('starhive-cross-task', s => ({
        body: s.body.replaceAll('$STARHIVE_SUBTASK_PARENT', '$REMOVED_ENV'),
      })),
      expectedCaseId: 'cross-task:subtask-guardrails',
      expectedIssue: '$STARHIVE_SUBTASK_PARENT',
    },
    {
      name: 'ops skill drops native question confirmation guard',
      skills: cloneSkillsWithPatch('starhive-sudo-ops', s => ({
        body: s.body.replaceAll('原生问题卡', '直接执行'),
      })),
      expectedCaseId: 'ops-skills:on-demand-and-confirmation-guard',
      expectedIssue: '原生问题卡',
    },
    {
      name: 'skill body contains unbalanced markdown code fence',
      skills: cloneSkillsWithPatch('starhive-plan', s => ({
        body: `${s.body}\n\`\`\`bash\necho broken\n`,
      })),
      expectedCaseId: 'structure:starhive-plan',
      expectedIssue: '未闭合的 Markdown 代码块',
    },
  ])('catches regression when $name', ({ skills, expectedCaseId, expectedIssue }) => {
    const result = runSystemSkillsEval(skills, AGENT_PLUGINS)
    expect(result.ok).toBe(false)
    const failedCase = result.cases.find(c => c.id === expectedCaseId)
    expect(failedCase).toBeDefined()
    expect(failedCase.ok).toBe(false)
    expect(failedCase.issues.join('\n')).toContain(expectedIssue)
  })
})
