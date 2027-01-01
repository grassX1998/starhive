import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AutoUpdatePolicy, DesktopUpdateState } from '../lib/clientBridge'
import { MobileAppUpdateCard } from './MobileAppUpdateCard'
import { MobileUpdateBanner } from './MobileUpdateBanner'

function installMockAndroidBridge(options?: {
  version?: string
  shellVersion?: string
  bundleSource?: 'builtin' | 'bundle'
  initialState?: DesktopUpdateState
}) {
  let listener: ((state: DesktopUpdateState) => void) | null = null
  let currentState: DesktopUpdateState = options?.initialState ?? {
    status: 'idle',
    policy: 'wifi_only',
  }
  const checkForUpdates = vi.fn().mockImplementation(async () => currentState)
  const installUpdate = vi.fn().mockResolvedValue(undefined)
  const setAutoUpdatePolicy = vi.fn().mockImplementation(async (policy: AutoUpdatePolicy) => {
    currentState = { ...currentState, policy }
    listener?.(currentState)
    return currentState
  })
  const dismissUpdateVersion = vi.fn().mockImplementation(async (version: string) => {
    currentState = { ...currentState, dismissedVersion: version }
    listener?.(currentState)
    return currentState
  })

  window.__STARHIVE_ANDROID__ = {
    platform: 'android',
    getBackendInfo: async () => ({
      version: options?.version ?? '0.170.0',
      ...(options?.shellVersion !== undefined ? { shellVersion: options.shellVersion } : {}),
      ...(options?.bundleSource !== undefined ? { bundleSource: options.bundleSource } : {}),
      wsBaseUrl: 'ws://127.0.0.1:18080',
      mode: 'paired',
    }),
    scanQrCode: async () => null,
    probeTailnet: async () => ({ checked: true, reachable: true, mode: 'lan' }),
    openExternal: async () => true,
    getUpdateState: async () => currentState,
    checkForUpdates,
    installUpdate,
    setAutoUpdatePolicy,
    dismissUpdateVersion,
    onUpdateState: cb => {
      listener = cb
      return () => {
        listener = null
      }
    },
  }

  return {
    emit(next: DesktopUpdateState) {
      currentState = next
      act(() => {
        listener?.(next)
      })
    },
    checkForUpdates,
    installUpdate,
    setAutoUpdatePolicy,
    dismissUpdateVersion,
  }
}

