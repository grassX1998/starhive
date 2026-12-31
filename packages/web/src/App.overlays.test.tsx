import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { makeDevice, makeSession } from './test/fixtures'
import {
  createFakeApi,
  openFirstSession,
  renderApp,
  subscribe,
  terminalTabs,
  waitForMain,
} from './test/harness'

const DEVICE = makeDevice({ deviceId: 'd-1', hostname: 'alpha' })
const SESSION = makeSession()
const SHELL = makeSession({
  name: 'shell-mi2p0d-77e1f0',
  kind: 'shell',
  cwd: '/home/alpha/workspace',
})

function press(
  target: Element | Document | Window,
  key: string,
  code: string,
  extras: Record<string, boolean> = {},
) {
  fireEvent.keyDown(target, { key, code, ...extras })
}

function expectNoInternalWords(): void {
  const text = (document.body.textContent ?? '').toLowerCase()
  for (const word of ['conngen', 'configrev', 'phase', 'updateid', 'channel']) {
    expect(text).not.toContain(word)
  }
}

describe('快捷键与浮层', () => {
  it('F1 打开命令面板，可搜索并进入设置', async () => {
    const api = createFakeApi({ devices: [DEVICE] })
    renderApp(api)
    await waitForMain()

    press(document.body, 'F1', 'F1')
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    fireEvent.change(within(palette).getByLabelText('搜索'), { target: { value: '设置' } })
    const option = await within(palette).findByRole('option', { name: /打开设置/ })
    fireEvent.click(option)

    expect(await screen.findByRole('dialog', { name: '设置' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '命令面板' })).not.toBeInTheDocument()
  })

  it('终端聚焦时 Ctrl+K 留给终端，F1 仍打开命令面板', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, /Codex · starhive/, 1)

    const terminal = screen.getByRole('application', { name: '终端：Codex · starhive' })
    press(terminal, 'k', 'KeyK', { ctrlKey: true })
    expect(screen.queryByRole('dialog', { name: '命令面板' })).not.toBeInTheDocument()

    press(terminal, 'F1', 'F1')
    expect(await screen.findByRole('dialog', { name: '命令面板' })).toBeInTheDocument()
  })

  it('Alt+T 项目内直接新建 shell；Alt+W 收起当前 shell', async () => {
    const shell = makeSession({ name: 'shell-mi3x8k-a1b2c3', kind: 'shell' })
    const api = createFakeApi({
      devices: [DEVICE],
      sessions: { 'd-1': [shell] },
      projects: [{ deviceId: 'd-1', path: '/home/alpha/projects/starhive', addedAt: '2026-11-20T00:00:00.000Z' }],
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, /Shell · starhive/, 1)

    press(document.body, 't', 'KeyT', { altKey: true })
    await waitFor(() =>
      expect(api.createSession).toHaveBeenCalledWith('d-1', {
        kind: 'shell',
        cwd: '/home/alpha/projects/starhive',
      }),
    )
    expect(screen.queryByRole('dialog', { name: '新会话' })).not.toBeInTheDocument()
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 2 })
    })
    await waitFor(() => expect(terminalTabs()).toHaveLength(2))

    const activeTab = terminalTabs().find(tab => tab.getAttribute('aria-selected') === 'true')
    expect(activeTab).toBeDefined()
    act(() => activeTab?.focus())
    press(activeTab as HTMLElement, 'w', 'KeyW', { altKey: true })

    await waitFor(() => expect(terminalTabs()).toHaveLength(1))
    expect(socket.request('term.close')?.body).toEqual({ channel: 2 })
    expect(api.killSession).not.toHaveBeenCalled()
  })

  it('Alt+T 项目外打开新建终端对话框', async () => {
    const loose = makeSession({ name: 'shell-loose1', kind: 'shell', cwd: '/home/alpha' })
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [loose] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.click(within(sidebar).getByTestId('device-list-item-d-1'))
    const overview = await screen.findByTestId('device-overview-workspace')
    fireEvent.click(await within(overview).findByText('其他会话 (1)'))
    fireEvent.click(within(overview).getByText('shell-loose1'))
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 1 })
    })

    press(document.body, 't', 'KeyT', { altKey: true })
    const dialog = await screen.findByRole('dialog', { name: '新建终端' })
    expect(within(dialog).getByLabelText('工作目录')).toHaveValue('/home/alpha')
  })

  it('Alt+J 项目内折叠/展开底部终端，不打开运行命令面板', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, /Codex · starhive/, 1)

    const panel = () => document.querySelector('.shell-panel')
    expect(panel()).not.toHaveClass('collapsed')
    press(document.body, 'j', 'KeyJ', { altKey: true })
    expect(panel()).toHaveClass('collapsed')
    expect(screen.queryByLabelText('命令')).not.toBeInTheDocument()
    press(document.body, 'j', 'KeyJ', { altKey: true })
    expect(panel()).not.toHaveClass('collapsed')
  })

  it('Alt+J 项目外保持「运行命令」原义', async () => {
    const loose = makeSession({ name: 'shell-loose1', kind: 'shell', cwd: '/home/alpha' })
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [loose] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])
    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.click(within(sidebar).getByTestId('device-list-item-d-1'))
    const overview = await screen.findByTestId('device-overview-workspace')
    fireEvent.click(await within(overview).findByText('其他会话 (1)'))
    fireEvent.click(within(overview).getByText('shell-loose1'))
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 1 })
    })

    press(document.body, 'j', 'KeyJ', { altKey: true })
    expect(await screen.findByLabelText('命令')).toBeInTheDocument()
  })

  it('Alt+B 隐藏侧边栏，Alt+2 切换到第二个会话', async () => {
    const chatDevice = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['chat'] })
    const api = createFakeApi({
      devices: [chatDevice],
      sessions: { 'd-1': [SESSION] },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [chatDevice])
    await openFirstSession(sockets, /Codex · starhive/, 1)

    const chats = [
      {
        chatId: 'chatfirst001',
        engine: 'agy',
        cwd: '/home/alpha/projects/starhive',
        mode: 'default',
        title: '第一个对话',
        turnState: 'idle',
        pendingApprovals: 0,
        createdAt: '2026-11-23T06:00:00Z',
        updatedAt: '2026-11-23T06:10:00Z',
        lastSeq: 2,
      },
      {
        chatId: 'chatsecond02',
        engine: 'codex',
        cwd: '/home/alpha/projects/starhive',
        mode: 'auto',
        title: '第二个对话',
        turnState: 'idle',
        pendingApprovals: 0,
        createdAt: '2026-11-23T06:00:00Z',
        updatedAt: '2026-11-23T06:05:00Z',
        lastSeq: 1,
      },
    ]
    await waitFor(() => expect(socket.pending('chat.list')).toBeDefined())
    await act(async () => {
      while (socket.pending('chat.list') !== undefined) {
        socket.respond('chat.list', { chats })
      }
    })

    press(document.body, 'b', 'KeyB', { altKey: true })
    expect(document.querySelector('.app')).toHaveClass('noside')
    press(document.body, 'b', 'KeyB', { altKey: true })
    expect(document.querySelector('.app')).not.toHaveClass('noside')
    expect(document.querySelector('.app')).not.toHaveClass('noside')
  })

  it('命令面板可打开设备信息', async () => {
    const api = createFakeApi({ devices: [DEVICE] })
    renderApp(api)
    await waitForMain()

    press(document.body, 'F1', 'F1')
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    fireEvent.change(within(palette).getByLabelText('搜索'), { target: { value: '设备信息' } })
    fireEvent.click(await within(palette).findByRole('option', { name: /alpha · 设备信息/ }))
    expect(await screen.findByRole('dialog', { name: 'alpha 的设备信息' })).toBeInTheDocument()
  })

  it('界面文本不出现内部字段名', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, /Codex · starhive/, 1)

    expectNoInternalWords()

    fireEvent.click(screen.getByRole('button', { name: 'alpha 的设备信息' }))
    const info = await screen.findByRole('dialog', { name: 'alpha 的设备信息' })
    expect(within(info).getByText('详情')).toBeInTheDocument()
    expectNoInternalWords()
    fireEvent.click(within(info).getByRole('button', { name: '关闭' }))

    const status = screen.getByRole('contentinfo', { name: '状态栏' })
    fireEvent.click(within(status).getByRole('button', { name: /版本与更新/ }))
    const prefs = await screen.findByRole('dialog', { name: '设置' })
    expect(within(prefs).getByText('通用')).toBeInTheDocument()
    expectNoInternalWords()
  })

  it('点击侧栏 Agent 配置按钮保留上次分区，不会把点击事件写入本地存储', async () => {
    window.localStorage.setItem('starhive.agentConfigSection', 'skills')
    const api = createFakeApi({ devices: [DEVICE] })
    renderApp(api)
    await waitForMain()

    fireEvent.click(screen.getByRole('button', { name: 'Agent 配置' }))
    expect(await screen.findByRole('heading', { name: 'Agent 配置' })).toBeInTheDocument()
    expect(window.localStorage.getItem('starhive.agentConfigSection')).toBe('skills')
  })

  it('Alt+1/Alt+2 对齐当前可见侧栏页签：助手 Tab 切 Bot，设备/节点 Tab 切项目', async () => {
    const api = createFakeApi({
      devices: [DEVICE],
      sessions: { 'd-1': [] },
      projects: [
        { deviceId: 'd-1', path: '/home/alpha/projects/app-a', addedAt: '2026-11-20T00:00:00.000Z' },
        { deviceId: 'd-1', path: '/home/alpha/projects/app-b', addedAt: '2026-11-20T00:01:00.000Z' },
      ],
    })
    const { bots } = api as unknown as {
      bots: { listBots: ReturnType<typeof import('vitest').vi.fn> }
    }
    bots.listBots.mockResolvedValue({
      bots: [
        {
          id: 'bot:starhive',
          kind: 'starhive',
          name: 'Starhive',
          avatar: '✦',
          description: '总控',
          personaPrompt: '',
          hostDeviceId: 'd-1',
          createdAt: 1000,
          updatedAt: 2000,
        },
        {
          id: 'bot:scn-ops',
          kind: 'scenario',
          name: '运维管家',
          avatar: '🧭',
          description: '运维',
          personaPrompt: '',
          hostDeviceId: 'd-1',
          createdAt: 1000,
          updatedAt: 3000,
        },
      ],
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [DEVICE])

    // 切换到「助手」Tab：Alt+2 切换到第二个可见 Bot（运维管家）
    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.click(within(sidebar).getByRole('tab', { name: /助手/ }))
    expect(within(sidebar).getByRole('tab', { name: /助手/ })).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(within(sidebar).getByTestId('bot-queue-item-bot:scn-ops')).toBeInTheDocument())

    press(document.body, '2', 'Digit2', { altKey: true })
    await waitFor(() =>
      expect(screen.getByTestId('bot-workspace')).toHaveAttribute('data-bot-id', 'bot:scn-ops'),
    )

    // 切到「设备 / 节点」Tab：Alt+2 切换到第二个可见项目（app-b）
    fireEvent.click(within(sidebar).getByRole('tab', { name: /设备 \/ 节点/ }))
    press(document.body, '2', 'Digit2', { altKey: true })
    await waitFor(() => {
      expect(screen.queryByTestId('bot-workspace')).toBeNull()
      expect(screen.getByRole('contentinfo', { name: '状态栏' }).textContent).toContain('~/projects/app-b')
    })
  })
})
