import {
  AGY_AGENT_PLUGIN,
  CLAUDE_AGENT_PLUGIN,
  CODEX_AGENT_PLUGIN,
  DSH_AGENT_PLUGIN,
  OMO_AGENT_PLUGIN,
  OPENCODE_AGENT_PLUGIN,
  type EngineName,
} from '@starhive/protocol'

import { OpencodePluginsCard } from '../panels/OpencodePluginsCard'
import { AgySubagentsSection } from './subagents/AgySubagentsSection'
import { ClaudeSubagentsSection } from './subagents/ClaudeSubagentsSection'
import { CodexSubagentsSection } from './subagents/CodexSubagentsSection'
import { DshSubagentsSection } from './subagents/DshSubagentsSection'
import { OmoSubagentsSection } from './subagents/OmoSubagentsSection'
import { OpencodeSubagentsSection } from './subagents/OpencodeSubagentsSection'
import type { WebAgentPlugin } from './types'

export const CLAUDE_WEB_PLUGIN: WebAgentPlugin<'claude'> = {
  descriptor: CLAUDE_AGENT_PLUGIN,
  icon: 'claude',
  SubagentsSection: ClaudeSubagentsSection,
}

export const CODEX_WEB_PLUGIN: WebAgentPlugin<'codex'> = {
  descriptor: CODEX_AGENT_PLUGIN,
  icon: 'codex',
  SubagentsSection: CodexSubagentsSection,
}

export const OPENCODE_WEB_PLUGIN: WebAgentPlugin<'opencode'> = {
  descriptor: OPENCODE_AGENT_PLUGIN,
  icon: 'opencode',
  ExtensionsSection: ({ ctx, providers }) => (
    <OpencodePluginsCard ctx={ctx} providers={providers} />
  ),
  SubagentsSection: OpencodeSubagentsSection,
}

export const AGY_WEB_PLUGIN: WebAgentPlugin<'agy'> = {
  descriptor: AGY_AGENT_PLUGIN,
  icon: 'agy',
  SubagentsSection: AgySubagentsSection,
}

export const DSH_WEB_PLUGIN: WebAgentPlugin<'dsh'> = {
  descriptor: DSH_AGENT_PLUGIN,
  icon: 'dsh',
  SubagentsSection: DshSubagentsSection,
}

export const OMO_WEB_PLUGIN: WebAgentPlugin<'omo'> = {
  descriptor: OMO_AGENT_PLUGIN,
  icon: 'omo',
  SubagentsSection: OmoSubagentsSection,
}

/**
 * Web 侧 Agent 插件唯一注册表。
 * 后续适配新 Agent 只需新增一个 WebAgentPlugin 并加入此列表。
 */
export const WEB_AGENT_PLUGINS: readonly WebAgentPlugin[] = [
  AGY_WEB_PLUGIN,
  CLAUDE_WEB_PLUGIN,
  CODEX_WEB_PLUGIN,
  OPENCODE_WEB_PLUGIN,
  DSH_WEB_PLUGIN,
  OMO_WEB_PLUGIN,
]

export const WEB_AGENT_PLUGIN_BY_ID: Readonly<Record<EngineName, WebAgentPlugin>> = {
  agy: AGY_WEB_PLUGIN,
  claude: CLAUDE_WEB_PLUGIN,
  codex: CODEX_WEB_PLUGIN,
  opencode: OPENCODE_WEB_PLUGIN,
  dsh: DSH_WEB_PLUGIN,
  omo: OMO_WEB_PLUGIN,
}

export function getWebAgentPlugin(id: EngineName): WebAgentPlugin {
  return WEB_AGENT_PLUGIN_BY_ID[id]
}

export type { WebAgentPlugin, WebAgentPluginRenderProps } from './types'
