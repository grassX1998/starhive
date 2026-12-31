#!/usr/bin/env node
/**
 * systemSkills 静态 Token 预算门禁（借鉴 Magpie skill-token-count，守护零常驻 Brief 按需注入架构）。
 *
 * 检查项：
 * 1. 单 Skill `description` Token、`body` Token 与 `body` 行数上限；
 * 2. 零常驻 Brief 策略：除高频工作流白名单外，其余内置 Skill 在全插件下 `renderBrief` 必须返回空串；
 * 3. 单 Skill Brief Token 上限，以及每插件普通会话 / Task 会话常驻 Brief 总 Token 上限；
 * 4. 仓库核心提示词 `AGENTS.md` Token 与行数上限。
 *
 * 用法：
 *   node scripts/check-skills-budget.mjs [--json]
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  countLines,
  estimateTokens,
  loadBrokerPromptBudgets,
  loadProtocolSystemSkills,
} from './lib/system-skills.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 允许注入非空常驻 Brief 的高频工作流白名单（其余 Skill 必须保持零常驻按需挂载）。 */
export const ALLOWED_BRIEF_SKILL_IDS = new Set([
  'starhive-plan',
  'starhive-task-delivery',
])

export const DEFAULT_SKILLS_BUDGET = Object.freeze({
  maxDescriptionTokens: 100,
  maxBodyTokens: 1500,
  maxBodyLines: 120,
  maxSkillBriefTokens: 160,
  maxGlobalBriefTokensPerPlugin: 240,
  maxTaskBriefTokensPerPlugin: 400,
  maxAgentsMdTokens: 1200,
  maxAgentsMdLines: 60,
  maxTaskMcpExecuteSchemaTokens: 1600,
  maxTaskMcpPlanSchemaTokens: 3200,
  maxCoreRulesPromptTokens: 1850,
})

/**
 * 评估 `systemSkills`、核心提示词与 `starhive-tasks` MCP 工具 Schema 是否满足静态 Token/行数预算。
 * @param {readonly any[]} skills
 * @param {readonly any[]} plugins
 * @param {{
 *   budgets?: Partial<typeof DEFAULT_SKILLS_BUDGET>,
 *   allowedBriefSkillIds?: ReadonlySet<string>,
 *   agentsMdText?: string | null,
 *   taskMcpExecuteTools?: readonly any[] | null,
 *   taskMcpPlanTools?: readonly any[] | null,
 *   coreRulesPrompt?: string | null,
 * }} [options]
 */
