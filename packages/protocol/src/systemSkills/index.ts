import {
  AGENT_PLUGINS,
  getAgentPlugin,
  type AgentPluginDescriptor,
} from '../agentPlugins/index.js'
import type { EngineName } from '../engines.js'
import { STARHIVE_BOT_UI_SKILL, STARHIVE_BOT_UI_SKILL_ID } from './botUiSkill.js'
import {
  STARHIVE_AGENT_CRON_CONFIG_SKILL,
  STARHIVE_AGENT_CRON_CONFIG_SKILL_ID,
  STARHIVE_NODE_GOVERNANCE_SKILL,
  STARHIVE_NODE_GOVERNANCE_SKILL_ID,
  STARHIVE_SUDO_OPS_SKILL,
  STARHIVE_SUDO_OPS_SKILL_ID,
  STARHIVE_TAILNET_OPS_SKILL,
  STARHIVE_TAILNET_OPS_SKILL_ID,
} from './opsSkills.js'
import type { SystemSkillDefinition } from './types.js'
import {
  STARHIVE_CROSS_TASK_SKILL,
  STARHIVE_CROSS_TASK_SKILL_ID,
  STARHIVE_PLAN_SKILL,
  STARHIVE_PLAN_SKILL_ID,
  STARHIVE_PROMPT_SLIMMING_SKILL,
  STARHIVE_PROMPT_SLIMMING_SKILL_ID,
  STARHIVE_TASK_DELIVERY_SKILL,
  STARHIVE_TASK_DELIVERY_SKILL_ID,
} from './workflowSkills.js'

export type { SystemSkillDefinition } from './types.js'
export { STARHIVE_BOT_UI_SKILL, STARHIVE_BOT_UI_SKILL_ID } from './botUiSkill.js'
export {
  STARHIVE_CROSS_TASK_SKILL,
  STARHIVE_CROSS_TASK_SKILL_ID,
  STARHIVE_PLAN_SKILL,
  STARHIVE_PLAN_SKILL_ID,
  STARHIVE_PROMPT_SLIMMING_SKILL,
  STARHIVE_PROMPT_SLIMMING_SKILL_ID,
  STARHIVE_TASK_DELIVERY_SKILL,
  STARHIVE_TASK_DELIVERY_SKILL_ID,
} from './workflowSkills.js'
export {
  STARHIVE_AGENT_CRON_CONFIG_SKILL,
  STARHIVE_AGENT_CRON_CONFIG_SKILL_ID,
  STARHIVE_NODE_GOVERNANCE_SKILL,
  STARHIVE_NODE_GOVERNANCE_SKILL_ID,
  STARHIVE_SUDO_OPS_SKILL,
  STARHIVE_SUDO_OPS_SKILL_ID,
  STARHIVE_TAILNET_OPS_SKILL,
  STARHIVE_TAILNET_OPS_SKILL_ID,
} from './opsSkills.js'

export const SYSTEM_SKILLS: readonly SystemSkillDefinition[] = [
  STARHIVE_PLAN_SKILL,
  STARHIVE_CROSS_TASK_SKILL,
  STARHIVE_TASK_DELIVERY_SKILL,
  STARHIVE_PROMPT_SLIMMING_SKILL,
  STARHIVE_TAILNET_OPS_SKILL,
  STARHIVE_NODE_GOVERNANCE_SKILL,
  STARHIVE_AGENT_CRON_CONFIG_SKILL,
  STARHIVE_SUDO_OPS_SKILL,
  STARHIVE_BOT_UI_SKILL,
]

export function getSystemSkill(id: string): SystemSkillDefinition | undefined {
  return SYSTEM_SKILLS.find(skill => skill.id === id)
}

/** 为指定 Agent 插件（或引擎 id）渲染某内置 Skill 的指令引导正文（空串表示按需静默挂载）。 */
export function renderSystemSkillBrief(
  skill: SystemSkillDefinition,
  pluginOrEngine: AgentPluginDescriptor | EngineName,
): string {
  const plugin =
    typeof pluginOrEngine === 'string' ? getAgentPlugin(pluginOrEngine) : pluginOrEngine
  return skill.renderBrief(plugin)
}

/** 供 Broker 渲染指纹计算使用的确定性快照（包含各插件渲染出的指令引导文本）。 */
export function systemSkillsFingerprintData(
  skills: readonly SystemSkillDefinition[] = SYSTEM_SKILLS,
): Array<{
  id: string
  name: string
  description: string
  body: string
  briefs: Record<string, string>
}> {
  return skills.map(skill => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    body: skill.body,
    briefs: Object.fromEntries(
      AGENT_PLUGINS.map(plugin => [plugin.id, skill.renderBrief(plugin)]),
    ),
  }))
}
