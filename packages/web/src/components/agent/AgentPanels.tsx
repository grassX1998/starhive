import { Suspense, type ReactNode } from 'react'

import { lazyWithRecovery } from '../../lazy'
import type { AgentSection } from '../../state/agent'
import { CapabilitiesPanel } from './panels/CapabilitiesPanel'
import { EnginesPanel } from './panels/EnginesPanel'
import { ProvidersPanel } from './panels/ProvidersPanel'
import { compatFor, itemMode, type AgentPanelContext } from './panels/shared'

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
  CapabilitiesPanel,
  compatFor,
  EnginesPanel,
  itemMode,
  ProvidersPanel,
  type AgentPanelContext,
}

export const PANEL_BY_SECTION: Record<
  AgentSection,
  (ctx: AgentPanelContext) => ReactNode
> = {
  engines: EnginesPanel,
  providers: ProvidersPanel,
  capabilities: CapabilitiesPanel,
  usage: UsagePanel,
}
