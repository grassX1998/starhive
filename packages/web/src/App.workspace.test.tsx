import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { workspaceStorageKey } from './state/persistence'
import { projectKey } from './state/projects'
import { iso, makeDevice, makeSession } from './test/fixtures'
import { createFakeApi, renderApp, subscribe, waitForMain } from './test/harness'

const PROJECT_A = '/home/alpha/projects/starhive'
const DEVICE = makeDevice({ deviceId: 'd-1', hostname: 'alpha', home: '/home/alpha' })

describe('项目布局持久化', () => {
  it('折叠对话列写入本项目的 localStorage，重开界面后恢复', async () => {
    const api = createFakeApi({
      devices: [DEVICE],
      sessions: { 'd-1': [makeSession({ cwd: PROJECT_A })] },
      projects: [{ deviceId: 'd-1', path: PROJECT_A, addedAt: '2026-11-20T00:00:00.000Z' }],
    })
    const first = renderApp(api)
    await waitForMain()
    await subscribe(first.sockets, [DEVICE])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    await within(sidebar).findByText('starhive', { selector: '.lbl' })
    fireEvent.click(await screen.findByRole('button', { name: '收起对话列' }))

    const key = projectKey('d-1', PROJECT_A)
    await waitFor(() => {
      const raw = window.localStorage.getItem(workspaceStorageKey(key))
      expect(raw).not.toBeNull()
      expect(JSON.parse(raw as string).layout.chatCollapsed).toBe(true)
    })

    cleanup()
    const second = renderApp(api)
    await waitForMain()
    await subscribe(second.sockets, [DEVICE])

    await waitFor(() => expect(document.querySelector('.chat-col.rail')).not.toBeNull())
    expect(screen.queryByRole('button', { name: '收起对话列' })).not.toBeInTheDocument()
  })

  it('点击侧栏项目加号新建 chat 后，对话列直接切换到新增的 chat session 而不回退到旧会话', async () => {
    const chatDevice = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      home: '/home/alpha',
      caps: ['fs', 'git', 'chat'],
      tools: { claude: true, codex: true, opencode: true, agy: true },
      engines: {
        claude: { status: 'ready' },
        codex: { status: 'ready' },
        opencode: { status: 'ready' },
        agy: { status: 'ready', activeVersion: '1.5.14' },
      },
    })
    const existingChat = {
      chatId: 'oldchat00001',
      engine: 'agy' as const,
      cwd: PROJECT_A,
      mode: 'default',
      title: '旧会话',
      turnState: 'running' as const,
      pendingApprovals: 0,
      createdAt: iso(-60_000),
      updatedAt: iso(-10_000),
      lastSeq: 2,
    }
    const api = createFakeApi({
      devices: [chatDevice],
      sessions: { 'd-1': [] },
      projects: [{ deviceId: 'd-1', path: PROJECT_A, addedAt: '2026-11-20T00:00:00.000Z' }],
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [chatDevice])

    // 响应初始的 chat.list（useDeviceChats 与 ChatColumn 各发一次）。
    await waitFor(() => expect(socket.pending('chat.list')).toBeDefined())
    await act(async () => {
      while (socket.pending('chat.list') !== undefined) {
        socket.respond('chat.list', { chats: [existingChat] })
      }
    })

    // 初始位于项目本身时直接展示 Project Host Agent；点击侧栏「旧会话」切入该会话。
    expect(screen.getByTestId('project-host-agent-view')).toBeInTheDocument()
    expect(screen.queryByTestId('open-host-agent-btn')).toBeNull()
    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.click(within(sidebar).getByText('旧会话'))
    await waitFor(() =>
      expect(
        socket.requests().some(
          frame => frame.op === 'chat.subscribe' && frame.body.chatId === existingChat.chatId,
        ),
      ).toBe(true),
    )

    // 点击侧栏 starhive 项目右侧「+」新建 Antigravity 会话。
    fireEvent.click(within(sidebar).getByRole('button', { name: '在 starhive 中新建对话' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Antigravity' }))

    await waitFor(() => expect(socket.pending('chat.create')).toBeDefined())
    const newChatId = 'newchat00002'
    await act(async () => {
      socket.respond('chat.create', { chatId: newChatId })
    })

    // 即使后续 chat.list 尚未返回，对话列也已直接切换到并订阅新会话，且 activeChatId 未回退。
    await waitFor(() =>
      expect(
        socket.requests().some(
          frame => frame.op === 'chat.subscribe' && frame.body.chatId === newChatId,
        ),
      ).toBe(true),
    )
    const key = projectKey('d-1', PROJECT_A)
    const stored = JSON.parse(window.localStorage.getItem(workspaceStorageKey(key)) ?? '{}')
    expect(stored.activeChatId).toBe(newChatId)

    // 点击侧栏项目行回到 Project Host Agent，点击设备行切到 Device Host Agent。
    fireEvent.click(within(sidebar).getByRole('treeitem', { name: /^starhive/ }))
    await waitFor(() => expect(screen.getByTestId('project-host-agent-view')).toBeInTheDocument())
    fireEvent.click(within(sidebar).getByRole('treeitem', { name: /^alpha/ }))
    await waitFor(() => expect(screen.getByTestId('device-host-agent-view')).toBeInTheDocument())
  })
})
