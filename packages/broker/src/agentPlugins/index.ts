import type { EngineName, ManagedEngine } from '@starhive/protocol'

import { agyBrokerPlugin } from './agy.js'
import { claudeBrokerPlugin } from './claude.js'
import { codexBrokerPlugin } from './codex.js'
import { opencodeBrokerPlugin } from './opencode.js'
import type { BrokerAgentPlugin } from './types.js'

/**
 * Broker 侧 Agent 插件唯一注册表。
 * 后续适配新 Agent 只需新增一个满足 BrokerAgentPlugin 的模块并在此注册。
 */
export const BROKER_AGENT_PLUGINS: readonly BrokerAgentPlugin[] = [
  claudeBrokerPlugin,
  codexBrokerPlugin,
  opencodeBrokerPlugin,
  agyBrokerPlugin,
]

export const BROKER_AGENT_PLUGIN_BY_ID: Readonly<Record<EngineName, BrokerAgentPlugin>> = {
  claude: claudeBrokerPlugin,
  codex: codexBrokerPlugin,
  opencode: opencodeBrokerPlugin,
  agy: agyBrokerPlugin,
}

export function getBrokerAgentPlugin<T extends EngineName>(engine: T): BrokerAgentPlugin<T> {
  return BROKER_AGENT_PLUGIN_BY_ID[engine] as BrokerAgentPlugin<T>
}

export function listManagedBrokerPlugins(): readonly BrokerAgentPlugin<ManagedEngine>[] {
  return [claudeBrokerPlugin, codexBrokerPlugin, opencodeBrokerPlugin]
}

export { agyBrokerPlugin, buildAcpMcpServers, type AcpMcpServerEntry } from './agy.js'
export { claudeBrokerPlugin } from './claude.js'
export { codexBrokerPlugin } from './codex.js'
export { opencodeBrokerPlugin } from './opencode.js'
export * from './shared/helpers.js'
export * from './shared/instructionsAndSkills.js'
export * from './types.js'
