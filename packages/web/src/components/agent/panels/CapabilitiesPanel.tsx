import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { visibleItems } from '../../../state/agent'
import { InstructionsPanel } from './InstructionsPanel'
import { McpPanel } from './McpPanel'
import type { AgentPanelContext } from './shared'
import { SkillsPanel } from './SkillsPanel'

export type CapabilitySubtab = 'instructions' | 'skills' | 'mcp'

export function CapabilitiesPanel(ctx: AgentPanelContext): ReactNode {
  const [subtab, setSubtab] = useState<CapabilitySubtab>('instructions')
  const skillCount = visibleItems(ctx.config, 'skill', ctx.scope).length
  const mcpCount = visibleItems(ctx.config, 'mcp', ctx.scope).length

  return (
    <div className="cap-wrap">
      <div className="cap-subtabs" role="tablist" aria-label="能力分类">
        <button
          type="button"
          role="tab"
          aria-selected={subtab === 'instructions'}
          data-testid="cap-tab-instructions"
          className={`cap-subtab${subtab === 'instructions' ? ' on' : ''}`}
          onClick={() => setSubtab('instructions')}
        >
          <Icon name="book" />
          <span>{AGENT_UI.sections.instructions}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subtab === 'skills'}
          data-testid="cap-tab-skills"
          className={`cap-subtab${subtab === 'skills' ? ' on' : ''}`}
          onClick={() => setSubtab('skills')}
        >
          <Icon name="flask" />
          <span>{AGENT_UI.sections.skills}</span>
          {skillCount > 0 ? <span className="cnt">{skillCount}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subtab === 'mcp'}
          data-testid="cap-tab-mcp"
          className={`cap-subtab${subtab === 'mcp' ? ' on' : ''}`}
          onClick={() => setSubtab('mcp')}
        >
          <Icon name="plug" />
          <span>{AGENT_UI.sections.mcp}</span>
          {mcpCount > 0 ? <span className="cnt">{mcpCount}</span> : null}
        </button>
      </div>

      <div className="cap-body">
        {subtab === 'instructions' ? (
          <div className="ed-body">
            <div className="ed-in">
              <InstructionsPanel {...ctx} />
            </div>
          </div>
        ) : subtab === 'skills' ? (
          <SkillsPanel {...ctx} />
        ) : (
          <McpPanel {...ctx} />
        )}
      </div>
    </div>
  )
}
