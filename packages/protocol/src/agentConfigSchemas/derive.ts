import {
  AGENT_CONFIG_ITEM_KINDS,
  ENGINE_COMPAT_LEVELS,
  ENGINE_COMPAT_REASONS,
  getAgentPlugin,
  pluginCompat,
  type AgentConfigItemKind,
  type EngineCompatLevel,
  type EngineCompatReason,
  type EngineCompatResult,
  type EngineNpmDistTag,
} from '../agentPlugins/index.js'
import type { ChatEngine } from '../chat.js'
import type { EngineName } from '../engines.js'
import type { AgentConfig, McpServer, Skill } from './model.js'

// ---------------------------------------------------------------------------
// 兼容规则（委托给各 Agent 插件描述；web 提示与 broker 转换共用同一套纯函数）
// ---------------------------------------------------------------------------

export {
  AGENT_CONFIG_ITEM_KINDS,
  ENGINE_COMPAT_LEVELS,
  ENGINE_COMPAT_REASONS,
  type AgentConfigItemKind,
  type EngineCompatLevel,
  type EngineCompatReason,
  type EngineCompatResult,
}

export function engineCompat(
  kind: AgentConfigItemKind,
  item: Skill | McpServer,
  engine: ChatEngine,
): EngineCompatResult {
  return pluginCompat(kind, item, engine)
}

/** 判断某引擎是否在全局自动热更新开启时默认纳入（由插件声明 `lifecycle.autoUpdateDefault` 派生）。 */
export function isDefaultAutoUpdateEngine(engine: EngineName): boolean {
  return getAgentPlugin(engine).lifecycle.autoUpdateDefault === true
}

/** 解析某引擎的 npm distTag 通道（优先 `engineUpdate.dshChannel` → 插件默认 distTag → undefined）。 */
export function resolveEngineAutoUpdateDistTag(
  config: Pick<AgentConfig, 'engineUpdate'>,
  engine: EngineName,
): EngineNpmDistTag | undefined {
  const spec = getAgentPlugin(engine).lifecycle.npmPackage
  if (spec === undefined) return undefined
  if (engine === 'dsh') {
    const configured = config.engineUpdate?.dshChannel
    if (configured !== undefined && spec.distTags.includes(configured)) {
      return configured
    }
  }
  return spec.defaultDistTag
}

/** 某 Agent 插件是否启用了版本自动热更新（遵循极简 `engineUpdate.autoUpdate`，缺省视为开启）。 */
export function isEngineAutoUpdateEnabled(
  config: Pick<AgentConfig, 'engineUpdate'>,
  engine: EngineName,
): boolean {
  if (config.engineUpdate === undefined) return false
  if (!config.engineUpdate.autoUpdate) return false
  return isDefaultAutoUpdateEngine(engine)
}
