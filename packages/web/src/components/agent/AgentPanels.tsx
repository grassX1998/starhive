import { Suspense, type ReactNode } from 'react'

import { lazyWithRecovery } from '../../lazy'
import type { AgentSection } from './agentModel'
import { EnginesPanel } from './panels/EnginesPanel'
import { InstructionsPanel } from './panels/InstructionsPanel'
import { McpPanel } from './panels/McpPanel'
import { ProvidersPanel } from './panels/ProvidersPanel'
import { compatFor, itemMode, type AgentPanelContext } from './panels/shared'
import { SkillsPanel } from './panels/SkillsPanel'
import { SubagentsPanel } from './panels/SubagentsPanel'

const LazyUsagePanel = lazyWithRecovery(() =>
  import('./panels/UsagePanel').then(module => ({ default: module.UsagePanel })),
)

export function UsagePanel(ctx: AgentPanelContext): ReactNode {
  return (
    <Suspense fallback={null}>
      <LazyUsagePanel {...ctx} />
    </Suspense>
  )
}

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
