import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { makeDevice, makeSession, iso } from './test/fixtures'
import {
  FakeSocket,
  createFakeApi,
  openFirstSession,
  renderApp,
  resume,
  subscribe,
  terminalTablist,
  terminalTabs,
  waitForMain,
} from './test/harness'

const DEVICE = makeDevice({ deviceId: 'd-1', hostname: 'alpha' })
const SESSION = makeSession({ name: 'shell-mi3x8k-a1b2c3', kind: 'shell' })

describe('连接状态机与终端', () => {
  it('断线显示「重连中…」，resume 后恢复终端', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const first = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, undefined, 1)
    expect(terminalTabs()).toHaveLength(1)

    act(() => first.serverClose())
    await waitFor(() => expect(screen.getAllByText('重连中…').length).toBeGreaterThan(0))

    const second = await resume(
      sockets,
      {
        devices: [DEVICE],
        terminals: [{ deviceId: 'd-1', session: SESSION.name, channel: 5 }],
      },
      2,
    )
    expect(second.request('resume')?.body.terminals).toEqual([
      { deviceId: 'd-1', session: SESSION.name, cols: 80, rows: 24 },
    ])
    await waitFor(() => expect(screen.queryByText('重连中…')).not.toBeInTheDocument())
    expect(within(terminalTablist()).getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  })

  it('收起的 shell 标签不会被 resume 复活', async () => {
    const shellA = makeSession({
      name: 'shell-aaa111-bbb222',
      kind: 'shell',
      cwd: '/home/alpha/projects/starhive',
      createdAt: iso(-120_000),
    })
    const shellB = makeSession({
      name: 'shell-ccc333-ddd444',
      kind: 'shell',
      cwd: '/home/alpha/projects/starhive',
      createdAt: iso(-60_000),
    })
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [shellA, shellB] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const first = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, undefined, 1)
    expect(terminalTabs()).toHaveLength(2)

    // 打开第二个终端，再收起它（会话仍在设备上运行）。
    const secondTab = terminalTabs()[1]
    act(() => secondTab?.click())
    await waitFor(() => expect(first.pending('term.open')).toBeDefined())
    await act(async () => {
      first.respond('term.open', { channel: 2 })
    })
    const selected = terminalTabs().find(tab => tab.getAttribute('aria-selected') === 'true')
    expect(selected).toBeDefined()
    act(() => within(selected as HTMLElement).getByRole('button', { name: /^收起终端 / }).click())
    await waitFor(() => expect(terminalTabs()).toHaveLength(1))
    // 收起后前一个 shell 重新挂载，等它 attach 完成再断线，确保 resume 能带上它。
    await waitFor(() => expect(first.pending('term.open')).toBeDefined())
    await act(async () => {
      first.respond('term.open', { channel: 3 })
    })

    act(() => first.serverClose())
    const second = await resume(
      sockets,
      {
        devices: [DEVICE],
        terminals: [{ deviceId: 'd-1', session: shellA.name, channel: 6 }],
      },
      2,
    )
    expect(second.request('resume')?.body.terminals).toEqual([
      { deviceId: 'd-1', session: shellA.name, cols: 80, rows: 24 },
    ])
    expect(terminalTabs()).toHaveLength(1)
    expect(screen.getByRole('button', { name: '更多 1' })).toBeInTheDocument()
  })

  it('resume 的 failedTerminals 提示会话已结束', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const first = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, undefined, 1)

    act(() => first.serverClose())
    await resume(
      sockets,
      {
        devices: [DEVICE],
        terminals: [],
        failedTerminals: [
          { deviceId: 'd-1', session: SESSION.name, error: { code: 'NOT_FOUND', message: 'gone' } },
        ],
      },
      2,
    )

    expect(await screen.findByText('这个会话已在设备上结束')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭标签' })).toBeInTheDocument()
  })

  it('输出过快显示「重新连接」，点击后重开通道', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, undefined, 1)

    act(() => socket.event('term.closed', { channel: 1, reason: 'slow_consumer' }))
    expect(await screen.findByText('输出过快，连接已断开')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重新连接' }))
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 4 })
    })
    await waitFor(() => expect(screen.queryByText('输出过快，连接已断开')).not.toBeInTheDocument())
  })

  it('设备离线导致通道关闭后，设备上线会自动重连', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, undefined, 1)

    act(() => socket.event('term.closed', { channel: 1, reason: 'broker_offline' }))
    expect(await screen.findByText('alpha 已离线，恢复后会自动重连')).toBeInTheDocument()

    act(() => socket.event('device.status', { device: DEVICE }))
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 7 })
    })
    await waitFor(() =>
      expect(screen.queryByText('alpha 已离线，恢复后会自动重连')).not.toBeInTheDocument(),
    )
  })

  it('slow_consumer 不随连接重建自动重试', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const first = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, undefined, 1)

    act(() => first.event('term.closed', { channel: 1, reason: 'slow_consumer' }))
    expect(await screen.findByText('输出过快，连接已断开')).toBeInTheDocument()

    act(() => first.serverClose())
    const second = await resume(sockets, { devices: [DEVICE], terminals: [] }, 2)
    expect(second.request('resume')?.body.terminals).toBeUndefined()
    expect(second.requests().filter(frame => frame.op === 'term.open')).toHaveLength(0)
    expect(await screen.findByText('输出过快，连接已断开')).toBeInTheDocument()
  })

  it('运行命令面板接收流式输出并显示完成结果', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, undefined, 1)

    const status = screen.getByRole('contentinfo', { name: '状态栏' })
    expect(within(status).queryByRole('button', { name: '运行命令' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /搜索或运行命令/ }))
    fireEvent.click(await screen.findByText('在设备上运行命令…'))
    const input = await screen.findByLabelText('命令')
    fireEvent.change(input, { target: { value: 'df -h' } })
    fireEvent.click(screen.getByRole('button', { name: '运行' }))

    await waitFor(() => expect(api.exec).toHaveBeenCalledWith('d-1', { cmd: 'df -h' }))
    act(() =>
      socket.event('exec.output', {
        deviceId: 'd-1',
        execId: 'exec-1',
        stream: 'stdout',
        data: 'Filesystem 512G',
      }),
    )
    act(() =>
      socket.event('exec.exit', {
        deviceId: 'd-1',
        execId: 'exec-1',
        code: 0,
        signal: null,
        reason: 'exited',
      }),
    )

    expect(await screen.findByText(/Filesystem 512G/)).toBeInTheDocument()
    expect(await screen.findByText(/已完成 · 退出码 0/)).toBeInTheDocument()
  })

  it('exec 事件先于 HTTP 响应也能归并到同一条记录', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    let resolveExec: ((value: { execId: string }) => void) | undefined
    api.exec.mockImplementationOnce(
      () =>
        new Promise<{ execId: string }>(resolve => {
          resolveExec = resolve
        }),
    )
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, undefined, 1)

    fireEvent.click(screen.getByRole('button', { name: /搜索或运行命令/ }))
    fireEvent.click(await screen.findByText('在设备上运行命令…'))
    fireEvent.change(await screen.findByLabelText('命令'), { target: { value: 'echo hi' } })
    fireEvent.click(screen.getByRole('button', { name: '运行' }))
    await waitFor(() => expect(api.exec).toHaveBeenCalled())

    act(() =>
      socket.event('exec.output', {
        deviceId: 'd-1',
        execId: 'exec-early',
        stream: 'stdout',
        data: 'hi',
      }),
    )
    act(() =>
      socket.event('exec.exit', {
        deviceId: 'd-1',
        execId: 'exec-early',
        code: 0,
        signal: null,
        reason: 'exited',
      }),
    )
    await act(async () => {
      resolveExec?.({ execId: 'exec-early' })
    })

    const output = document.querySelector('.out')
    expect(output).not.toBeNull()
    expect(within(output as HTMLElement).getByText(/hi/)).toBeInTheDocument()
    expect(screen.getByText(/已完成 · 退出码 0/)).toBeInTheDocument()
  })

  it('重新连接使用新的 WebSocket 实例', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const first = await subscribe(sockets, [DEVICE])
    expect(first).toBeInstanceOf(FakeSocket)
    act(() => first.serverClose())
    await waitFor(() => expect(sockets.length).toBe(2))
  })

  it('重连握手失败且会话已 401 失效时，自动探测并切回登录页而不永久卡在「重连中…」', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    let unauthorizedCb: (() => void) | undefined
    api.setUnauthorizedHandler.mockImplementation((cb: (() => void) | undefined) => {
      unauthorizedCb = cb
    })

    const { sockets } = renderApp(api)
    await waitForMain()
    const first = await subscribe(sockets, [DEVICE])

    // 模拟 Hub 重启清空内存会话：老 WS 断开，后续 HTTP /api/gateway 返回 401
    api.getGatewayInfo.mockImplementationOnce(async () => {
      unauthorizedCb?.()
      throw new Error('401')
    })

    act(() => first.serverClose())
    await waitFor(() => expect(sockets.length).toBe(2))

    // 第二条重连 WS 未能 open（服务端拒绝 401）即关闭，触发会话探测并切回登录页
    act(() => sockets[1]?.serverClose())
    await waitFor(() => expect(screen.queryByText('重连中…')).not.toBeInTheDocument())
    expect(await screen.findByLabelText('访问令牌')).toBeInTheDocument()
  })
})
