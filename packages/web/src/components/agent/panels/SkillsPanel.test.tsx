import type { AgentConfig } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { emptyAgentConfig } from '../../../state/agent'
import { SkillsPanel } from './SkillsPanel'
import type { AgentPanelContext } from './shared'

afterEach(cleanup)

function makeCtx(config: AgentConfig, selectedId: string): AgentPanelContext {
  return {
    config,
    secrets: {},
    scope: 'global',
    host: 'all',
    canWrite: true,
    readOnly: false,
    dirty: false,
    devices: [],
    deviceStatus: {},
    liveEngines: {},
    selection: { skill: selectedId },
    onSelect: vi.fn(),
    patch: vi.fn(),
    saveSecret: vi.fn().mockResolvedValue(true),
    deleteSecret: vi.fn().mockResolvedValue(true),
    onToast: vi.fn(),
    onReloadConfig: vi.fn().mockResolvedValue(undefined),
    onOpenWizard: vi.fn(),
    onRetryLoad: vi.fn(),
    api: {} as AgentPanelContext['api'],
  }
}

describe('SkillsPanel orphaned repo-managed skill delete button', () => {
  it('hides delete button for active repo-managed skill and enables delete button when source is missing', () => {
    const engines = {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
      agy: { enabled: true },
    }
    const config: AgentConfig = {
      ...emptyAgentConfig('2026-01-01T00:00:00.000Z'),
      skillSources: [
        {
          id: 'active-src',
          name: 'Active Repo',
          url: 'https://git.example.com/active/skills.git',
          defaultEngines: engines,
        },
      ],
      skills: [
        {
          id: 'managed-live',
          name: 'managed-live',
          description: 'from active source',
          body: 'hello',
          files: [],
          engines,
          source: { sourceId: 'active-src', relDir: 'managed-live' },
        },
        {
          id: 'managed-orphan',
          name: 'managed-orphan',
          description: 'from deleted source',
          body: 'orphan',
          files: [],
          engines,
          source: { sourceId: 'deleted-src', relDir: 'managed-orphan' },
        },
      ],
    }

    const { rerender } = render(<SkillsPanel {...makeCtx(config, 'managed-live')} />)
    expect(screen.queryByRole('button', { name: /删除/ })).toBeNull()

    const orphanCtx = makeCtx(config, 'managed-orphan')
    rerender(<SkillsPanel {...orphanCtx} />)
    const deleteBtn = screen.getByRole('button', { name: /删除/ })
    expect(deleteBtn).toBeTruthy()
    fireEvent.click(deleteBtn)
    expect(orphanCtx.patch).toHaveBeenCalled()
  })
})
