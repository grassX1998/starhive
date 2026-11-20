import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { iso, makeDevice, makeSession } from './test/fixtures'
import {
  createFakeApi,
  openFirstSession,
  renderApp,
  subscribe,
  waitForMain,
} from './test/harness'

describe('侧栏与标签', () => {
  it('渲染设备与会话，离线设备变灰并显示「离线 · N 分钟前」', async () => {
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
          makeSession(),
          makeSession({
            name: 'shell-mi2p0d-77e1f0',
            kind: 'shell',
            cwd: '/home/alpha/workspace',
          }),
          makeSession({ name: 'api 调试', kind: 'codex', cwd: '/home/alpha/projects/api' }),
        ],
        'd-2': [makeSession({ name: 'shell-mhzk21-aa01bb', kind: 'shell', cwd: '/srv/monitor' })],
      },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [online, offline])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    expect(await within(sidebar).findByText('Claude · starhive')).toBeInTheDocument()
    expect(within(sidebar).getByText('Shell · workspace')).toBeInTheDocument()
    expect(within(sidebar).getByText('api 调试')).toBeInTheDocument()
    expect(within(sidebar).getByText('离线 · 5 分钟前')).toBeInTheDocument()
    expect(within(sidebar).getByText('pi-lab').closest('.row')).toHaveClass('offline')
  })

  it('单击会话打开标签；再次单击只切换，不重复打开', async () => {
    const api = createFakeApi({
      sessions: {
        'd-1': [
          makeSession(),
          makeSession({
            name: 'shell-mi2p0d-77e1f0',
            kind: 'shell',
            cwd: '/home/alpha/workspace',
          }),
        ],
      },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])
    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    await within(sidebar).findByText('Claude · starhive')

    await openFirstSession(sockets, /Claude · starhive/, 1)
    expect(screen.getAllByRole('tab')).toHaveLength(1)

    act(() => within(sidebar).getByText('Shell · workspace').click())
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(2))
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 2 })
    })
    expect(screen.getAllByRole('tab')[1]).toHaveAttribute('aria-selected', 'true')

    act(() => within(sidebar).getByText('Claude · starhive').click())
    await waitFor(() => expect(screen.getAllByRole('tab')[0]).toHaveAttribute('aria-selected', 'true'))
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    // 只挂载可见终端：切走归还 channel（term.close），切回按新挂载策略重新 attach；
    // 两个会话各 attach 一次，加上切回 Claude 的重新 attach，共 3 次。
    expect(socket.requests().filter(frame => frame.op === 'term.open')).toHaveLength(3)
    expect(socket.requests().filter(frame => frame.op === 'term.close')).toHaveLength(2)
  })

  it('新会话点一下即创建并打开，目录记忆优先于 home', async () => {
    window.localStorage.setItem('starhive.cwd.d-1', '/srv/starhive')
    const api = createFakeApi({ devices: [makeDevice()] })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])

    fireEvent.click(screen.getByRole('button', { name: '新会话' }))
    const dialog = await screen.findByRole('dialog', { name: '新会话' })
    expect(within(dialog).getByLabelText('工作目录')).toHaveValue('/srv/starhive')

    act(() => within(dialog).getByRole('button', { name: '新建 Shell 会话' }).click())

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
    await waitFor(() => expect(screen.getByRole('tab')).toHaveTextContent('Shell · starhive'))
    expect(window.localStorage.getItem('starhive.cwd.d-1')).toBe('/srv/starhive')
  })

  it('首次新会话用设备 home，并支持数字键 1 创建', async () => {
    const api = createFakeApi({ devices: [makeDevice()] })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])

    fireEvent.click(screen.getByRole('button', { name: '新会话' }))
    const dialog = await screen.findByRole('dialog', { name: '新会话' })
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
    await waitFor(() => expect(screen.getByRole('tab')).toHaveTextContent('Shell · alpha'))
  })

  it('关闭标签只发 term.close，不结束会话；结束会话需要二次确认', async () => {
    const api = createFakeApi({ devices: [makeDevice()], sessions: { 'd-1': [makeSession()] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])
    await openFirstSession(sockets, /Claude · starhive/, 1)

    fireEvent.click(screen.getByRole('button', { name: /关闭标签 Claude · starhive/ }))
    await waitFor(() => expect(screen.queryAllByRole('tab')).toHaveLength(0))
    expect(socket.request('term.close')?.body).toEqual({ channel: 1 })
    expect(api.killSession).not.toHaveBeenCalled()

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.contextMenu(within(sidebar).getByText('Claude · starhive'))
    fireEvent.click(await screen.findByRole('menuitem', { name: /在设备上结束会话/ }))
    const dialog = await screen.findByRole('dialog', { name: '结束会话' })
    expect(api.killSession).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: '结束会话' }))
    await waitFor(() =>
      expect(api.killSession).toHaveBeenCalledWith('d-1', 'claude-mi3x8k-a1b2c3'),
    )
    expect(await screen.findByText('会话已结束')).toBeInTheDocument()
  })

  it('同一设备显示名冲突时按创建时间区分（侧栏 / 标签 / 命令面板）', async () => {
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
    const socket = await subscribe(sockets, [makeDevice()])
    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })

    const rows = await within(sidebar).findAllByText(/^Shell · alpha · \d{2}:\d{2}$/)
    expect(rows).toHaveLength(2)
    const labels = rows.map(row => row.textContent ?? '')
    expect(new Set(labels).size).toBe(2)
    expect(rows[0]?.closest('.row')?.getAttribute('title')).toContain('/home/alpha')

    act(() => rows[0]?.click())
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 21 })
    })
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(1))
    expect(screen.getByRole('tab')).toHaveTextContent(labels[0] ?? '')
    expect(screen.getByRole('tab').getAttribute('title')).toContain('/home/alpha')

    const rowsAfter = within(sidebar).getAllByText(/^Shell · alpha · \d{2}:\d{2}$/)
    act(() => rowsAfter[1]?.click())
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 22 })
    })
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(2))
    const tabTexts = screen.getAllByRole('tab').map(tab => tab.textContent ?? '')
    expect(new Set(tabTexts).size).toBe(2)
    expect(tabTexts[0]).toContain(labels[0] ?? '')
    expect(tabTexts[1]).toContain(labels[1] ?? '')

    fireEvent.keyDown(document.body, { key: 'F1', code: 'F1' })
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    const options = within(palette)
      .getAllByRole('option')
      .filter(option => /Shell · alpha · \d{2}:\d{2}/.test(option.textContent ?? ''))
    expect(options).toHaveLength(2)
    expect(new Set(options.map(option => option.textContent)).size).toBe(2)
  })
})
