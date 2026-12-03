import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopUpdateState } from '../../lib/clientBridge'
import { StatusBar } from '../StatusBar'
import { DesktopClientUpdateCard } from './DesktopClientUpdateCard'

describe('DesktopClientUpdateCard & StatusBar desktop update indicator', () => {
  afterEach(() => {
    cleanup()
    delete window.__STARHIVE_DESKTOP__
  })

  it('does not render in plain browser environment', () => {
    const { container } = render(<DesktopClientUpdateCard />)
    expect(container.firstChild).toBeNull()
  })

  it('subscribes to desktop update state, shows download progress, and triggers installUpdate on restart button click', async () => {
    let listener: ((state: DesktopUpdateState) => void) | null = null
    const installUpdate = vi.fn().mockResolvedValue(undefined)
    const checkForUpdates = vi.fn().mockResolvedValue({ status: 'idle' as const })

    window.__STARHIVE_DESKTOP__ = {
      platform: 'darwin',
      arch: 'arm64',
      getBackendInfo: async () => ({
        platform: 'darwin',
        arch: 'arm64',
        version: '0.25.1',
        isPackaged: true,
        wsBaseUrl: 'ws://127.0.0.1:9999',
        mode: 'attached',
        localBrokerAvailable: true,
      }),
      openExternal: async () => true,
      probeLocalBroker: async () => ({ available: true, brokerRoot: '/tmp/b' }),
      attachLocalBroker: async () => ({ ok: true }),
      restartHost: async () => ({ ok: true }),
      getUpdateState: async () => ({ status: 'idle' }),
      checkForUpdates,
      installUpdate,
      onUpdateState: cb => {
        listener = cb
        return () => {
          listener = null
        }
      },
    }

    render(<DesktopClientUpdateCard />)
    expect(await screen.findByText(/桌面客户端 · v0\.25\.1/)).toBeTruthy()

    act(() => {
      listener?.({ status: 'downloading', version: '0.28.0', progress: 42 })
    })
    expect(screen.getByText(/正在下载 v0\.28\.0（42%）/)).toBeTruthy()

    act(() => {
      listener?.({ status: 'downloaded', version: '0.28.0', progress: 100 })
    })
    const installBtn = screen.getByRole('button', { name: /安装并重启 v0\.28\.0/ })
    fireEvent.click(installBtn)
    expect(installUpdate).toHaveBeenCalledTimes(1)
  })

  it('StatusBar renders restart-update button when desktop update is downloaded', () => {
    const onInstall = vi.fn()
    render(
      <StatusBar
        connection="open"
        gatewayUpdating={false}
        gatewayVersion="0.25.1"
        gatewayUpdateAvailable={undefined}
        deviceId={undefined}
        projectPath={undefined}
        devices={[]}
        desktopUpdate={{ status: 'downloaded', version: '0.28.0', progress: 100 }}
        onInstallDesktopUpdate={onInstall}
        onOpenUpdates={vi.fn()}
      />,
    )
    const btn = screen.getByTestId('desktop-update-restart-btn')
    expect(btn.textContent).toContain('v0.28.0')
    fireEvent.click(btn)
    expect(onInstall).toHaveBeenCalledTimes(1)
  })

  it('renders hot-update copy without shell restart for OTA bundle updates in card and StatusBar', async () => {
    let listener: ((state: DesktopUpdateState) => void) | null = null
    let currentVersion = '0.28.0'
    const installUpdate = vi.fn().mockImplementation(async () => {
      currentVersion = '0.29.0'
    })

    window.__STARHIVE_DESKTOP__ = {
      platform: 'win32',
      arch: 'x64',
      getBackendInfo: async () => ({
        platform: 'win32',
        arch: 'x64',
        version: currentVersion,
        shellVersion: '0.28.0',
        bundleSource: currentVersion === '0.29.0' ? 'bundle' : 'builtin',
        isPackaged: true,
        wsBaseUrl: 'ws://127.0.0.1:9999',
        mode: 'paired',
        localBrokerAvailable: false,
      }),
      openExternal: async () => true,
      probeLocalBroker: async () => ({ available: false, brokerRoot: '' }),
      attachLocalBroker: async () => ({ ok: false }),
      restartHost: async () => ({ ok: true }),
      getUpdateState: async () => ({ status: 'idle' }),
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate,
      onUpdateState: cb => {
        listener = cb
        return () => {
          listener = null
        }
      },
    }

    render(<DesktopClientUpdateCard />)
    expect(await screen.findByText(/桌面客户端 · v0\.28\.0/)).toBeTruthy()

    act(() => {
      listener?.({ status: 'downloading', version: '0.29.0', progress: 65, mode: 'hot' })
    })
    expect(screen.getByText(/正在下载热更新包 v0\.29\.0（65%）/)).toBeTruthy()

    act(() => {
      listener?.({ status: 'downloaded', version: '0.29.0', progress: 100, mode: 'hot' })
    })
    expect(screen.getByText(/无需重装客户端/)).toBeTruthy()
    const hotBtn = screen.getByRole('button', { name: /立即热更新 v0\.29\.0/ })
    fireEvent.click(hotBtn)
    expect(installUpdate).toHaveBeenCalledTimes(1)
    expect(await screen.findByText(/桌面客户端 · v0\.29\.0/)).toBeTruthy()

    cleanup()
    const onInstall = vi.fn()
    render(
      <StatusBar
        connection="open"
        gatewayUpdating={false}
        gatewayVersion="0.28.0"
        gatewayUpdateAvailable={undefined}
        deviceId={undefined}
        projectPath={undefined}
        devices={[]}
        desktopUpdate={{ status: 'downloaded', version: '0.29.0', progress: 100, mode: 'hot' }}
        onInstallDesktopUpdate={onInstall}
        onOpenUpdates={vi.fn()}
      />,
    )
    const barBtn = screen.getByTestId('desktop-update-restart-btn')
    expect(barBtn.textContent).toContain('热更新客户端 v0.29.0')
    fireEvent.click(barBtn)
    expect(onInstall).toHaveBeenCalledTimes(1)
  })
})
