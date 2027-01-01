import type { EngineName } from '../engines.js'
import { AGY_AGENT_PLUGIN } from './agy.js'
import { CODEX_AGENT_PLUGIN } from './codex.js'
import { DSH_AGENT_PLUGIN } from './dsh.js'
import type {
  AgentCompatItemView,
  AgentConfigItemKind,
  AgentPluginDescriptor,
  EngineCompatResult,
} from './types.js'

/**
 * 仓内标准 Agent 插件注册表（唯一顺序与元数据事实源）。
 * 三引擎完全对称：agy / codex / dsh。
 */
export const AGENT_PLUGINS: readonly AgentPluginDescriptor[] = [
  AGY_AGENT_PLUGIN,
  CODEX_AGENT_PLUGIN,
  DSH_AGENT_PLUGIN,
]

export const AGENT_PLUGIN_BY_ID: Readonly<Record<EngineName, AgentPluginDescriptor>> = {
  agy: AGY_AGENT_PLUGIN,
  codex: CODEX_AGENT_PLUGIN,
  dsh: DSH_AGENT_PLUGIN,
}

export function getAgentPlugin(id: EngineName): AgentPluginDescriptor {
  return AGENT_PLUGIN_BY_ID[id]
}

export function listAgentPlugins(): readonly AgentPluginDescriptor[] {
  return AGENT_PLUGINS
}

export function pluginCompat(
  kind: AgentConfigItemKind,
  item: AgentCompatItemView,
  engine: EngineName,
): EngineCompatResult {
  return AGENT_PLUGIN_BY_ID[engine].compat(kind, item)
}
