import { act, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { makeDevice } from '../../test/fixtures'
import { createWorkspaceState } from '../../state/workspaceState'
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
    ...overrides,
  }
}

afterEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
})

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
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatWidth: 420 } })

    fireEvent.pointerDown(splitter, { clientX: 400 })
    fireEvent.pointerMove(window, { clientX: 900 })
    fireEvent.pointerUp(window)
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { chatWidth: 560 } })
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
})
