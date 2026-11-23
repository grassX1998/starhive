import { act, fireEvent, render, screen } from '@testing-library/react'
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
    props: { treeCollapsed?: boolean; treeWidth?: number; active?: boolean; onToast: (message: string) => void },
    ref: import('react').ForwardedRef<unknown>,
  ) {
    React.useImperativeHandle(ref, () => ({ requestCloseActive: () => props.onToast('close-active') }))
    return React.createElement('div', {
      'data-testid': 'editor-ws',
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
    expect(editor).toHaveAttribute('data-tree-width', '236')
  })

  it('拖动对话列分隔条写回新宽度，并遵守上下限', () => {
    const props = makeProps()
    render(<ProjectWorkspace {...props} />)
    const splitter = screen.getByRole('separator', { name: '调整对话列宽度' })

    fireEvent.pointerDown(splitter, { clientX: 400 })
    fireEvent.pointerMove(window, { clientX: 460 })
    fireEvent.pointerUp(window)
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatWidth: 580 } })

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
    await flush()
    expect(connection.attachTerminal).toHaveBeenCalledWith(key)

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
    await flush()
    expect(connection.attachTerminal).toHaveBeenCalledWith(key)

    rerender(<ProjectWorkspace {...props} active={false} />)
    await flush()
    expect(connection.detachTerminal).toHaveBeenCalledWith(key)
  })

  it('AI 终端会话归入左侧对话列，底部终端只显示普通 shell', async () => {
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
            activeChatTerminal: { name: claudeTerm.name, createdAt: claudeTerm.createdAt },
          }),
        })}
      />,
    )
    await flush()

    const shellTabs = screen.getByRole('tablist', { name: '项目终端' })
    expect(shellTabs.textContent).toContain('shell-1')
    expect(shellTabs.textContent).not.toContain('claude-1')

    const chatCol = screen.getByRole('complementary', { name: '对话' })
    expect(chatCol.textContent).toContain('Claude')
    expect(chatCol.textContent).toContain('终端')
  })
})