describe('MobileUpdateBanner & MobileAppUpdateCard', () => {
  afterEach(() => {
    cleanup()
    delete window.__STARHIVE_ANDROID__
  })

  it('MobileUpdateBanner renders when downloaded, triggers install, and hides when dismissed', () => {
    const onInstall = vi.fn().mockResolvedValue(undefined)
    const onDismiss = vi.fn().mockResolvedValue(undefined)
    const onToast = vi.fn()

    const { rerender } = render(
      <MobileUpdateBanner
        updateState={{ status: 'downloading', version: '0.171.0', progress: 50 }}
        onInstall={onInstall}
        onDismiss={onDismiss}
        onToast={onToast}
      />,
    )
    expect(screen.queryByTestId('mobile-update-banner')).toBeNull()

    rerender(
      <MobileUpdateBanner
        updateState={{ status: 'downloaded', version: '0.171.0', progress: 100 }}
        onInstall={onInstall}
        onDismiss={onDismiss}
        onToast={onToast}
      />,
    )
    expect(screen.getByTestId('mobile-update-banner-text').textContent).toContain('v0.171.0 已就绪')

    fireEvent.click(screen.getByTestId('mobile-update-banner-install'))
    expect(onInstall).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('mobile-update-banner-dismiss'))
    expect(onDismiss).toHaveBeenCalledWith('0.171.0')

    rerender(
      <MobileUpdateBanner
        updateState={{
          status: 'downloaded',
          version: '0.171.0',
          progress: 100,
          dismissedVersion: '0.171.0',
        }}
        onInstall={onInstall}
        onDismiss={onDismiss}
        onToast={onToast}
      />,
    )
    expect(screen.queryByTestId('mobile-update-banner')).toBeNull()
  })

  it('MobileAppUpdateCard does not render in plain browser environment', () => {
    const { container } = render(<MobileAppUpdateCard onToast={vi.fn()} />)
    expect(container.firstChild).toBeNull()
  })

  it('MobileAppUpdateCard subscribes to Android update state, progress bar, policy switches, and one-tap install', async () => {
    const mock = installMockAndroidBridge({
      version: '0.170.0',
      initialState: { status: 'idle', policy: 'wifi_only' },
    })
    const onToast = vi.fn()

    render(<MobileAppUpdateCard onToast={onToast} />)
    expect(await screen.findByTestId('mobile-update-current-version')).toBeTruthy()
    expect(screen.getByTestId('mobile-update-current-version').textContent).toBe('v0.170.0')
    expect(screen.getByTestId('mobile-update-policy-wifi_only').getAttribute('aria-checked')).toBe(
      'true',
    )

    // Switch auto-download policy
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-update-policy-always'))
    })
    expect(mock.setAutoUpdatePolicy).toHaveBeenCalledWith('always')
    expect(screen.getByTestId('mobile-update-policy-always').getAttribute('aria-checked')).toBe(
      'true',
    )

    // Progress update pushed from native Android bridge
    mock.emit({ status: 'downloading', version: '0.172.0', progress: 64, policy: 'always' })
    expect(screen.getByTestId('mobile-update-progress')).toBeTruthy()
    expect(screen.getByTestId('mobile-update-status-text').textContent).toContain('64%')
    expect(screen.getByTestId('mobile-update-action-btn').textContent).toContain('下载中 64%')

    // Downloaded -> one-tap install
    mock.emit({ status: 'downloaded', version: '0.172.0', progress: 100, policy: 'always' })
    expect(screen.queryByTestId('mobile-update-progress')).toBeNull()
    const installBtn = screen.getByTestId('mobile-update-action-btn')
    expect(installBtn.textContent).toContain('立即安装 v0.172.0')
    await act(async () => {
      fireEvent.click(installBtn)
    })
    expect(mock.installUpdate).toHaveBeenCalledTimes(1)

    // Downgrade / same-version guard
    mock.emit({ status: 'downloaded', version: '0.170.0', progress: 100, policy: 'always' })
    expect(screen.getByTestId('mobile-update-action-btn').textContent).toBe('检查更新')
  })

  it('supports mode=hot gentle refresh banner & settings card with web/shell version info', async () => {
    const onInstall = vi.fn().mockResolvedValue(undefined)
    const onDismiss = vi.fn().mockResolvedValue(undefined)
    const onToast = vi.fn()

    render(
      <MobileUpdateBanner
        updateState={{ status: 'downloaded', mode: 'hot', version: '0.172.0', progress: 100 }}
        onInstall={onInstall}
        onDismiss={onDismiss}
        onToast={onToast}
      />,
    )
    expect(screen.getByTestId('mobile-update-banner').getAttribute('data-update-mode')).toBe('hot')
    expect(screen.getByTestId('mobile-update-banner-text').textContent).toBe('新界面 v0.172.0 已就绪')
    expect(screen.getByTestId('mobile-update-banner-install').textContent).toBe('立即刷新')
    fireEvent.click(screen.getByTestId('mobile-update-banner-install'))
    expect(onInstall).toHaveBeenCalledTimes(1)

    cleanup()

    const mock = installMockAndroidBridge({
      version: '0.171.0',
      shellVersion: '0.170.0',
      bundleSource: 'bundle',
      initialState: { status: 'downloaded', mode: 'hot', version: '0.172.0', progress: 100, policy: 'wifi_only' },
    })
    render(<MobileAppUpdateCard onToast={onToast} />)
    expect(await screen.findByTestId('mobile-update-shell-version')).toBeTruthy()
    expect(screen.getByTestId('mobile-update-shell-version').textContent).toContain('界面 v0.171.0（热更）')
    expect(screen.getByTestId('mobile-update-shell-version').textContent).toContain('原生壳 v0.170.0')
    expect(screen.getByTestId('mobile-update-status-text').textContent).toContain('下次启动将自动生效')
    expect(screen.getByTestId('mobile-update-action-btn').textContent).toBe('立即刷新 v0.172.0')

    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-update-action-btn'))
    })
    expect(mock.installUpdate).toHaveBeenCalledTimes(1)
  })
})
