import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { makeDevice, makeSession, iso } from '../../test/fixtures'
import { createWorkspaceState } from '../../state/workspaceState'
import { terminalKey } from '../../state/terminalKey'
import { ProjectWorkspace, type ProjectWorkspaceHandle, type ProjectWorkspaceProps } from './ProjectWorkspace'

vi.mock('../editor/EditorWorkspace', async () => {
  const React = await import('react')
  const Mock = React.forwardRef(function MockEditor(
    props: {
      tab: { rootPath: string }
      baseBranch?: string
      treeCollapsed?: boolean
      treeWidth?: number
      active?: boolean
      onToast: (message: string) => void
    },
    ref: import('react').ForwardedRef<unknown>,
  ) {
    React.useImperativeHandle(ref, () => ({
      requestCloseActive: () => props.onToast('close-active'),
      listFiles: () => [],
      getAttachment: () => null,
      openFile: () => undefined,
      openDiff: () => undefined,
      openChildSession: () => undefined,
    }))
    return React.createElement('div', {
      'data-testid': 'editor-ws',
      'data-root': props.tab.rootPath,
      'data-base-branch': props.baseBranch ?? '',
      'data-tree-collapsed': String(props.treeCollapsed),
      'data-tree-width': String(props.treeWidth),
      'data-active': String(props.active),
    })
  })
  return { EditorWorkspace: Mock }
})

function makeProps(overrides: Partial<ProjectWorkspaceProps> = {}): ProjectWorkspaceProps {
  return {
    projectKey: 'd-1\u0000/home/alpha/projects/starhive',
    project: {
      deviceId: 'd-1',
      path: '/home/alpha/projects/starhive',
      addedAt: '2026-11-20T00:00:00.000Z',
    },
    deviceId: 'd-1',
    path: '/home/alpha/projects/starhive',
    name: 'starhive',
    device: makeDevice({
      caps: ['fs', 'git', 'chat'],
      tools: { claude: true, codex: true, opencode: true },
    }),
    scene: createWorkspaceState(),
    sessions: [],
    projects: [
      {
        deviceId: 'd-1',
        path: '/home/alpha/projects/starhive',
        addedAt: '2026-11-20T00:00:00.000Z',
      },
    ],
    labels: new Map(),
    runtime: {},
    connection: null,
    connectionOpen: true,
    canWrite: true,
    sidebarVisible: true,
    active: true,
    onPatch: vi.fn(),
    onDirtyChange: vi.fn(),
    registerGuard: vi.fn(),
    onToast: vi.fn(),
    onCreateShell: vi.fn(),
    onReconnect: vi.fn(),
    onShellMenu: vi.fn(),
    onShowSidebar: vi.fn(),
    onDeviceUpdate: vi.fn(),
    onOpenUpdates: vi.fn(),
    onOpenEngineSettings: vi.fn(),
    ...overrides,
  }
}

afterEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
})

