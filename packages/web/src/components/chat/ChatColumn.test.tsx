import type { ChatSummary, DeviceSummary } from '@starhive/protocol'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ConnectionError, type ConnectionEvent } from '../../conn/UiConnection'
import { CHAT_UI, SHELL_UI } from '../../copy'
import { makeDevice, makeSession, iso } from '../../test/fixtures'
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
    sendChatV3: vi.fn(async () => undefined),
    interruptChat: vi.fn(async () => undefined),
    approveChat: vi.fn(async () => undefined),
    setChatMode: vi.fn(async () => undefined),
    closeChat: vi.fn(async () => undefined),
    chatRename: vi.fn(async () => undefined),
    chatArchive: vi.fn(async () => undefined),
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

  it('catalog 不可用时（旧 host）显示「需重新打开」，不显示 v3 目录 UI', async () => {
    const mine = makeSummary()
    const connection = makeConnection([mine])
    ;(connection as unknown as { catalogChat: () => Promise<never> }).catalogChat = vi.fn(async () => {
      throw new ConnectionError('PROTOCOL_UNSUPPORTED', 'unsupported chat op: chat.catalog')
    })
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)

    expect(await screen.findByText(CHAT_UI.catalogReopen)).toBeInTheDocument()
  })

  it('catalog 成功后才显示模型名，并能用 /mcp 打开只读抽屉', async () => {
    const mine = makeSummary()
    const connection = makeConnection([mine])
    const catalogChat = vi.fn(async () => ({
      configRev: 1,
      features: ['chat.v3', 'mcpStatus', 'skills', 'usage', 'todo'],
      commands: [],
      models: [{ id: 'claude-sonnet', label: 'Claude Sonnet', contextWindow: 200000 }],
      current: { model: 'claude-sonnet' },
      agents: [],
      skills: [{ name: 'release-check', description: '发版前检查清单', source: 'global' }],
      mcp: [{ name: 'github', state: 'connected', tools: 14 }],
    }))
    ;(connection as unknown as { catalogChat: typeof catalogChat }).catalogChat = catalogChat
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)

    expect(await screen.findByText('Claude Sonnet')).toBeInTheDocument()
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '/mcp' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const sheet = await screen.findByRole('dialog', { name: CHAT_UI.sheetMcpTitle })
    expect(within(sheet).getByText('github')).toBeInTheDocument()
    expect(within(sheet).getByText(new RegExp(CHAT_UI.mcpTools(14)))).toBeInTheDocument()
  })

  it('catalog 被设备拒绝（旧 broker）时整套 v3 UI 隐藏、不显示限制横幅', async () => {
    const mine = makeSummary()
    const connection = makeConnection([mine])
    const catalogChat = vi.fn(async () => {
      throw new ConnectionError('UNSUPPORTED_BY_DEVICE', 'device did not negotiate chat.v3')
    })
    ;(connection as unknown as { catalogChat: typeof catalogChat }).catalogChat = catalogChat
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)

    await waitFor(() => expect(catalogChat).toHaveBeenCalled())
    expect(screen.queryByText(CHAT_UI.catalogReopen)).not.toBeInTheDocument()
    expect(screen.queryByText(CHAT_UI.sheetMcpTitle)).not.toBeInTheDocument()
  })

  it('收到 catalog_changed 后重新拉取目录', async () => {
    const mine = makeSummary()
    const connection = makeConnection([mine])
    let handler: ((event: ConnectionEvent) => void) | undefined
    connection.subscribe = vi.fn((listener: (event: ConnectionEvent) => void) => {
      handler = listener
      return () => undefined
    })
    const catalogChat = vi.fn(async () => ({
      configRev: 1,
      features: ['chat.v3'],
      commands: [],
      models: [{ id: 'claude-sonnet', label: 'Claude Sonnet' }],
      current: { model: 'claude-sonnet' },
      agents: [],
      skills: [],
      mcp: [],
    }))
    ;(connection as unknown as { catalogChat: typeof catalogChat }).catalogChat = catalogChat
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)
    await waitFor(() => expect(catalogChat).toHaveBeenCalledTimes(1))

    act(() => {
      handler?.({
        type: 'chat-event',
        deviceId: 'd-1',
        chatId: mine.chatId,
        seq: 1,
        event: { type: 'catalog_changed' },
      })
    })
    await waitFor(() => expect(catalogChat).toHaveBeenCalledTimes(2))
  })

  it('catalog 不含 mcpStatus 时 /mcp 不被抽屉拦截，仍按普通消息发送', async () => {
    const mine = makeSummary()
    const connection = makeConnection([mine])
    const catalogChat = vi.fn(async () => ({
      configRev: 1,
      features: ['chat.v3'],
      commands: [],
      models: [{ id: 'claude-sonnet', label: 'Claude Sonnet' }],
      current: { model: 'claude-sonnet' },
      agents: [],
      skills: [],
      mcp: [{ name: 'github', state: 'connected', tools: 14 }],
    }))
    ;(connection as unknown as { catalogChat: typeof catalogChat }).catalogChat = catalogChat
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)
    await waitFor(() => expect(catalogChat).toHaveBeenCalled())

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '/mcp' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByRole('dialog', { name: CHAT_UI.sheetMcpTitle })).not.toBeInTheDocument()
    await waitFor(() =>
      expect(connection.sendChatV3).toHaveBeenCalledWith(
        'd-1',
        mine.chatId,
        expect.objectContaining({
          input: { kind: 'prompt', text: '/mcp' },
          clientMessageId: expect.any(String),
        }),
      ),
    )
  })

  it('旧 hub 不认识 catalog（BAD_REQUEST）时也整套隐藏 v3 UI', async () => {
    const mine = makeSummary()
    const connection = makeConnection([mine])
    const catalogChat = vi.fn(async () => {
      throw new ConnectionError('BAD_REQUEST', 'ui op chat.catalog is not implemented yet')
    })
    ;(connection as unknown as { catalogChat: typeof catalogChat }).catalogChat = catalogChat
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)

    await waitFor(() => expect(catalogChat).toHaveBeenCalled())
    expect(screen.queryByText(CHAT_UI.catalogReopen)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CHAT_UI.contextTitle })).not.toBeInTheDocument()
  })

  it('子会话下钻：父工具卡运行中每 3 秒刷新子会话历史，卡片结束后补拉一次即停止', async () => {
    const mine = makeSummary()
    const connection = makeConnection([mine])
    let handler: ((event: ConnectionEvent) => void) | undefined
    connection.subscribe = vi.fn((listener: (event: ConnectionEvent) => void) => {
      handler = listener
      return () => undefined
    })
    const catalogChat = vi.fn(async () => ({
      configRev: 1,
      features: ['chat.v3', 'subagents', 'childHistory'],
      commands: [],
      models: [{ id: 'claude-sonnet', label: 'Claude Sonnet' }],
      current: { model: 'claude-sonnet' },
      agents: [],
      skills: [],
      mcp: [],
    }))
    const messages = [{ id: 'c1', role: 'user', text: '数一下行数', at: iso(-1_000) }]
    const chatChildHistory = vi.fn(async () => ({ messages: [...messages] }))
    Object.assign(connection, { catalogChat, chatChildHistory })
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)
    await waitFor(() => expect(catalogChat).toHaveBeenCalled())

    const toolEvent = (seq: number, status: 'running' | 'succeeded') => ({
      type: 'chat-event' as const,
      deviceId: 'd-1',
      chatId: mine.chatId,
      seq,
      event: {
        type: 'tool_call' as const,
        id: 'toolu_bg',
        name: 'Agent',
        status,
        summary: '委派子任务 slow count',
        kind: 'task',
        childRef: '22cc5738-0f84-4891-9947-7f08997a684e:af29c3813d35081d2',
      },
    })
    act(() => handler?.(toolEvent(1, 'running')))
    const enter = await screen.findByRole('button', { name: new RegExp(CHAT_UI.childEnter) })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => {
        fireEvent.click(enter)
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(chatChildHistory).toHaveBeenCalledTimes(1)
      expect(screen.getByText('数一下行数')).toBeInTheDocument()

      messages.push({ id: 'c2', role: 'assistant', text: 'hello.txt 有 3 行', at: iso(0) })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000)
      })
      expect(chatChildHistory).toHaveBeenCalledTimes(2)
      expect(chatChildHistory).toHaveBeenLastCalledWith('d-1', mine.chatId, {
        childRef: '22cc5738-0f84-4891-9947-7f08997a684e:af29c3813d35081d2',
      })
      expect(screen.getByText('hello.txt 有 3 行')).toBeInTheDocument()

      // 卡片结束：补拉一次最终内容，之后不再轮询。
      await act(async () => {
        handler?.(toolEvent(2, 'succeeded'))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(chatChildHistory).toHaveBeenCalledTimes(3)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_000)
      })
      expect(chatChildHistory).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('设备没有上报 agy 时不列出 Antigravity（未协商 engines.v2 或旧 broker）', async () => {
    const device = makeDevice({
      caps: ['chat'],
      tools: { claude: true, codex: true, opencode: true },
      engines: {
        claude: { status: 'ready' },
        codex: { status: 'ready' },
        opencode: { status: 'ready' },
      },
    })
    render(<ChatColumn {...makeProps({ device })} />)
    await screen.findByRole('button', { name: /Claude/ })
    expect(screen.queryByRole('button', { name: /Antigravity/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.newChat }))
    const menu = screen.getByRole('menu', { name: CHAT_UI.newChat })
    expect(within(menu).queryByRole('menuitem', { name: /Antigravity/ })).toBeNull()
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(3)
  })

  it('agy 就绪时可新建 Antigravity 对话，并记住上次引擎', async () => {
    const connection = makeConnection([])
    const device = makeDevice({
      caps: ['chat'],
      tools: { claude: true, codex: true, opencode: true },
      engines: {
        claude: { status: 'ready' },
        codex: { status: 'ready' },
        opencode: { status: 'ready' },
        agy: { status: 'ready', activeVersion: '1.5.14' },
      },
    })
    const props = makeProps({ device, connection: connection as unknown as ChatColumnProps['connection'] })
    const view = render(<ChatColumn {...props} />)

    const card = await screen.findByRole('button', { name: /Antigravity/ })
    expect(card).toBeEnabled()
    expect(card).toHaveAttribute('title', 'Google Antigravity，使用设备上的 agy 登录')
    fireEvent.click(card)
    await waitFor(() =>
      expect(connection.createChat).toHaveBeenCalledWith('d-1', 'agy', '/home/alpha/projects/starhive'),
    )
    await waitFor(() => expect(window.localStorage.getItem('starhive.chat.lastEngine')).toBe('agy'))
    view.unmount()

    // 持久化接受 agy：新建按钮的标题沿用上次的 Antigravity。
    render(<ChatColumn {...makeProps({ device })} />)
    expect(await screen.findByRole('button', { name: CHAT_UI.newChat })).toHaveAttribute(
      'title',
      CHAT_UI.newChatTitle('Antigravity'),
    )
  })

  it('agy 缺失时禁用并提示去设备上安装登录，不给安装入口', async () => {
    const connection = makeConnection([])
    const device = makeDevice({
      caps: ['chat'],
      tools: { claude: true, codex: true, opencode: true },
      engines: {
        claude: { status: 'ready' },
        codex: { status: 'ready' },
        opencode: { status: 'ready' },
        agy: { status: 'missing' },
      },
    })
    const props = makeProps({ device, connection: connection as unknown as ChatColumnProps['connection'] })
    render(<ChatColumn {...props} />)

    const card = await screen.findByRole('button', { name: /Antigravity/ })
    expect(card).toBeDisabled()
    expect(card).toHaveAttribute('title', CHAT_UI.systemEngineMissing)
    expect(within(card).getByText('在设备上安装 agy 并登录后可用')).toBeInTheDocument()
    // 托管引擎都就绪：不出现「引擎版本」入口（那里装不了 agy）。
    expect(screen.queryByRole('button', { name: CHAT_UI.openEngineSettings })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.newChat }))
    const item = within(screen.getByRole('menu', { name: CHAT_UI.newChat })).getByRole('menuitem', {
      name: /Antigravity/,
    })
    expect(item).toBeDisabled()
    expect(connection.createChat).not.toHaveBeenCalled()
  })

  it('已打开的 Antigravity 对话在 agy 缺失时提示去设备上处理，不给引擎设置按钮', async () => {
    const mine = makeSummary({ chatId: 'agychat12345', engine: 'agy', mode: 'default', title: 'agy 对话' })
    const connection = makeConnection([mine])
    const device = makeDevice({
      caps: ['chat'],
      tools: { claude: true, codex: true, opencode: true },
      engines: {
        claude: { status: 'ready' },
        codex: { status: 'ready' },
        opencode: { status: 'ready' },
        agy: { status: 'missing' },
      },
    })
    const props = makeProps({
      device,
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)
    const banner = await screen.findByText(CHAT_UI.systemEngineMissing, { selector: '.cbreak span' })
    expect(banner).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CHAT_UI.openEngineSettings })).toBeNull()
  })

  it('折叠为 36px 轨道后可展开', () => {
    const props = makeProps({ collapsed: true, connection: null })
    render(<ChatColumn {...props} />)
    const rail = screen.getByRole('complementary', { name: '对话' })
    expect(rail).toHaveStyle({ width: '36px' })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.expand }))
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatCollapsed: false } })
  })

  it('归档未结束的对话时提示未结束并二次确认，确认后依次结束会话并归档', async () => {
    const mine = makeSummary({ closedAt: undefined })
    const connection = makeConnection([mine])
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)
    await waitFor(() => expect(connection.listChats).toHaveBeenCalled())

    fireEvent.click(screen.getByTitle('切换或新建对话'))
    fireEvent.click(await screen.findByRole('button', { name: `${CHAT_UI.historyArchive} 修复登录页` }))

    const dialog = await screen.findByRole('dialog', { name: CHAT_UI.historyArchiveConfirmTitle })
    expect(within(dialog).getByText(CHAT_UI.historyArchiveConfirmBody('修复登录页'))).toBeInTheDocument()
    expect(connection.closeChat).not.toHaveBeenCalled()
    expect(connection.chatArchive).not.toHaveBeenCalled()

    // 取消不触发关闭或归档。
    fireEvent.click(within(dialog).getByRole('button', { name: CHAT_UI.historyArchiveConfirmCancel }))
    expect(screen.queryByRole('dialog', { name: CHAT_UI.historyArchiveConfirmTitle })).toBeNull()
    expect(connection.closeChat).not.toHaveBeenCalled()

    // 再次点击归档并确认。
    fireEvent.click(screen.getByTitle('切换或新建对话'))
    fireEvent.click(await screen.findByRole('button', { name: `${CHAT_UI.historyArchive} 修复登录页` }))
    const dialog2 = await screen.findByRole('dialog', { name: CHAT_UI.historyArchiveConfirmTitle })
    fireEvent.click(within(dialog2).getByRole('button', { name: CHAT_UI.historyArchiveConfirmAction }))

    await waitFor(() => expect(connection.closeChat).toHaveBeenCalledWith('d-1', mine.chatId))
    await waitFor(() => expect(connection.chatArchive).toHaveBeenCalledWith('d-1', mine.chatId, true))
    await waitFor(() => expect(props.onPatch).toHaveBeenCalledWith({ activeChatId: null }))
    expect(screen.queryByRole('dialog', { name: CHAT_UI.historyArchiveConfirmTitle })).toBeNull()
  })

  it('归档已结束的对话时直接归档，不弹二次确认', async () => {
    const closed = makeSummary({ closedAt: iso(-30_000) })
    const connection = makeConnection([closed])
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: closed.chatId,
    })
    render(<ChatColumn {...props} />)
    await waitFor(() => expect(connection.listChats).toHaveBeenCalled())

    fireEvent.click(screen.getByTitle('切换或新建对话'))
    fireEvent.click(await screen.findByRole('button', { name: `${CHAT_UI.historyArchive} 修复登录页` }))

    expect(screen.queryByRole('dialog', { name: CHAT_UI.historyArchiveConfirmTitle })).toBeNull()
    expect(connection.closeChat).not.toHaveBeenCalled()
    await waitFor(() => expect(connection.chatArchive).toHaveBeenCalledWith('d-1', closed.chatId, true))
  })

  it('对话列支持创建和展示终端模式会话（Claude / Antigravity 等）', async () => {
    const onCreateTerminal = vi.fn()
    const termSession = makeSession({
      name: 'claude-term-1',
      kind: 'claude',
      cwd: '/home/alpha/projects/starhive',
    })
    const connection = {
      ...makeConnection([]),
      writeTerminal: vi.fn(),
      resizeTerminal: vi.fn(),
      addTerminal: vi.fn(),
      attachTerminal: vi.fn(),
      detachTerminal: vi.fn(),
    }
    const device = makeDevice({
      caps: ['chat'],
      tools: { claude: true, opencode: true, agy: true, codex: false },
    })
    const props = makeProps({
      device,
      connection: connection as unknown as ChatColumnProps['connection'],
      terminalSessions: [termSession],
      activeChatTerminal: { name: termSession.name, createdAt: termSession.createdAt },
      onCreateTerminal,
    })
    render(<ChatColumn {...props} />)

    expect(screen.getByText(CHAT_UI.terminalModeBadge)).toBeInTheDocument()
    expect(screen.getByRole('application', { name: /终端：claude-term-1/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.newChat }))
    const menu = screen.getByRole('menu', { name: CHAT_UI.newChat })
    fireEvent.click(within(menu).getByRole('menuitem', { name: new RegExp(SHELL_UI.create('Antigravity')) }))
    expect(onCreateTerminal).toHaveBeenCalledWith('agy')
  })

  it('回放期间（chat-subscribed 到 chat-live）的事件批量合并后再一次性提交', async () => {
    const mine = makeSummary({ lastSeq: 2 })
    const connection = makeConnection([mine])
    let handler: ((event: ConnectionEvent) => void) | undefined
    connection.subscribe = vi.fn((listener: (event: ConnectionEvent) => void) => {
      handler = listener
      return () => undefined
    })
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)
    await waitFor(() => expect(connection.subscribeChat).toHaveBeenCalled())

    act(() => {
      handler?.({
        type: 'chat-subscribed',
        deviceId: 'd-1',
        chatId: mine.chatId,
        subscriptionId: 'sub-1',
        summary: mine,
        replayTo: 2,
      })
      handler?.({
        type: 'chat-event',
        deviceId: 'd-1',
        chatId: mine.chatId,
        seq: 1,
        event: {
          type: 'message',
          message: { id: 'm1', role: 'user', text: '回放第一条', at: iso(-5_000) },
        },
      })
      handler?.({
        type: 'chat-event',
        deviceId: 'd-1',
        chatId: mine.chatId,
        seq: 2,
        event: {
          type: 'message',
          message: { id: 'm2', role: 'assistant', text: '回放回复', at: iso(-4_000) },
        },
      })
    })
    // 尚未收到 chat-live，回放事件还在缓冲区内。
    expect(screen.queryByText('回放第一条')).toBeNull()

    act(() => {
      handler?.({
        type: 'chat-live',
        deviceId: 'd-1',
        chatId: mine.chatId,
      })
    })
    expect(screen.getByText('回放第一条')).toBeInTheDocument()
    expect(screen.getByText('回放回复')).toBeInTheDocument()
  })
})
