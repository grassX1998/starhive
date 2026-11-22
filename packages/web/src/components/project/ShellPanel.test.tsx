import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { SHELL_UI } from '../../copy'
import { iso, makeDevice, makeSession } from '../../test/fixtures'
import { DEFAULT_WORKSPACE_LAYOUT } from '../../state/workspaceState'
import { ShellPanel, type ShellPanelProps } from './ShellPanel'

const DEVICE = makeDevice({ deviceId: 'd-1', hostname: 'alpha' })

function shellA() {
  return makeSession({
    name: 'shell-aaa111-bbb222',
    kind: 'shell',
    cwd: '/home/alpha/projects/starhive',
    createdAt: iso(-120_000),
  })
}

function shellB() {
  return makeSession({
    name: 'shell-ccc333-ddd444',
    kind: 'shell',
    cwd: '/home/alpha/projects/starhive',
    createdAt: iso(-60_000),
  })
}

function makeProps(overrides: Partial<ShellPanelProps> = {}): ShellPanelProps {
  return {
    deviceId: 'd-1',
    projectPath: '/home/alpha/projects/starhive',
    projectName: 'starhive',
    device: DEVICE,
    connection: null,
    connectionOpen: true,
    canWrite: true,
    sessions: [],
    labels: new Map(),
    layout: DEFAULT_WORKSPACE_LAYOUT,
    shellPrefs: { hiddenShells: [], activeShell: null },
    runtime: {},
    workspaceVisible: true,
    onPatch: vi.fn(),
    onCreate: vi.fn(),
    onReconnect: vi.fn(),
    onCloseShell: vi.fn(),
    onShellMenu: vi.fn(),
    ...overrides,
  }
}

function identity(session: ReturnType<typeof makeSession>) {
  return { name: session.name, createdAt: session.createdAt }
}

describe('ShellPanel：底部终端', () => {
  it('「+」直接在项目里新建 shell，不在空态自动创建', () => {
    const props = makeProps()
    const { rerender } = render(<ShellPanel {...props} />)
    expect(props.onCreate).not.toHaveBeenCalled()
    expect(screen.getByText(SHELL_UI.emptyHint)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: SHELL_UI.newShell }))
    expect(props.onCreate).toHaveBeenCalledWith('shell')

    rerender(<ShellPanel {...props} />)
    expect(props.onCreate).toHaveBeenCalledTimes(1)
  })

  it('收起标签只记 hiddenShells 并通知关闭，不结束会话', () => {
    const first = shellA()
    const second = shellB()
    const props = makeProps({
      sessions: [first, second],
      shellPrefs: { hiddenShells: [], activeShell: identity(first) },
    })
    render(<ShellPanel {...props} />)

    const tabList = screen.getByRole('tablist', { name: SHELL_UI.tablist })
    const tabs = within(tabList).getAllByRole('tab')
    expect(tabs).toHaveLength(2)

    fireEvent.click(within(tabs[1] as HTMLElement).getByRole('button', { name: /^收起终端 / }))
    expect(props.onPatch).toHaveBeenCalledWith({
      hiddenShells: [identity(second)],
      activeShell: identity(first),
    })
    expect(props.onCloseShell).toHaveBeenCalledWith(second)
  })

  it('收起后的会话可从「更多」恢复，并激活为当前标签', () => {
    const first = shellA()
    const second = shellB()
    const props = makeProps({
      sessions: [first, second],
      shellPrefs: { hiddenShells: [identity(second)], activeShell: identity(first) },
    })
    render(<ShellPanel {...props} />)

    const tabList = screen.getByRole('tablist', { name: SHELL_UI.tablist })
    expect(within(tabList).getAllByRole('tab')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: SHELL_UI.more(1) }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开 Shell · starhive' }))

    const patch = vi.mocked(props.onPatch).mock.calls.at(-1)?.[0]
    expect(patch).toMatchObject({
      hiddenShells: [],
      activeShell: identity(second),
      layout: { shellCollapsed: false },
    })
  })

  it('折叠后保留标签条，只显示展开按钮', () => {
    const first = shellA()
    const props = makeProps({
      sessions: [first],
      shellPrefs: { hiddenShells: [], activeShell: identity(first) },
      layout: { ...DEFAULT_WORKSPACE_LAYOUT, shellCollapsed: true },
    })
    render(<ShellPanel {...props} />)

    expect(screen.getByRole('tablist', { name: SHELL_UI.tablist })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: SHELL_UI.expand }))
    expect(props.onPatch).toHaveBeenCalledWith({ layout: { shellCollapsed: false } })
  })

  it('类型菜单列出 Claude / OpenCode / Antigravity / Codex，点击直接创建对应 tmux 会话', () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      tools: { claude: true, opencode: true, agy: true, codex: false },
    })
    const props = makeProps({ device })
    render(<ShellPanel {...props} />)

    fireEvent.click(screen.getByRole('button', { name: SHELL_UI.engineMenu }))
    const menu = screen.getByRole('menu', { name: SHELL_UI.engineMenu })
    expect(within(menu).getByRole('menuitem', { name: SHELL_UI.create('Claude') })).toBeEnabled()
    expect(within(menu).getByRole('menuitem', { name: SHELL_UI.create('OpenCode') })).toBeEnabled()
    expect(within(menu).getByRole('menuitem', { name: SHELL_UI.create('Antigravity') })).toBeEnabled()
    expect(within(menu).getByRole('menuitem', { name: /Codex/ })).toBeDisabled()

    fireEvent.click(within(menu).getByRole('menuitem', { name: SHELL_UI.create('Antigravity') }))
    expect(props.onCreate).toHaveBeenCalledWith('agy')
  })
})
