import type { ReactNode } from 'react'

import type { AgentSection } from './agentModel'
import { EnginesPanel } from './panels/EnginesPanel'
import { InstructionsPanel } from './panels/InstructionsPanel'
import { McpPanel } from './panels/McpPanel'
import { ProvidersPanel } from './panels/ProvidersPanel'
import { compatFor, itemMode, type AgentPanelContext } from './panels/shared'
import { SkillsPanel } from './panels/SkillsPanel'
import { SubagentsPanel } from './panels/SubagentsPanel'
import { UsagePanel } from './panels/UsagePanel'

export {
  compatFor,
  EnginesPanel,
  InstructionsPanel,
  itemMode,
  McpPanel,
  ProvidersPanel,
  SkillsPanel,
  SubagentsPanel,
  type AgentPanelContext,
  UsagePanel,
}

export const PANEL_BY_SECTION: Record<
  AgentSection,
  (ctx: AgentPanelContext) => ReactNode
> = {
  providers: ProvidersPanel,
  engines: EnginesPanel,
  instructions: InstructionsPanel,
  skills: SkillsPanel,
  mcp: McpPanel,
  agents: SubagentsPanel,
  usage: UsagePanel,
}
