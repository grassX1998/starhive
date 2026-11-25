import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { initialAppState, reducer } from './state/appState'
import { makeArtifact, makeDevice, makeUpdate } from './test/fixtures'
import { createFakeApi, renderApp, resume, subscribe, waitForMain } from './test/harness'

const UPDATE_DEVICE = makeDevice({
  deviceId: 'd-1',
  hostname: 'alpha',
  updateAvailable: { version: '0.1.2' },
})

async function openUpdatesPane(): Promise<HTMLElement> {
  const status = screen.getByRole('contentinfo', { name: '状态栏' })
  fireEvent.click(within(status).getByRole('button', { name: /版本与更新/ }))
  return screen.findByRole('dialog', { name: '设置' })
}

async function clickDeviceUpdate(api: ReturnType<typeof createFakeApi>) {
  const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
  const button = await within(sidebar).findByRole('button', { name: '更新到 0.1.2' })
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
    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    await waitFor(() =>
      expect(
        within(sidebar).queryByRole('button', { name: '更新到 0.1.2' }),
      ).not.toBeInTheDocument(),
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

    const dialog = await openUpdatesPane()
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

  it('已上传的版本对运行环境和启动器用人话标签，且不提供更新操作', async () => {
    const artifacts = [
      makeArtifact({
        name: '@starhive/runtime',
        kind: 'runtime',
        version: 'node-v22.22.0-linux-x64',
      }),
      makeArtifact({ name: '@starhive/launcher', kind: 'launcher', version: '0.1.1' }),
    ]
    const api = createFakeApi({ devices: [makeDevice()], artifacts })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [makeDevice()])

    const dialog = await openUpdatesPane()
    const runtimeRow = (await within(dialog).findByText(/运行环境 Node v22\.22\.0/)).closest('.gi')
    expect(runtimeRow).not.toBeNull()
    expect(
      within(runtimeRow as HTMLElement).queryByRole('button', { name: '更新' }),
    ).not.toBeInTheDocument()

    const launcherRow = within(dialog).getByText('启动器 0.1.1').closest('.gi')
    expect(launcherRow).not.toBeNull()
    expect(
      within(launcherRow as HTMLElement).queryByRole('button', { name: '更新' }),
    ).not.toBeInTheDocument()
  })

  it('同一核心版本的不同后缀直接信任服务端 updateAvailable', async () => {
    const version = '0.1.0-3b14e756.dirty.cab9cf41-v2'
    const device = makeDevice({
      version: '0.1.0-3b14e756.dirty.cab9cf41',
      updateAvailable: { version },
    })
    const api = createFakeApi({ devices: [device] })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [device])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    const button = await within(sidebar).findByRole('button', { name: `更新到 ${version}` })
    fireEvent.click(button)
    await waitFor(() => expect(api.createUpdate).toHaveBeenCalledWith('d-1', version))
  })

  it('device.status 推送 updateAvailable 后无需刷新即显示更新入口', async () => {
    const version = '0.1.0-3b14e756.dirty.cab9cf41-v2'
    const initial = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      version: '0.1.0-3b14e756.dirty.cab9cf41',
    })
    const api = createFakeApi({ devices: [initial] })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [initial])
    expect(
      within(screen.getByRole('complementary', { name: '设备与会话' })).queryByRole('button', {
        name: `更新到 ${version}`,
      }),
    ).not.toBeInTheDocument()

    act(() =>
      socket.event('device.status', {
        device: { ...initial, updateAvailable: { version } },
      }),
    )

    expect(
      await within(screen.getByRole('complementary', { name: '设备与会话' })).findByRole('button', {
        name: `更新到 ${version}`,
      }),
    ).toBeInTheDocument()
  })

  it('上传区多选三个文件，自动识别并显示摘要后上传', async () => {
    const api = createFakeApi({ devices: [makeDevice()] })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [makeDevice()])
    const dialog = await openUpdatesPane()
    const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')
    expect(input).not.toBeNull()
    expect(input).toHaveAttribute('multiple')
    expect(input).toHaveAttribute('accept', '.tgz,.json,.sig')

    const version = '0.1.0-3b14e756.dirty.cab9cf41-v2'
    fireEvent.change(input as HTMLInputElement, {
      target: {
        files: [
          new File(['tgz'], `starhive-broker-${version}.tgz`, { type: 'application/gzip' }),
          new File(['{}'], `starhive-broker-${version}.manifest.json`, {
            type: 'application/json',
          }),
          new File(['sig'], `starhive-broker-${version}.manifest.sig`, { type: 'text/plain' }),
        ],
      },
    })

    expect(
      within(dialog).getByText(`设备端 ${version} · 3 个文件已就绪`),
    ).toBeInTheDocument()
    expect(within(dialog).getByText('三个文件齐全，可以上传')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: '上传' }))
    await waitFor(() => expect(api.uploadArtifact).toHaveBeenCalledTimes(1))
    expect(await within(dialog).findByText('签名有效，已保存')).toBeInTheDocument()
  })

  it('拖放文件同样可识别，并提示还缺哪些文件', async () => {
    const api = createFakeApi({ devices: [makeDevice()] })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [makeDevice()])
    const dialog = await openUpdatesPane()
    const dropZone = within(dialog).getByRole('group', { name: '上传新版本' })
    const version = '0.1.0-3b14e756.dirty.cab9cf41-v2'
    const tgz = new File(['tgz'], `starhive-broker-${version}.tgz`, { type: 'application/gzip' })
    const manifest = new File(['{}'], `starhive-broker-${version}.manifest.json`, {
      type: 'application/json',
    })
    const signature = new File(['sig'], `starhive-broker-${version}.manifest.sig`, {
      type: 'text/plain',
    })

    fireEvent.drop(dropZone, { dataTransfer: { files: [tgz] } })
    expect(
      within(dialog).getByText(`设备端 ${version} · 1 个文件已就绪`),
    ).toBeInTheDocument()
    expect(within(dialog).getByText('还缺清单、签名')).toBeInTheDocument()

    fireEvent.drop(dropZone, { dataTransfer: { files: [manifest, signature] } })
    expect(
      within(dialog).getByText(`设备端 ${version} · 3 个文件已就绪`),
    ).toBeInTheDocument()
    expect(within(dialog).getByText('三个文件齐全，可以上传')).toBeInTheDocument()
  })

  it('断线重连 resume 回填历史更新记录时，不重复弹出历史 toast，只提示新完成的更新', async () => {
    const oldDeviceUpdate = makeUpdate({
      updateId: 'u-old-1',
      target: 'd-1',
      from: '0.1.0',
      to: '0.1.1',
      status: 'succeeded',
    })
    const oldGatewayUpdate = makeUpdate({
      updateId: 'u-old-2',
      target: 'gateway',
      from: '0.1.0',
      to: '0.1.1',
      status: 'succeeded',
    })
    const newGatewayUpdate = makeUpdate({
      updateId: 'u-new-3',
      target: 'gateway',
      from: '0.1.1',
      to: '0.1.2',
      status: 'succeeded',
    })
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha' })
    const api = createFakeApi({
      devices: [device],
      updates: [oldGatewayUpdate, oldDeviceUpdate],
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const first = await subscribe(sockets, [device])
    await waitFor(() => expect(api.listUpdates).toHaveBeenCalledTimes(1))

    // 断线后服务更新完成，resume 回填包含新旧三条记录。
    api.getGatewayInfo.mockResolvedValueOnce({
      version: '0.1.2',
      protocol: 1,
      startedAt: '2026-11-15T01:00:00.000Z',
    })
    act(() => first.close())
    await resume(
      sockets,
      {
        devices: [device],
        updates: [newGatewayUpdate, oldGatewayUpdate, oldDeviceUpdate],
        terminals: [],
      },
      2,
    )

    expect(await screen.findByText('starhive 已更新到 0.1.2')).toBeInTheDocument()
    expect(screen.queryByText('starhive 已更新到 0.1.1')).not.toBeInTheDocument()
    expect(screen.queryByText('alpha 已更新到 0.1.1')).not.toBeInTheDocument()
    await waitFor(() =>
      expect(
        within(screen.getByRole('contentinfo', { name: '状态栏' })).getByRole('button', {
          name: 'starhive 0.1.2 · 版本与更新',
        }),
      ).toBeInTheDocument(),
    )
  })

  it('toast 队列去重且最多同时保留 4 条，避免右侧堆满提示', () => {
    let next = initialAppState
    for (const msg of ['提示 1', '提示 2', '提示 2', '提示 3', '提示 4', '提示 5']) {
      next = reducer(next, { type: 'toast', message: msg })
    }
    expect(next.toasts.map(item => item.message)).toEqual(['提示 2', '提示 3', '提示 4', '提示 5'])
  })
})
