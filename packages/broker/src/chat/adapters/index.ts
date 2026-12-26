import type { ChatEngine } from '@starhive/protocol'

import { getBrokerAgentPlugin } from '../../agentPlugins/index.js'
import type { EngineAdapter } from '../contracts.js'

/** 生产默认引擎适配器工厂：委托给 Broker Agent 插件注册表。 */
export function createEngineAdapter(engine: ChatEngine): EngineAdapter {
  return getBrokerAgentPlugin(engine).createChatAdapter()
}

export { createAgyAdapter } from './agy.js'
export { createClaudeAdapter } from './claude.js'
export { createCodexAdapter } from './codex.js'
export { createDshAdapter } from './dsh.js'
export { createOmoAdapter } from './omo.js'
export { createOpenCodeAdapter } from './opencode.js'
