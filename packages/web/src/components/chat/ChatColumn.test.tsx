import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_COLUMN_UI } from '../../copy'
import { makeDevice } from '../../test/fixtures'
import { DEFAULT_WORKSPACE_LAYOUT } from '../../state/workspaceState'
import { ChatColumn, type ChatColumnProps } from './ChatColumn'

function makeProps(overrides: Partial<ChatColumnProps> = {}): ChatColumnProps {
  return {
    deviceId: 'd-1',
    projectPath: '/home/alpha/projects/starhive',
    projectName: 'starhive',
    device: makeDevice({
      caps: ['chat'],
      tools: { claude: true, codex: true, opencode: true },
    }),
    width: DEFAULT_WORKSPACE_LAYOUT.chatWidth,
    collapsed: false,
    sidebarVisible: true,
    chats: [],
    activeChatId: null,
    onPatch: vi.fn(),
    onShowSidebar: vi.fn(),
    onNotice: vi.fn(),
    ...overrides,
  }
}

describe('ChatColumn：对话列占位', () => {
  it('Phase C 未接通时不发任何请求，点击引擎只提示即将上线', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const props = makeProps()
    render(<ChatColumn {...props} />)

    expect(screen.getByText(CHAT_COLUMN_UI.emptyTitle)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Claude/ }))
    expect(props.onNotice).toHaveBeenCalledWith(CHAT_COLUMN_UI.comingSoon)
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('设备不支持对话时显示「即将上线」，不误导用户去更新', () => {
    const device = makeDevice({ caps: [], updateAvailable: { version: '0.1.2' } })
    const props = makeProps({ device })
    render(<ChatColumn {...props} />)

    expect(screen.getByText(CHAT_COLUMN_UI.comingSoon)).toBeInTheDocument()
    expect(screen.getByText(CHAT_COLUMN_UI.unavailableBody)).toBeInTheDocument()
    expect(screen.queryByText(/更新/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: CHAT_COLUMN_UI.newChat })).toBeDisabled()
    expect(props.onNotice).not.toHaveBeenCalled()
  })

  it('折叠为 36px 轨道后可展开', () => {
    const props = makeProps({ collapsed: true })
    render(<ChatColumn {...props} />)
    const rail = screen.getByRole('complementary', { name: CHAT_COLUMN_UI.label })
    expect(rail).toHaveStyle({ width: '36px' })
    fireEvent.click(screen.getByRole('button', { name: CHAT_COLUMN_UI.expand }))
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatCollapsed: false } })
  })
})
