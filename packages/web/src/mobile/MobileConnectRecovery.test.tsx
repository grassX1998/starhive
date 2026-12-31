import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import { renderAppEntryGate } from '../components/shell/AppEntryGate'
import { BootstrapRecoveryBar } from '../components/shell/BootstrapRecoveryBar'
import type { TailnetProbeInfo } from '../lib/clientBridge'
import { MobileConnectRecovery } from './MobileConnectRecovery'
import { MobileShell } from './MobileShell'

function installAndroidBridge(probeImpl: () => Promise<TailnetProbeInfo>): void {
  window.__STARHIVE_ANDROID__ = {
    platform: 'android',
    getBackendInfo: async () => ({
      version: '0.168.0',
      wsBaseUrl: 'ws://127.0.0.1:41234',
      mode: 'paired',
      activeNodeLabel: 'home-mac',
    }),
    scanQrCode: async () => null,
    probeTailnet: probeImpl,
    openExternal: async () => true,
    checkForUpdates: async () => ({ status: 'idle' }),
    installUpdate: async () => undefined,
  }
}

function makeFakeApi(): ApiClient {
  return {
    getDesktopStatus: vi.fn().mockResolvedValue({
      mode: 'unpaired',
      localBrokerAvailable: false,
      pairing: { status: 'idle' },
    }),
  } as unknown as ApiClient
}

