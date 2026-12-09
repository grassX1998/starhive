import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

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

  it('设置「版本与更新」展示 GitHub Release Changelog，支持手动同步与 Hub/设备独立自动更新开关', async () => {
    const devA = makeDevice({ deviceId: 'd-1', hostname: 'alpha', version: '0.1.1' })
    const devB = makeDevice({ deviceId: 'd-2', hostname: 'beta', version: '0.1.1' })
    const api = createFakeApi({
      devices: [devA, devB],
      githubReleases: {
        source: {
          enabled: true,
          repo: 'grassX1998/starhive',
          apiBaseUrl: 'https://api.github.com',
          pollIntervalMs: 900_000,
          includePrerelease: false,
          hasToken: false,
        },
        syncing: false,
        lastSyncedAt: '2026-11-25T07:00:00.000Z',
        releases: [
          {
            tagName: 'v0.1.2',
            version: '0.1.2',
            name: 'v0.1.2',
            body: '### 新特性\n- 支持 GitHub Release 自动同步\n- 每台设备可单独开启自动更新',
            htmlUrl: 'https://github.com/grassX1998/starhive/releases/tag/v0.1.2',
            publishedAt: '2026-11-25T06:50:00.000Z',
            prerelease: false,
            assets: [
              {
                kind: 'broker',
                platform: 'linux-x64',
                version: '0.1.2',
                sizeBytes: 2048,
                downloaded: true,
              },
            ],
          },
        ],
        autoUpdate: {
          gateway: false,
          devices: { 'd-1': false, 'd-2': true },
        },
      },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [devA, devB])

    const dialog = await openUpdatesPane()
    expect(await within(dialog).findByText(/GitHub 发布源 · grassX1998\/starhive/)).toBeInTheDocument()
    expect(within(dialog).getByText('支持 GitHub Release 自动同步')).toBeInTheDocument()

    // 独立切换 Hub 与 alpha 自动更新开关
    const hubToggle = within(dialog).getByRole('checkbox', { name: 'starhive 服务自动更新' })
    const alphaToggle = within(dialog).getByRole('checkbox', { name: 'alpha 自动更新' })
    const betaToggle = within(dialog).getByRole('checkbox', { name: 'beta 自动更新' })
    expect(hubToggle).not.toBeChecked()
    expect(alphaToggle).not.toBeChecked()
    expect(betaToggle).toBeChecked()

    fireEvent.click(hubToggle)
    await waitFor(() => expect(api.setAutoUpdate).toHaveBeenCalledWith('gateway', true))

    fireEvent.click(alphaToggle)
    await waitFor(() => expect(api.setAutoUpdate).toHaveBeenCalledWith('d-1', true))

    // 点击「检查更新」触发 GitHub 同步
    fireEvent.click(within(dialog).getByRole('button', { name: '检查更新' }))
    await waitFor(() => expect(api.syncGitHubReleases).toHaveBeenCalledWith({ force: true }))

    // 展开并保存发布源配置（出口代理支持 http/socks5，高级选项支持 API 镜像地址）
    fireEvent.click(within(dialog).getByRole('button', { name: '配置' }))
    const proxyInput = within(dialog).getByRole('textbox', { name: '出口代理' })
    fireEvent.change(proxyInput, { target: { value: 'socks5://100.64.0.2:10808' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /高级选项/ }))
    const apiBaseInput = within(dialog).getByRole('textbox', { name: 'GitHub API 镜像地址' })
    fireEvent.change(apiBaseInput, { target: { value: 'https://gh-mirror.example.com/api' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存配置' }))
    await waitFor(() =>
      expect(api.updateReleaseSource).toHaveBeenCalledWith(
        expect.objectContaining({
          proxyUrl: 'socks5://100.64.0.2:10808',
          apiBaseUrl: 'https://gh-mirror.example.com/api',
        }),
      ),
    )
  })

  it('设备信息弹窗支持单独开关该设备自动更新并查看对应版本更新日志', async () => {
    const api = createFakeApi({
      devices: [UPDATE_DEVICE],
      githubReleases: {
        source: {
          enabled: true,
          repo: 'grassX1998/starhive',
          apiBaseUrl: 'https://api.github.com',
          pollIntervalMs: 900_000,
          includePrerelease: false,
          hasToken: false,
        },
        syncing: false,
        releases: [
          {
            tagName: 'v0.1.2',
            version: '0.1.2',
            name: 'v0.1.2',
            body: '### 问题修复\n- 修复设备热更新状态刷新',
            htmlUrl: 'https://github.com/grassX1998/starhive/releases/tag/v0.1.2',
            publishedAt: '2026-11-25T06:50:00.000Z',
            prerelease: false,
            assets: [],
          },
        ],
        autoUpdate: { gateway: false, devices: { 'd-1': false } },
      },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [UPDATE_DEVICE])

    fireEvent.doubleClick(
      within(screen.getByRole('complementary', { name: '设备与会话' })).getByText('alpha'),
    )
    const dialog = await screen.findByRole('dialog', { name: 'alpha 的设备信息' })
    const toggle = await within(dialog).findByRole('checkbox', { name: 'alpha 自动更新' })
    expect(toggle).not.toBeChecked()
    expect(within(dialog).getByText('查看 v0.1.2 更新日志')).toBeInTheDocument()

    fireEvent.click(toggle)
    await waitFor(() => expect(api.setAutoUpdate).toHaveBeenCalledWith('d-1', true))
  })

  it('设置「版本与更新」在后台自动检查完成后自动刷新同步时间并解除检查中状态', async () => {
    const devA = makeDevice({ deviceId: 'd-1', hostname: 'alpha', version: '0.1.1' })
    let pollCalls = 0
    const api = createFakeApi({
      devices: [devA],
      githubReleases: {
        source: {
          enabled: true,
          repo: 'grassX1998/starhive',
          apiBaseUrl: 'https://api.github.com',
          pollIntervalMs: 900_000,
          includePrerelease: false,
          hasToken: false,
        },
        syncing: true,
        lastSyncedAt: '2026-11-24T07:00:00.000Z',
        releases: [],
        autoUpdate: { gateway: false, devices: { 'd-1': false } },
      },
    })
    const originalGet = api.getGitHubReleases
    api.getGitHubReleases = vi.fn(async () => {
      pollCalls += 1
      const base = (await originalGet())!
      if (pollCalls === 1) return base
      return {
        ...base,
        syncing: false,
        lastSyncedAt: new Date().toISOString(),
        releases: [
          {
            tagName: 'v0.1.3',
            version: '0.1.3',
            name: 'v0.1.3',
            body: '自动检查拉取的新版本说明',
            htmlUrl: 'https://github.com/grassX1998/starhive/releases/tag/v0.1.3',
            publishedAt: new Date().toISOString(),
            prerelease: false,
            assets: [],
          },
        ],
      }
    })

    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [devA])

    const dialog = await openUpdatesPane()
    expect(await within(dialog).findByText(/GitHub 发布源 · grassX1998\/starhive/)).toBeInTheDocument()
    // syncing: true 时前端每 2 秒自动轮询一次，无需手动点击即可看到新版本日志与最新检查时间
    expect(await within(dialog).findByText('自动检查拉取的新版本说明', {}, { timeout: 5_000 })).toBeInTheDocument()
    expect(within(dialog).getByText(/刚刚检查 · 每 15 分钟自动检查/)).toBeInTheDocument()
  })

  it('点击检查更新遭遇 403 错误时，弹出带明确原因的错误级 Toast（role=alert，非成功对勾）', async () => {
    const devA = makeDevice({ deviceId: 'd-1', hostname: 'alpha', version: '0.1.1' })
    const api = createFakeApi({
      devices: [devA],
      githubReleases: {
        source: {
          enabled: true,
          repo: 'grassX1998/starhive',
          apiBaseUrl: 'https://api.github.com',
          pollIntervalMs: 900_000,
          includePrerelease: false,
          hasToken: false,
        },
        syncing: false,
        lastSyncedAt: '2026-11-24T07:00:00.000Z',
        releases: [],
        autoUpdate: { gateway: false, devices: { 'd-1': false } },
      },
    })
    const { ApiError } = await import('./api/client')
    api.syncGitHubReleases = vi.fn(async () => {
      throw new ApiError(
        403,
        'FORBIDDEN',
        'cross-origin API request rejected',
        'cross-origin API request rejected',
      )
    })

    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [devA])

    const dialog = await openUpdatesPane()
    expect(await within(dialog).findByText(/GitHub 发布源 · grassX1998\/starhive/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '检查更新' }))

    const alertToast = await screen.findByRole('alert')
    expect(alertToast).toHaveAttribute('data-tone', 'error')
    expect(alertToast).toHaveTextContent('请求被拒绝：cross-origin API request rejected')
    expect(alertToast.textContent).not.toContain('✓')
  })

  it('更新设置页展示离线设备的具体失败原因，并为禁用的更新按钮提供离线提示', async () => {
    const offlineMac = makeDevice({
      deviceId: 'd-mac',
      hostname: 'MacBook-Air.local',
      os: 'darwin',
      arch: 'arm64',
      version: '0.39.0',
      status: 'offline',
      updateAvailable: { version: '0.40.0' },
    })
    const failedUpdate = makeUpdate({
      updateId: 'u-mac-timeout',
      target: 'd-mac',
      from: '0.39.0',
      to: '0.40.0',
      status: 'failed',
      detail: '更新超时：未收到目标节点完成或失败回传，请检查节点状态后重试',
    })
    const api = createFakeApi({
      devices: [offlineMac],
      updates: [failedUpdate],
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [offlineMac])

    const dialog = await openUpdatesPane()
    const row = (await within(dialog).findByText(/MacBook-Air\.local · 0\.39\.0/)).closest('.gi')
    expect(row).not.toBeNull()
    expect(
      within(row as HTMLElement).getByText(
        '设备离线 · 上次更新没有成功 · 更新超时：未收到目标节点完成或失败回传，请检查节点状态后重试',
      ),
    ).toBeInTheDocument()
    const updateBtn = within(row as HTMLElement).getByRole('button', { name: '更新' })
    expect(updateBtn).toBeDisabled()
    expect(updateBtn).toHaveAttribute('title', '设备当前离线，上线后可更新')
  })

  it('设备已升级到新版本时清除残留的更新失败告警，且在线无 metrics 不误显离线文案', async () => {
    const upgradedDevice = makeDevice({
      deviceId: 'd-upgraded',
      hostname: 'studio-node',
      version: '0.54.1',
      status: 'online',
      metrics: undefined,
    })
    const staleFailed = makeUpdate({
      updateId: 'u-stale-fail',
      target: 'd-upgraded',
      from: '0.54.0',
      to: '0.54.1',
      status: 'failed',
      detail: '更新超时：未收到目标节点完成或失败回传',
    })
    const api = createFakeApi({
      devices: [upgradedDevice],
      updates: [staleFailed],
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [upgradedDevice])

    fireEvent.doubleClick(
      within(screen.getByRole('complementary', { name: '设备与会话' })).getByText('studio-node'),
    )
    const dialog = await screen.findByRole('dialog', { name: 'studio-node 的设备信息' })
    expect(within(dialog).getByText('在线 · 版本 0.54.1')).toBeInTheDocument()
    expect(within(dialog).queryByText(/更新没有成功/)).not.toBeInTheDocument()
    expect(within(dialog).getByText('已是最新版本')).toBeInTheDocument()
    expect(within(dialog).queryByText('离线时不显示资源占用。')).not.toBeInTheDocument()
    expect(within(dialog).getByText('暂未收到资源占用数据。')).toBeInTheDocument()
  })

  it('设备真正离线时在设备信息弹窗显示离线资源提示', async () => {
    const offlineDevice = makeDevice({
      deviceId: 'd-off',
      hostname: 'offline-node',
      version: '0.54.1',
      status: 'offline',
      metrics: undefined,
    })
    const api = createFakeApi({ devices: [offlineDevice] })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [offlineDevice])

    fireEvent.doubleClick(
      within(screen.getByRole('complementary', { name: '设备与会话' })).getByText('offline-node'),
    )
    const dialog = await screen.findByRole('dialog', { name: 'offline-node 的设备信息' })
    expect(within(dialog).getByText('离线时不显示资源占用。')).toBeInTheDocument()
  })
})
