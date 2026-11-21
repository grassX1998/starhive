import type { ChatSummary, DeviceSummary } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { makeDevice, iso } from '../../test/fixtures'
import { DEFAULT_WORKSPACE_LAYOUT } from '../../state/workspaceState'
import { ChatColumn, type ChatColumnProps } from './ChatColumn'

function makeSummary(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 'abc123def456',
    engine: 'claude',
    cwd: '/home/alpha/projects/starhive',
    mode: 'bypassPermissions',
    title: '修复登录页',
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: iso(-120_000),
    updatedAt: iso(-60_000),
    lastSeq: 4,
    ...overrides,
  }
}

function makeConnection(chats: ChatSummary[]) {
  return {
    subscribe: vi.fn(() => () => undefined),
    listChats: vi.fn(async () => ({ chats })),
    createChat: vi.fn(async () => ({ chatId: 'newchat12345' })),
    subscribeChat: vi.fn(async (deviceId: string, chatId: string, fromSeq: number) => ({
      subscriptionId: 'sub-1',
      summary: chats.find(chat => chat.chatId === chatId) ?? makeSummary({ chatId }),
      replayTo: fromSeq,
    })),
    unsubscribeChat: vi.fn(async () => undefined),
    sendChat: vi.fn(async () => undefined),
    interruptChat: vi.fn(async () => undefined),
    approveChat: vi.fn(async () => undefined),
    setChatMode: vi.fn(async () => undefined),
    closeChat: vi.fn(async () => undefined),
  }
}

function makeProps(overrides: Partial<ChatColumnProps> = {}): ChatColumnProps {
  return {
    deviceId: 'd-1',
    projectPath: '/home/alpha/projects/starhive',
    projectName: 'starhive',
    device: makeDevice({
      caps: ['chat'],
      tools: { claude: true, codex: true, opencode: true },
    }),
    projects: [
      {
        deviceId: 'd-1',
        path: '/home/alpha/projects/starhive',
        addedAt: iso(-120_000),
      },
    ],
    width: DEFAULT_WORKSPACE_LAYOUT.chatWidth,
    collapsed: false,
    sidebarVisible: true,
    connection: makeConnection([]) as unknown as ChatColumnProps['connection'],
    connectionOpen: true,
    activeChatId: null,
    onPatch: vi.fn(),
    onShowSidebar: vi.fn(),
    onNotice: vi.fn(),
    onOpenDiff: vi.fn(),
    onOpenEngineSettings: vi.fn(),
    onOpenUpdates: vi.fn(),
    onDeviceUpdate: vi.fn(),
    requestAttachment: () => null,
    ...overrides,
  }
}

describe('ChatColumn：对话列', () => {
  it('设备缺少 chat 能力时显示老设备卡，并给出更新入口（不发任何请求）', () => {
    const connection = makeConnection([])
    const device = makeDevice({
      caps: [],
      updateAvailable: { version: '0.1.2' },
    })
    const props = makeProps({
      device,
      connection: connection as unknown as ChatColumnProps['connection'],
    })
    render(<ChatColumn {...props} />)

    expect(screen.getByText(CHAT_UI.oldDeviceTitle)).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.oldDeviceBody)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.updateTo('0.1.2') }))
    expect(props.onDeviceUpdate).toHaveBeenCalledWith('d-1', '0.1.2')
    expect(connection.listChats).not.toHaveBeenCalled()
  })

  it('没有可用更新时老设备卡打开「版本与更新」', () => {
    const props = makeProps({
      device: makeDevice({ caps: [] }),
      connection: null,
    })
    render(<ChatColumn {...props} />)
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.viewUpdates }))
    expect(props.onOpenUpdates).toHaveBeenCalled()
  })

  it('新建对话按引擎调用 chat.create，并把 cwd 设为项目路径', async () => {
    const connection = makeConnection([])
    const props = makeProps({ connection: connection as unknown as ChatColumnProps['connection'] })
    render(<ChatColumn {...props} />)

    await screen.findByRole('button', { name: /Claude/ })
    fireEvent.click(screen.getByRole('button', { name: /Claude/ }))
    await waitFor(() =>
      expect(connection.createChat).toHaveBeenCalledWith(
        'd-1',
        'claude',
        '/home/alpha/projects/starhive',
      ),
    )
    await waitFor(() => expect(props.onPatch).toHaveBeenCalledWith({ activeChatId: 'newchat12345' }))
  })

  it('chat.list 只保留归属于当前项目的对话', async () => {
    const mine = makeSummary()
    const other = makeSummary({
      chatId: 'zzz999yyy888',
      cwd: '/home/alpha/other',
      title: '别的项目',
    })
    const connection = makeConnection([mine, other])
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)

    await waitFor(() => expect(connection.listChats).toHaveBeenCalled())
    expect(await screen.findByText('修复登录页')).toBeInTheDocument()
    expect(screen.queryByText('别的项目')).not.toBeInTheDocument()
    expect(props.onPatch).not.toHaveBeenCalledWith({ activeChatId: other.chatId })
  })

  it('切换菜单里可结束当前对话：确认后调用 chat.close 并清空当前对话', async () => {
    const mine = makeSummary()
    const connection = makeConnection([mine])
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<ChatColumn {...props} />)
    await waitFor(() => expect(connection.listChats).toHaveBeenCalled())

    fireEvent.click(screen.getByTitle('切换或新建对话'))
    fireEvent.click(await screen.findByRole('menuitem', { name: CHAT_UI.closeChat }))

    expect(confirm).toHaveBeenCalledWith(CHAT_UI.closeChatConfirm)
    await waitFor(() => expect(connection.closeChat).toHaveBeenCalledWith('d-1', mine.chatId))
    await waitFor(() => expect(props.onPatch).toHaveBeenCalledWith({ activeChatId: null }))
    confirm.mockRestore()
  })

  it('引擎未就绪时禁用对应引擎并给出准备中提示', async () => {
    const device: DeviceSummary = makeDevice({
      caps: ['chat'],
      tools: { claude: true, codex: true, opencode: false },
      engines: {
        claude: { status: 'ready' },
        codex: { status: 'installing', progress: 0.3 },
        opencode: { status: 'failed', error: '网络不可达' },
      },
    })
    const connection = makeConnection([])
    const props = makeProps({ device, connection: connection as unknown as ChatColumnProps['connection'] })
    render(<ChatColumn {...props} />)

    const codex = await screen.findByRole('button', { name: /Codex/ })
    expect(codex).toBeDisabled()
    expect(await screen.findByText(CHAT_UI.engineInstalling)).toBeInTheDocument()
    expect(screen.getAllByText(CHAT_UI.engineFailed).length).toBeGreaterThan(0)
  })

  it('折叠为 36px 轨道后可展开', () => {
    const props = makeProps({ collapsed: true, connection: null })
    render(<ChatColumn {...props} />)
    const rail = screen.getByRole('complementary', { name: '对话' })
    expect(rail).toHaveStyle({ width: '36px' })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.expand }))
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatCollapsed: false } })
  })
})
