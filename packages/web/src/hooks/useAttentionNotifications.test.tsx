import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopNotificationTarget } from '../lib/clientBridge'
import { buildAttentionNotification, useAttentionNotifications } from './useAttentionNotifications'

afterEach(() => {
  cleanup()
  delete window.__STARHIVE_DESKTOP__
})

describe('useAttentionNotifications Bot 通知路由', () => {
  it('Bot 待确认通知构造 kind=bot 目标，且点击通知回调准确路由到 onOpenBot', () => {
    const payload = buildAttentionNotification({
      kind: 'host_attention',
      id: 'bot:scn_dev',
      priority: 1,
      updatedAtMs: 1_700_000_000_000,
      attention: {
        id: 'bot:scn_dev',
        sourceKind: 'bot',
        targetId: 'bot:scn_dev',
        label: '研发场景 Bot',
        pendingDecisionsCount: 2,
        unconfirmedTasksCount: 0,
        updatedAtMs: 1_700_000_000_000,
      },
    })
    expect(payload?.target).toEqual({ kind: 'bot', botId: 'bot:scn_dev' })

    let clickHandler: ((target?: DesktopNotificationTarget) => void) | undefined
    window.__STARHIVE_DESKTOP__ = {
      platform: 'darwin',
      arch: 'arm64',
      getBackendInfo: vi.fn(),
      openExternal: vi.fn(),
      probeLocalBroker: vi.fn(),
      attachLocalBroker: vi.fn(),
      restartHost: vi.fn(),
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      setAttentionBadge: vi.fn(async n => n),
      showNotification: vi.fn(async () => true),
      onNotificationClick: vi.fn(listener => {
        clickHandler = listener
        return () => {
          clickHandler = undefined
        }
      }),
    }

    const onOpenBot = vi.fn()
    const onOpenDeviceHost = vi.fn()
    renderHook(() =>
      useAttentionNotifications({
        items: [],
        onOpenProjectChat: vi.fn(),
        onOpenProject: vi.fn(),
        onOpenDeviceHost,
        onOpenBot,
        onOpenWorkspaceSettings: vi.fn(),
        onToast: vi.fn(),
      }),
    )

    clickHandler?.({ kind: 'bot', botId: 'bot:scn_dev' })
    expect(onOpenBot).toHaveBeenCalledWith('bot:scn_dev')
    expect(onOpenDeviceHost).not.toHaveBeenCalled()
  })
})
