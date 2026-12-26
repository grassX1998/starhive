import type { EngineName, ManagedEngine, SystemEngine } from '../engines.js'
import { AGY_AGENT_PLUGIN } from './agy.js'
import { CLAUDE_AGENT_PLUGIN } from './claude.js'
import { CODEX_AGENT_PLUGIN } from './codex.js'
import { DSH_AGENT_PLUGIN } from './dsh.js'
import { OMO_AGENT_PLUGIN } from './omo.js'
import { OPENCODE_AGENT_PLUGIN } from './opencode.js'
import type {
  AgentCompatItemView,
  AgentConfigItemKind,
  AgentPluginDescriptor,
  EngineCompatResult,
  ManagedAgentPluginDescriptor,
  SystemAgentPluginDescriptor,
} from './types.js'

/**
 * 仓内标准 Agent 插件注册表（唯一顺序与元数据事实源）。
 * 后续适配新 Agent 时，在 `agentPlugins/` 新增插件描述并注册到此数组即可。
 */
export const AGENT_PLUGINS: readonly AgentPluginDescriptor[] = [
  AGY_AGENT_PLUGIN,
  CLAUDE_AGENT_PLUGIN,
  CODEX_AGENT_PLUGIN,
  OPENCODE_AGENT_PLUGIN,
  DSH_AGENT_PLUGIN,
  OMO_AGENT_PLUGIN,
]

export const MANAGED_AGENT_PLUGINS: readonly ManagedAgentPluginDescriptor[] = [
  CLAUDE_AGENT_PLUGIN,
  CODEX_AGENT_PLUGIN,
  OPENCODE_AGENT_PLUGIN,
  DSH_AGENT_PLUGIN,
  OMO_AGENT_PLUGIN,
]

export const SYSTEM_AGENT_PLUGINS: readonly SystemAgentPluginDescriptor[] = [AGY_AGENT_PLUGIN]

export const AGENT_PLUGIN_BY_ID: Readonly<Record<EngineName, AgentPluginDescriptor>> = {
  agy: AGY_AGENT_PLUGIN,
  claude: CLAUDE_AGENT_PLUGIN,
  codex: CODEX_AGENT_PLUGIN,
  opencode: OPENCODE_AGENT_PLUGIN,
  dsh: DSH_AGENT_PLUGIN,
  omo: OMO_AGENT_PLUGIN,
}

export const MANAGED_AGENT_PLUGIN_BY_ID: Readonly<
  Record<ManagedEngine, ManagedAgentPluginDescriptor>
> = {
  claude: CLAUDE_AGENT_PLUGIN,
  codex: CODEX_AGENT_PLUGIN,
  opencode: OPENCODE_AGENT_PLUGIN,
  dsh: DSH_AGENT_PLUGIN,
  omo: OMO_AGENT_PLUGIN,
}

export const SYSTEM_AGENT_PLUGIN_BY_ID: Readonly<Record<SystemEngine, SystemAgentPluginDescriptor>> =
  {
    agy: AGY_AGENT_PLUGIN,
  }

export function getAgentPlugin(id: EngineName): AgentPluginDescriptor {
  return AGENT_PLUGIN_BY_ID[id]
}

export function getManagedAgentPlugin(id: ManagedEngine): ManagedAgentPluginDescriptor {
  return MANAGED_AGENT_PLUGIN_BY_ID[id]
}

export function getSystemAgentPlugin(id: SystemEngine): SystemAgentPluginDescriptor {
  return SYSTEM_AGENT_PLUGIN_BY_ID[id]
}

export function listAgentPlugins(): readonly AgentPluginDescriptor[] {
  return AGENT_PLUGINS
}

export function listManagedAgentPlugins(): readonly ManagedAgentPluginDescriptor[] {
  return MANAGED_AGENT_PLUGINS
}

export function listSystemAgentPlugins(): readonly SystemAgentPluginDescriptor[] {
  return SYSTEM_AGENT_PLUGINS
}

export function pluginCompat(
  kind: AgentConfigItemKind,
  item: AgentCompatItemView,
  engine: EngineName,
): EngineCompatResult {
  return AGENT_PLUGIN_BY_ID[engine].compat(kind, item)
}
