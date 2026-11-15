import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { makeDevice, makeUpdate } from './test/fixtures'
import { createFakeApi, renderApp, subscribe, waitForMain } from './test/harness'

const UPDATE_DEVICE = makeDevice({
  deviceId: 'd-1',
  hostname: 'alpha',
  updateAvailable: { version: '0.1.2' },
})

async function clickDeviceUpdate(api: ReturnType<typeof createFakeApi>) {
  const button = await screen.findByRole('button', { name: '更新到 0.1.2' })
  fireEvent.click(button)
  await waitFor(() => expect(api.createUpdate).toHaveBeenCalledWith('d-1', '0.1.2'))
}

describe('设备更新', () => {
  it('↑ → 进行中 → 已更新，标记消失', async () => {
    const api = createFakeApi({ devices: [UPDATE_DEVICE] })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [UPDATE_DEVICE])

    await clickDeviceUpdate(api)
    act(() =>
      socket.event('update.status', {
        update: makeUpdate({ status: 'running' }),
      }),
    )
    expect(await screen.findByText('正在更新')).toBeInTheDocument()

    act(() =>
      socket.event('update.status', {
        update: makeUpdate({ status: 'succeeded', to: '0.1.2' }),
      }),
    )
    expect(await screen.findByText('alpha 已更新到 0.1.2')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '更新到 0.1.2' })).not.toBeInTheDocument(),
    )
  })

  it('更新失败自动恢复显示「更新失败，已自动恢复到 0.1.1」', async () => {
    const api = createFakeApi({ devices: [UPDATE_DEVICE] })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [UPDATE_DEVICE])

    await clickDeviceUpdate(api)
    act(() =>
      socket.event('update.status', {
        update: makeUpdate({ status: 'rolled_back', from: '0.1.1', to: '0.1.2' }),
      }),
    )

    expect(await screen.findByText('更新失败，已自动恢复到 0.1.1')).toBeInTheDocument()
    expect(screen.getByTitle('更新失败，已自动恢复到 0.1.1')).toBeInTheDocument()
  })

  it('更新需要处理显示「需要处理」与引导文案', async () => {
    const api = createFakeApi({ devices: [UPDATE_DEVICE] })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [UPDATE_DEVICE])

    await clickDeviceUpdate(api)
    act(() =>
      socket.event('update.status', {
        update: makeUpdate({ status: 'halted' }),
      }),
    )
    expect(await screen.findByText('需要处理：更新没有完成')).toBeInTheDocument()
    expect(await screen.findByText('需要处理')).toBeInTheDocument()

    fireEvent.doubleClick(
      within(screen.getByRole('complementary', { name: '设备与会话' })).getByText('alpha'),
    )
    const dialog = await screen.findByRole('dialog', { name: 'alpha 的设备信息' })
    expect(
      within(dialog).getByText(/设备上的 starhive 已停止运行/),
    ).toBeInTheDocument()
    expect(within(dialog).getByText('在设备上查看')).toBeInTheDocument()
  })

  it('更新没有成功时提示设备仍在原版本', async () => {
    const api = createFakeApi({ devices: [UPDATE_DEVICE] })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [UPDATE_DEVICE])

    await clickDeviceUpdate(api)
    act(() =>
      socket.event('update.status', {
        update: makeUpdate({ status: 'failed', from: '0.1.1', to: '0.1.2' }),
      }),
    )
    expect(await screen.findByText('更新没有成功，设备仍在 0.1.1')).toBeInTheDocument()
  })

  it('设置里更新 starhive 服务，完成后提示刷新页面', async () => {
    const api = createFakeApi({ devices: [makeDevice()] })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [makeDevice()])

    fireEvent.click(screen.getByRole('button', { name: /版本与更新/ }))
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    const gatewayRow = within(dialog).getByText(/starhive 服务 · 0.1.1/).closest('.gi')
    expect(gatewayRow).not.toBeNull()
    fireEvent.click(within(gatewayRow as HTMLElement).getByRole('button', { name: '更新' }))

    await waitFor(() => expect(api.createUpdate).toHaveBeenCalledWith('gateway', '0.1.2'))
    expect(await screen.findByText('starhive 正在更新…')).toBeInTheDocument()

    act(() =>
      socket.event('update.status', {
        update: makeUpdate({ updateId: 'u-gw', target: 'gateway', status: 'succeeded' }),
      }),
    )
    expect(await screen.findByText('starhive 已更新到 0.1.2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新页面' })).toBeInTheDocument()
  })
})
