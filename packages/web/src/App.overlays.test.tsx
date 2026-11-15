import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { makeDevice, makeSession } from './test/fixtures'
import {
  createFakeApi,
  openFirstSession,
  renderApp,
  subscribe,
  waitForMain,
} from './test/harness'

const DEVICE = makeDevice({ deviceId: 'd-1', hostname: 'alpha' })
const SESSION = makeSession()
const SHELL = makeSession({
  name: 'shell-mi2p0d-77e1f0',
  kind: 'shell',
  cwd: '/home/alpha/workspace',
})

function press(
  target: Element | Document | Window,
  key: string,
  code: string,
  extras: Record<string, boolean> = {},
) {
  fireEvent.keyDown(target, { key, code, ...extras })
}

function expectNoInternalWords(): void {
  const text = (document.body.textContent ?? '').toLowerCase()
  for (const word of ['conngen', 'configrev', 'phase', 'updateid', 'channel']) {
    expect(text).not.toContain(word)
  }
}

describe('快捷键与浮层', () => {
  it('F1 打开命令面板，可搜索并进入设置', async () => {
    const api = createFakeApi({ devices: [DEVICE] })
    renderApp(api)
    await waitForMain()

    press(document.body, 'F1', 'F1')
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    fireEvent.change(within(palette).getByLabelText('搜索'), { target: { value: '设置' } })
    const option = await within(palette).findByRole('option', { name: /打开设置/ })
    fireEvent.click(option)

    expect(await screen.findByRole('dialog', { name: '设置' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '命令面板' })).not.toBeInTheDocument()
  })

  it('终端聚焦时 Ctrl+K 留给终端，F1 仍打开命令面板', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, /Claude · starhive/, 1)

    const terminal = screen.getByRole('application', { name: '终端：Claude · starhive' })
    press(terminal, 'k', 'KeyK', { ctrlKey: true })
    expect(screen.queryByRole('dialog', { name: '命令面板' })).not.toBeInTheDocument()

    press(terminal, 'F1', 'F1')
    expect(await screen.findByRole('dialog', { name: '命令面板' })).toBeInTheDocument()
  })

  it('Alt+T 打开新会话，Alt+W 关闭当前标签', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, /Claude · starhive/, 1)

    press(document.body, 't', 'KeyT', { altKey: true })
    expect(await screen.findByRole('dialog', { name: '新会话' })).toBeInTheDocument()
    press(document.body, 'Escape', 'Escape')
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '新会话' })).not.toBeInTheDocument(),
    )

    press(document.body, 'w', 'KeyW', { altKey: true })
    await waitFor(() => expect(screen.queryAllByRole('tab')).toHaveLength(0))
    expect(socket.request('term.close')?.body).toEqual({ channel: 1 })
  })

  it('Alt+B 隐藏侧边栏，Alt+2 切换到第二个标签', async () => {
    const api = createFakeApi({
      devices: [DEVICE],
      sessions: { 'd-1': [SESSION, SHELL] },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])
    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    await within(sidebar).findByText('Claude · starhive')

    await openFirstSession(sockets, /Claude · starhive/, 1)
    act(() => within(sidebar).getByText('Shell · workspace').click())
    await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
    await act(async () => {
      socket.respond('term.open', { channel: 2 })
    })
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(2))

    press(document.body, '2', 'Digit2', { altKey: true })
    await waitFor(() => expect(screen.getAllByRole('tab')[1]).toHaveAttribute('aria-selected', 'true'))

    press(document.body, 'b', 'KeyB', { altKey: true })
    expect(document.querySelector('.app')).toHaveClass('noside')
    press(document.body, 'b', 'KeyB', { altKey: true })
    expect(document.querySelector('.app')).not.toHaveClass('noside')
  })

  it('命令面板可打开设备信息', async () => {
    const api = createFakeApi({ devices: [DEVICE] })
    renderApp(api)
    await waitForMain()

    press(document.body, 'F1', 'F1')
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    fireEvent.change(within(palette).getByLabelText('搜索'), { target: { value: '设备信息' } })
    fireEvent.click(await within(palette).findByRole('option', { name: /alpha · 设备信息/ }))
    expect(await screen.findByRole('dialog', { name: 'alpha 的设备信息' })).toBeInTheDocument()
  })

  it('界面文本不出现内部字段名', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [SESSION] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [DEVICE])
    await openFirstSession(sockets, /Claude · starhive/, 1)

    expectNoInternalWords()

    fireEvent.click(screen.getByRole('button', { name: 'alpha 的设备信息' }))
    const info = await screen.findByRole('dialog', { name: 'alpha 的设备信息' })
    expect(within(info).getByText('详情')).toBeInTheDocument()
    expectNoInternalWords()
    fireEvent.click(within(info).getByRole('button', { name: '关闭' }))

    fireEvent.click(screen.getByRole('button', { name: /版本与更新/ }))
    const prefs = await screen.findByRole('dialog', { name: '设置' })
    expect(within(prefs).getByText('通用')).toBeInTheDocument()
    expectNoInternalWords()
  })
})
