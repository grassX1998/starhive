import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { DeviceSummary, Project } from '@starhive/protocol'

import { makeDevice } from '../test/fixtures'
import { projectKey } from '../state/projects'
import {
  createWorkspaceState,
  type DeviceGroups,
} from '../state/workspaceState'
import { Sidebar, type SidebarProps } from './Sidebar'

function makeProject(deviceId: string, path: string): Project {
  return { deviceId, path, addedAt: '2026-11-20T00:00:00.000Z' }
}

function makeGroups(
  device: DeviceSummary,
  overrides: Partial<DeviceGroups> = {},
): DeviceGroups {
  return { device, groups: [], loose: [], suggestions: [], ...overrides }
}

function makeProps(device: DeviceSummary, overrides: Partial<SidebarProps> = {}): SidebarProps {
  const groups = overrides.groups ?? [makeGroups(device)]
  return {
    devices: [device],
    groups,
    expanded: { [device.deviceId]: true },
    newDeviceIds: [],
    updates: [],
    ackedUpdates: [],
    availableVersionFor: () => undefined,
    connection: 'open',
    now: Date.now(),
    canWrite: true,
    active: null,
    projectMarks: {},
    projectOrder: [],
    hints: [],
    orphans: [],
    onToggleDevice: vi.fn(),
    onActivateProject: vi.fn(),
    onActivateLoose: vi.fn(),
    onOpenFolder: vi.fn(),
    onAddProject: vi.fn(),
    onDismissSuggestion: vi.fn(),
    onProjectMenu: vi.fn(),
    onDeviceInfo: vi.fn(),
    onDeviceMenu: vi.fn(),
    onDeviceUpdate: vi.fn(),
    onClearNew: vi.fn(),
    onAddDevice: vi.fn(),
    onAgentConfig: vi.fn(),
    onSettings: vi.fn(),
    onPalette: vi.fn(),
    onUnsupported: vi.fn(),
    ...overrides,
  }
}

