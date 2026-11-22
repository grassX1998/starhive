import type { ChatEngine } from '@starhive/protocol'

import type { EngineAdapter } from '../contracts.js'

import { createAgyAdapter } from './agy.js'
import { createClaudeAdapter } from './claude.js'
import { createCodexAdapter } from './codex.js'
import { createOpenCodeAdapter } from './opencode.js'

/** 生产默认引擎适配器工厂：按对话引擎创建对应的真实适配器。 */
export function createEngineAdapter(engine: ChatEngine): EngineAdapter {
  switch (engine) {
    case 'claude':
      return createClaudeAdapter()
    case 'codex':
      return createCodexAdapter()
    case 'opencode':
      return createOpenCodeAdapter()
    case 'agy':
      return createAgyAdapter()
  }
}

export { createAgyAdapter } from './agy.js'
export { createClaudeAdapter } from './claude.js'
export { createCodexAdapter } from './codex.js'
export { createOpenCodeAdapter } from './opencode.js'
