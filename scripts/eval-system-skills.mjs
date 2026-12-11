#!/usr/bin/env node
/**
 * systemSkills 轻量级结构与行为回归 Eval 脚本（借鉴 Magpie skill-evals，零外网/零重型 LLM 依赖）。
 *
 * 检查维度：
 * 1. 全量结构契约：ID/名称规范、无重复、YAML frontmatter 可解析、Markdown 结构与代码块闭合、无敏感凭据泄漏；
 * 2. 关键工作流行为契约（Scenario Evals）：
 *    - `starhive-task-delivery`：task 作用域门禁、2 题收尾确认、禁推 `local-merge`/`none`、禁 `sleep` 轮询、高风险 `pause`、插件问题卡工具名适配；
 *    - `starhive-cross-task`：跨项目 MCP 工具集、事件驱动释放会话、受控自唤醒双模式、`STARHIVE_SUBTASK_PARENT` 防递归与只读红线；
 *    - `starhive-plan`：原生目录 + `$STARHIVE_PLAN_DIR`、标准 checklist 标记、禁污染仓库根目录、插件 `nativePlanHint` 适配；
 *    - 运维与审计 Skill（`prompt-slimming` / `tailnet-ops` / `node-governance` / `agent-cron-config` / `sudo-ops`）：零常驻 Brief、高危原生问题卡确认门禁与凭据防泄漏红线。
 *
 * 用法：
 *   node scripts/eval-system-skills.mjs [--json]
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

import { loadProtocolSystemSkills } from './lib/system-skills.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const KEBAB_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SECRET_LEAK_PATTERNS = [
  { name: 'GitHub PAT', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'OpenAI/Anthropic key', re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'PEM private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
]

function yamlQuotedString(value) {
  return JSON.stringify(value)
}

function renderSkillMarkdown(skill) {
  return `---\nname: ${yamlQuotedString(skill.name)}\ndescription: ${yamlQuotedString(skill.description)}\n---\n\n${skill.body}\n`
}

function hasBalancedCodeFences(markdown) {
  const fences = markdown.match(/^[ \t]*```/gm) ?? []
  return fences.length % 2 === 0
}

function assertAllPresent(text, requiredTokens) {
  return requiredTokens.filter(token => !text.includes(token))
}

/** 关键工作流与运维 Skill 的声明式行为回归用例表。 */
export const BEHAVIOR_EVAL_SPECS = [
  {
    id: 'task-delivery:scope-and-gating',
    skillId: 'starhive-task-delivery',
    description: 'task 作用域隔离与触发/禁弹窗门禁完整',
    evaluate(skill) {
      const issues = []
      if (skill.sessionScope !== 'task') {
        issues.push(`sessionScope 必须为 "task"（当前：${String(skill.sessionScope)}）`)
      }
      const missing = assertAllPresent(skill.body, [
        'STARHIVE_TASK_MODE=1',
        'STARHIVE_TASK_DELIVERY_PROMPT=1',
        'STARHIVE_TASK_DELIVERY_MODE=local-merge',
        'STARHIVE_TASK_DELIVERY_MODE=none',
        'starhive-task status',
      ])
      if (missing.length > 0) issues.push(`正文缺少门禁关键项：${missing.join(', ')}`)
      return issues
    },
  },
  {
    id: 'task-delivery:two-question-and-autopilot-contract',
    skillId: 'starhive-task-delivery',
    description: '2 题收尾确认、安全交付、禁轮询与自动托管/高风险停顿契约完整',
    evaluate(skill) {
      const issues = []
      const missingBody = assertAllPresent(skill.body, [
        '2 个问题',
        'starhive-task push',
        'starhive-task pr create',
        '--body-file',
        'sleep',
        '[Starhive 自动托管',
        'starhive-task ci-logs',
        'starhive-task pause',
      ])
      if (missingBody.length > 0) {
        issues.push(`正文缺少交付/托管关键契约：${missingBody.join(', ')}`)
      }
      return issues
    },
  },
  {
    id: 'task-delivery:plugin-question-tool-adaptation',
    skillId: 'starhive-task-delivery',
    description: '各插件 Brief 正确适配原生问题卡工具名并保留核心禁令',
    evaluate(skill, plugins) {
      const issues = []
      for (const plugin of plugins) {
        const brief = skill.renderBrief(plugin)
        const expectedTool = plugin.builtinSkillAdapter?.questionToolName
        if (expectedTool) {
          if (!brief.includes(`\`${expectedTool}\``)) {
            issues.push(`插件 ${plugin.id} 的 Brief 应包含 \`${expectedTool}\``)
          }
        } else if (!brief.includes('原生问题卡')) {
          issues.push(`插件 ${plugin.id} 的 Brief 应降级包含「原生问题卡」`)
        }
        const missing = assertAllPresent(brief, [
          'STARHIVE_TASK_DELIVERY_PROMPT=1',
          'starhive-task push',
          'starhive-task pause',
          'local-merge',
        ])
        if (missing.length > 0) {
          issues.push(`插件 ${plugin.id} 的 Brief 缺少关键项：${missing.join(', ')}`)
        }
      }
      return issues
    },
  },
  {
    id: 'cross-task:mcp-lifecycle-and-wakeup',
    skillId: 'starhive-cross-task',
    description: '跨项目 MCP 工具闭环、事件驱动释放会话与受控自唤醒契约完整',
    evaluate(skill) {
      const missing = assertAllPresent(skill.body, [
        'starhive-tasks',
        'list_projects',
        'create_subtask',
        'get_subtask_detail',
        'send_to_subtask',
        'archive_subtask',
        'stop_subtask',
        'schedule_self_wakeup',
        'node_version',
        'timer',
        'sleep',
      ])
      return missing.length > 0 ? [`正文缺少跨项目编排关键项：${missing.join(', ')}`] : []
    },
  },
  {
    id: 'cross-task:subtask-guardrails',
    skillId: 'starhive-cross-task',
    description: 'Subtask 防递归与禁止反问终端用户红线在正文与 Brief 双重覆盖',
    evaluate(skill, plugins) {
      const issues = []
      const missingBody = assertAllPresent(skill.body, [
        '$STARHIVE_SUBTASK_PARENT',
        '禁止递归',
        '禁止反问终端用户',
      ])
      if (missingBody.length > 0) {
        issues.push(`正文缺少 Subtask 红线：${missingBody.join(', ')}`)
      }
      for (const plugin of plugins) {
        const brief = skill.renderBrief(plugin)
        const missingBrief = assertAllPresent(brief, [
          'starhive-tasks',
          'schedule_self_wakeup',
          '$STARHIVE_SUBTASK_PARENT',
        ])
        if (missingBrief.length > 0) {
          issues.push(`插件 ${plugin.id} 的 Brief 缺少关键红线：${missingBrief.join(', ')}`)
        }
      }
      return issues
    },
  },
  {
    id: 'plan:storage-format-and-plugin-adaptation',
    skillId: 'starhive-plan',
    description: '计划落盘路径、checklist 语法与插件 nativePlanHint 适配完整',
    evaluate(skill, plugins) {
      const issues = []
      const missingBody = assertAllPresent(skill.body, [
        '$STARHIVE_PLAN_DIR',
        '$STARHIVE_PLAN_FILE',
        '$STARHIVE_TASKS_FILE',
        '- [ ]',
        '- [/]',
        '- [x]',
      ])
      if (missingBody.length > 0) {
        issues.push(`正文缺少计划存储/格式项：${missingBody.join(', ')}`)
      }
      for (const plugin of plugins) {
        const brief = skill.renderBrief(plugin)
        const nativeHint = plugin.builtinSkillAdapter?.nativePlanHint
        if (nativeHint !== undefined) {
          if (!brief.includes(nativeHint)) {
            issues.push(`插件 ${plugin.id} 的 Brief 应包含其 nativePlanHint`)
          }
        } else if (!brief.includes('$STARHIVE_PLAN_DIR')) {
          issues.push(`插件 ${plugin.id} 的 Brief 应包含 $STARHIVE_PLAN_DIR`)
        }
      }
      return issues
    },
  },
  {
    id: 'prompt-slimming:proposal-first-and-zero-tolerance',
    skillId: 'starhive-prompt-slimming',
    description: '提示词瘦身 Skill 保持零常驻 Brief 且包含只读提案与安全零容忍门禁',
    evaluate(skill, plugins) {
      const issues = []
      for (const plugin of plugins) {
        if (skill.renderBrief(plugin) !== '') {
          issues.push(`插件 ${plugin.id} 下必须保持零常驻 Brief`)
        }
      }
      const missing = assertAllPresent(skill.body, ['只读审计', '安全零容忍', '消融验证门禁'])
      if (missing.length > 0) issues.push(`正文缺少关键条款：${missing.join(', ')}`)
      return issues
    },
  },
  {
    id: 'ops-skills:on-demand-and-confirmation-guard',
    skillId: '*',
    description: '全部低频运维 Skill 保持零常驻 Brief、高危操作原生问题卡确认与凭据保护',
    evaluate(_skill, plugins, allSkills) {
      const opsIds = [
        'starhive-tailnet-ops',
        'starhive-node-governance',
        'starhive-agent-cron-config',
        'starhive-sudo-ops',
      ]
      const issues = []
      for (const id of opsIds) {
        const target = allSkills.find(item => item.id === id)
        if (!target) {
          issues.push(`缺少内置运维 Skill：${id}`)
          continue
        }
        for (const plugin of plugins) {
          if (target.renderBrief(plugin) !== '') {
            issues.push(`[${id}] (${plugin.id}) 运维 Skill 必须保持零常驻 Brief`)
          }
        }
        if (!target.body.includes('原生问题卡')) {
          issues.push(`[${id}] 缺少高危写变更前通过「原生问题卡」确认的安全门禁`)
        }
      }
      return issues
    },
  },
]

