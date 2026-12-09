import type { AgentPluginDescriptor } from '../agentPlugins/index.js'

/**
 * Starhive 内置系统 Skill（单一事实源，按各 Agent 插件声明的能力自动投递）。
 * 正文由 Starhive 版本托管（只读），用户可按全局 / 设备 / 插件启停（agentConfig.v4 `builtinSkills`）。
 *
 * 瘦身约定（遵循 `starhive-prompt-slimming`）：
 * - 高频通用工作流 Skill 可通过 `renderBrief` 注入精简常驻引导；
 * - 低频/领域运维类 Skill 应返回空字符串 `''`（按需静默挂载，仅通过 `SKILL.md` frontmatter 按需触发），
 *   避免向每轮常驻系统提示词增加无关上下文。
 */
export interface SystemSkillDefinition {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly body: string
  /** 可选作用域：`'task'` 表示仅在 `STARHIVE_TASK_MODE=1` 会话按条件注入引导，不常驻普通会话。 */
  readonly sessionScope?: 'task'
  /**
   * 按目标 Agent 插件声明的能力与适配提示，动态合成该插件的精简指令引导。
   * 返回空字符串表示按需静默挂载，不注入常驻系统指令。
   */
  renderBrief(plugin: AgentPluginDescriptor): string
}
