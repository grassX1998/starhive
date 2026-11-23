import type { ReactNode } from 'react'

import type { AgentSection } from './agentModel'
import { EnginesPanel } from './panels/EnginesPanel'
import { InstructionsPanel } from './panels/InstructionsPanel'
import { McpPanel } from './panels/McpPanel'
import { ModelPanel } from './panels/ModelPanel'
import { compatFor, itemMode, type AgentPanelContext } from './panels/shared'
import { SkillsPanel } from './panels/SkillsPanel'
import { SubagentsPanel } from './panels/SubagentsPanel'

export {
  compatFor,
  EnginesPanel,
  InstructionsPanel,
  itemMode,
  McpPanel,
  ModelPanel,
  SkillsPanel,
  SubagentsPanel,
  type AgentPanelContext,
}

export const PANEL_BY_SECTION: Record<
  AgentSection,
  (ctx: AgentPanelContext) => ReactNode
> = {
  model: ModelPanel,
  instructions: InstructionsPanel,
  skills: SkillsPanel,
  mcp: McpPanel,
  agents: SubagentsPanel,
  engines: EnginesPanel,
}
