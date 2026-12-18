import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { iso, makeDevice, makeSession } from './test/fixtures'
import {
  createFakeApi,
  openFirstSession,
  renderApp,
  subscribe,
  terminalTabs,
  waitForMain,
} from './test/harness'

const PROJECT_A = '/home/alpha/projects/starhive'
const PROJECT_B = '/home/alpha/workspace'

describe('侧栏项目分组与 shell', () => {
  it('设备 → 项目：离线设备变灰；会话按项目平铺，主目录会话进入其他会话', async () => {
    const online = makeDevice({ deviceId: 'd-1', hostname: 'alpha' })
    const offline = makeDevice({
      deviceId: 'd-2',
      hostname: 'pi-lab',
      status: 'offline',
      lastSeenAt: iso(-5 * 60_000),
    })
    const api = createFakeApi({
      devices: [online, offline],
      sessions: {
        'd-1': [
          makeSession({ name: 'shell-a1', kind: 'shell', cwd: PROJECT_A }),
          makeSession({ name: 'api 调试', kind: 'codex', cwd: PROJECT_B }),
          makeSession({ name: 'shell-home', kind: 'shell', cwd: '/home/alpha' }),
        ],
        'd-2': [makeSession({ name: 'shell-mhzk21-aa01bb', kind: 'shell', cwd: '/srv/monitor' })],
      },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [online, offline])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    expect(await within(sidebar).findByText(/2 个项目/)).toBeInTheDocument()
    expect(within(sidebar).getByText('离线 · 5 分钟前')).toBeInTheDocument()
    expect(within(sidebar).getByTestId('device-list-item-d-2')).toHaveClass('dis')

    fireEvent.click(within(sidebar).getByTestId('device-list-item-d-1'))
    const overview = await screen.findByTestId('device-overview-workspace')
    expect(within(overview).getByTestId('host-project-card-starhive')).toBeInTheDocument()
    expect(within(overview).getByTestId('host-project-card-workspace')).toBeInTheDocument()

    const group = within(overview).getByRole('button', { name: '其他会话 (1)' })
    fireEvent.click(group)
    expect(within(overview).getByText('shell-home')).toBeInTheDocument()
  })

  it('切换项目挂载各自终端；切走归还 channel，切回重新 attach', async () => {
    const api = createFakeApi({
      sessions: {
        'd-1': [
          makeSession({ name: 'shell-a1', kind: 'shell', cwd: PROJECT_A, createdAt: iso(-120_000) }),
          makeSession({ name: 'shell-b1', kind: 'shell', cwd: PROJECT_B, createdAt: iso(-60_000) }),
        ],
      },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])
    await openFirstSession(sockets, undefined, 1)
    expect(terminalTabs()).toHaveLength(1)

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.click(within(sidebar).getByTestId('device-list-item-d-1'))
    const overview = await screen.findByTestId('device-overview-workspace')
    fireEvent.click(
      within(within(overview).getByTestId('host-project-card-workspace')).getByRole('button', {
        name: '进入工作区 ↗',
      }),
    )
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 2 })
    })
    expect(socket.requests().filter(frame => frame.op === 'term.close')).toHaveLength(1)

    fireEvent.click(within(sidebar).getByTestId('device-list-item-d-1'))
    const overview2 = await screen.findByTestId('device-overview-workspace')
    fireEvent.click(
      within(within(overview2).getByTestId('host-project-card-starhive')).getByRole('button', {
        name: '进入工作区 ↗',
      }),
    )
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 3 })
    })
    expect(socket.requests().filter(frame => frame.op === 'term.open')).toHaveLength(3)
    expect(socket.requests().filter(frame => frame.op === 'term.close')).toHaveLength(2)
  })

  it('项目内「+」直接在项目路径新建 shell，不询问目录', async () => {
    const api = createFakeApi({
      sessions: { 'd-1': [makeSession({ name: 'shell-a0', kind: 'shell', cwd: PROJECT_A })] },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])
    await openFirstSession(sockets, undefined, 1)

    fireEvent.click(screen.getByRole('button', { name: '新建终端' }))
    await waitFor(() =>
      expect(api.createSession).toHaveBeenCalledWith('d-1', { kind: 'shell', cwd: PROJECT_A }),
    )
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 2 })
    })
    expect(terminalTabs().length).toBeGreaterThanOrEqual(2)
  })

  it('项目外用 ⌥T / 设备菜单新建会话，目录记忆优先于 home', async () => {
    window.localStorage.setItem('starhive.cwd.d-1', '/srv/starhive')
    const api = createFakeApi({ devices: [makeDevice()], sessions: { 'd-1': [] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.contextMenu(within(sidebar).getByText('alpha'))
    fireEvent.click(await screen.findByRole('menuitem', { name: /新建终端/ }))
    const dialog = await screen.findByRole('dialog', { name: '新建终端' })
    expect(within(dialog).getByLabelText('工作目录')).toHaveValue('/srv/starhive')

    act(() => within(dialog).getByRole('button', { name: '新建终端' }).click())
    await waitFor(() =>
      expect(api.createSession).toHaveBeenCalledWith('d-1', {
        kind: 'shell',
        cwd: '/srv/starhive',
      }),
    )
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 1 })
    })
    expect(await screen.findByText('这个会话不属于任何项目')).toBeInTheDocument()
  })

  it('首次新会话用设备 home，并支持数字键 1 创建', async () => {
    const api = createFakeApi({ devices: [makeDevice()], sessions: { 'd-1': [] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.contextMenu(within(sidebar).getByText('alpha'))
    fireEvent.click(await screen.findByRole('menuitem', { name: /新建终端/ }))
    const dialog = await screen.findByRole('dialog', { name: '新建终端' })
    expect(within(dialog).getByLabelText('工作目录')).toHaveValue('/home/alpha')

    fireEvent.keyDown(document.body, { key: '1', code: 'Digit1' })

    await waitFor(() =>
      expect(api.createSession).toHaveBeenCalledWith('d-1', {
        kind: 'shell',
        cwd: '/home/alpha',
      }),
    )
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 3 })
    })
    expect(await screen.findByRole('application', { name: '终端：Shell · alpha' })).toBeInTheDocument()
  })

  it('收起 shell 只发 term.close，不结束会话；结束会话需要二次确认', async () => {
    const session = makeSession({ name: 'shell-mi3x8k-a1b2c3', kind: 'shell' })
    const api = createFakeApi({ devices: [makeDevice()], sessions: { 'd-1': [session] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])
    await openFirstSession(sockets, undefined, 1)

    const shell = screen.getByRole('tablist', { name: '项目终端' })
    fireEvent.click(within(shell).getByRole('button', { name: /^收起终端 / }))
    await waitFor(() => expect(terminalTabs()).toHaveLength(0))
    expect(socket.request('term.close')?.body).toEqual({ channel: 1 })
    expect(api.killSession).not.toHaveBeenCalled()

    // 从「更多」恢复后，右键标签结束会话。
    fireEvent.click(screen.getByRole('button', { name: '更多 1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /打开 Shell · starhive/ }))
    const tab = await screen.findByRole('tab', { name: /Shell · starhive/ })
    fireEvent.contextMenu(tab)
    fireEvent.click(await screen.findByRole('menuitem', { name: /在设备上结束会话/ }))
    const dialog = await screen.findByRole('dialog', { name: '结束会话' })
    expect(api.killSession).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: '结束会话' }))
    await waitFor(() =>
      expect(api.killSession).toHaveBeenCalledWith('d-1', 'shell-mi3x8k-a1b2c3'),
    )
    expect(await screen.findByText('会话已结束')).toBeInTheDocument()
  })

  it('同一设备显示名冲突时按创建时间区分（侧栏其他会话 / 命令面板）', async () => {
    const first = makeSession({
      name: 'shell-aaa111-bbb222',
      kind: 'shell',
      cwd: '/home/alpha',
      createdAt: iso(-120_000),
    })
    const second = makeSession({
      name: 'shell-ccc333-ddd444',
      kind: 'shell',
      cwd: '/home/alpha',
      createdAt: iso(-60_000),
    })
    const api = createFakeApi({
      devices: [makeDevice()],
      sessions: { 'd-1': [first, second] },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [makeDevice()])
    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.click(within(sidebar).getByTestId('device-list-item-d-1'))
    const overview = await screen.findByTestId('device-overview-workspace')

    fireEvent.click(within(overview).getByRole('button', { name: '其他会话 (2)' }))
    const rows = await within(overview).findAllByText(/^Shell · alpha · \d{2}:\d{2}$/)
    expect(rows).toHaveLength(2)
    const labels = rows.map(row => row.textContent ?? '')
    expect(new Set(labels).size).toBe(2)

    fireEvent.keyDown(document.body, { key: 'F1', code: 'F1' })
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    const options = within(palette)
      .getAllByRole('option')
      .filter(option => /Shell · alpha · \d{2}:\d{2}/.test(option.textContent ?? ''))
    expect(options).toHaveLength(2)
    expect(new Set(options.map(option => option.textContent)).size).toBe(2)
  })
})