export function evaluateSystemSkillsBudget(skills, plugins, options = {}) {
  const budgets = { ...DEFAULT_SKILLS_BUDGET, ...(options.budgets ?? {}) }
  const allowedBriefIds = options.allowedBriefSkillIds ?? ALLOWED_BRIEF_SKILL_IDS
  const violations = []
  const skillMetrics = []

  for (const skill of skills) {
    const descriptionTokens = estimateTokens(skill.description ?? '')
    const bodyTokens = estimateTokens(skill.body ?? '')
    const bodyLines = countLines(skill.body ?? '')
    const briefTokensByPlugin = {}
    let maxBriefTokens = 0

    if (descriptionTokens > budgets.maxDescriptionTokens) {
      violations.push({
        skillId: skill.id,
        metric: 'descriptionTokens',
        actual: descriptionTokens,
        limit: budgets.maxDescriptionTokens,
        message: `[${skill.id}] description 超预算：当前 ${descriptionTokens} tokens，上限 ${budgets.maxDescriptionTokens} tokens`,
      })
    }

    if (bodyTokens > budgets.maxBodyTokens) {
      violations.push({
        skillId: skill.id,
        metric: 'bodyTokens',
        actual: bodyTokens,
        limit: budgets.maxBodyTokens,
        message: `[${skill.id}] body 超预算：当前 ${bodyTokens} tokens，上限 ${budgets.maxBodyTokens} tokens`,
      })
    }

    if (bodyLines > budgets.maxBodyLines) {
      violations.push({
        skillId: skill.id,
        metric: 'bodyLines',
        actual: bodyLines,
        limit: budgets.maxBodyLines,
        message: `[${skill.id}] body 行数超预算：当前 ${bodyLines} 行，上限 ${budgets.maxBodyLines} 行`,
      })
    }

    for (const plugin of plugins) {
      const brief = skill.renderBrief(plugin) ?? ''
      const briefTokens = estimateTokens(brief)
      briefTokensByPlugin[plugin.id] = briefTokens
      if (briefTokens > maxBriefTokens) maxBriefTokens = briefTokens

      if (!allowedBriefIds.has(skill.id) && brief.length > 0) {
        violations.push({
          skillId: skill.id,
          pluginId: plugin.id,
          metric: 'zeroBriefPolicy',
          actual: briefTokens,
          limit: 0,
          message: `[${skill.id}] (${plugin.id}) 违背零常驻 Brief 约定：当前 ${briefTokens} tokens，上限 0 tokens（按需 Skill 须返回空串，高频工作流请显式登记白名单）`,
        })
      } else if (briefTokens > budgets.maxSkillBriefTokens) {
        violations.push({
          skillId: skill.id,
          pluginId: plugin.id,
          metric: 'skillBriefTokens',
          actual: briefTokens,
          limit: budgets.maxSkillBriefTokens,
          message: `[${skill.id}] (${plugin.id}) brief 超预算：当前 ${briefTokens} tokens，上限 ${budgets.maxSkillBriefTokens} tokens`,
        })
      }
    }

    skillMetrics.push({
      id: skill.id,
      sessionScope: skill.sessionScope ?? 'global',
      descriptionTokens,
      bodyTokens,
      bodyLines,
      maxBriefTokens,
      briefTokensByPlugin,
    })
  }

  const pluginTotals = {}
  for (const plugin of plugins) {
    let globalBriefTokens = 0
    let taskBriefTokens = 0
    for (const metric of skillMetrics) {
      const tokens = metric.briefTokensByPlugin[plugin.id] ?? 0
      taskBriefTokens += tokens
      if (metric.sessionScope !== 'task') {
        globalBriefTokens += tokens
      }
    }
    pluginTotals[plugin.id] = { globalBriefTokens, taskBriefTokens }

    if (globalBriefTokens > budgets.maxGlobalBriefTokensPerPlugin) {
      violations.push({
        skillId: `plugin:${plugin.id}`,
        pluginId: plugin.id,
        metric: 'globalBriefTokensPerPlugin',
        actual: globalBriefTokens,
        limit: budgets.maxGlobalBriefTokensPerPlugin,
        message: `[plugin:${plugin.id}] 普通会话常驻 Brief 总量超预算：当前 ${globalBriefTokens} tokens，上限 ${budgets.maxGlobalBriefTokensPerPlugin} tokens`,
      })
    }

    if (taskBriefTokens > budgets.maxTaskBriefTokensPerPlugin) {
      violations.push({
        skillId: `plugin:${plugin.id}`,
        pluginId: plugin.id,
        metric: 'taskBriefTokensPerPlugin',
        actual: taskBriefTokens,
        limit: budgets.maxTaskBriefTokensPerPlugin,
        message: `[plugin:${plugin.id}] Task 会话 Brief 总量超预算：当前 ${taskBriefTokens} tokens，上限 ${budgets.maxTaskBriefTokensPerPlugin} tokens`,
      })
    }
  }

  let agentsMd = null
  if (typeof options.agentsMdText === 'string') {
    const tokens = estimateTokens(options.agentsMdText)
    const lines = countLines(options.agentsMdText)
    agentsMd = { tokens, lines }
    if (tokens > budgets.maxAgentsMdTokens) {
      violations.push({
        skillId: 'AGENTS.md',
        metric: 'agentsMdTokens',
        actual: tokens,
        limit: budgets.maxAgentsMdTokens,
        message: `[AGENTS.md] 核心提示词超预算：当前 ${tokens} tokens，上限 ${budgets.maxAgentsMdTokens} tokens`,
      })
    }
    if (lines > budgets.maxAgentsMdLines) {
      violations.push({
        skillId: 'AGENTS.md',
        metric: 'agentsMdLines',
        actual: lines,
        limit: budgets.maxAgentsMdLines,
        message: `[AGENTS.md] 核心提示词行数超预算：当前 ${lines} 行，上限 ${budgets.maxAgentsMdLines} 行`,
      })
    }
  }

  let taskMcp = null
  if (Array.isArray(options.taskMcpExecuteTools) || Array.isArray(options.taskMcpPlanTools)) {
    const executeTokens = Array.isArray(options.taskMcpExecuteTools)
      ? estimateTokens(JSON.stringify(options.taskMcpExecuteTools))
      : null
    const planTokens = Array.isArray(options.taskMcpPlanTools)
      ? estimateTokens(JSON.stringify(options.taskMcpPlanTools))
      : null
    taskMcp = {
      ...(executeTokens !== null
        ? { executeCount: options.taskMcpExecuteTools.length, executeTokens }
        : {}),
      ...(planTokens !== null ? { planCount: options.taskMcpPlanTools.length, planTokens } : {}),
    }
    if (executeTokens !== null && executeTokens > budgets.maxTaskMcpExecuteSchemaTokens) {
      violations.push({
        skillId: 'mcp:starhive-tasks:execute',
        metric: 'taskMcpExecuteSchemaTokens',
        actual: executeTokens,
        limit: budgets.maxTaskMcpExecuteSchemaTokens,
        message: `[mcp:starhive-tasks:execute] 编码 Task MCP 工具 Schema 超预算：当前 ${executeTokens} tokens，上限 ${budgets.maxTaskMcpExecuteSchemaTokens} tokens`,
      })
    }
    if (planTokens !== null && planTokens > budgets.maxTaskMcpPlanSchemaTokens) {
      violations.push({
        skillId: 'mcp:starhive-tasks:plan',
        metric: 'taskMcpPlanSchemaTokens',
        actual: planTokens,
        limit: budgets.maxTaskMcpPlanSchemaTokens,
        message: `[mcp:starhive-tasks:plan] Plan Task MCP 工具 Schema 超预算：当前 ${planTokens} tokens，上限 ${budgets.maxTaskMcpPlanSchemaTokens} tokens`,
      })
    }
  }

  let coreRulesPrompt = null
  if (typeof options.coreRulesPrompt === 'string') {
    const tokens = estimateTokens(options.coreRulesPrompt)
    const lines = countLines(options.coreRulesPrompt)
    coreRulesPrompt = { tokens, lines }
    if (tokens > budgets.maxCoreRulesPromptTokens) {
      violations.push({
        skillId: 'hostAgent:CORE_RULES_PROMPT',
        metric: 'coreRulesPromptTokens',
        actual: tokens,
        limit: budgets.maxCoreRulesPromptTokens,
        message: `[hostAgent:CORE_RULES_PROMPT] 控制面核心准则超预算：当前 ${tokens} tokens，上限 ${budgets.maxCoreRulesPromptTokens} tokens`,
      })
    }
  }

  return {
    ok: violations.length === 0,
    budgets,
    skills: skillMetrics,
    pluginTotals,
    agentsMd,
    taskMcp,
    coreRulesPrompt,
    violations,
  }
}

