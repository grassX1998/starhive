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

describe('Sidebar：Scenario | 设备 / 节点导航', () => {
  it('默认展示 Scenario Tab（隐藏旧任务 Tab），支持 Scenario | 设备 / 节点互斥切换、持久化、键盘导航与双面板常驻', () => {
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

    const scenarioTab = screen.getByRole('tab', { name: /助手/ })
    const hostTab = screen.getByRole('tab', { name: /设备 \/ 节点/ })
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

    const alphaCard = screen.getByTestId('device-list-item-d-1')
    const offlineCard = screen.getByTestId('device-list-item-d-2')
    expect(alphaCard).toHaveClass('sel')
    expect(within(alphaCard).getByText(/2 个项目/)).toBeInTheDocument()
    expect(alphaCard).toHaveAttribute('title', expect.stringContaining('2 个托管项目'))
    expect(offlineCard).toHaveClass('dis')

    // 该设备下的托管项目直接展示并可点击进入
    expect(screen.getByTestId(`device-project-item-${keyFirst}`)).toHaveTextContent('starhive')
    expect(screen.getByTestId(`device-project-item-${keySecond}`)).toHaveTextContent('web')
    fireEvent.click(screen.getByTestId(`device-project-item-${keyFirst}`))
    expect(props.onActivateProject).toHaveBeenCalledWith(keyFirst)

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

  it('设备 / 节点卡片按设备类型与连接状态展示线性设备图标及角标', () => {
    const mac = makeDevice({ deviceId: 'd-mac', hostname: 'dev-macbook-air.local', os: 'darwin', status: 'online' })
    const server = makeDevice({ deviceId: 'd-srv', hostname: 'hub-node', os: 'linux', status: 'offline' })
    const devBox = makeDevice({ deviceId: 'd-dev', hostname: 'dev-workstation', os: 'linux', status: 'online' })
    const props = makeProps(mac, {
      devices: [mac, server, devBox],
      groups: [makeGroups(mac), makeGroups(server), makeGroups(devBox)],
    })
    const { rerender } = render(<Sidebar {...props} />)

    expect(screen.getByTestId('device-list-item-d-mac').querySelector('[data-device-icon="laptop"][data-device-status="online"]')).not.toBeNull()
    expect(screen.getByTestId('device-list-item-d-srv').querySelector('[data-device-icon="server"][data-device-status="offline"]')).not.toBeNull()
    expect(screen.getByTestId('device-list-item-d-dev').querySelector('[data-device-icon="monitor"][data-device-status="online"]')).not.toBeNull()

    rerender(<Sidebar {...props} connection="reconnecting" />)
    expect(screen.getByTestId('device-list-item-d-mac').querySelector('[data-device-icon="laptop"][data-device-status="idle"]')).not.toBeNull()
  })

  it('设备 / 节点 Tab 按在线状态与主机名稳定排序，不展示 Host Agent 未读红点或聊天摘要', () => {
    window.localStorage.clear()
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'beta-box', status: 'online', os: 'linux', arch: 'x64', version: '0.50.0', caps: ['fs', 'git', 'chat'] })
    const d2 = makeDevice({ deviceId: 'd-2', hostname: 'alpha-box', status: 'online', os: 'darwin', arch: 'arm64', version: '0.50.0', caps: ['fs', 'git', 'chat'] })
    const d3 = makeDevice({ deviceId: 'd-3', hostname: 'aaa-offline', status: 'offline', os: 'linux', arch: 'x64', version: '0.49.0' })
    const projA = makeProject('d-2', '/work/starhive')
    const projB = makeProject('d-2', '/work/docs')
    const keyA = projectKey('d-2', projA.path)
    const keyB = projectKey('d-2', projB.path)
    const onActivateDevice = vi.fn()

    render(
      <Sidebar
        {...makeProps(d1, {
          devices: [d1, d2, d3],
          groups: [
            makeGroups(d1),
            makeGroups(d2, {
              groups: [
                { key: keyA, path: projA.path, project: projA, sessions: [] },
                { key: keyB, path: projB.path, project: projB, sessions: [] },
              ],
            }),
            makeGroups(d3),
          ],
          onActivateDevice,
          active: { type: 'project', key: keyA },
        })}
      />,
    )

    const devicesTab = screen.getByRole('tab', { name: /^设备 \/ 节点$/ })
    expect(devicesTab).toHaveAttribute('aria-selected', 'true')
    expect(devicesTab.querySelector('.tq-badge')).toBeNull()

    const listRegion = screen.getByRole('region', { name: '设备与节点列表' })
    const deviceCards = Array.from(listRegion.querySelectorAll('[data-testid^="device-list-item-"]'))
    expect(deviceCards.map(c => c.getAttribute('data-testid'))).toEqual([
      'device-list-item-d-2',
      'device-list-item-d-1',
      'device-list-item-d-3',
    ])

    const alphaCard = screen.getByTestId('device-list-item-d-2')
    expect(alphaCard).toHaveTextContent('在线 · macOS/arm64 · v0.50.0 · 2 个项目')
    expect(alphaCard.querySelector('.hq-dot.unread')).toBeNull()
    expect(alphaCard.querySelector('.hq-badge')).toBeNull()

    fireEvent.click(within(listRegion).getByText('alpha-box'))
    expect(onActivateDevice).toHaveBeenCalledWith('d-2')
  })

  it('Bot 卡片在运行中与异常态下使用头像角标与尾部轻量化指示器，不渲染第三行胶囊', () => {
    window.localStorage.clear()
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'alpha-box', caps: ['fs', 'git', 'chat'] })
    const runningBot: BotDefinition = {
      id: 'bot:scn_run',
      kind: 'scenario',
      name: 'CI 值守',
      avatar: '⚙️',
      description: '流水线巡检',
      personaPrompt: '',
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
        activeTasksCount: 0,
        enabledCronsCount: 0,
        compression: baseComp,
        updatedAt: '2026-12-09T08:00:00.000Z',
        previewText: '模型调用超时',
      },
    }

    render(
      <Sidebar
        {...makeProps(d1, {
          sidebarTab: 'scenarios',
          bots: [runningBot, errBot],
          botSummaries,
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
    expect(within(inbox).getByText('暂无待处理审批或待审方案')).toBeInTheDocument()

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

    // 传入高危 plan_approval + 低危 plan_approval：低危不计入角标，点击直接进入 Plan Task 详情审阅（无原地盲批按钮）
    const onActivateProjectChat = vi.fn()
    const makePlanItem = (chatId: string, title: string, severity: 'high' | 'low'): UnifiedAttentionItem => ({
      kind: 'plan_approval',
      id: `plan_approval:d-1:/repo\u0000${chatId}`,
      priority: severity === 'high' ? 2 : 5,
      updatedAtMs: severity === 'high' ? 2000 : 1000,
      severity,
      item: {
        hotkeyId: `chat:d-1:/repo\u0000${chatId}`,
        projectKey: 'd-1:/repo',
        projectName: 'repo',
        projectPath: '/repo',
        duplicateProject: false,
        device,
        offline: false,
        chat: {
          chatId,
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          kind: 'task',
          taskIntent: 'plan',
          title,
          turnState: 'idle',
          pendingApprovals: 0,
          createdAt: '2026-12-10T09:00:00.000Z',
          updatedAt: '2026-12-10T09:00:00.000Z',
          lastSeq: 1,
          findingMeta: {
            fingerprint: `fp-${chatId}`,
            category: severity === 'high' ? 'security' : 'maintenance',
            severity,
            occurrenceCount: 1,
          },
        },
        bucket: 'review',
        merged: false,
        unread: false,
        promotedSession: false,
      },
    })
    rerender(
      <Sidebar
        {...makeProps(device, {
          sidebarTab: 'scenarios',
          onActivateProjectChat,
          unifiedAttention: [
            makePlanItem('plan-high', '高危证书替换方案', 'high'),
            makePlanItem('plan-low', '低危依赖巡检方案', 'low'),
          ],
        })}
      />,
    )

    // 待处理角标统一按 countBadgeAttentionItems（badgeCount=1）计数，与 StatusBar 同口径
    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('1')
    expect(screen.getByTestId('attention-inbox-count').className).toContain('warn')
    const highCard = screen.getByTestId('attention-item-plan-plan-high')
    expect(within(highCard).queryByRole('button')).toBeNull()
    fireEvent.click(highCard)
    expect(onActivateProjectChat).toHaveBeenCalledWith('d-1:/repo', 'plan-high')
  })

  it('仅含低危 plan_approval（badgeCount === 0）时收件箱保持静默折叠，出现高危/审批项后自动展开', () => {
    localStorage.clear()
    const dev = makeDevice({ deviceId: 'd-1', hostname: 'alpha', status: 'online' })
    const lowPlanItem: UnifiedAttentionItem = {
      kind: 'plan_approval',
      id: 'plan_approval:d-1:/repo\u0000plan-low-only',
      priority: 5,
      updatedAtMs: 1000,
      severity: 'low',
      item: {
        hotkeyId: 'chat:d-1:/repo\u0000plan-low-only',
        projectKey: 'd-1:/repo',
        projectName: 'repo',
        projectPath: '/repo',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: {
          chatId: 'plan-low-only',
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          kind: 'task',
          taskIntent: 'plan',
          title: '低危依赖巡检方案',
          turnState: 'idle',
          pendingApprovals: 0,
          createdAt: '2026-12-10T08:00:00.000Z',
          updatedAt: '2026-12-10T08:00:00.000Z',
          lastSeq: 1,
          findingMeta: {
            fingerprint: 'fp-low-only',
            category: 'maintenance',
            severity: 'low',
            occurrenceCount: 1,
          },
        },
        bucket: 'review',
        merged: false,
        unread: false,
        promotedSession: false,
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
          unifiedAttention: [lowPlanItem],
        })}
      />,
    )

    // 统一按 badgeCount 计数：仅低危 plan_approval 时 badgeCount === 0，保持 muted 与静默折叠
    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('0')
    expect(screen.getByTestId('attention-inbox-count').className).toContain('muted')
    expect(screen.getByTestId('attention-inbox-toggle')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('attention-inbox-resizer')).toBeNull()

    // 新增需要角标的待处理项 -> 自动展开，角标显示 badgeCount（1）
    rerender(
      <Sidebar
        {...makeProps(dev, {
          unifiedAttention: [botAttentionItem, lowPlanItem],
        })}
      />,
    )
    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('1')
    expect(screen.getByTestId('attention-inbox-count').className).toContain('warn')
    expect(screen.getByTestId('attention-inbox-toggle')).toHaveAttribute('aria-expanded', 'true')

    // 审批清零只剩低危提案 -> 自动折叠，角标归零
    rerender(
      <Sidebar
        {...makeProps(dev, {
          unifiedAttention: [lowPlanItem],
        })}
      />,
    )
    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('0')
    expect(screen.getByTestId('attention-inbox-count').className).toContain('muted')
    expect(screen.getByTestId('attention-inbox-toggle')).toHaveAttribute('aria-expanded', 'false')
  })

  it('侧栏收件箱透传 onQuickApproveChat 与首条待审批摘要并支持原地允许/拒绝', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha' })
    const onQuickApproveChat = vi.fn()
    const waitingChat = {
      chatId: 'chat-approve-1',
      engine: 'agy' as const,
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

  it('侧栏收件箱对高危审批禁用原地「允许本次」，改为「进入详情确认」并保留「拒绝」', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha' })
    const onQuickApproveChat = vi.fn()
    const onActivateProjectChat = vi.fn()
    const waitingChat = {
      chatId: 'chat-high-1',
      engine: 'agy' as const,
      cwd: '/repo/starhive',
      mode: 'default' as const,
      title: '清理临时目录',
      turnState: 'idle' as const,
      pendingApprovals: 1,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:01:00.000Z',
      lastSeq: 3,
    }
    const chatItem: UnifiedAttentionItem = {
      kind: 'chat',
      id: 'chat:chat-high-1',
      priority: 0,
      updatedAtMs: Date.parse(waitingChat.updatedAt),
      item: {
        hotkeyId: 'chat-high-1',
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
            'dev-1\u0000chat-high-1': {
              requestId: 'req-high-1',
              kind: 'approval',
              tool: 'Bash',
              command: 'rm -rf /tmp/starhive-cache',
              summary: '删除缓存目录',
            },
          },
          onQuickApproveChat,
          onActivateProjectChat,
        })}
      />,
    )

    expect(screen.getByTestId('attention-high-risk-chat-high-1')).toHaveTextContent('高风险')
    expect(screen.queryByTestId('attention-quick-approve-chat-high-1')).toBeNull()
    fireEvent.click(screen.getByTestId('attention-open-detail-chat-high-1'))
    expect(onActivateProjectChat).toHaveBeenCalledWith('dev-1\u0000/repo/starhive', 'chat-high-1')
    expect(onQuickApproveChat).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('attention-quick-reject-chat-high-1'))
    expect(onQuickApproveChat).toHaveBeenCalledWith(chatItem.item, 'reject')
  })

  it('mission_attention 复合条目展示 Mission 徽标且绝不渲染假审批按钮，点击直达 boundMission', () => {
    localStorage.clear()
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha' })
    const onActivateProjectChat = vi.fn()
    const onQuickApproveChat = vi.fn()
    const planChat = {
      chatId: 'plan-comp-1',
      engine: 'agy' as const,
      cwd: '/repo/demo',
      mode: 'default' as const,
      kind: 'task' as const,
      taskIntent: 'plan' as const,
      managedMissionId: 'miss-comp-1',
      title: '自动化发布方案',
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:01:00.000Z',
      lastSeq: 5,
    }
    const boundMission = {
      chatId: 'miss-comp-1',
      engine: 'agy' as const,
      cwd: '/repo/demo',
      mode: 'default' as const,
      kind: 'task' as const,
      taskKind: 'orchestrator' as const,
      title: '自动化发布 Mission',
      turnState: 'idle' as const,
      pendingApprovals: 0,
      missionProgress: {
        phase: 'paused' as const,
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 3,
      },
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:02:00.000Z',
      lastSeq: 8,
    }
    const missionAttentionItem: UnifiedAttentionItem = {
      kind: 'chat',
      id: 'chat:dev-1:/repo/demo\u0000plan-comp-1',
      priority: 1,
      updatedAtMs: Date.parse(planChat.updatedAt),
      item: {
        hotkeyId: 'chat:dev-1:/repo/demo\u0000plan-comp-1',
        projectKey: 'dev-1:/repo/demo',
        projectName: 'demo',
        projectPath: '/repo/demo',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: planChat,
        boundMission,
        bucket: 'attention',
        attentionKind: 'mission_attention',
        merged: false,
        unread: false,
        promotedSession: false,
      },
    }
    const staleWaitingNoPreview: UnifiedAttentionItem = {
      kind: 'chat',
      id: 'chat:dev-1:/repo/demo\u0000chat-stale-1',
      priority: 0,
      updatedAtMs: Date.parse(planChat.updatedAt),
      item: {
        hotkeyId: 'chat:dev-1:/repo/demo\u0000chat-stale-1',
        projectKey: 'dev-1:/repo/demo',
        projectName: 'demo',
        projectPath: '/repo/demo',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: { ...planChat, chatId: 'chat-stale-1', pendingApprovals: 1, managedMissionId: undefined },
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
          unifiedAttention: [missionAttentionItem, staleWaitingNoPreview],
          chatApprovalPreviews: {},
          onActivateProjectChat,
          onQuickApproveChat,
        })}
      />,
    )

    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('2')
    expect(screen.getByTestId('sidebar-mission-badge-miss-comp-1')).toBeTruthy()
    expect(screen.queryByTestId('attention-quick-approve-plan-comp-1')).toBeNull()
    expect(screen.queryByTestId('attention-quick-approve-chat-stale-1')).toBeNull()

    fireEvent.click(screen.getByTestId('attention-item-chat-plan-comp-1'))
    expect(onActivateProjectChat).toHaveBeenCalledWith('dev-1:/repo/demo', 'miss-comp-1')
  })

  it('收件箱主区与角标 1:1 严格对齐，静默项默认折叠至底部区，且支持视觉降噪中性态', () => {
    window.localStorage.clear()
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha', caps: ['fs', 'git', 'chat'] })
    const makeChatEntry = (
      chatId: string,
      title: string,
      attentionKind: 'waiting' | 'ci_failed',
      fixingCi = false,
    ): Extract<UnifiedAttentionItem, { kind: 'chat' }> => ({
      kind: 'chat',
      id: `chat:dev-1:/repo\u0000${chatId}`,
      priority: attentionKind === 'waiting' ? 0 : 4,
      updatedAtMs: 2000,
      item: {
        hotkeyId: `chat:dev-1:/repo\u0000${chatId}`,
        projectKey: 'dev-1:/repo',
        projectName: 'repo',
        projectPath: '/repo',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: {
          chatId,
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          kind: 'task',
          title,
          turnState: 'idle',
          pendingApprovals: attentionKind === 'waiting' ? 1 : 0,
          ...(fixingCi
            ? {
                remoteStatus: {
                  provider: 'github' as const,
                  host: 'github.com',
                  ownerRepo: 'org/repo',
                  branch: 'task/fix',
                  baseBranch: 'master',
                  mergedIntoBase: false,
                  ci: { state: 'failed' as const, total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
                  delivery: {
                    phase: 'fixing_ci' as const,
                    policy: {
                      autoMerge: true,
                      mergeMethod: 'squash' as const,
                      autoFixCi: true,
                      autoResolveConflict: true,
                      conflictStrategy: 'rebase' as const,
                      maxCiFixRounds: 3,
                      maxConflictRounds: 2,
                    },
                    ciFixRounds: 1,
                    conflictRounds: 0,
                    updatedAt: '2026-12-28T00:00:00Z',
                  },
                  syncedAt: '2026-12-28T00:00:00Z',
                },
              }
            : {}),
          createdAt: '2026-12-28T00:00:00Z',
          updatedAt: '2026-12-28T00:01:00Z',
          lastSeq: 1,
        },
        bucket: 'attention',
        attentionKind,
        merged: false,
        unread: false,
        promotedSession: false,
      },
    })
    const blockingItem = makeChatEntry('c-block', '待审批变更', 'waiting')
    const fixingCiItem = makeChatEntry('c-fix', '自动修复 CI 中', 'ci_failed', true)
    const lowPlanItem: UnifiedAttentionItem = {
      kind: 'plan_approval',
      id: 'plan_approval:dev-1:/repo\u0000p-low',
      priority: 5,
      updatedAtMs: 1900,
      severity: 'low',
      item: {
        ...blockingItem.item,
        hotkeyId: 'chat:dev-1:/repo\u0000p-low',
        chat: { ...blockingItem.item.chat, chatId: 'p-low', title: '低危巡检建议', pendingApprovals: 0 },
      },
    }

    const { rerender } = render(
      <Sidebar
        {...makeProps(dev, {
          unifiedAttention: [blockingItem, fixingCiItem, lowPlanItem],
        })}
      />,
    )

    // 角标为 1，主区严格仅渲染 1 条阻塞项
    expect(screen.getByTestId('attention-inbox-count')).toHaveTextContent('1')
    expect(screen.getByTestId('attention-inbox-count')).toHaveClass('warn')
    const primaryList = screen.getByTestId('attention-inbox-primary-list')
    expect(within(primaryList).getAllByRole('listitem')).toHaveLength(1)
    expect(within(primaryList).getByTestId('attention-item-chat-c-block')).toBeInTheDocument()
    expect(within(primaryList).queryByTestId('attention-item-chat-c-fix')).toBeNull()
    expect(within(primaryList).queryByTestId('attention-item-plan-p-low')).toBeNull()

    // 静默项默认折叠在「静默 / 稍后处理 (2)」
    const silentToggle = screen.getByTestId('attention-inbox-silent-toggle')
    expect(silentToggle).toHaveTextContent('静默 / 稍后处理 (2)')
    expect(silentToggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('attention-inbox-silent-list')).toBeNull()

    fireEvent.click(silentToggle)
    expect(silentToggle).toHaveAttribute('aria-expanded', 'true')
    const silentList = screen.getByTestId('attention-inbox-silent-list')
    expect(within(silentList).getAllByRole('listitem')).toHaveLength(2)
    expect(within(silentList).getByTestId('attention-item-chat-c-fix')).toBeInTheDocument()
    expect(within(silentList).getByTestId('attention-item-plan-p-low')).toBeInTheDocument()

    // 视觉降噪态：DecisionDeck 同屏可见时，收件箱与角标降噪为中性态
    rerender(
      <Sidebar
        {...makeProps(dev, {
          unifiedAttention: [blockingItem, fixingCiItem, lowPlanItem],
          deemphasizeAlerts: true,
        })}
      />,
    )
    expect(screen.getByTestId('sidebar-attention-inbox')).toHaveAttribute('data-alerts-deemphasized', 'true')
    expect(screen.getByTestId('sidebar-attention-inbox')).toHaveClass('muted-alerts')
    expect(screen.getByTestId('attention-inbox-count')).toHaveClass('muted')
    expect(screen.getByTestId('attention-inbox-count')).not.toHaveClass('warn')
  })

  it('Member 侧栏收件箱隐藏「批准入域」并展示提示，question 预览显示「待回答」', () => {
    window.localStorage.clear()
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'member-node', status: 'online' })
    const onRejectJoinRequest = vi.fn()
    const qEntry: UnifiedAttentionItem = {
      kind: 'chat',
      id: 'chat:dev-1:/repo\u0000c-q',
      priority: 0,
      updatedAtMs: 2100,
      item: {
        hotkeyId: 'chat:dev-1:/repo\u0000c-q',
        projectKey: 'dev-1:/repo',
        projectName: 'repo',
        projectPath: '/repo',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: {
          chatId: 'c-q',
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          title: '待回答需求',
          kind: 'task',
          turnState: 'idle',
          pendingApprovals: 1,
          createdAt: '2026-12-28T00:00:00Z',
          updatedAt: '2026-12-28T00:01:00Z',
          lastSeq: 1,
        },
        bucket: 'attention',
        attentionKind: 'waiting',
        merged: false,
        unread: false,
        promotedSession: false,
      },
    }
    const joinEntry: UnifiedAttentionItem = {
      kind: 'join_request',
      id: 'join:req-m1',
      priority: 1,
      updatedAtMs: 2000,
      request: {
        requestId: 'req-m1',
        deviceId: 'dev-new',
        hostname: 'new-mac',
        os: 'darwin',
        arch: 'arm64',
        sasCode: '123456',
        createdAt: 2000,
      },
    }

    render(
      <Sidebar
        {...makeProps(dev, {
          unifiedAttention: [qEntry, joinEntry],
          canApproveJoin: false,
          canRejectJoin: true,
          onRejectJoinRequest,
          chatApprovalPreviews: {
            'dev-1\u0000c-q': { requestId: 'q-1', kind: 'question', summary: '确认发布环境？' },
          },
        })}
      />,
    )

    expect(within(screen.getByTestId('attention-item-chat-c-q')).getByText('待回答')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('attention-expand-join:req-m1'))
    const detail = screen.getByTestId('attention-detail-join:req-m1')
    expect(within(detail).queryByRole('button', { name: '批准入域' })).toBeNull()
    expect(within(detail).getByTestId('attention-join-member-hint')).toBeInTheDocument()
    fireEvent.click(within(detail).getByRole('button', { name: '拒绝' }))
    expect(onRejectJoinRequest).toHaveBeenCalledWith('req-m1', 'new-mac')
  })
})