describe('MobileConnectRecovery and Android AppEntryGate', () => {
  afterEach(() => {
    cleanup()
    delete window.__STARHIVE_ANDROID__
  })

  it('shows live probeTailnet status, countdown, diagnostics, manual retry, and re-pair entry', async () => {
    const probeTailnet = vi.fn<() => Promise<TailnetProbeInfo>>().mockResolvedValue({
      checked: true,
      reachable: false,
      mode: 'embedded',
      embeddedAvailable: true,
      tailnetIp: '100.64.0.77',
      activeNodeLabel: 'home-mac',
      hint: '内嵌安全网络正在建立连接，请稍候…',
    })
    installAndroidBridge(probeTailnet)

    const onRetryNow = vi.fn()
    const onPaired = vi.fn()
    const onToast = vi.fn()

    render(
      <MobileConnectRecovery
        api={makeFakeApi()}
        bootstrapRetry={{
          attempt: 2,
          retrying: false,
          nextRetryAt: Date.now() + 4_000,
          lastError: 'HTTP 502: bad gateway',
        }}
        onRetryNow={onRetryNow}
        onPaired={onPaired}
        onToast={onToast}
      />,
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByTestId('mobile-connect-recovery')).toBeTruthy()
    expect(screen.getByTestId('mobile-recovery-tailnet-status').textContent).toContain('正在接入内嵌安全网络')
    expect(screen.getByTestId('mobile-recovery-mode').textContent).toBe('内嵌安全网络')
    expect(screen.getByTestId('mobile-recovery-countdown').textContent).toContain('第 2 次重试后')

    // Manual retry triggers both onRetryNow and a fresh probeTailnet call
    fireEvent.click(screen.getByTestId('mobile-recovery-retry-btn'))
    expect(onRetryNow).toHaveBeenCalledTimes(1)
    expect(probeTailnet.mock.calls.length).toBeGreaterThanOrEqual(2)

    // Diagnostics toggle exposes lastError and retry count
    fireEvent.click(screen.getByTestId('mobile-recovery-diag-btn'))
    expect(screen.getByTestId('mobile-recovery-diag-panel')).toBeTruthy()
    expect(screen.getByTestId('mobile-recovery-last-error').textContent).toContain('HTTP 502')

    // Re-pair button switches into ClientOnboarding (never desktop Login)
    fireEvent.click(screen.getByTestId('mobile-recovery-repair-btn'))
    expect(screen.getByTestId('mobile-recovery-onboarding')).toBeTruthy()
    fireEvent.click(screen.getByTestId('mobile-recovery-back-btn'))
    expect(screen.getByTestId('mobile-connect-recovery')).toBeTruthy()
  })

  it('never renders desktop Login on Android host even when auth is checking-retry or login', async () => {
    installAndroidBridge(async () => ({
      checked: true,
      reachable: false,
      mode: 'embedded',
      embeddedAvailable: true,
      hint: '正在接入内嵌安全网络…',
    }))

    const baseProps = {
      viewportMode: 'mobile' as const,
      loginExpired: false,
      loginBusy: false,
      loginError: '无法连接 starhive 服务',
      bootstrapRetry: {
        attempt: 1,
        retrying: false,
        nextRetryAt: Date.now() + 2_000,
        lastError: 'bad gateway',
      },
      onRetryBootstrap: vi.fn(),
      onLogin: vi.fn(),
      api: makeFakeApi(),
      connection: null,
      connectionPhase: 'idle' as const,
      gatewayInfo: undefined,
      devices: [],
      projects: [],
      chatsByDevice: {},
      sessionsByDevice: {},
      canWrite: false,
      clock: Date.now(),
      toasts: [],
      onDismissToast: vi.fn(),
      onRefreshGatewayInfo: vi.fn(),
      onCreateShell: vi.fn(),
      onRefreshChats: vi.fn(),
      onToast: vi.fn(),
      onLogout: vi.fn(),
    }

    const { rerender } = render(<>{renderAppEntryGate({ ...baseProps, auth: 'checking' })}</>)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('mobile-connect-recovery')).toBeTruthy()
    expect(screen.queryByPlaceholderText(/访问令牌/)).toBeNull()

    rerender(<>{renderAppEntryGate({ ...baseProps, auth: 'login' })}</>)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('mobile-connect-recovery')).toBeTruthy()
    expect(screen.queryByPlaceholderText(/访问令牌/)).toBeNull()
  })

  it('BootstrapRecoveryBar 在乐观放行持续失败超过 8s 后展示非阻塞恢复条，支持重试与诊断浮层', () => {
    vi.useFakeTimers()
    try {
      installAndroidBridge(async () => ({
        checked: true,
        reachable: false,
        mode: 'embedded',
        embeddedAvailable: true,
        hint: '正在接入内嵌安全网络…',
      }))
      const startMs = Date.now()
      const onRetryNow = vi.fn()
      const onPaired = vi.fn()
      const onToast = vi.fn()
      const { rerender } = render(
        <BootstrapRecoveryBar
          api={makeFakeApi()}
          bootstrapRetry={{
            attempt: 2,
            retrying: false,
            nextRetryAt: startMs + 2_000,
            lastError: 'HTTP 502',
            firstFailedAt: startMs,
            optimisticAuthed: true,
          }}
          onRetryNow={onRetryNow}
          onPaired={onPaired}
          onToast={onToast}
        />,
      )

      // 8s 前不展示恢复条
      vi.advanceTimersByTime(7_900)
      expect(screen.queryByTestId('bootstrap-recovery-bar')).toBeNull()

      // 超过 8s 展示非阻塞顶部恢复条
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(screen.getByTestId('bootstrap-recovery-bar')).toBeTruthy()

      // 点击「重试」触发立即重试
      fireEvent.click(screen.getByTestId('bootstrap-recovery-retry-btn'))
      expect(onRetryNow).toHaveBeenCalledTimes(1)

      // 点击「诊断」弹出诊断浮层，可关闭回到离线工作台
      fireEvent.click(screen.getByTestId('bootstrap-recovery-diag-btn'))
      expect(screen.getByTestId('bootstrap-recovery-diag-overlay')).toBeTruthy()
      fireEvent.click(screen.getByTestId('bootstrap-recovery-diag-close-btn'))
      expect(screen.queryByTestId('bootstrap-recovery-diag-overlay')).toBeNull()

      // 后台恢复成功后自动隐藏
      rerender(
        <BootstrapRecoveryBar
          api={makeFakeApi()}
          bootstrapRetry={{
            attempt: 0,
            retrying: false,
            nextRetryAt: null,
            lastError: '',
            firstFailedAt: null,
            optimisticAuthed: false,
          }}
          onRetryNow={onRetryNow}
          onPaired={onPaired}
          onToast={onToast}
        />,
      )
      expect(screen.queryByTestId('bootstrap-recovery-bar')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('MobileShell 实现 1.8s 热恢复静默重连宽限期：宽限期内不闪 .m-reconnect-bar，超时后展示且恢复 open 立即隐藏', () => {
    vi.useFakeTimers()
    try {
      const baseProps = {
        api: makeFakeApi(),
        connection: null,
        gatewayInfo: undefined,
        devices: [],
        projects: [],
        chatsByDevice: {},
        sessionsByDevice: {},
        canWrite: true,
        now: Date.now(),
        onCreateShell: vi.fn(),
        onRefreshChats: vi.fn(),
        onToast: vi.fn(),
        onLogout: vi.fn(),
      }

      const { rerender, container } = render(
        <MobileShell {...baseProps} connectionPhase="open" />,
      )
      expect(container.querySelector('.m-reconnect-bar')).toBeNull()

      // 离开 open 进入 reconnecting -> 1000ms 内切换为 connecting（不重置计时器）
      rerender(<MobileShell {...baseProps} connectionPhase="reconnecting" />)
      act(() => {
        vi.advanceTimersByTime(1_000)
      })
      expect(container.querySelector('.m-reconnect-bar')).toBeNull()

      rerender(<MobileShell {...baseProps} connectionPhase="connecting" />)
      act(() => {
        vi.advanceTimersByTime(700)
      })
      // 累计 1700ms 仍在宽限期内，不闪烁重连条
      expect(container.querySelector('.m-reconnect-bar')).toBeNull()

      // 宽限期内恢复 open：全程不闪
      rerender(<MobileShell {...baseProps} connectionPhase="open" />)
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(container.querySelector('.m-reconnect-bar')).toBeNull()

      // 再次离开 open 并持续超过 1800ms：展示 .m-reconnect-bar
      rerender(<MobileShell {...baseProps} connectionPhase="reconnecting" />)
      act(() => {
        vi.advanceTimersByTime(1_800)
      })
      expect(container.querySelector('.m-reconnect-bar')).not.toBeNull()

      // 恢复 open 后立即隐藏
      rerender(<MobileShell {...baseProps} connectionPhase="open" />)
      expect(container.querySelector('.m-reconnect-bar')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
