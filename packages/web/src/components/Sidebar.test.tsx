import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  STARHIVE_BOT_ID,
  createGenesisStarhiveBot,
  type BotDefinition,
  type DeviceSummary,
  type HostAgentSummary,
  type Project,
} from '@starhive/protocol'

import { makeDevice } from '../test/fixtures'
import { projectKey } from '../state/projects'
import { createWorkspaceState, type DeviceGroups } from '../state/workspaceState'
import { Sidebar, type SidebarProps } from './Sidebar'
import type { UnifiedAttentionItem } from './sidebar/taskQueue'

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
    sidebarTab: 'hosts',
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

describe('Sidebar：Scenario | Host 导航', () => {
  it('默认展示 Scenario Tab（隐藏旧任务 Tab），支持 Scenario | Host 互斥切换、持久化、键盘导航与双面板常驻', () => {
    window.localStorage.clear()
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'root-node', caps: ['fs', 'git', 'chat'] })
    const d2 = makeDevice({ deviceId: 'd-2', hostname: 'ivo-wsl', status: 'offline', caps: ['fs', 'git', 'chat'] })
    const starhive = createGenesisStarhiveBot('d-1', 1000)
    const olderBot: BotDefinition = {
      id: 'bot:scn_older',
      kind: 'scenario',
      name: 'NAS 管家',
      avatar: '💾',
      description: '存储巡检',
      personaPrompt: '',
      scope: { mode: 'scoped', deviceIds: ['d-1'] },
      hostDeviceId: 'd-1',
      attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
      createdAt: 1000,
      updatedAt: 2000,
    }
    const newerBot: BotDefinition = {
      id: 'bot:scn_newer',
      kind: 'scenario',
      name: 'Proxy Ops',
      avatar: '🧭',
      description: '代理运维',
      personaPrompt: '',
      scope: { mode: 'scoped', deviceIds: ['d-2'] },
      hostDeviceId: 'd-2',
      attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
      createdAt: 1000,
      updatedAt: 5000,
    }
    const onActivateBot = vi.fn()
    const onEditBot = vi.fn()
    window.localStorage.setItem('starhive.v2.botSeenSeq', JSON.stringify({ 'bot:scn_older': 2 }))
    const baseComp = {
      estimatedTokens: 0,
      softBudgetTokens: 80000,
      hardBudgetTokens: 120000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    }
    const botSummaries: Record<string, HostAgentSummary> = {
      'bot:scn_older': {
        hostId: 'bot:scn_older',
        scope: { kind: 'device' },
        title: 'NAS 管家',
        turnState: 'idle',
        modelSelection: {},
        lastSeq: 5,
        pendingDecisionsCount: 1,
        pendingProposalsCount: 0,
        activeTasksCount: 0,
        enabledCronsCount: 0,
        compression: baseComp,
        updatedAt: '2026-12-09T09:00:00.000Z',
        previewText: '磁盘 85%，请确认清理策略',
      },
      'bot:scn_newer': {
        hostId: 'bot:scn_newer',
        scope: { kind: 'device' },
        title: 'Proxy Ops',
        turnState: 'idle',
        modelSelection: {},
        lastSeq: 1,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        activeTasksCount: 0,
        enabledCronsCount: 0,
        compression: baseComp,
        updatedAt: '2026-12-09T08:00:00.000Z',
      },
    }

    const props = makeProps(d1, {
      devices: [d1, d2],
      groups: [makeGroups(d1), makeGroups(d2)],
      bots: [olderBot, newerBot, starhive],
      botSummaries,
      onActivateBot,
      onEditBot,
    })
    delete props.sidebarTab

    const { container } = render(<Sidebar {...props} />)
    const searchBtn = screen.getByRole('button', { name: '搜索或运行命令' })
    const tabList = screen.getByRole('tablist', { name: '侧栏视图' })
    const sideBody = container.querySelector('.side-body') as HTMLDivElement
    const attentionInbox = screen.getByRole('region', { name: '全局待处理收件箱' })
    const sfoot = container.querySelector('.sfoot') as HTMLDivElement
    expect(Boolean(searchBtn.compareDocumentPosition(tabList) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(Boolean(tabList.compareDocumentPosition(sideBody) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(Boolean(sideBody.compareDocumentPosition(attentionInbox) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(Boolean(attentionInbox.compareDocumentPosition(sfoot) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)

    const scenarioTab = screen.getByRole('tab', { name: /Scenario/ })
    const hostTab = screen.getByRole('tab', { name: /Host/ })
    expect(screen.queryByRole('tab', { name: /任务/ })).toBeNull()
    expect(scenarioTab).toHaveAttribute('aria-selected', 'true')
    expect(hostTab).toHaveAttribute('aria-selected', 'false')

    const scenarioPanel = container.querySelector('#sidebar-panel-scenarios') as HTMLDivElement
    const hostsPanel = container.querySelector('#sidebar-panel-hosts') as HTMLDivElement
    expect(scenarioPanel.hidden).toBe(false)
    expect(hostsPanel.hidden).toBe(true)

    const botItems = within(scenarioPanel).getAllByRole('listitem')
    expect(botItems[0]).toHaveAttribute('data-testid', `bot-queue-item-${STARHIVE_BOT_ID}`)
    expect(botItems[1]).toHaveAttribute('data-testid', 'bot-queue-item-bot:scn_older')
    expect(botItems[2]).toHaveAttribute('data-testid', 'bot-queue-item-bot:scn_newer')
    // 固定两行结构：无撑高胶囊行，状态以头像角标与第二行尾部轻量化徽标呈现
    for (const card of botItems) {
      expect(card.querySelector('.hq-pills')).toBeNull()
      expect(card.querySelector('.hq-top')).not.toBeNull()
      expect(card.querySelector('.hq-snip-row')).not.toBeNull()
    }
    expect(within(botItems[1]!).getByLabelText('需拍板 1')).toHaveTextContent('1')
    expect(within(botItems[1]!).getByLabelText('新回复')).toBeInTheDocument()
    expect(within(botItems[2]!).getByLabelText('宿主离线')).toBeInTheDocument()

    fireEvent.click(botItems[1]!)
    expect(onActivateBot).toHaveBeenCalledWith('bot:scn_older')
    expect(within(botItems[1]!).queryByLabelText('新回复')).toBeNull()

    expect(screen.queryByTestId('sidebar-create-bot-btn')).toBeNull()
    fireEvent.click(within(botItems[1]!).getByRole('button', { name: '编辑 NAS 管家' }))
    expect(onEditBot).toHaveBeenCalledWith(olderBot)

    scenarioPanel.scrollTop = 96
    fireEvent.click(hostTab)
    expect(hostTab).toHaveAttribute('aria-selected', 'true')
    expect(scenarioPanel.hidden).toBe(true)
    expect(hostsPanel.hidden).toBe(false)
    expect(window.localStorage.getItem('starhive.v2.sidebarTab')).toBe('hosts')
    expect(scenarioPanel.scrollTop).toBe(96)

    fireEvent.keyDown(hostTab.parentElement!, { key: 'ArrowLeft' })
    expect(scenarioTab).toHaveAttribute('aria-selected', 'true')
  })

  it('设备行 + 打开文件夹；旧设备与离线设备给出人话原因', () => {
    const old = makeDevice({ deviceId: 'd-1', hostname: 'gpu-node' })
    const oldProps = makeProps(old)
    const { unmount } = render(<Sidebar {...oldProps} />)
    const plus = screen.getByRole('button', { name: '在 gpu-node 上打开文件夹' })
    expect(plus).toHaveAttribute('title', '这台设备需要更新')
    fireEvent.click(plus)
    expect(oldProps.onUnsupported).toHaveBeenCalledWith('gpu-node 版本较旧，更新后即可使用文件夹')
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
    expect(within(alphaCard).getByText(/2 个项目/)).toBeInTheDocument()
    expect(alphaCard).toHaveAttribute('title', expect.stringContaining('2 项目'))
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
          scene: {
            ...createWorkspaceState({ openFiles: [{ path: '/a.ts' }] }),
            dirty: true,
            localReason: 'removed',
          },
        },
      ],
    })
    render(<Sidebar {...props} />)
    expect(screen.getByText('本地未保存')).toBeInTheDocument()
    fireEvent.click(screen.getByTitle(/项目已从列表移除/))
    expect(props.onActivateProject).toHaveBeenCalledWith(key)
  })

  it('有待更新在线设备时在设备栏右侧显示一键更新按钮，点击批量触发更新', () => {
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'alpha', status: 'online', updateAvailable: { version: '0.2.0' } })
    const d2 = makeDevice({ deviceId: 'd-2', hostname: 'beta', status: 'online', updateAvailable: { version: '0.2.0' } })
    const d3 = makeDevice({ deviceId: 'd-3', hostname: 'gamma', status: 'offline', updateAvailable: { version: '0.2.0' } })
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

  it('Host 设备卡片按设备类型与连接状态展示线性设备图标及角标', () => {
    const mac = makeDevice({ deviceId: 'd-mac', hostname: 'dev-macbook-air.local', os: 'darwin', status: 'online' })
    const server = makeDevice({ deviceId: 'd-srv', hostname: 'hub-node', os: 'linux', status: 'offline' })
    const devBox = makeDevice({ deviceId: 'd-dev', hostname: 'dev-workstation', os: 'linux', status: 'online' })
    const props = makeProps(mac, {
      devices: [mac, server, devBox],
      groups: [makeGroups(mac), makeGroups(server), makeGroups(devBox)],
    })
    const { rerender } = render(<Sidebar {...props} />)

    expect(screen.getByTestId('host-queue-item-d-mac').querySelector('[data-device-icon="laptop"][data-device-status="online"]')).not.toBeNull()
    expect(screen.getByTestId('host-queue-item-d-srv').querySelector('[data-device-icon="server"][data-device-status="offline"]')).not.toBeNull()
    expect(screen.getByTestId('host-queue-item-d-dev').querySelector('[data-device-icon="monitor"][data-device-status="online"]')).not.toBeNull()

    rerender(<Sidebar {...props} connection="reconnecting" />)
    expect(screen.getByTestId('host-queue-item-d-mac').querySelector('[data-device-icon="laptop"][data-device-status="idle"]')).not.toBeNull()
  })

  it('Host Tab 按最后交互时间倒序展示全部设备，并支持一键进入总控', () => {
    window.localStorage.clear()
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'alpha-box', caps: ['fs', 'git', 'chat'] })
    const d2 = makeDevice({ deviceId: 'd-2', hostname: 'idle-box', caps: ['fs', 'git', 'chat'] })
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
    const cards = within(queue).getAllByRole('listitem')
    for (const card of cards) {
      expect(card.querySelector('.hq-pills')).toBeNull()
      expect(card.querySelector('.hq-top')).not.toBeNull()
      expect(card.querySelector('.hq-snip-row')).not.toBeNull()
    }
    const alphaCard = screen.getByTestId('host-queue-item-d-1')
    expect(within(alphaCard).getByLabelText('2 待拍板 · 1 待确认 · 1 提案')).toHaveTextContent('4')
    expect(alphaCard).toHaveAttribute('title', expect.stringContaining('2 项目'))

    expect(cards.map(c => c.getAttribute('data-testid'))).toEqual([
      'host-queue-item-d-2',
      'host-queue-item-d-1',
    ])

    fireEvent.click(within(queue).getByText('alpha-box'))
    expect(onActivateDevice).toHaveBeenCalledWith('d-1')
  })

  it('Bot 与 Host 卡片在运行中与异常态下使用头像角标与尾部轻量化指示器，不渲染第三行胶囊', () => {
    window.localStorage.clear()
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'alpha-box', caps: ['fs', 'git', 'chat'] })
    const runningBot: BotDefinition = {
      id: 'bot:scn_run',
      kind: 'scenario',
      name: 'CI 值守',
      avatar: '⚙️',
      description: '流水线巡检',
      personaPrompt: '',
      scope: { mode: 'scoped', deviceIds: ['d-1'] },
      hostDeviceId: 'd-1',
      attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
      createdAt: 1000,
      updatedAt: 3000,
    }
    const errBot: BotDefinition = {
      id: 'bot:scn_err',
      kind: 'scenario',
      name: '告警值班',
      avatar: '🚨',
      description: '异常排查',
      personaPrompt: '',
      scope: { mode: 'scoped', deviceIds: ['d-1'] },
      hostDeviceId: 'd-1',
      attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
      createdAt: 1000,
      updatedAt: 2000,
    }
    const baseComp = {
      estimatedTokens: 0,
      softBudgetTokens: 80000,
      hardBudgetTokens: 120000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    }
    const botSummaries: Record<string, HostAgentSummary> = {
      'bot:scn_run': {
        hostId: 'bot:scn_run',
        scope: { kind: 'device' },
        title: 'CI 值守',
        turnState: 'running',
        modelSelection: {},
        lastSeq: 2,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        activeTasksCount: 1,
        enabledCronsCount: 0,
        compression: baseComp,
        updatedAt: '2026-12-09T09:00:00.000Z',
        previewText: '正在检查构建日志…',
      },
      'bot:scn_err': {
        hostId: 'bot:scn_err',
        scope: { kind: 'device' },
        title: '告警值班',
        turnState: 'error',
        modelSelection: {},
        lastSeq: 2,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        activeTasksCount: 0,
        enabledCronsCount: 0,
        compression: baseComp,
        updatedAt: '2026-12-09T08:00:00.000Z',
        previewText: '模型调用超时',
      },
    }
    const hostAgentsByDevice = {
      'd-1': [
        {
          hostId: 'device:self',
          scope: { kind: 'device' as const },
          singleHostMode: true,
          title: 'alpha-box Host Agent',
          turnState: 'running' as const,
          modelSelection: {},
          lastSeq: 5,
          pendingDecisionsCount: 0,
          pendingProposalsCount: 0,
          activeTasksCount: 1,
          enabledCronsCount: 0,
          compression: baseComp,
          updatedAt: '2026-12-09T09:00:00.000Z',
          previewText: '正在调度任务…',
        },
      ],
    }

    render(
      <Sidebar
        {...makeProps(d1, {
          sidebarTab: 'scenarios',
          bots: [runningBot, errBot],
          botSummaries,
          hostAgentsByDevice,
        })}
      />,
    )

    const runCard = screen.getByTestId('bot-queue-item-bot:scn_run')
    expect(runCard.querySelector('.hq-pills')).toBeNull()
    expect(runCard.querySelector('.hq-av-dot.running')).not.toBeNull()
    expect(within(runCard).getByLabelText('运行中')).toBeInTheDocument()

    const errCard = screen.getByTestId('bot-queue-item-bot:scn_err')
    expect(errCard.querySelector('.hq-pills')).toBeNull()
    expect(errCard).toHaveClass('err')
    expect(within(errCard).getByLabelText('异常')).toBeInTheDocument()

    const hostCard = screen.getByTestId('host-queue-item-d-1')
    expect(hostCard.querySelector('.hq-pills')).toBeNull()
    expect(hostCard.querySelector('.hq-av-dot.running')).not.toBeNull()
    expect(within(hostCard).getByLabelText('思考中')).toBeInTheDocument()
  })

  it('Bot 列表卡片按归属展示托管中任务数、运行态呼吸灯与待拍板叠加提示，0 任务或离线时不冗余展示', () => {
    window.localStorage.clear()
    const onlineDev = makeDevice({ deviceId: 'd-1', hostname: 'alpha-box', status: 'online' })
    const offlineDev = makeDevice({ deviceId: 'd-2', hostname: 'beta-box', status: 'offline' })
    const starhiveBot = createGenesisStarhiveBot('d-1')
    const baseBot = (id: string, name: string, hostDeviceId = 'd-1'): BotDefinition => ({
      ...starhiveBot,
      id,
      kind: 'scenario',
      name,
      avatar: '🧭',
      description: `${name} 场景`,
      personaPrompt: '',
      hostDeviceId,
      scope: { mode: 'scoped' },
    })
    const runBot = baseBot('bot:scn_run', '研发 Bot')
    const idleBot = baseBot('bot:scn_idle', '巡检 Bot')
    const zeroBot = baseBot('bot:scn_zero', '空闲 Bot')
    const offlineBot = baseBot('bot:scn_off', '离线 Bot', 'd-2')

    const makeSummary = (
      hostId: string,
      title: string,
      overrides: Partial<HostAgentSummary> = {},
    ): HostAgentSummary => ({
      hostId,
      scope: { kind: 'device' },
      title,
      turnState: 'idle',
      modelSelection: {},
      activeTasksCount: 0,
      runningTasksCount: 0,
      pendingDecisionsCount: 0,
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
      compression: {
        estimatedTokens: 0,
        softBudgetTokens: 80000,
        hardBudgetTokens: 120000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      lastSeq: 1,
      previewText: `${title} 最近消息`,
      updatedAt: '2026-12-10T09:00:00.000Z',
      ...overrides,
    })

    render(
      <Sidebar
        {...makeProps(onlineDev, {
          devices: [onlineDev, offlineDev],
          groups: [makeGroups(onlineDev), makeGroups(offlineDev)],
          bots: [starhiveBot, runBot, idleBot, zeroBot, offlineBot],
          botSummaries: {
            [STARHIVE_BOT_ID]: makeSummary(STARHIVE_BOT_ID, 'Starhive', {
              activeTasksCount: 2,
              runningTasksCount: 1,
              updatedAt: '2026-12-10T09:05:00.000Z',
            }),
            [runBot.id]: makeSummary(runBot.id, runBot.name, {
              activeTasksCount: 3,
              runningTasksCount: 2,
              pendingDecisionsCount: 1,
              updatedAt: '2026-12-10T09:04:00.000Z',
            }),
            [idleBot.id]: makeSummary(idleBot.id, idleBot.name, {
              activeTasksCount: 2,
              runningTasksCount: 0,
              updatedAt: '2026-12-10T09:03:00.000Z',
            }),
            [zeroBot.id]: makeSummary(zeroBot.id, zeroBot.name, {
              activeTasksCount: 0,
              runningTasksCount: 0,
              updatedAt: '2026-12-10T09:02:00.000Z',
            }),
            [offlineBot.id]: makeSummary(offlineBot.id, offlineBot.name, {
              activeTasksCount: 4,
              runningTasksCount: 1,
              updatedAt: '2026-12-10T09:01:00.000Z',
            }),
          },
          sidebarTab: 'hosts',
        })}
      />,
    )

    const botQueue = screen.getByTestId('sidebar-bot-queue')

    // 1. 总控 Starhive Bot：2 托管中 + 运行态呼吸灯（融入第二行尾部轻量化徽标，无第三行胶囊）
    const starhiveCard = within(botQueue).getByTestId(`bot-queue-item-${STARHIVE_BOT_ID}`)
    expect(starhiveCard.querySelector('.hq-pills')).toBeNull()
    const starhiveBadge = within(starhiveCard).getByTestId(`bot-managed-tasks-${STARHIVE_BOT_ID}`)
    expect(starhiveBadge).toHaveTextContent('2')
    expect(starhiveBadge).toHaveAttribute('aria-label', '2 托管中')
    expect(starhiveBadge).toHaveAttribute('data-running', 'true')
    expect(starhiveBadge.className).toContain('run')
    expect(starhiveBadge.querySelector('.hq-pulse-dot')).not.toBeNull()

    // 2. 研发 Bot：3 托管中（运行态）且叠加「需拍板 1」警告数字徽标，单行状态槽位严格 <= 2
    const runCard = within(botQueue).getByTestId(`bot-queue-item-${runBot.id}`)
    expect(runCard.querySelector('.hq-pills')).toBeNull()
    expect(within(runCard).getByTestId(`bot-status-slots-${runBot.id}`).children.length).toBeLessThanOrEqual(2)
    expect(within(runCard).getByLabelText('需拍板 1')).toHaveTextContent('1')
    const runBadge = within(runCard).getByTestId(`bot-managed-tasks-${runBot.id}`)
    expect(runBadge).toHaveTextContent('3')
    expect(runBadge).toHaveAttribute('aria-label', '3 托管中')
    expect(runBadge).toHaveAttribute('data-running', 'true')
    expect(runBadge.querySelector('.hq-pulse-dot')).not.toBeNull()

    // 3. 巡检 Bot：2 托管中（全部空闲/非运行态，中性样式且无呼吸灯）
    const idleBadge = within(botQueue).getByTestId(`bot-managed-tasks-${idleBot.id}`)
    expect(idleBadge).toHaveTextContent('2')
    expect(idleBadge).toHaveAttribute('aria-label', '2 托管中')
    expect(idleBadge).toHaveAttribute('data-running', 'false')
    expect(idleBadge.className).toContain('neutral')
    expect(idleBadge.querySelector('.hq-pulse-dot')).toBeNull()

    // 4. 空闲 Bot（0 任务）与离线宿主 Bot：不渲染托管中徽标
    expect(within(botQueue).queryByTestId(`bot-managed-tasks-${zeroBot.id}`)).toBeNull()
    expect(within(botQueue).queryByTestId(`bot-managed-tasks-${offlineBot.id}`)).toBeNull()
    const offlineCard = within(botQueue).getByTestId(`bot-queue-item-${offlineBot.id}`)
    expect(within(offlineCard).getByLabelText('宿主离线')).toBeInTheDocument()
  })

  it('底部待处理面板空态自动折叠为 36px 底条且移出新建任务，展开后支持键盘/拖拽调高与双击恢复默认；高危提案与入域须先展开详情', () => {
    window.localStorage.clear()
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs', 'git', 'chat'] })
    const onCreateBot = vi.fn()
    const onApproveProposal = vi.fn()
    const { container, rerender } = render(
      <Sidebar
        {...makeProps(device, {
          sidebarTab: 'scenarios',
          onCreateBot,
        })}
      />,
    )

    // Scenario Tab 补齐「+ 新建场景」入口
    fireEvent.click(screen.getByTestId('sidebar-new-bot-btn'))
    expect(onCreateBot).toHaveBeenCalledTimes(1)

    // 空态自动折叠为底条且不包含「+ 新建任务」
    const inbox = screen.getByTestId('sidebar-attention-inbox')
    const toggle = screen.getByTestId('attention-inbox-toggle')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(inbox).toHaveClass('collapsed')
    expect(screen.queryByTestId('attention-inbox-resizer')).toBeNull()
    expect(screen.queryByTestId('sidebar-new-task-btn')).toBeNull()

    // 手动展开后支持键盘/拖拽调高与双击恢复默认 36%
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const resizer = screen.getByTestId('attention-inbox-resizer')
    expect(inbox.style.getPropertyValue('--ainbox-ratio')).toBe('36%')
    expect(within(inbox).getByText('暂无待处理审批或提案')).toBeInTheDocument()

    fireEvent.keyDown(resizer, { key: 'ArrowUp' })
    expect(inbox.style.getPropertyValue('--ainbox-ratio')).toBe('40%')
    expect(window.localStorage.getItem('starhive.v2.attentionInboxRatio')).toBe('0.400')

    const splitEl = container.querySelector('.side-split') as HTMLDivElement
    vi.spyOn(splitEl, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 260,
      bottom: 500,
      width: 260,
      height: 500,
      toJSON: () => ({}),
    })
    fireEvent.pointerDown(resizer, { button: 0, clientY: 300 })
    fireEvent.pointerMove(window, { clientY: 250 })
    fireEvent.pointerUp(window)
    expect(inbox.style.getPropertyValue('--ainbox-ratio')).toBe('50%')
    fireEvent.doubleClick(resizer)
    expect(inbox.style.getPropertyValue('--ainbox-ratio')).toBe('36%')

    // 传入高危提案 + 低危提案：低危不计入角标，高危必须先展开详情后才能决策
    rerender(
      <Sidebar
        {...makeProps(device, {
          sidebarTab: 'scenarios',
          onApproveProposal,
          unifiedAttention: [
            {
              kind: 'proposal',
              id: 'proposal:p-high',
              priority: 2,
              updatedAtMs: 2000,
              proposal: {
                id: 'p-high',
                deviceId: 'd-1',
                hostname: 'alpha',
                hostId: 'device',
                scope: { kind: 'device' },
                proposal: {
                  id: 'p-high',
                  hostId: 'device',
                  scope: { kind: 'device' },
                  status: 'pending',
                  title: '高危证书替换',
                  category: 'security',
                  severity: 'high',
                  fingerprint: 'fp-high',
                  summary: '将替换生产 TLS 证书并重启网关',
                  context: 'ctx',
                  proposedPlan: '1. 备份旧证书 2. 写入新证书 3. reload',
                  affectedFiles: [],
                  suggestedEngine: 'claude',
                  createdAt: '2026-12-10T09:00:00.000Z',
                  updatedAt: '2026-12-10T09:00:00.000Z',
                },
              },
            },
            {
              kind: 'proposal',
              id: 'proposal:p-low',
              priority: 5,
              updatedAtMs: 1000,
              proposal: {
                id: 'p-low',
                deviceId: 'd-1',
                hostname: 'alpha',
                hostId: 'device',
                scope: { kind: 'device' },
                proposal: {
                  id: 'p-low',
                  hostId: 'device',
                  scope: { kind: 'device' },
                  status: 'pending',
                  title: '低危依赖巡检',
                  category: 'maintenance',
                  severity: 'low',
                  fingerprint: 'fp-low',
                  summary: '建议升级 minor 依赖',
                  context: 'ctx',
                  proposedPlan: 'pnpm up',
                  affectedFiles: [],
                  suggestedEngine: 'claude',
                  createdAt: '2026-12-10T08:00:00.000Z',
                  updatedAt: '2026-12-10T08:00:00.000Z',
                },
              },
            },
          ],
        })}
      />,
    )

    // 低危提案不计入红点角标（仅计 1 条高危）
    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('1')
    const highCard = screen.getByTestId('attention-item-proposal-p-high')
    expect(within(highCard).queryByRole('button', { name: '批准派发' })).toBeNull()
    fireEvent.click(within(highCard).getByTestId('attention-expand-proposal:p-high'))
    expect(within(highCard).getByTestId('attention-detail-proposal:p-high')).toHaveTextContent('备份旧证书')
    fireEvent.click(within(highCard).getByRole('button', { name: '批准派发' }))
    expect(onApproveProposal).toHaveBeenCalledTimes(1)
  })

  it('仅含低危提案（badgeCount === 0）时收件箱保持静默折叠，出现高危/审批项后自动展开', () => {
    localStorage.clear()
    const dev = makeDevice({ deviceId: 'd-1', hostname: 'alpha', status: 'online' })
    const lowProposalItem: UnifiedAttentionItem = {
      kind: 'proposal',
      id: 'proposal:p-low-only',
      priority: 5,
      updatedAtMs: 1000,
      proposal: {
        id: 'p-low-only',
        deviceId: 'd-1',
        hostname: 'alpha',
        hostId: 'device',
        scope: { kind: 'device' },
        proposal: {
          id: 'p-low-only',
          hostId: 'device',
          scope: { kind: 'device' },
          status: 'pending',
          title: '低危依赖巡检',
          category: 'maintenance',
          severity: 'low',
          fingerprint: 'fp-low-only',
          summary: '建议升级 minor 依赖',
          context: 'ctx',
          proposedPlan: 'pnpm up',
          affectedFiles: [],
          suggestedEngine: 'claude',
          createdAt: '2026-12-10T08:00:00.000Z',
          updatedAt: '2026-12-10T08:00:00.000Z',
        },
      },
    }
    const botAttentionItem: UnifiedAttentionItem = {
      kind: 'host_attention',
      id: 'host_att:bot:scn-1',
      priority: 0,
      updatedAtMs: 2000,
      attention: {
        id: 'bot:scn-1',
        sourceKind: 'bot',
        targetId: 'scn-1',
        label: '发布管家',
        pendingDecisionsCount: 1,
        unconfirmedTasksCount: 0,
        updatedAtMs: 2000,
      },
    }

    const { rerender } = render(
      <Sidebar
        {...makeProps(dev, {
          unifiedAttention: [lowProposalItem],
        })}
      />,
    )

    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('0')
    expect(screen.getByTestId('attention-inbox-toggle')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('attention-inbox-resizer')).toBeNull()

    // 新增需要角标的待处理项 -> 自动展开
    rerender(
      <Sidebar
        {...makeProps(dev, {
          unifiedAttention: [botAttentionItem, lowProposalItem],
        })}
      />,
    )
    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('1')
    expect(screen.getByTestId('attention-inbox-toggle')).toHaveAttribute('aria-expanded', 'true')

    // 审批清零只剩低危提案 -> 自动折叠
    rerender(
      <Sidebar
        {...makeProps(dev, {
          unifiedAttention: [lowProposalItem],
        })}
      />,
    )
    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('0')
    expect(screen.getByTestId('attention-inbox-toggle')).toHaveAttribute('aria-expanded', 'false')
  })

  it('侧栏收件箱透传 onQuickApproveChat 与首条待审批摘要并支持原地允许/拒绝', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha' })
    const onQuickApproveChat = vi.fn()
    const waitingChat = {
      chatId: 'chat-approve-1',
      engine: 'claude' as const,
      cwd: '/repo/starhive',
      mode: 'default' as const,
      title: '执行迁移脚本',
      turnState: 'idle' as const,
      pendingApprovals: 1,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:01:00.000Z',
      lastSeq: 3,
    }
    const chatItem: UnifiedAttentionItem = {
      kind: 'chat',
      id: 'chat:chat-approve-1',
      priority: 1,
      updatedAtMs: Date.parse(waitingChat.updatedAt),
      item: {
        hotkeyId: 'chat-approve-1',
        projectKey: 'dev-1\u0000/repo/starhive',
        projectName: 'starhive',
        projectPath: '/repo/starhive',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: waitingChat,
        bucket: 'attention',
        attentionKind: 'waiting',
        merged: false,
        unread: false,
        promotedSession: false,
      },
    }

    render(
      <Sidebar
        {...makeProps(dev, {
          unifiedAttention: [chatItem],
          chatApprovalPreviews: {
            'dev-1\u0000chat-approve-1': {
              requestId: 'req-1',
              kind: 'approval',
              tool: 'Bash',
              command: 'pnpm db:migrate',
              summary: '执行数据库迁移',
            },
          },
          onQuickApproveChat,
        })}
      />,
    )

    expect(screen.getByTestId('attention-chat-summary-chat-approve-1')).toHaveTextContent(
      'Bash: pnpm db:migrate',
    )
    fireEvent.click(screen.getByTestId('attention-quick-approve-chat-approve-1'))
    expect(onQuickApproveChat).toHaveBeenCalledWith(chatItem.item, 'once')
    fireEvent.click(screen.getByTestId('attention-quick-reject-chat-approve-1'))
    expect(onQuickApproveChat).toHaveBeenCalledWith(chatItem.item, 'reject')
  })
})