function makeConnection(): UiConnection {
  return {
    subscribe: () => () => undefined,
    writeTerminal: vi.fn(),
    resizeTerminal: vi.fn(),
    addTerminal: vi.fn(),
    attachTerminal: vi.fn(),
    detachTerminal: vi.fn(),
  } as unknown as UiConnection
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

describe('ProjectWorkspace：布局与折叠', () => {
  it('对话列可收起、可展开，并把布局写回 onPatch', () => {
    const props = makeProps()
    const { container, rerender } = render(<ProjectWorkspace {...props} />)
    expect(container.querySelector('.chat-col.rail')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /收起对话列/ }))
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatCollapsed: true } })

    rerender(
      <ProjectWorkspace
        {...props}
        scene={createWorkspaceState({ layout: { chatCollapsed: true } })}
      />,
    )
    const rail = container.querySelector('.chat-col.rail')
    expect(rail).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '展开对话' }))
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatCollapsed: false } })
  })

  it('⌥E / ⌥J 对应的句柄切换文件树与 shell，布局来自当前现场', () => {
    const ref = createRef<ProjectWorkspaceHandle>()
    const props = makeProps({ scene: createWorkspaceState({ layout: { treeCollapsed: true } }) })
    render(<ProjectWorkspace {...props} ref={ref} />)

    act(() => ref.current?.toggleTree())
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { treeCollapsed: false } })

    act(() => ref.current?.toggleShell())
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { shellCollapsed: true } })

    const editor = screen.getByTestId('editor-ws')
    expect(editor).toHaveAttribute('data-tree-collapsed', 'true')
    expect(editor).toHaveAttribute('data-tree-width', '360')
  })

  it('拖动对话列分隔条写回新宽度，并遵守上下限', () => {
    const props = makeProps()
    render(<ProjectWorkspace {...props} />)
    const splitter = screen.getByRole('separator', { name: '调整对话列宽度' })

    fireEvent.pointerDown(splitter, { clientX: 400 })
    fireEvent.pointerMove(window, { clientX: 460 })
    fireEvent.pointerUp(window)
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatWidth: 625 } })

    fireEvent.pointerDown(splitter, { clientX: 400 })
    fireEvent.pointerMove(window, { clientX: 900 })
    fireEvent.pointerUp(window)
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatWidth: 820 } })
  })

  it('视口 <760 时切成对话/文件/终端单列切换', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 700 })
    render(<ProjectWorkspace {...makeProps()} />)

    const seg = screen.getByRole('tablist', { name: '工作区视图' })
    expect(seg).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '对话' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('tab', { name: '终端' }))
    expect(screen.getByRole('tab', { name: '终端' })).toHaveAttribute('aria-selected', 'true')
  })

  it('窄屏非终端页不挂载 xterm；切到终端页才 attach，离开即 detach', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 700 })
    const shell = makeSession({ name: 'shell-aaa111-bbb222', kind: 'shell', createdAt: iso(-1000) })
    const connection = makeConnection()
    const key = terminalKey('d-1', shell.name)
    render(
      <ProjectWorkspace
        {...makeProps({
          connection,
          sessions: [shell],
          scene: createWorkspaceState({
            activeShell: { name: shell.name, createdAt: shell.createdAt },
          }),
        })}
      />,
    )
    await flush()

    // 默认停在对话页：shell 被 CSS 隐藏，不能实例化 xterm，也不能发尺寸。
    expect(connection.attachTerminal).not.toHaveBeenCalled()
    expect(connection.resizeTerminal).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('tab', { name: '终端' }))
    await waitFor(() => expect(connection.attachTerminal).toHaveBeenCalledWith(key))
    await flush()

    fireEvent.click(screen.getByRole('tab', { name: '文件' }))
    await flush()
    expect(connection.detachTerminal).toHaveBeenCalledWith(key)
    expect(connection.attachTerminal).toHaveBeenCalledTimes(1)
  })

  it('非活跃项目不保持可见终端，切走后 detach', async () => {
    const shell = makeSession({ name: 'shell-aaa111-bbb222', kind: 'shell', createdAt: iso(-1000) })
    const connection = makeConnection()
    const key = terminalKey('d-1', shell.name)
    const props = makeProps({
      connection,
      sessions: [shell],
      scene: createWorkspaceState({
        activeShell: { name: shell.name, createdAt: shell.createdAt },
      }),
    })
    const { rerender } = render(<ProjectWorkspace {...props} active />)
    await waitFor(() => expect(connection.attachTerminal).toHaveBeenCalledWith(key))
    await flush()

    rerender(<ProjectWorkspace {...props} active={false} />)
    await flush()
    expect(connection.detachTerminal).toHaveBeenCalledWith(key)
  })

  it('项目下的全部终端会话（含非 shell 类型）都归入底部终端，不在左侧对话列显示', async () => {
    const shell = makeSession({ name: 'shell-1', kind: 'shell', createdAt: iso(-2000) })
    const claudeTerm = makeSession({ name: 'claude-1', kind: 'claude', createdAt: iso(-1000) })
    const connection = makeConnection()
    render(
      <ProjectWorkspace
        {...makeProps({
          connection,
          sessions: [shell, claudeTerm],
          scene: createWorkspaceState({
            activeShell: { name: shell.name, createdAt: shell.createdAt },
          }),
        })}
      />,
    )
    await flush()

    const shellTabs = screen.getByRole('tablist', { name: '项目终端' })
    expect(shellTabs.textContent).toContain('shell-1')
    expect(shellTabs.textContent).toContain('claude-1')

    const chatCol = screen.getByRole('complementary', { name: '对话' })
    expect(chatCol.textContent).not.toContain('或使用终端模式')
  })

  it('切换 Task A / Task B / 主目录 Session 时严格隔离 EditorWorkspace、作用域条与底部 ShellPanel', async () => {
    const primary = '/home/alpha/projects/starhive'
    const wtA = '/wt/a'
    const wtB = '/wt/b'
    const shellMain = makeSession({ name: 'shell-main', cwd: primary, createdAt: iso(-3000) })
    const shellA = makeSession({ name: 'shell-a', cwd: wtA, createdAt: iso(-2000) })
    const shellB = makeSession({ name: 'shell-b', cwd: wtB, createdAt: iso(-1000) })
    const chats = [
      {
        chatId: 't-a',
        engine: 'claude' as const,
        cwd: wtA,
        mode: 'default' as const,
        title: 'Task A',
        kind: 'task' as const,
        projectPath: primary,
        worktree: { path: wtA, branch: 'feat/a', baseBranch: 'main', managed: true },
        turnState: 'idle' as const,
        pendingApprovals: 0,
        createdAt: iso(-3000),
        updatedAt: iso(-1000),
        lastSeq: 1,
      },
      {
        chatId: 't-b',
        engine: 'claude' as const,
        cwd: wtB,
        mode: 'default' as const,
        title: 'Task B',
        kind: 'task' as const,
        projectPath: primary,
        worktree: { path: wtB, branch: 'feat/b', baseBranch: 'dev', managed: true },
        turnState: 'idle' as const,
        pendingApprovals: 0,
        createdAt: iso(-2000),
        updatedAt: iso(-1000),
        lastSeq: 1,
      },
      {
        chatId: 's-1',
        engine: 'claude' as const,
        cwd: primary,
        mode: 'default' as const,
        title: 'Main Session',
        kind: 'session' as const,
        turnState: 'idle' as const,
        pendingApprovals: 0,
        createdAt: iso(-1000),
        updatedAt: iso(-500),
        lastSeq: 1,
      },
    ]
    const connection = {
      ...makeConnection(),
      listChats: vi.fn(async () => ({ chats })),
      subscribeChat: vi.fn(async (_deviceId: string, chatId: string) => ({
        subscriptionId: `sub-${chatId}`,
        summary: chats.find(c => c.chatId === chatId) ?? chats[0]!,
        replayTo: 0,
      })),
      unsubscribeChat: vi.fn(async () => undefined),
      catalogChat: vi.fn(async () => ({
        engine: 'claude',
        features: [],
        models: [],
        modes: ['default'],
        current: { mode: 'default', model: 'sonnet' },
        mcps: [],
      })),
      gitMergeCheck: vi.fn(async () => ({
        merged: false,
        isAncestor: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
      })),
    } as unknown as UiConnection
    const onCreateShell = vi.fn()
    const wsRef = createRef<ProjectWorkspaceHandle>()
    const baseProps = makeProps({
      connection,
      deviceSessions: [shellMain, shellA, shellB],
      sessions: [shellMain],
      projectChats: chats,
      onCreateShell,
    })

    const { rerender } = render(
      <ProjectWorkspace
        {...baseProps}
        ref={wsRef}
        scene={createWorkspaceState({ activeChatId: 't-a' })}
      />,
    )
    await flush()

    const editor = screen.getByTestId('editor-ws')
    expect(editor).toHaveAttribute('data-root', wtA)
    expect(editor).toHaveAttribute('data-base-branch', 'main')
    // 左侧 ChatColumn 展开时已由 TaskContextBar 展示 Worktree 上下文，右侧不重复渲染作用域条
    expect(screen.queryByRole('status', { name: '当前工作区作用域' })).toBeNull()

    // 折叠对话列后，右侧作用域条显式补位展示 Task Worktree 与分支
    rerender(
      <ProjectWorkspace
        {...baseProps}
        ref={wsRef}
        scene={createWorkspaceState({ activeChatId: 't-a', layout: { chatCollapsed: true } })}
      />,
    )
    await flush()
    const scopeBar = screen.getByRole('status', { name: '当前工作区作用域' })
    expect(scopeBar.textContent).toContain('Task Worktree')
    expect(scopeBar.textContent).toContain('feat/a')

    rerender(
      <ProjectWorkspace
        {...baseProps}
        ref={wsRef}
        scene={createWorkspaceState({ activeChatId: 't-a' })}
      />,
    )
    await flush()

    let shellTabs = screen.getByRole('tablist', { name: '项目终端' })
    expect(shellTabs.textContent).toContain('shell-a')
    expect(shellTabs.textContent).not.toContain('shell-main')
    expect(shellTabs.textContent).not.toContain('shell-b')

    act(() => {
      wsRef.current?.createShell()
    })
    expect(onCreateShell).toHaveBeenCalledWith('shell', wtA)

    rerender(
      <ProjectWorkspace
        {...baseProps}
        ref={wsRef}
        scene={createWorkspaceState({ activeChatId: 't-b' })}
      />,
    )
    await flush()

    expect(screen.getByTestId('editor-ws')).toHaveAttribute('data-root', wtB)
    expect(screen.getByTestId('editor-ws')).toHaveAttribute('data-base-branch', 'dev')
    shellTabs = screen.getByRole('tablist', { name: '项目终端' })
    expect(shellTabs.textContent).toContain('shell-b')
    expect(shellTabs.textContent).not.toContain('shell-a')
    expect(shellTabs.textContent).not.toContain('shell-main')

    rerender(
      <ProjectWorkspace
        {...baseProps}
        ref={wsRef}
        scene={createWorkspaceState({ activeChatId: 's-1' })}
      />,
    )
    await flush()

    expect(screen.getByTestId('editor-ws')).toHaveAttribute('data-root', primary)
    expect(screen.getByTestId('editor-ws')).toHaveAttribute('data-base-branch', '')
    expect(screen.getByRole('status', { name: '当前工作区作用域' }).textContent).toContain('项目主目录')
    shellTabs = screen.getByRole('tablist', { name: '项目终端' })
    expect(shellTabs.textContent).toContain('shell-main')
    expect(shellTabs.textContent).not.toContain('shell-a')
    expect(shellTabs.textContent).not.toContain('shell-b')
  })
})
