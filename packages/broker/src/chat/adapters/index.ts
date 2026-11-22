import type { ChatEngine } from '@starhive/protocol'

import type { EngineAdapter } from '../contracts.js'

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
      // B1 地基：agy（ACP）适配器在 B2 接入（chat/adapters/agy.ts）。在此之前
      // resolveRuntime('agy') 返回 not-installed，host 不会走到这里。
      throw new Error('Antigravity 适配器尚未接入')
  }
}

export { createClaudeAdapter } from './claude.js'
export { createCodexAdapter } from './codex.js'
export { createOpenCodeAdapter } from './opencode.js'