async function main() {
  const jsonOutput = process.argv.includes('--json')
  const [{ SYSTEM_SKILLS, AGENT_PLUGINS }, brokerBudgets] = await Promise.all([
    loadProtocolSystemSkills(REPO_ROOT),
    loadBrokerPromptBudgets(REPO_ROOT),
  ])
  const agentsMdPath = resolve(REPO_ROOT, 'AGENTS.md')
  const agentsMdText = existsSync(agentsMdPath) ? readFileSync(agentsMdPath, 'utf8') : null
  const result = evaluateSystemSkillsBudget(SYSTEM_SKILLS, AGENT_PLUGINS, {
    agentsMdText,
    taskMcpExecuteTools: brokerBudgets.taskMcpExecuteTools,
    taskMcpPlanTools: brokerBudgets.taskMcpPlanTools,
    coreRulesPrompt: brokerBudgets.coreRulesPrompt,
  })

  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.ok) {
    const maxBody = Math.max(...result.skills.map(s => s.bodyTokens))
    const maxGlobalBrief = Math.max(
      ...Object.values(result.pluginTotals).map(t => t.globalBriefTokens),
    )
    const maxTaskBrief = Math.max(
      ...Object.values(result.pluginTotals).map(t => t.taskBriefTokens),
    )
    const agentsSummary = result.agentsMd
      ? `, AGENTS.md=${result.agentsMd.tokens}/${result.budgets.maxAgentsMdTokens} tok`
      : ''
    const mcpSummary = result.taskMcp
      ? `, mcp(exec=${result.taskMcp.executeTokens}/${result.budgets.maxTaskMcpExecuteSchemaTokens}, plan=${result.taskMcp.planTokens}/${result.budgets.maxTaskMcpPlanSchemaTokens} tok)`
      : ''
    const coreRulesSummary = result.coreRulesPrompt
      ? `, CORE_RULES=${result.coreRulesPrompt.tokens}/${result.budgets.maxCoreRulesPromptTokens} tok`
      : ''
    console.log(
      `[check-skills-budget] ok (${result.skills.length} skills, max body=${maxBody}/${result.budgets.maxBodyTokens} tok, ` +
        `global brief=${maxGlobalBrief}/${result.budgets.maxGlobalBriefTokensPerPlugin} tok, ` +
        `task brief=${maxTaskBrief}/${result.budgets.maxTaskBriefTokensPerPlugin} tok${agentsSummary}${mcpSummary}${coreRulesSummary})`,
    )
  } else {
    console.error(`[check-skills-budget] FAIL (${result.violations.length} violation(s)):`)
    for (const v of result.violations) {
      console.error(`  - ${v.message}`)
    }
  }

  if (!result.ok) process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error('[check-skills-budget] unexpected error:', err)
    process.exit(1)
  })
}