describe('Sidebar：设备 → 项目', () => {
  it('设备行 + 打开文件夹；旧设备与离线设备给出人话原因', () => {
    const old = makeDevice({ deviceId: 'd-1', hostname: 'gpu-node' })
    const oldProps = makeProps(old)
    const { unmount } = render(<Sidebar {...oldProps} />)
    const plus = screen.getByRole('button', { name: '在 gpu-node 上打开文件夹' })
    expect(plus).toHaveAttribute('title', '这台设备需要更新')
    fireEvent.click(plus)
    expect(oldProps.onUnsupported).toHaveBeenCalledWith(
      'gpu-node 版本较旧，更新后即可使用文件夹',
    )
    unmount()

    const capable = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git'] })
    const capableProps = makeProps(capable)
    const capableRender = render(<Sidebar {...capableProps} />)
    fireEvent.click(screen.getByRole('button', { name: '在 alpha 上打开文件夹' }))
    expect(capableProps.onOpenFolder).toHaveBeenCalledWith('d-1')
    capableRender.unmount()

    const offline = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      status: 'offline',
      caps: ['fs', 'git'],
    })
    const offlineProps = makeProps(offline)
    render(<Sidebar {...offlineProps} />)
    const disabledPlus = screen.getByRole('button', { name: '在 alpha 上打开文件夹' })
    expect(disabledPlus).toBeDisabled()
    expect(disabledPlus).toHaveAttribute('title', '设备离线，恢复后再试')
  })

  it('全量设备卡片展示托管项目数与在线/离线态，点击进入设备总控并支持设备信息与右键菜单', () => {
    const online = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git'] })
    const offline = makeDevice({ deviceId: 'd-2', hostname: 'pi-lab', status: 'offline' })
    const first = makeProject('d-1', '/home/alpha/work/starhive')
    const second = makeProject('d-1', '/home/alpha/work/web')
    const keyFirst = projectKey('d-1', first.path)
    const keySecond = projectKey('d-1', second.path)
    const onActivateDevice = vi.fn()
    const props = makeProps(online, {
      devices: [online, offline],
      groups: [
        makeGroups(online, {
          groups: [
            { project: first, path: first.path, key: keyFirst, sessions: [] },
            { project: second, path: second.path, key: keySecond, sessions: [] },
          ],
        }),
        makeGroups(offline),
      ],
      active: { type: 'device', deviceId: 'd-1' },
      onActivateDevice,
    })
    render(<Sidebar {...props} />)

    const alphaCard = screen.getByTestId('host-queue-item-d-1')
    const offlineCard = screen.getByTestId('host-queue-item-d-2')
    expect(alphaCard).toHaveClass('sel')
    expect(within(alphaCard).getByText('2 项目')).toBeInTheDocument()
    expect(offlineCard).toHaveClass('dis')

    fireEvent.click(alphaCard)
    expect(onActivateDevice).toHaveBeenCalledWith('d-1')
    fireEvent.contextMenu(alphaCard)
    expect(props.onDeviceMenu).toHaveBeenCalled()
    fireEvent.click(within(alphaCard).getByRole('button', { name: 'alpha 的设备信息' }))
    expect(props.onDeviceInfo).toHaveBeenCalledWith('d-1')
  })

  it('游离工作区出现在「本地未保存」并可进入', () => {
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git'] })
    const key = projectKey('d-1', '/home/alpha/work/removed')
    const props = makeProps(device, {
      orphans: [
        {
          key,
          scene: { ...createWorkspaceState({ openFiles: [{ path: '/a.ts' }] }), dirty: true, localReason: 'removed' },
        },
      ],
    })
    render(<Sidebar {...props} />)
    expect(screen.getByText('本地未保存')).toBeInTheDocument()
    fireEvent.click(screen.getByTitle(/项目已从列表移除/))
    expect(props.onActivateProject).toHaveBeenCalledWith(key)
  })

  it('有待更新在线设备时在设备栏右侧显示一键更新按钮，点击批量触发更新', () => {
    const d1 = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      status: 'online',
      updateAvailable: { version: '0.2.0' },
    })
    const d2 = makeDevice({
      deviceId: 'd-2',
      hostname: 'beta',
      status: 'online',
      updateAvailable: { version: '0.2.0' },
    })
    const d3 = makeDevice({
      deviceId: 'd-3',
      hostname: 'gamma',
      status: 'offline',
      updateAvailable: { version: '0.2.0' },
    })
    const onDeviceUpdate = vi.fn()
    const props = makeProps(d1, {
      devices: [d1, d2, d3],
      groups: [makeGroups(d1), makeGroups(d2), makeGroups(d3)],
      availableVersionFor: device => device.updateAvailable?.version,
      onDeviceUpdate,
    })
    render(<Sidebar {...props} />)

    const btn = screen.getByRole('button', { name: '一键更新 2 台设备' })
    expect(btn).toHaveTextContent('一键更新 (2)')
    fireEvent.click(btn)
    expect(onDeviceUpdate).toHaveBeenCalledTimes(2)
    expect(onDeviceUpdate).toHaveBeenCalledWith('d-1', '0.2.0')
    expect(onDeviceUpdate).toHaveBeenCalledWith('d-2', '0.2.0')
  })

  it('顶部 2-Tab 切换：在 Host 与任务间互斥切换并持久化，任务 Tab 按优先级排序且支持范围切换与键盘切 Tab', () => {
    window.localStorage.removeItem('starhive.v2.sidebarTab')
    window.localStorage.removeItem('starhive.v2.sidebarTaskScope')

    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'hub-node', caps: ['fs', 'git', 'chat'] })
    const d2 = makeDevice({ deviceId: 'd-2', hostname: 'dev-box', caps: ['fs', 'git', 'chat'] })
    const k1 = projectKey('d-1', '/home/a/starhive')
    const k2 = projectKey('d-2', '/home/b/demo-app')
    const onActivateProjectChat = vi.fn()
    const onArchiveProjectChat = vi.fn()

    const tRun = {
      chatId: 't-run',
      engine: 'agy' as const,
      cwd: '/wt/t-run',
      mode: 'default',
      title: '进行中任务',
      kind: 'task' as const,
      worktree: { path: '/wt/t-run', branch: 'task/run', baseBranch: 'main', managed: true },
      turnState: 'running' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T03:00:00Z',
      lastSeq: 5,
    }
    const tDone = {
      chatId: 't-done',
      engine: 'agy' as const,
      cwd: '/wt/t-done',
      mode: 'default',
      title: '已完成任务',
      kind: 'task' as const,
      worktree: { path: '/wt/t-done', branch: 'task/done', baseBranch: 'main', managed: true },
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T02:00:00Z',
      lastSeq: 4,
    }
    const tWait = {
      chatId: 't-wait',
      engine: 'claude' as const,
      cwd: '/wt/t-wait',
      mode: 'default',
      title: '提问待处理任务',
      kind: 'task' as const,
      worktree: { path: '/wt/t-wait', branch: 'task/wait', baseBranch: 'main', managed: true },
      turnState: 'idle' as const,
      pendingApprovals: 1,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T01:00:00Z',
      lastSeq: 3,
    }
    const sNormal = {
      chatId: 's-1',
      engine: 'codex' as const,
      cwd: '/home/b/demo-app',
      mode: 'auto',
      title: '普通主目录会话',
      kind: 'session' as const,
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T04:00:00Z',
      lastSeq: 2,
    }

    const props = makeProps(d1, {
      devices: [d1, d2],
      groups: [
        makeGroups(d1, {
          groups: [{ key: k1, path: '/home/a/starhive', project: makeProject('d-1', '/home/a/starhive'), sessions: [] }],
        }),
        makeGroups(d2, {
          groups: [{ key: k2, path: '/home/b/demo-app', project: makeProject('d-2', '/home/b/demo-app'), sessions: [] }],
        }),
      ],
      projectChats: {
        [k1]: [tRun, tDone],
        [k2]: [tWait, sNormal],
      },
      sessionOrder: [
        `chat:${k2}\u0000t-wait`,
        `chat:${k1}\u0000t-done`,
        `chat:${k1}\u0000t-run`,
      ],
      onActivateProjectChat,
      onArchiveProjectChat,
    })

    const { unmount } = render(<Sidebar {...props} />)
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    const hostsTab = screen.getByRole('tab', { name: /^Host/ })
    const tasksTab = screen.getByRole('tab', { name: /任务/ })
    expect(hostsTab).toHaveAttribute('aria-selected', 'true')
    expect(tasksTab).toHaveAttribute('aria-selected', 'false')

    const hostList = screen.getByTestId('sidebar-host-queue')
    expect(within(hostList).getByText('hub-node')).toBeInTheDocument()
    expect(within(hostList).getByText('dev-box')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '任务优先队列' })).toBeNull()

    fireEvent.click(tasksTab)
    expect(window.localStorage.getItem('starhive.v2.sidebarTab')).toBe('tasks')
    expect(tasksTab).toHaveAttribute('aria-selected', 'true')

    const queue = screen.getByRole('region', { name: '任务优先队列' })
    const items = within(queue).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(items[0]).toHaveTextContent('提问待处理任务')
    expect(items[1]).toHaveTextContent('已完成任务')
    expect(items[2]).toHaveTextContent('进行中任务')

    expect(items[0]?.querySelector('kbd.alt-num')).toHaveTextContent(/^(⌥|Alt\+)1$/)
    expect(items[1]?.querySelector('kbd.alt-num')).toHaveTextContent(/^(⌥|Alt\+)2$/)

    fireEvent.click(items[0]!)
    expect(onActivateProjectChat).toHaveBeenCalledWith(k2, 't-wait')
    fireEvent.click(within(queue).getByRole('button', { name: '归档任务 提问待处理任务' }))
    expect(onArchiveProjectChat).toHaveBeenCalledWith(k2, tWait)

    expect(within(queue).queryByText('普通主目录会话')).toBeNull()
    fireEvent.click(within(queue).getByRole('button', { name: '含会话' }))
    expect(within(queue).getByText('普通主目录会话')).toBeInTheDocument()

    unmount()
    const second = render(<Sidebar {...props} />)
    expect(screen.getByRole('tab', { name: /任务/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(screen.getByRole('tablist', { name: '侧栏视图' }), { key: 'ArrowLeft' })
    expect(screen.getByRole('tab', { name: /^Host/ })).toHaveAttribute('aria-selected', 'true')
    expect(window.localStorage.getItem('starhive.v2.sidebarTab')).toBe('hosts')

    // 历史 localStorage 值 'devices' 自动兼容映射回 'hosts'
    window.localStorage.setItem('starhive.v2.sidebarTab', 'devices')
    second.unmount()
    render(<Sidebar {...props} />)
    expect(screen.getByRole('tab', { name: /^Host/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('任务 Tab 无任务时展示空态并支持一键跳回 Host 列表', () => {
    window.localStorage.removeItem('starhive.v2.sidebarTab')
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git', 'chat'] })
    render(<Sidebar {...makeProps(d1)} />)

    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    expect(screen.getByText('暂无进行中或待处理任务')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '前往 Host 列表选择设备' }))
    expect(screen.getByRole('tab', { name: /^Host/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('sidebar-host-queue')).toBeInTheDocument()
  })

  it('未读任务在「待查看 / 就绪」组显示亮核待命环并置顶，点击进入后清除未读；仅已合并任务展示绿色对号', () => {
    window.localStorage.clear()
    window.localStorage.setItem('starhive.chat.readSeq.t-unread', '2')
    window.localStorage.setItem('starhive.chat.readSeq.t-read', '10')
    window.localStorage.setItem('starhive.chat.readSeq.t-merged', '12')

    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'hub-node', caps: ['fs', 'git', 'chat'] })
    const k1 = projectKey('d-1', '/home/a/starhive')
    const onActivateProjectChat = vi.fn()

    const tUnread = {
      chatId: 't-unread',
      engine: 'claude' as const,
      cwd: '/wt/t-unread',
      mode: 'default',
      title: '后台刚回复的任务',
      kind: 'task' as const,
      worktree: { path: '/wt/t-unread', branch: 'task/unread', baseBranch: 'main', managed: true },
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T01:00:00Z',
      lastSeq: 8,
    }
    const tRead = {
      chatId: 't-read',
      engine: 'claude' as const,
      cwd: '/wt/t-read',
      mode: 'default',
      title: '已读待命任务',
      kind: 'task' as const,
      worktree: { path: '/wt/t-read', branch: 'task/read', baseBranch: 'main', managed: true },
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T03:00:00Z',
      lastSeq: 10,
    }
    const tMerged = {
      chatId: 't-merged',
      engine: 'claude' as const,
      cwd: '/wt/t-merged',
      mode: 'default',
      title: '已合并可回收任务',
      kind: 'task' as const,
      worktree: { path: '/wt/t-merged', branch: 'task/merged', baseBranch: 'main', managed: true },
      remoteStatus: {
        provider: 'github' as const,
        branch: 'task/merged',
        baseBranch: 'main',
        ahead: 0,
        behind: 0,
        mergedIntoBase: true,
        ci: { state: 'passed' as const, total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        updatedAt: '2026-11-25T02:00:00Z',
      },
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T02:00:00Z',
      lastSeq: 12,
    }

    render(
      <Sidebar
        {...makeProps(d1, {
          groups: [
            makeGroups(d1, {
              groups: [{ key: k1, path: '/home/a/starhive', project: makeProject('d-1', '/home/a/starhive'), sessions: [] }],
            }),
          ],
          projectChats: { [k1]: [tRead, tUnread, tMerged] },
          sidebarTab: 'tasks',
          onActivateProjectChat,
        })}
      />,
    )

    const tasksTab = screen.getByRole('tab', { name: /任务/ })
    expect(within(tasksTab).getByText('1 新回复')).toBeInTheDocument()
    const queue = screen.getByRole('region', { name: '任务优先队列' })
    expect(within(queue).getByText('待查看 / 就绪')).toBeInTheDocument()
    const items = within(queue).getAllByRole('listitem')
    // 排序：已合并可回收 > 未读回复 > 已读待命
    expect(items[0]).toHaveTextContent('已合并可回收任务')
    expect(items[0]!.querySelector('.sst.done')).not.toBeNull()
    expect(within(items[0]!).getByLabelText('已合并 · 已完成')).toBeInTheDocument()

    expect(items[1]).toHaveTextContent('后台刚回复的任务')
    expect(items[1]!.querySelector('.sst.ready.unread')).not.toBeNull()
    expect(items[1]!.querySelector('.tq-unread-dot')).toBeNull()
    expect(within(items[1]!).getByLabelText('有新回复，点击查看')).toBeInTheDocument()

    expect(items[2]).toHaveTextContent('已读待命任务')
    expect(items[2]!.querySelector('.sst.ready:not(.unread)')).not.toBeNull()
    expect(within(items[2]!).getByLabelText('空闲 · 等待指令')).toBeInTheDocument()

    // 点击后立刻标记已读并从亮核双环切回静止空心待命环。
    fireEvent.click(items[1]!)
    expect(onActivateProjectChat).toHaveBeenCalledWith(k1, 't-unread')
    expect(within(queue).queryByLabelText('有新回复，点击查看')).toBeNull()
    expect(within(tasksTab).queryByText('1 新回复')).toBeNull()
  })

  it('任务队列「含会话」模式下普通 Session 后台产出新回复时展示亮核待命环，点击后切回静止空心环', () => {
    window.localStorage.clear()
    window.localStorage.setItem('starhive.chat.readSeq.s-unread', '2')
    window.localStorage.setItem('starhive.chat.readSeq.s-idle', '5')

    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'hub-node', caps: ['fs', 'git', 'chat'] })
    const k1 = projectKey('d-1', '/home/a/starhive')
    const onActivateProjectChat = vi.fn()

    const sUnread = {
      chatId: 's-unread',
      engine: 'codex' as const,
      cwd: '/home/a/starhive',
      mode: 'auto',
      title: '调研刚结束的普通会话',
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T02:00:00Z',
      lastSeq: 6,
    }
    const sIdle = {
      chatId: 's-idle',
      engine: 'codex' as const,
      cwd: '/home/a/starhive',
      mode: 'auto',
      title: '已读普通会话',
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T01:00:00Z',
      lastSeq: 5,
    }

    render(
      <Sidebar
        {...makeProps(d1, {
          sidebarTab: 'tasks',
          groups: [
            makeGroups(d1, {
              groups: [{ key: k1, path: '/home/a/starhive', project: makeProject('d-1', '/home/a/starhive'), sessions: [] }],
            }),
          ],
          projectChats: { [k1]: [sUnread, sIdle] },
          onActivateProjectChat,
        })}
      />,
    )

    const queue = screen.getByRole('region', { name: '任务优先队列' })
    fireEvent.click(within(queue).getByRole('button', { name: '含会话' }))
    const unreadRow = within(queue).getByText('调研刚结束的普通会话').closest('.row') as HTMLElement
    const idleRow = within(queue).getByText('已读普通会话').closest('.row') as HTMLElement

    expect(unreadRow).toHaveClass('unread')
    expect(unreadRow.querySelector('.sst.ready.unread')).not.toBeNull()
    expect(unreadRow.querySelector('.sst.done')).toBeNull()
    expect(idleRow.querySelector('.sst.ready:not(.unread)')).not.toBeNull()
    expect(idleRow.querySelector('.sst.done')).toBeNull()

    fireEvent.click(unreadRow)
    expect(onActivateProjectChat).toHaveBeenCalledWith(k1, 's-unread')
    expect(unreadRow.querySelector('.sst.ready.unread')).toBeNull()
    expect(unreadRow.querySelector('.sst.ready')).not.toBeNull()
  })

  it('Host 设备卡片按设备类型与连接状态展示线性设备图标及角标', () => {
    const mac = makeDevice({
      deviceId: 'd-mac',
      hostname: 'dev-macbook-air.local',
      os: 'darwin',
      status: 'online',
    })
    const server = makeDevice({
      deviceId: 'd-srv',
      hostname: 'hub-node',
      os: 'linux',
      status: 'offline',
    })
    const devBox = makeDevice({
      deviceId: 'd-dev',
      hostname: 'dev-workstation',
      os: 'linux',
      status: 'online',
    })
    const props = makeProps(mac, {
      devices: [mac, server, devBox],
      groups: [makeGroups(mac), makeGroups(server), makeGroups(devBox)],
    })
    const { rerender } = render(<Sidebar {...props} />)

    const macCard = screen.getByTestId('host-queue-item-d-mac')
    expect(macCard.querySelector('[data-device-icon="laptop"][data-device-status="online"]')).not.toBeNull()

    const srvCard = screen.getByTestId('host-queue-item-d-srv')
    expect(srvCard.querySelector('[data-device-icon="server"][data-device-status="offline"]')).not.toBeNull()

    const devCard = screen.getByTestId('host-queue-item-d-dev')
    expect(devCard.querySelector('[data-device-icon="monitor"][data-device-status="online"]')).not.toBeNull()

    rerender(<Sidebar {...props} connection="reconnecting" />)
    expect(macCard.querySelector('[data-device-icon="laptop"][data-device-status="idle"]')).not.toBeNull()
  })

  it('任务优先队列支持跨项目 Subtask 分层展示、折叠/展开持久化、点击跳转与归档', () => {
    window.localStorage.clear()

    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'hub-node', caps: ['fs', 'git', 'chat'] })
    const d2 = makeDevice({ deviceId: 'd-2', hostname: 'dev-box', caps: ['fs', 'git', 'chat'] })
    const d3 = makeDevice({
      deviceId: 'd-3',
      hostname: 'offline-node',
      status: 'offline',
      caps: ['fs', 'git', 'chat'],
    })
    const kParent = projectKey('d-1', '/work/demo-app')
    const kChild1 = projectKey('d-1', '/work/tankgateway')
    const kChild2 = projectKey('d-2', '/work/sdk')
    const onActivateProjectChat = vi.fn()
    const onArchiveProjectChat = vi.fn()

    const parentTask = {
      chatId: 't-parent',
      engine: 'agy' as const,
      cwd: '/wt/t-parent',
      mode: 'default',
      title: '借券平台权限访问异常排查',
      kind: 'task' as const,
      worktree: { path: '/wt/t-parent', branch: 'task/e251cd9c', baseBranch: 'main', managed: true },
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-27T01:00:00Z',
      updatedAt: '2026-11-27T01:30:00Z',
      lastSeq: 5,
      subtasks: [
        {
          linkId: 'lnk-1',
          target: { nodeId: 'd-1', chatId: 't-sub-1', projectPath: '/work/tankgateway' },
          relation: 'subtask' as const,
          goal: '配置 spservice EnsureTokenSha256',
          idempotencyKey: 'k-1',
          createdAt: '2026-11-27T01:05:00Z',
        },
        {
          linkId: 'lnk-2',
          target: { nodeId: 'd-2', chatId: 't-sub-2', projectPath: '/work/sdk' },
          relation: 'subtask' as const,
          goal: '更新 SDK 鉴权头',
          idempotencyKey: 'k-2',
          createdAt: '2026-11-27T01:10:00Z',
        },
        {
          linkId: 'lnk-off',
          target: { nodeId: 'd-3', chatId: 't-sub-off', projectPath: '/work/legacy' },
          relation: 'subtask' as const,
          goal: '离线节点旧子任务',
          idempotencyKey: 'k-off',
          createdAt: '2026-11-27T01:02:00Z',
          snapshot: {
            title: '离线节点子任务',
            branch: 'task/offline-sub',
            baseBranch: 'main',
            updatedAt: '2026-11-27T01:03:00Z',
          },
        },
        {
          linkId: 'lnk-arch',
          target: { nodeId: 'd-1', chatId: 't-sub-arch', projectPath: '/work/tankgateway' },
          relation: 'subtask' as const,
          goal: '已归档子任务',
          idempotencyKey: 'k-arch',
          createdAt: '2026-11-27T01:01:00Z',
          snapshot: {
            title: '已归档子任务',
            archived: true,
            updatedAt: '2026-11-27T01:01:00Z',
          },
        },
      ],
    }

    const sub1 = {
      chatId: 't-sub-1',
      engine: 'agy' as const,
      cwd: '/wt/t-sub-1',
      mode: 'default',
      title: '配置 spservice test/prod EnsureTokenSha256',
      kind: 'task' as const,
      worktree: { path: '/wt/t-sub-1', branch: 'task/d01a91c2', baseBranch: 'main', managed: true },
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-27T01:05:00Z',
      updatedAt: '2026-11-27T01:25:00Z',
      lastSeq: 4,
      parentTask: {
        linkId: 'lnk-1',
        parent: { nodeId: 'd-1', chatId: 't-parent', projectPath: '/work/demo-app' },
        parentTitle: '借券平台权限访问异常排查',
        relation: 'subtask' as const,
        goal: '配置 spservice EnsureTokenSha256',
        idempotencyKey: 'k-1',
        depth: 1,
        ancestors: [],
        createdAt: '2026-11-27T01:05:00Z',
      },
    }

    const sub2 = {
      chatId: 't-sub-2',
      engine: 'claude' as const,
      cwd: '/wt/t-sub-2',
      mode: 'default',
      title: '更新 SDK 鉴权头',
      kind: 'task' as const,
      worktree: { path: '/wt/t-sub-2', branch: 'task/sdk-auth', baseBranch: 'main', managed: true },
      turnState: 'running' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-27T01:10:00Z',
      updatedAt: '2026-11-27T01:28:00Z',
      lastSeq: 6,
      parentTask: {
        linkId: 'lnk-2',
        parent: { nodeId: 'd-1', chatId: 't-parent', projectPath: '/work/demo-app' },
        parentTitle: '借券平台权限访问异常排查',
        relation: 'subtask' as const,
        goal: '更新 SDK 鉴权头',
        idempotencyKey: 'k-2',
        depth: 1,
        ancestors: [],
        createdAt: '2026-11-27T01:10:00Z',
      },
    }

    const props = makeProps(d1, {
      devices: [d1, d2, d3],
      groups: [
        makeGroups(d1, {
          groups: [
            { key: kParent, path: '/work/demo-app', project: makeProject('d-1', '/work/demo-app'), sessions: [] },
            { key: kChild1, path: '/work/tankgateway', project: makeProject('d-1', '/work/tankgateway'), sessions: [] },
          ],
        }),
        makeGroups(d2, {
          groups: [{ key: kChild2, path: '/work/sdk', project: makeProject('d-2', '/work/sdk'), sessions: [] }],
        }),
        makeGroups(d3),
      ],
      projectChats: {
        [kParent]: [parentTask],
        [kChild1]: [sub1],
        [kChild2]: [sub2],
      },
      active: { type: 'project', key: kChild1 },
      workspaces: {
        [kChild1]: {
          openFiles: [],
          activeFile: null,
          treeView: 'files',
          layout: {
            chatCollapsed: false,
            treeCollapsed: false,
            shellCollapsed: true,
            chatWidth: 380,
            treeWidth: 220,
            shellHeight: 200,
          },
          hiddenShells: [],
          activeChatId: 't-sub-1',
          activeShell: null,
          dirty: false,
        },
      },
      sidebarTab: 'tasks',
      onActivateProjectChat,
      onArchiveProjectChat,
    })

    const { unmount } = render(<Sidebar {...props} />)
    const queue = screen.getByRole('region', { name: '任务优先队列' })

    // 默认折叠跨项目子任务列表，并在父任务下方独立折叠条展示数量、运行态与当前选中提示
    expect(within(queue).queryByRole('list', { name: '借券平台权限访问异常排查 的跨项目子任务' })).toBeNull()
    const expandBtn = within(queue).getByRole('button', {
      name: '展开 借券平台权限访问异常排查 的 3 个跨项目子任务',
    })
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false')
    expect(expandBtn).toHaveClass('has-sel')
    expect(expandBtn.closest('[role="listitem"]')).toBeNull()
    expect(within(expandBtn).getByText('3 子任务')).toBeInTheDocument()
    expect(within(expandBtn).getByText('1 运行中')).toBeInTheDocument()

    // 点击独立折叠条展开子任务列表，不触发父任务激活，并持久化到 localStorage
    fireEvent.click(expandBtn)
    expect(onActivateProjectChat).not.toHaveBeenCalled()
    expect(window.localStorage.getItem('starhive.v2.sidebarTaskSubtasksExpanded')).toContain('t-parent')

    const subList = within(queue).getByRole('list', { name: '借券平台权限访问异常排查 的跨项目子任务' })
    const subItems = within(subList).getAllByRole('listitem')
    expect(subItems).toHaveLength(3)
    expect(within(subList).getByText('配置 spservice test/prod EnsureTokenSha256')).toBeInTheDocument()
    expect(within(subList).getByText('更新 SDK 鉴权头')).toBeInTheDocument()
    expect(within(subList).getByText('sdk@dev-box')).toBeInTheDocument()
    expect(within(subList).getByText('离线节点子任务')).toBeInTheDocument()
    expect(within(subList).queryByText('已归档子任务')).toBeNull()

    // 当前选中的子任务高亮 aria-current
    const activeSubRow = within(subList)
      .getByText('配置 spservice test/prod EnsureTokenSha256')
      .closest('[role="listitem"]') as HTMLElement
    expect(activeSubRow).toHaveAttribute('aria-current', 'true')
    expect(activeSubRow).toHaveClass('sel')

    // 点击在线子任务直接跳转，点击离线子任务不触发跳转
    fireEvent.click(within(subList).getByText('更新 SDK 鉴权头'))
    expect(onActivateProjectChat).toHaveBeenCalledWith(kChild2, 't-sub-2')
    onActivateProjectChat.mockClear()

    fireEvent.click(within(subList).getByText('离线节点子任务'))
    expect(onActivateProjectChat).not.toHaveBeenCalled()

    // 点击子任务归档按钮触发归档且不冒泡激活
    fireEvent.click(
      within(subList).getByRole('button', {
        name: '归档子任务 配置 spservice test/prod EnsureTokenSha256',
      }),
    )
    expect(onArchiveProjectChat).toHaveBeenCalledWith(kChild1, sub1)
    expect(onActivateProjectChat).not.toHaveBeenCalled()

    // 重新挂载仍保持展开态，再次点击折叠条收起并清理持久化键
    unmount()
    render(<Sidebar {...props} />)
    const queue2 = screen.getByRole('region', { name: '任务优先队列' })
    expect(
      within(queue2).getByRole('list', { name: '借券平台权限访问异常排查 的跨项目子任务' }),
    ).toBeInTheDocument()
    const collapseBtn = within(queue2).getByRole('button', {
      name: '折叠 借券平台权限访问异常排查 的 3 个跨项目子任务',
    })
    expect(collapseBtn).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(collapseBtn)
    expect(onActivateProjectChat).not.toHaveBeenCalled()
    expect(within(queue2).queryByRole('list', { name: '借券平台权限访问异常排查 的跨项目子任务' })).toBeNull()
    expect(window.localStorage.getItem('starhive.v2.sidebarTaskSubtasksExpanded')).toBeNull()
  })

  it('主目录普通会话在任务队列中同样展示跨项目 Subtask 折叠条并支持展开点击', () => {
    window.localStorage.clear()

    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'dev-workstation', caps: ['fs', 'git', 'chat'] })
    const kSkills = projectKey('d-1', '/work/skills')
    const kTank = projectKey('d-1', '/work/tankgateway')
    const onActivateProjectChat = vi.fn()

    const parentSession = {
      chatId: 's-parent',
      engine: 'agy' as const,
      cwd: '/work/skills',
      mode: 'default',
      title: 'Create Sentry Skill',
      kind: 'session' as const,
      turnState: 'running' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-27T01:00:00Z',
      updatedAt: '2026-11-27T01:30:00Z',
      lastSeq: 5,
      subtasks: [
        {
          linkId: 'sub_922322062d21',
          target: { nodeId: 'd-1', chatId: 't-sub-tank', projectPath: '/work/tankgateway' },
          relation: 'subtask' as const,
          goal: '实现 webhook 接口',
          idempotencyKey: 'k-tank',
          createdAt: '2026-11-27T01:05:00Z',
        },
      ],
    }

    const subTank = {
      chatId: 't-sub-tank',
      engine: 'agy' as const,
      cwd: '/wt/t-sub-tank',
      mode: 'default',
      title: '实现 webhook 接口',
      kind: 'task' as const,
      worktree: { path: '/wt/t-sub-tank', branch: 'task/7049f4e4', baseBranch: 'main', managed: true },
      turnState: 'running' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-27T01:05:00Z',
      updatedAt: '2026-11-27T01:25:00Z',
      lastSeq: 4,
      parentTask: {
        linkId: 'sub_922322062d21',
        parent: { nodeId: 'd-1', chatId: 's-parent', projectPath: '/work/skills' },
        parentTitle: 'Create Sentry Skill',
        relation: 'subtask' as const,
        goal: '实现 webhook 接口',
        idempotencyKey: 'k-tank',
        depth: 1,
        ancestors: [],
        createdAt: '2026-11-27T01:05:00Z',
      },
    }

    const props = makeProps(d1, {
      devices: [d1],
      groups: [
        makeGroups(d1, {
          groups: [
            { key: kSkills, path: '/work/skills', project: makeProject('d-1', '/work/skills'), sessions: [] },
            { key: kTank, path: '/work/tankgateway', project: makeProject('d-1', '/work/tankgateway'), sessions: [] },
          ],
        }),
      ],
      projectChats: {
        [kSkills]: [parentSession],
        [kTank]: [subTank],
      },
      sidebarTab: 'tasks',
      taskQueueScope: 'all',
      onActivateProjectChat,
    })

    render(<Sidebar {...props} />)
    const queue = screen.getByRole('region', { name: '任务优先队列' })
    expect(within(queue).getByText('主目录')).toBeInTheDocument()

    const expandBtn = within(queue).getByRole('button', {
      name: '展开 Create Sentry Skill 的 1 个跨项目子任务',
    })
    expect(within(expandBtn).getByText('1 子任务')).toBeInTheDocument()
    expect(within(expandBtn).getByText('1 运行中')).toBeInTheDocument()

    fireEvent.click(expandBtn)
    const subList = within(queue).getByRole('list', { name: 'Create Sentry Skill 的跨项目子任务' })
    fireEvent.click(within(subList).getByText('实现 webhook 接口'))
    expect(onActivateProjectChat).toHaveBeenCalledWith(kTank, 't-sub-tank')
  })

  it('侧栏 Host/任务双面板常驻挂载并用 hidden 切换，保持滚动位置', () => {
    window.localStorage.clear()
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'hub-node', caps: ['fs', 'git', 'chat'] })
    const k1 = projectKey('d-1', '/work/demo')
    const { container } = render(
      <Sidebar
        {...makeProps(d1, {
          groups: [
            makeGroups(d1, {
              groups: [{ key: k1, path: '/work/demo', project: makeProject('d-1', '/work/demo'), sessions: [] }],
            }),
          ],
        })}
      />,
    )

    const hostsPanel = container.querySelector('#sidebar-panel-hosts') as HTMLDivElement
    const tasksPanel = container.querySelector('#sidebar-panel-tasks') as HTMLDivElement
    expect(hostsPanel).not.toBeNull()
    expect(tasksPanel).not.toBeNull()
    expect(hostsPanel.hidden).toBe(false)
    expect(tasksPanel.hidden).toBe(true)

    hostsPanel.scrollTop = 120
    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    expect(hostsPanel.hidden).toBe(true)
    expect(tasksPanel.hidden).toBe(false)
    expect(container.querySelector('#sidebar-panel-hosts')).toBe(hostsPanel)
    expect(hostsPanel.scrollTop).toBe(120)
  })

  it('Host Tab 按紧急度置顶展示待拍板设备，且全部设备均直接可见并支持一键进入总控', () => {
    window.localStorage.clear()
    const d1 = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha-box',
      caps: ['fs', 'git', 'chat'],
    })
    const d2 = makeDevice({
      deviceId: 'd-2',
      hostname: 'idle-box',
      caps: ['fs', 'git', 'chat'],
    })
    const projA = makeProject('d-1', '/work/starhive')
    const projB = makeProject('d-1', '/work/docs')
    const keyA = projectKey('d-1', projA.path)
    const keyB = projectKey('d-1', projB.path)
    const onActivateDevice = vi.fn()

    const baseCompression = {
      estimatedTokens: 0,
      softBudgetTokens: 80000,
      hardBudgetTokens: 120000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    }
    const hostAgentsByDevice = {
      'd-1': [
        {
          hostId: 'device:self',
          scope: { kind: 'device' as const },
          singleHostMode: true,
          title: 'alpha-box Host Agent',
          turnState: 'idle' as const,
          modelSelection: {},
          lastSeq: 12,
          pendingDecisionsCount: 2,
          unconfirmedTasksCount: 1,
          pendingProposalsCount: 1,
          activeTasksCount: 1,
          enabledCronsCount: 0,
          compression: baseCompression,
          previewText: '等待你审批「部署变更」与提案「清理过期索引」',
          updatedAt: '2026-12-03T10:00:00.000Z',
        },
      ],
      'd-2': [
        {
          hostId: 'device:self',
          scope: { kind: 'device' as const },
          singleHostMode: true,
          title: 'idle-box Host Agent',
          turnState: 'idle' as const,
          modelSelection: {},
          lastSeq: 3,
          pendingDecisionsCount: 0,
          pendingProposalsCount: 0,
          activeTasksCount: 0,
          enabledCronsCount: 0,
          compression: baseCompression,
          previewText: '刚完成状态同步',
          updatedAt: '2026-12-03T11:00:00.000Z',
        },
      ],
    }

    render(
      <Sidebar
        {...makeProps(d1, {
          devices: [d1, d2],
          groups: [
            makeGroups(d1, {
              groups: [
                { key: keyA, path: projA.path, project: projA, sessions: [] },
                { key: keyB, path: projB.path, project: projB, sessions: [] },
              ],
            }),
            makeGroups(d2),
          ],
          hostAgentsByDevice,
          onActivateDevice,
          active: { type: 'project', key: keyA },
        })}
      />,
    )

    const hostTab = screen.getByRole('tab', { name: /^Host/ })
    expect(hostTab).toHaveAttribute('aria-selected', 'true')
    expect(hostTab).toHaveTextContent('1')

    const queue = screen.getByRole('region', { name: 'Host 与设备列表' })
    expect(within(queue).queryByText('需拍板与审阅')).not.toBeInTheDocument()
    expect(within(queue).queryByText('其余设备')).not.toBeInTheDocument()
    expect(within(queue).getByText('2 待拍板')).toBeInTheDocument()
    expect(within(queue).getByText('1 待确认')).toBeInTheDocument()
    expect(within(queue).getByText('1 提案')).toBeInTheDocument()
    expect(within(queue).getByText('2 项目')).toBeInTheDocument()
    expect(within(queue).getByText('等待你审批「部署变更」与提案「清理过期索引」')).toBeInTheDocument()

    // 按最后交互时间倒序：idle-box (11:00) 排在 alpha-box (10:00) 之前，即使 alpha-box 有待拍板项
    const cards = within(queue).getAllByRole('listitem')
    expect(cards.map(c => c.getAttribute('data-testid'))).toEqual([
      'host-queue-item-d-2',
      'host-queue-item-d-1',
    ])

    fireEvent.click(within(queue).getByText('alpha-box'))
    expect(onActivateDevice).toHaveBeenCalledWith('d-1')
  })
})
