import type { ChatSummary, DeviceSummary } from '@starhive/protocol'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ConnectionError, type ConnectionEvent } from '../../conn/UiConnection'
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
      activeChatId: null,
    })
    render(<ChatColumn {...props} />)

    await waitFor(() => expect(connection.listChats).toHaveBeenCalled())
    await waitFor(() => expect(props.onPatch).toHaveBeenCalledWith({ activeChatId: mine.chatId }))
    expect(props.onPatch).not.toHaveBeenCalledWith({ activeChatId: other.chatId })
  })

  it('侧栏可见时不渲染多余顶栏；侧栏隐藏时保留恢复侧栏顶栏', async () => {
    const mine = makeSummary()
    const connection = makeConnection([mine])
    const props = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
      sidebarVisible: true,
    })
    const { container, rerender } = render(<ChatColumn {...props} />)
    await waitFor(() => expect(connection.listChats).toHaveBeenCalled())
    expect(container.querySelector('.chead')).toBeNull()

    rerender(<ChatColumn {...props} sidebarVisible={false} />)
    expect(container.querySelector('.chead')).not.toBeNull()
    expect(screen.getByText('修复登录页')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '显示侧栏' }))
    expect(props.onShowSidebar).toHaveBeenCalled()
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
    render(<ChatColumn {...props} />)

    const card = await screen.findByRole('button', { name: /Antigravity/ })
    expect(card).toBeEnabled()
    expect(card).toHaveAttribute('title', 'Google Antigravity，使用设备上的 agy 登录')
    fireEvent.click(card)
    await waitFor(() =>
      expect(connection.createChat).toHaveBeenCalledWith('d-1', 'agy', '/home/alpha/projects/starhive'),
    )
    await waitFor(() => expect(window.localStorage.getItem('starhive.chat.lastEngine')).toBe('agy'))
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

  it('opencode 缺失时按对应命令提示，且不会误报 agy', async () => {
    const mine = makeSummary({ chatId: 'occhat12345', engine: 'opencode', mode: 'default', title: 'oc 对话' })
    const connection = makeConnection([mine])
    const device = makeDevice({
      caps: ['chat'],
      tools: { claude: true, codex: true, opencode: false, agy: true },
      engines: {
        claude: { status: 'ready', activeVersion: '2.1.308' },
        codex: { status: 'ready', activeVersion: '0.162.1' },
        opencode: { status: 'missing' },
        agy: { status: 'ready', activeVersion: '1.5.18' },
      },
    })
    const props = makeProps({
      device,
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: mine.chatId,
    })
    render(<ChatColumn {...props} />)
    const banner = await screen.findByText('在设备上安装 opencode 并登录后可用', { selector: '.cbreak span' })
    expect(banner).toBeInTheDocument()
    expect(screen.queryByText(/安装 agy/)).toBeNull()
  })

  it('自更新失败但已有可用版本（activeVersion）时不弹警告且可继续对话；无版本失败才提示查看原因', async () => {
    const claudeChat = makeSummary({ chatId: 'clchat12345', engine: 'claude', mode: 'default', title: 'claude 对话' })
    const codexChat = makeSummary({ chatId: 'cxchat12345', engine: 'codex', mode: 'default', title: 'codex 对话' })
    const connection = makeConnection([claudeChat, codexChat])
    const device = makeDevice({
      caps: ['chat'],
      tools: { claude: true, codex: false, opencode: true },
      engines: {
        claude: { status: 'failed', activeVersion: '2.1.301', error: 'EACCES' },
        codex: { status: 'failed', error: '网络不可达' },
        opencode: { status: 'ready', activeVersion: '2.2.5' },
      },
    })
    const { container, rerender } = render(
      <ChatColumn
        {...makeProps({
          device,
          connection: connection as unknown as ChatColumnProps['connection'],
          activeChatId: claudeChat.chatId,
        })}
      />,
    )
    await waitFor(() => expect(connection.listChats).toHaveBeenCalled())
    expect(await screen.findByRole('textbox')).toBeInTheDocument()
    expect(container.querySelector('.cbreak.warn')).toBeNull()

    rerender(
      <ChatColumn
        {...makeProps({
          device,
          connection: connection as unknown as ChatColumnProps['connection'],
          activeChatId: codexChat.chatId,
        })}
      />,
    )
    expect(await screen.findByText(CHAT_UI.engineFailedHint)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: CHAT_UI.openEngineSettings })).toBeInTheDocument()
  })

  it('折叠为 36px 轨道后可展开', () => {
    const props = makeProps({ collapsed: true, connection: null })
    render(<ChatColumn {...props} />)
    const rail = screen.getByRole('complementary', { name: '对话' })
    expect(rail).toHaveStyle({ width: '36px' })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.expand }))
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatCollapsed: false } })
  })

  it('对话空态只展示图形对话引擎，不展示终端模式入口', async () => {
    const connection = makeConnection([])
    const device = makeDevice({
      caps: ['chat'],
      tools: { claude: true, opencode: true, agy: true, codex: true },
      engines: {
        claude: { status: 'ready' },
        codex: { status: 'ready' },
        opencode: { status: 'ready' },
        agy: { status: 'ready', activeVersion: '1.5.14' },
      },
    })
    const props = makeProps({
      device,
      connection: connection as unknown as ChatColumnProps['connection'],
    })
    render(<ChatColumn {...props} />)

    await screen.findByRole('button', { name: /Claude/ })
    expect(screen.queryByText(/终端模式/)).toBeNull()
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

  it('activeChatId 指向已归档对话时自动切离并展示新建对话入口', async () => {
    const archived = makeSummary({
      chatId: 'archived1234',
      archived: true,
      closedAt: iso(-10_000),
    })
    const connection = makeConnection([archived])
    const onPatch = vi.fn()
    render(
      <ChatColumn
        {...makeProps({
          connection: connection as unknown as ChatColumnProps['connection'],
          activeChatId: archived.chatId,
          onPatch,
        })}
      />,
    )

    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ activeChatId: null }))
    expect(connection.subscribeChat).not.toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: /Claude/ })).toBeInTheDocument()
  })

  it('侧栏新建会话切换 activeChatId 后，刷新返回前的重渲染不会踢回旧会话，且借助 knownChats 立刻订阅新会话', async () => {
    const existing = makeSummary({ chatId: 'oldchat00001', title: '旧会话' })
    const created = makeSummary({ chatId: 'newchat00002', title: '新会话', updatedAt: iso(0) })
    let resolveSecondList: ((value: { chats: ChatSummary[] }) => void) | null = null
    let listCalls = 0
    const connection = makeConnection([existing])
    connection.listChats = vi.fn(() => {
      listCalls += 1
      if (listCalls === 1) return Promise.resolve({ chats: [existing] })
      return new Promise<{ chats: ChatSummary[] }>(resolve => {
        resolveSecondList = resolve
      })
    })
    const onPatch = vi.fn()
    const baseProps = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: existing.chatId,
      onPatch,
    })

    const { rerender } = render(<ChatColumn {...baseProps} />)
    await waitFor(() => expect(connection.subscribeChat).toHaveBeenCalledWith('d-1', existing.chatId, 0))
    onPatch.mockClear()

    // 模拟侧栏点击 + 创建新会话后，父组件立即传入新的 activeChatId 与 knownChats，并在 chat.list 返回前多次重渲染。
    rerender(
      <ChatColumn
        {...baseProps}
        activeChatId={created.chatId}
        knownChats={[created, existing]}
        onPatch={patch => onPatch(patch)}
      />,
    )
    rerender(
      <ChatColumn
        {...baseProps}
        activeChatId={created.chatId}
        knownChats={[created, existing]}
        onPatch={patch => onPatch(patch)}
      />,
    )

    // 绝不能被提前踢回旧会话，且已经立即订阅新会话。
    expect(onPatch).not.toHaveBeenCalled()
    await waitFor(() => expect(connection.subscribeChat).toHaveBeenCalledWith('d-1', created.chatId, 0))

    // chat.list 返回后依然稳定停留在新会话。
    await act(async () => {
      resolveSecondList?.({ chats: [created, existing] })
      await Promise.resolve()
    })
    expect(onPatch).not.toHaveBeenCalled()
  })

  it('刷新完成后目标 activeChatId 仍不存在于服务端列表时才回退到已有会话', async () => {
    const existing = makeSummary({ chatId: 'oldchat00001', title: '旧会话' })
    let resolveSecondList: ((value: { chats: ChatSummary[] }) => void) | null = null
    let listCalls = 0
    const connection = makeConnection([existing])
    connection.listChats = vi.fn(() => {
      listCalls += 1
      if (listCalls === 1) return Promise.resolve({ chats: [existing] })
      return new Promise<{ chats: ChatSummary[] }>(resolve => {
        resolveSecondList = resolve
      })
    })
    const onPatch = vi.fn()
    const baseProps = makeProps({
      connection: connection as unknown as ChatColumnProps['connection'],
      activeChatId: existing.chatId,
      onPatch,
    })

    const { rerender } = render(<ChatColumn {...baseProps} />)
    await waitFor(() => expect(connection.listChats).toHaveBeenCalledTimes(1))
    onPatch.mockClear()

    rerender(<ChatColumn {...baseProps} activeChatId="missingchat99" onPatch={patch => onPatch(patch)} />)
    rerender(<ChatColumn {...baseProps} activeChatId="missingchat99" onPatch={patch => onPatch(patch)} />)
    expect(onPatch).not.toHaveBeenCalled()

    await act(async () => {
      resolveSecondList?.({ chats: [existing] })
      await Promise.resolve()
    })
    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ activeChatId: existing.chatId }))
  })

  it('sendChatV3 遇到 CHAT_BUSY 时撤回乐观用户气泡、提示忙态并重新订阅同步状态', async () => {
    const mine = makeSummary({ chatId: 'busy00000001', turnState: 'idle' })
    let handler: ((event: ConnectionEvent) => void) | null = null
    const connection = {
      ...makeConnection([mine]),
      subscribe: vi.fn((fn: (event: ConnectionEvent) => void) => {
        handler = fn
        return () => undefined
      }),
      catalogChat: vi.fn(async () => ({
        engine: 'claude' as const,
        features: ['queue', 'commands'] as const,
        models: [],
        commands: [],
        current: { model: 'sonnet' },
      })),
      sendChatV3: vi.fn(async () => {
        throw new ConnectionError('CHAT_BUSY', '对话正在生成中')
      }),
    }
    const onNotice = vi.fn()
    render(
      <ChatColumn
        {...makeProps({
          connection: connection as unknown as ChatColumnProps['connection'],
          activeChatId: mine.chatId,
          onNotice,
        })}
      />,
    )

    await waitFor(() => expect(connection.subscribeChat).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(connection.catalogChat).toHaveBeenCalledTimes(1))
    act(() => {
      handler?.({
        type: 'chat-subscribed',
        deviceId: 'd-1',
        chatId: mine.chatId,
        subscriptionId: 'sub-1',
        summary: mine,
        replayTo: 0,
      })
      handler?.({ type: 'chat-live', deviceId: 'd-1', chatId: mine.chatId })
    })

    const textarea = screen.getByRole('textbox')
    fireEvent.change(textarea, { target: { value: '重试一下这条消息' } })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.send }))

    await waitFor(() => expect(connection.sendChatV3).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(CHAT_UI.sendBusy))
    // 乐观用户气泡已被撤回，不会在消息流里残留幽灵气泡；草稿仍留在输入框里。
    expect(screen.queryByText('重试一下这条消息', { selector: '.cbubble' })).toBeNull()
    expect(textarea).toHaveValue('重试一下这条消息')
    // 遇到 CHAT_BUSY 后主动重新订阅同步真实 turnState。
    expect(connection.subscribeChat).toHaveBeenCalledTimes(2)
  })

  it('空态引擎选择器将 Antigravity 放在第一位，且按设备 enabledEngines 过滤已停用的 Agent', async () => {
    const device = makeDevice({
      caps: ['chat'],
      engines: {
        claude: { status: 'ready', activeVersion: '2.1.330' },
        codex: { status: 'ready', activeVersion: '0.172.0' },
        opencode: { status: 'ready', activeVersion: '2.4.2' },
        agy: { status: 'ready', activeVersion: '1.5.18' },
      },
    })
    const { rerender } = render(<ChatColumn {...makeProps({ device })} />)
    const cards = Array.from(document.querySelectorAll('.ecards .ecard')).map(el =>
      el.textContent?.trim(),
    )
    expect(cards).toEqual(['Antigravity', 'Claude', 'Codex', 'OpenCode'])

    // 当该设备仅启用 agy 和 codex 时，不显示已停用的 claude 与 opencode
    rerender(
      <ChatColumn
        {...makeProps({
          device,
          enabledEngines: new Set(['agy', 'codex']),
        })}
      />,
    )
    const filteredCards = Array.from(document.querySelectorAll('.ecards .ecard')).map(el =>
      el.textContent?.trim(),
    )
    expect(filteredCards).toEqual(['Antigravity', 'Codex'])

    // 当该设备停用全部引擎时显示提示与前往配置入口
    rerender(
      <ChatColumn
        {...makeProps({
          device,
          enabledEngines: new Set(),
        })}
      />,
    )
    expect(screen.getByText(/当前设备未启用任何 Agent/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: CHAT_UI.openEngineSettings })).toBeInTheDocument()
  })
})
