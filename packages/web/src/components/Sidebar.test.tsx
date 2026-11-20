import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { DeviceSummary } from '@starhive/protocol'

import { makeDevice } from '../test/fixtures'
import { Sidebar, type SidebarProps } from './Sidebar'

function makeProps(device: DeviceSummary, overrides: Partial<SidebarProps> = {}): SidebarProps {
  return {
    devices: [device],
    sessions: { 'd-1': [] },
    expanded: { 'd-1': true },
    tabs: [],
    activeTab: null,
    newDeviceIds: [],
    updates: [],
    ackedUpdates: [],
    availableVersionFor: () => undefined,
    connection: 'open',
    now: Date.now(),
    canWrite: true,
    onToggleDevice: vi.fn(),
    onOpenSession: vi.fn(),
    onNewSession: vi.fn(),
    onOpenFolder: vi.fn(),
    onNewChat: vi.fn(),
    onActivateTab: vi.fn(),
    onUnsupported: vi.fn(),
    onDeviceInfo: vi.fn(),
    onDeviceMenu: vi.fn(),
    onSessionMenu: vi.fn(),
    onDeviceUpdate: vi.fn(),
    onClearNew: vi.fn(),
    onAddDevice: vi.fn(),
    onSettings: vi.fn(),
    onPalette: vi.fn(),
    ...overrides,
  }
}

describe('Sidebar 一步发起与老设备降级', () => {
  it('缺少 fs/chat 能力的旧设备置灰，点击给出人话提示', () => {
    const device = makeDevice({ deviceId: 'd-1', hostname: 'glu-research' })
    const props = makeProps(device)
    render(<Sidebar {...props} />)
    const bar = screen.getByRole('group', { name: 'glu-research 的快捷新建' })
    const folder = within(bar).getByRole('button', { name: /文件夹/ })
    const chat = within(bar).getByRole('button', { name: /对话/ })

    expect(folder).toHaveAttribute('aria-disabled', 'true')
    expect(folder).toHaveAttribute('title', '这台设备需要更新')
    expect(chat).toHaveAttribute('aria-disabled', 'true')

    fireEvent.click(folder)
    expect(props.onUnsupported).toHaveBeenCalledWith(
      'glu-research 版本较旧，更新后即可使用文件夹',
    )
    fireEvent.click(chat)
    expect(props.onUnsupported).toHaveBeenCalledWith(
      'glu-research 版本较旧，更新后即可使用图形对话',
    )
  })

  it('有 fs 能力时「文件夹」一步打开；chat 能力缺失时「对话」仍置灰', () => {
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git'] })
    const props = makeProps(device)
    render(<Sidebar {...props} />)
    const bar = screen.getByRole('group', { name: 'alpha 的快捷新建' })
    const folder = within(bar).getByRole('button', { name: /文件夹/ })
    expect(folder).toHaveAttribute('aria-disabled', 'false')
    fireEvent.click(folder)
    expect(props.onOpenFolder).toHaveBeenCalledWith('d-1')
    expect(within(bar).getByRole('button', { name: /对话/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })

  it('有 chat 能力但引擎未安装时，对话菜单单项置灰并说明未安装', () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      caps: ['fs', 'git', 'chat'],
      tools: { claude: true, codex: false, opencode: false },
    })
    const props = makeProps(device)
    render(<Sidebar {...props} />)
    const bar = screen.getByRole('group', { name: 'alpha 的快捷新建' })
    fireEvent.click(within(bar).getByRole('button', { name: /对话/ }))
    const menu = screen.getByRole('menu', { name: '对话引擎' })
    expect(within(menu).getByRole('menuitem', { name: /Claude/ })).toBeEnabled()
    expect(within(menu).getByRole('menuitem', { name: /Codex/ })).toBeDisabled()
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Claude/ }))
    expect(props.onNewChat).toHaveBeenCalledWith('d-1', 'claude')
  })

  it('离线设备入口给出离线提示，不误报需要更新', () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      status: 'offline',
      caps: ['fs', 'git', 'chat'],
    })
    const props = makeProps(device)
    render(<Sidebar {...props} />)
    const bar = screen.getByRole('group', { name: 'alpha 的快捷新建' })
    const folder = within(bar).getByRole('button', { name: /文件夹/ })
    expect(folder).toHaveAttribute('title', '设备离线，恢复后再试')
    fireEvent.click(folder)
    expect(props.onUnsupported).toHaveBeenCalledWith('设备离线，恢复后再试')
  })
})