/**
 * 运行全量结构契约与行为回归 Eval。
 * @param {readonly any[]} skills
 * @param {readonly any[]} plugins
 */
export function runSystemSkillsEval(skills, plugins) {
  const cases = []
  const seenIds = new Set()

  // 1. 通用结构契约检查
  for (const skill of skills) {
    const issues = []
    if (!skill.id || !KEBAB_ID_RE.test(skill.id)) {
      issues.push(`id "${skill.id}" 不符合 kebab-case 规范`)
    }
    if (seenIds.has(skill.id)) {
      issues.push(`存在重复的 skill id "${skill.id}"`)
    }
    seenIds.add(skill.id)

    if (skill.name !== skill.id) {
      issues.push(`name ("${skill.name}") 必须与 id ("${skill.id}") 一致`)
    }
    if (!skill.description || skill.description.trim().length < 12) {
      issues.push('description 过短或为空')
    }
    if (!skill.body || !skill.body.trimStart().startsWith(`# ${skill.id}`)) {
      issues.push(`body 必须以一级标题 "# ${skill.id}" 开头`)
    }
    if (!/\n##\s+\S+/.test(skill.body ?? '')) {
      issues.push('body 缺少二级标题分节（## ...）')
    }
    if (!hasBalancedCodeFences(skill.body ?? '')) {
      issues.push('body 存在未闭合的 Markdown 代码块（```）')
    }

    // YAML frontmatter 解析校验
    const renderedMd = renderSkillMarkdown(skill)
    const frontmatterMatch = renderedMd.match(/^---\n([\s\S]*?)\n---\n/)
    if (!frontmatterMatch) {
      issues.push('渲染后的 SKILL.md 缺少合法 YAML frontmatter')
    } else {
      try {
        const parsed = yaml.load(frontmatterMatch[1])
        if (!parsed || parsed.name !== skill.name || parsed.description !== skill.description) {
          issues.push('YAML frontmatter 解析结果与 skill 元数据不一致')
        }
      } catch (err) {
        issues.push(`YAML frontmatter 解析失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // Brief 渲染与凭据防泄漏检查
    const combinedTexts = [skill.description ?? '', skill.body ?? '']
    for (const plugin of plugins) {
      try {
        const brief = skill.renderBrief(plugin)
        if (typeof brief !== 'string') {
          issues.push(`renderBrief(${plugin.id}) 必须返回 string`)
        } else {
          combinedTexts.push(brief)
        }
      } catch (err) {
        issues.push(
          `renderBrief(${plugin.id}) 抛出异常：${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    const joined = combinedTexts.join('\n')
    for (const pattern of SECRET_LEAK_PATTERNS) {
      if (pattern.re.test(joined)) {
        issues.push(`疑似包含敏感凭据（${pattern.name}）`)
      }
    }

    cases.push({
      id: `structure:${skill.id}`,
      skillId: skill.id,
      description: `结构与元数据契约（${skill.id}）`,
      ok: issues.length === 0,
      issues,
    })
  }

  // 2. 关键工作流与运维行为契约检查
  for (const spec of BEHAVIOR_EVAL_SPECS) {
    if (spec.skillId === '*') {
      const issues = spec.evaluate(null, plugins, skills)
      cases.push({
        id: spec.id,
        skillId: spec.skillId,
        description: spec.description,
        ok: issues.length === 0,
        issues,
      })
      continue
    }

    const target = skills.find(item => item.id === spec.skillId)
    if (!target) {
      cases.push({
        id: spec.id,
        skillId: spec.skillId,
        description: spec.description,
        ok: false,
        issues: [`未找到目标 Skill：${spec.skillId}`],
      })
      continue
    }

    const issues = spec.evaluate(target, plugins, skills)
    cases.push({
      id: spec.id,
      skillId: spec.skillId,
      description: spec.description,
      ok: issues.length === 0,
      issues,
    })
  }

  const failed = cases.filter(c => !c.ok)
  return {
    ok: failed.length === 0,
    totalCases: cases.length,
    passedCases: cases.length - failed.length,
    failedCases: failed.length,
    cases,
  }
}

async function main() {
  const jsonOutput = process.argv.includes('--json')
  const { SYSTEM_SKILLS, AGENT_PLUGINS } = await loadProtocolSystemSkills(REPO_ROOT)
  const result = runSystemSkillsEval(SYSTEM_SKILLS, AGENT_PLUGINS)

  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.ok) {
    console.log(
      `[eval-system-skills] ok (${result.passedCases}/${result.totalCases} cases passed across ${SYSTEM_SKILLS.length} skills)`,
    )
  } else {
    console.error(
      `[eval-system-skills] FAIL (${result.failedCases}/${result.totalCases} case(s) failed):`,
    )
    for (const c of result.cases.filter(item => !item.ok)) {
      console.error(`  - [${c.id}] (${c.skillId}) ${c.description}`)
      for (const issue of c.issues) {
        console.error(`      * ${issue}`)
      }
    }
  }

  if (!result.ok) process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error('[eval-system-skills] unexpected error:', err)
    process.exit(1)
  })
}
