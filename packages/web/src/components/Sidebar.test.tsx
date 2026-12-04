import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { DeviceSummary, Project, SessionInfo } from '@starhive/protocol'

import { projectMarks } from './ProjectStatusDot'
import { makeDevice, makeSession } from '../test/fixtures'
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

  it('项目行显示文件夹名、完整路径与单一状态点（快捷键归属 session 行）；点击切换项目', () => {
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git'] })
    const first = makeProject('d-1', '/home/alpha/work/starhive')
    const second = makeProject('d-1', '/home/alpha/work/web')
    const keyFirst = projectKey('d-1', first.path)
    const keySecond = projectKey('d-1', second.path)
    const groups = [
      makeGroups(device, {
        groups: [
          { project: first, path: first.path, key: keyFirst, sessions: [] },
          { project: second, path: second.path, key: keySecond, sessions: [] },
        ],
      }),
    ]
    const props = makeProps(device, {
      groups,
      projectOrder: [keyFirst, keySecond],
      projectMarks: {
        [keyFirst]: projectMarks({ dirty: true }),
      },
      active: { type: 'project', key: keySecond },
    })
    render(<Sidebar {...props} />)

    const row = screen.getByTitle(new RegExp(first.path))
    expect(row).toHaveTextContent('starhive')
    expect(row.querySelector('.dot.dirty')).not.toBeNull()
    expect(row.querySelector('kbd.alt-num')).toBeNull()
    const secondRow = screen.getByTitle(new RegExp(second.path))
    expect(secondRow).toHaveClass('sel')
    expect(secondRow.querySelector('kbd.alt-num')).toBeNull()

    fireEvent.click(row)
    expect(props.onActivateProject).toHaveBeenCalledWith(keyFirst)
  })

  it('发现建议可一键加为项目或忽略；已忽略的不再出现', () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      caps: ['fs', 'git'],
      home: '/home/alpha',
    })
    const suggestion = {
      deviceId: 'd-1',
      path: '/home/alpha/work/dataset',
      sessionCount: 3,
    }
    const props = makeProps(device, {
      groups: [makeGroups(device, { suggestions: [suggestion] })],
      hints: [],
    })
    const { unmount } = render(<Sidebar {...props} />)
    expect(screen.getByText('发现 3 个会话位于 dataset', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('~/work/dataset')).toBeInTheDocument()
    expect(screen.getByTitle('/home/alpha/work/dataset')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '加为项目' }))
    expect(props.onAddProject).toHaveBeenCalledWith('d-1', suggestion.path)
    fireEvent.click(screen.getByRole('button', { name: '忽略这条建议' }))
    expect(props.onDismissSuggestion).toHaveBeenCalledWith('d-1', suggestion.path)
    unmount()

    const hidden = makeProps(device, {
      groups: [makeGroups(device, { suggestions: [suggestion] })],
      hints: [`d-1\u0000${suggestion.path}`],
    })
    render(<Sidebar {...hidden} />)
    expect(screen.queryByText(/发现 3 个会话/)).not.toBeInTheDocument()
  })

  it('其他会话折叠分组，展开后单击进入；无项目时显示「还没有项目」', () => {
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git'] })
    const session: SessionInfo = makeSession({
      name: 'shell-mi2p0d-77e1f0',
      kind: 'shell',
      cwd: '/home/alpha/workspace',
    })
    const props = makeProps(device, {
      groups: [makeGroups(device, { loose: [session] })],
    })
    render(<Sidebar {...props} />)
    expect(screen.getByText(/还没有项目/)).toBeInTheDocument()
    const group = screen.getByText('其他会话 (1)').closest('.row') as HTMLElement
    expect(screen.queryByText('Shell · workspace')).not.toBeInTheDocument()
    fireEvent.click(group)
    const item = screen.getByText('Shell · workspace')
    fireEvent.click(item)
    expect(props.onActivateLoose).toHaveBeenCalledWith('d-1', session)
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

  it('项目下展示第三层 Session（四态图标与快捷键），不展示终端模式会话，支持按项目折叠与直接切换', () => {
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git', 'chat'] })
    const key = projectKey('d-1', '/home/alpha/work/starhive')
    const termSession = makeSession({
      name: 'claude-term-1',
      kind: 'claude',
      cwd: '/home/alpha/work/starhive',
    })
    const onActivateProjectChat = vi.fn()
    const props = makeProps(device, {
      active: { type: 'project', key },
      groups: [
        makeGroups(device, {
          groups: [
            {
              key,
              path: '/home/alpha/work/starhive',
              project: makeProject('d-1', '/home/alpha/work/starhive'),
              sessions: [termSession],
            },
          ],
        }),
      ],
      projectMarks: {
        [key]: projectMarks({ pending: true, running: true }),
      },
      sessionOrder: [
        `chat:${key}\u0000c-run`,
        `chat:${key}\u0000c-sub`,
        `chat:${key}\u0000c-wait`,
        `chat:${key}\u0000c-done`,
      ],
      projectChats: {
        [key]: [
          {
            chatId: 'c-run',
            engine: 'agy',
            cwd: '/home/alpha/work/starhive',
            mode: 'default',
            title: '正在工作的会话',
            turnState: 'running',
            pendingApprovals: 0,
            createdAt: '2026-11-23T06:00:00Z',
            updatedAt: '2026-11-23T06:10:00Z',
            lastSeq: 5,
          },
          {
            chatId: 'c-sub',
            engine: 'agy',
            cwd: '/home/alpha/work/starhive',
            mode: 'default',
            title: '子代理运行中会话',
            turnState: 'idle',
            pendingApprovals: 0,
            runningSubagents: 2,
            runningBgTasks: 1,
            createdAt: '2026-11-23T06:00:00Z',
            updatedAt: '2026-11-23T06:09:00Z',
            lastSeq: 4,
          },
          {
            chatId: 'c-wait',
            engine: 'claude',
            cwd: '/home/alpha/work/starhive',
            mode: 'default',
            title: '待人工确认会话',
            turnState: 'idle',
            pendingApprovals: 1,
            createdAt: '2026-11-23T06:00:00Z',
            updatedAt: '2026-11-23T06:08:00Z',
            lastSeq: 4,
          },
          {
            chatId: 'c-done',
            engine: 'codex',
            cwd: '/home/alpha/work/starhive',
            mode: 'auto',
            title: '已完成会话',
            turnState: 'idle',
            pendingApprovals: 0,
            createdAt: '2026-11-23T06:00:00Z',
            updatedAt: '2026-11-23T06:05:00Z',
            lastSeq: 3,
          },
        ],
      },
      workspaces: {
        [key]: createWorkspaceState({ activeChatId: 'c-run' }),
      },
      onActivateProjectChat,
    })

    render(<Sidebar {...props} />)
    const deviceTree = screen.getByRole('tree', { name: '设备' })

    // 顶部「任务」Tab 在停留在设备视图时即可看到待处理徽标，点击切换后直接展示任务优先队列。
    const tasksTab = screen.getByRole('tab', { name: /任务/ })
    expect(within(tasksTab).getByText('1 待处理')).toBeInTheDocument()

    // 设备项目树完整展示全部会话四态与快捷键，不展示终端模式会话。
    expect(within(deviceTree).getByText('正在工作的会话')).toBeInTheDocument()
    expect(within(deviceTree).getByText('子代理运行中会话')).toBeInTheDocument()
    expect(within(deviceTree).getByText('待人工确认会话')).toBeInTheDocument()
    expect(within(deviceTree).getByText('已完成会话')).toBeInTheDocument()
    expect(within(deviceTree).getByLabelText('主 Agent 正在工作')).toBeInTheDocument()
    expect(within(deviceTree).getByLabelText('2 个子 Agent · 1 个后台任务运行中')).toBeInTheDocument()
    expect(within(deviceTree).getByLabelText('等待确认或回答问题')).toBeInTheDocument()
    expect(within(deviceTree).getByLabelText('空闲 · 等待指令')).toBeInTheDocument()
    expect(screen.queryByText('claude-term-1')).toBeNull()

    const runRow = within(deviceTree).getByText('正在工作的会话').closest('.row') as HTMLElement
    const subRow = within(deviceTree).getByText('子代理运行中会话').closest('.row') as HTMLElement
    expect(runRow.querySelector('kbd.alt-num')).toHaveTextContent(/^(⌥|Alt\+)1$/)
    expect(subRow.querySelector('kbd.alt-num')).toHaveTextContent(/^(⌥|Alt\+)2$/)

    // 点击某个图形会话直接切到对应项目+会话。
    fireEvent.click(within(deviceTree).getByText('待人工确认会话'))
    expect(onActivateProjectChat).toHaveBeenCalledWith(key, 'c-wait')

    // 点击折叠按钮隐藏该项目下的会话，并在项目行聚合显示最高优先级状态点。
    fireEvent.click(screen.getByRole('button', { name: '折叠 starhive 会话' }))
    expect(within(deviceTree).queryByText('正在工作的会话')).toBeNull()
    expect(within(deviceTree).getByLabelText('有对话等待你的确认')).toBeInTheDocument()

    // 切换到「任务」Tab，待人工确认的普通会话自动浮入「待处理」分区，且不再显示设备树。
    fireEvent.click(tasksTab)
    const taskQueue = screen.getByRole('region', { name: '任务优先队列' })
    expect(within(taskQueue).getByText('待人工确认会话')).toBeInTheDocument()
    expect(screen.queryByRole('tree', { name: '设备' })).toBeNull()
  })

  it('打开其他项目不自动折叠已展开项目，且支持项目加号新建与会话行归档', () => {
    window.localStorage.removeItem('starhive.v2.projectOpen')
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      caps: ['fs', 'git', 'chat'],
      tools: { claude: true, codex: true, opencode: true, agy: true },
      engines: {
        claude: { status: 'ready' },
        codex: { status: 'ready' },
        opencode: { status: 'ready' },
        agy: { status: 'ready', activeVersion: '1.5.14' },
      },
    })
    const k1 = projectKey('d-1', '/home/alpha/work/starhive')
    const k2 = projectKey('d-1', '/home/alpha/work/glu_exec')
    const chat1 = {
      chatId: 'starhive0001',
      engine: 'agy' as const,
      cwd: '/home/alpha/work/starhive',
      mode: 'default',
      title: '会话一',
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-23T06:00:00Z',
      updatedAt: '2026-11-23T06:10:00Z',
      lastSeq: 2,
    }
    const chat2 = {
      chatId: 'gluexec00001',
      engine: 'claude' as const,
      cwd: '/home/alpha/work/glu_exec',
      mode: 'default',
      title: '会话二',
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-11-23T06:00:00Z',
      updatedAt: '2026-11-23T06:09:00Z',
      lastSeq: 1,
    }
    const onStartTaskDraft = vi.fn()
    const onArchiveProjectChat = vi.fn()
    const baseProps = makeProps(device, {
      active: { type: 'project', key: k1 },
      groups: [
        makeGroups(device, {
          groups: [
            { key: k1, path: '/home/alpha/work/starhive', project: makeProject('d-1', '/home/alpha/work/starhive'), sessions: [] },
            { key: k2, path: '/home/alpha/work/glu_exec', project: makeProject('d-1', '/home/alpha/work/glu_exec'), sessions: [] },
          ],
        }),
      ],
      projectChats: { [k1]: [chat1], [k2]: [chat2] },
      onStartTaskDraft,
      onArchiveProjectChat,
    })

    const { rerender } = render(<Sidebar {...baseProps} />)
    expect(screen.getByText('会话一')).toBeInTheDocument()

    // 打开第二个项目后，第一个项目保持展开不自动折叠。
    fireEvent.click(screen.getByText('glu_exec'))
    rerender(<Sidebar {...baseProps} active={{ type: 'project', key: k2 }} />)
    expect(screen.getByText('会话一')).toBeInTheDocument()
    expect(screen.getByText('会话二')).toBeInTheDocument()

    // 项目行加号直接进入新建草稿页，不再弹出中间下拉菜单。
    fireEvent.click(screen.getByRole('button', { name: '在 starhive 中新建对话' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(onStartTaskDraft).toHaveBeenCalledWith(k1)

    // 会话行归档按钮触发归档且不冒泡切换。
    fireEvent.click(screen.getByRole('button', { name: '归档 会话一' }))
    expect(onArchiveProjectChat).toHaveBeenCalledWith(k1, chat1)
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

  it('顶部 Tab 切换：在设备与任务间互斥切换并持久化，任务 Tab 按优先级排序且支持范围切换与键盘切 Tab', () => {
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
      expanded: { 'd-1': true, 'd-2': true },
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
      projectOpen: { [k1]: true, [k2]: true },
      onActivateProjectChat,
      onArchiveProjectChat,
    })

    const { unmount } = render(<Sidebar {...props} />)
    const devicesTab = screen.getByRole('tab', { name: '设备' })
    const tasksTab = screen.getByRole('tab', { name: /任务/ })
    expect(devicesTab).toHaveAttribute('aria-selected', 'true')
    expect(tasksTab).toHaveAttribute('aria-selected', 'false')

    // 设备 Tab 直接展示项目下的 Tasks · Worktree（无「已置顶」折叠），且不渲染任务队列。
    const deviceTree = screen.getByRole('tree', { name: '设备' })
    expect(within(deviceTree).getByText('普通主目录会话')).toBeInTheDocument()
    expect(within(deviceTree).getByText('进行中任务')).toBeInTheDocument()
    expect(within(deviceTree).queryByText('已置顶')).toBeNull()
    expect(screen.queryByRole('region', { name: '任务优先队列' })).toBeNull()
    expect(screen.queryByRole('separator', { name: '调整任务区与设备区高度比例' })).toBeNull()

    // 切到「任务」Tab 后持久化并仅展示任务优先队列。
    fireEvent.click(tasksTab)
    expect(window.localStorage.getItem('starhive.v2.sidebarTab')).toBe('tasks')
    expect(tasksTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('tree', { name: '设备' })).toBeNull()

    const queue = screen.getByRole('region', { name: '任务优先队列' })
    const items = within(queue).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(items[0]).toHaveTextContent('提问待处理任务')
    expect(items[1]).toHaveTextContent('已完成任务')
    expect(items[2]).toHaveTextContent('进行中任务')

    // 快捷键 ⌥1..3 标在任务队列项上。
    expect(items[0]?.querySelector('kbd.alt-num')).toHaveTextContent(/^(⌥|Alt\+)1$/)
    expect(items[1]?.querySelector('kbd.alt-num')).toHaveTextContent(/^(⌥|Alt\+)2$/)

    // 点击条目直接激活对应项目+Task；归档按钮不冒泡。
    fireEvent.click(items[0]!)
    expect(onActivateProjectChat).toHaveBeenCalledWith(k2, 't-wait')
    fireEvent.click(within(queue).getByRole('button', { name: '归档任务 提问待处理任务' }))
    expect(onArchiveProjectChat).toHaveBeenCalledWith(k2, tWait)

    // 切换到「含会话」后普通主目录会话也纳入优先队列。
    expect(within(queue).queryByText('普通主目录会话')).toBeNull()
    fireEvent.click(within(queue).getByRole('button', { name: '含会话' }))
    expect(within(queue).getByText('普通主目录会话')).toBeInTheDocument()

    // 重新挂载保持上次选中的「任务」Tab，且方向键可依次切经「Host」再回到「设备」Tab。
    unmount()
    render(<Sidebar {...props} />)
    expect(screen.getByRole('tab', { name: /任务/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(screen.getByRole('tablist', { name: '侧栏视图' }), { key: 'ArrowLeft' })
    expect(screen.getByRole('tab', { name: /Host/ })).toHaveAttribute('aria-selected', 'true')
    expect(window.localStorage.getItem('starhive.v2.sidebarTab')).toBe('hosts')
    fireEvent.keyDown(screen.getByRole('tablist', { name: '侧栏视图' }), { key: 'ArrowLeft' })
    expect(screen.getByRole('tab', { name: '设备' })).toHaveAttribute('aria-selected', 'true')
    expect(window.localStorage.getItem('starhive.v2.sidebarTab')).toBe('devices')
  })

  it('任务 Tab 无任务时展示空态并支持一键跳回设备列表', () => {
    window.localStorage.removeItem('starhive.v2.sidebarTab')
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git', 'chat'] })
    render(<Sidebar {...makeProps(d1)} />)

    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    expect(screen.getByText('暂无进行中或待处理任务')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '前往设备列表新建任务' }))
    expect(screen.getByRole('tab', { name: '设备' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tree', { name: '设备' })).toBeInTheDocument()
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

  it('项目树中的普通 Session 后台产出新回复时同样展示亮核待命环，点击后切回静止空心环', () => {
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

    const deviceTree = screen.getByRole('tree', { name: '设备' })
    fireEvent.click(within(deviceTree).getByRole('button', { name: '展开 starhive 会话' }))
    const unreadRow = within(deviceTree).getByText('调研刚结束的普通会话').closest('.row') as HTMLElement
    const idleRow = within(deviceTree).getByText('已读普通会话').closest('.row') as HTMLElement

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

  it('设备行按设备类型与连接状态展示线性设备图标及角标', () => {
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
      expanded: {},
    })
    const { rerender } = render(<Sidebar {...props} />)

    const macRow = screen.getByText('dev-macbook-air.local').closest('.row.dev') as HTMLElement
    expect(macRow.querySelector('[data-device-icon="laptop"][data-device-status="online"]')).not.toBeNull()

    const srvRow = screen.getByText('hub-node').closest('.row.dev') as HTMLElement
    expect(srvRow.querySelector('[data-device-icon="server"][data-device-status="offline"]')).not.toBeNull()

    const devRow = screen.getByText('dev-workstation').closest('.row.dev') as HTMLElement
    expect(devRow.querySelector('[data-device-icon="monitor"][data-device-status="online"]')).not.toBeNull()

    rerender(<Sidebar {...props} connection="reconnecting" />)
    expect(macRow.querySelector('[data-device-icon="laptop"][data-device-status="idle"]')).not.toBeNull()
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

  it('侧栏设备/任务双面板常驻挂载并用 hidden 切换，保持滚动位置', () => {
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
          onStartTaskDraft: vi.fn(),
        })}
      />,
    )

    const devicesPanel = container.querySelector('#sidebar-panel-devices') as HTMLDivElement
    const tasksPanel = container.querySelector('#sidebar-panel-tasks') as HTMLDivElement
    expect(devicesPanel).not.toBeNull()
    expect(tasksPanel).not.toBeNull()
    expect(devicesPanel.hidden).toBe(false)
    expect(tasksPanel.hidden).toBe(true)

    // 切到任务 Tab 后，设备面板 DOM 实例未被卸载且保持滚动位置
    devicesPanel.scrollTop = 120
    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    expect(devicesPanel.hidden).toBe(true)
    expect(tasksPanel.hidden).toBe(false)
    expect(container.querySelector('#sidebar-panel-devices')).toBe(devicesPanel)
    expect(devicesPanel.scrollTop).toBe(120)
  })

  it('Host 独立 Tab 按紧急度分组展示，且设备 Tab 展开项目后展示显式 Host Agent 入口行', () => {
    window.localStorage.clear()
    const d1 = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha-box',
      caps: ['fs', 'git', 'chat'],
    })
    const projA = makeProject('d-1', '/work/starhive')
    const projB = makeProject('d-1', '/work/docs')
    const keyA = projectKey('d-1', projA.path)
    const keyB = projectKey('d-1', projB.path)
    const onActivateProject = vi.fn()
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
          hostId: 'project:starhive',
          scope: { kind: 'project' as const, projectPath: '/work/starhive' },
          title: 'starhive Host Agent',
          turnState: 'idle' as const,
          modelSelection: {},
          lastSeq: 12,
          pendingDecisionsCount: 2,
          pendingProposalsCount: 1,
          activeTasksCount: 1,
          enabledCronsCount: 0,
          compression: baseCompression,
          previewText: '等待你审批「部署变更」与提案「清理过期索引」',
          updatedAt: '2026-12-03T10:00:00.000Z',
        },
        {
          hostId: 'project:docs',
          scope: { kind: 'project' as const, projectPath: '/work/docs' },
          title: 'docs Host Agent',
          turnState: 'idle' as const,
          modelSelection: {},
          lastSeq: 2,
          pendingDecisionsCount: 0,
          pendingProposalsCount: 0,
          activeTasksCount: 0,
          enabledCronsCount: 0,
          compression: baseCompression,
          updatedAt: '2026-12-03T09:00:00.000Z',
        },
        {
          hostId: 'device',
          scope: { kind: 'device' as const },
          title: 'alpha-box Host Agent',
          turnState: 'running' as const,
          modelSelection: {},
          lastSeq: 5,
          pendingDecisionsCount: 0,
          pendingProposalsCount: 0,
          activeTasksCount: 1,
          enabledCronsCount: 0,
          compression: baseCompression,
          previewText: '正在巡检设备磁盘空间',
          updatedAt: '2026-12-03T10:01:00.000Z',
        },
      ],
    }

    render(
      <Sidebar
        {...makeProps(d1, {
          groups: [
            makeGroups(d1, {
              groups: [
                { key: keyA, path: projA.path, project: projA, sessions: [] },
                { key: keyB, path: projB.path, project: projB, sessions: [] },
              ],
            }),
          ],
          hostAgentsByDevice,
          onActivateProject,
          onActivateDevice,
          active: { type: 'project', key: keyA },
        })}
      />,
    )

    // 1. 设备 Tab 下展开的项目应显示显式 Host Agent 入口行，并携带待确认角标
    const hostRowA = screen.getByTestId(`sidebar-project-host-${keyA}`)
    expect(hostRowA).toHaveTextContent('Host Agent')
    expect(hostRowA).toHaveTextContent('2 拍板')
    expect(hostRowA).toHaveTextContent('1 提案')
    fireEvent.click(hostRowA)
    expect(onActivateProject).toHaveBeenCalledWith(keyA)

    // 2. 切到 Host Tab，应看到「需拍板与审阅」「托管中」与折叠的「空闲」分组
    const hostTab = screen.getByRole('tab', { name: /Host/ })
    expect(hostTab).toHaveTextContent('1')
    fireEvent.click(hostTab)

    const queue = screen.getByRole('region', { name: 'Host Agent 调度队列' })
    expect(within(queue).getByText('需拍板与审阅')).toBeInTheDocument()
    expect(within(queue).getByText('等待你审批「部署变更」与提案「清理过期索引」')).toBeInTheDocument()
    expect(within(queue).getByText('托管中')).toBeInTheDocument()
    expect(within(queue).getByText('alpha-box')).toBeInTheDocument()

    // 空闲分组默认折叠，点击展开后显示 docs
    expect(within(queue).queryByText('docs')).toBeNull()
    fireEvent.click(within(queue).getByRole('button', { name: /其余 1 个空闲 Host Agent/ }))
    expect(within(queue).getByText('docs')).toBeInTheDocument()

    // 点击设备总控卡片触发 onActivateDevice
    fireEvent.click(within(queue).getByText('alpha-box'))
    expect(onActivateDevice).toHaveBeenCalledWith('d-1')
  })
})
