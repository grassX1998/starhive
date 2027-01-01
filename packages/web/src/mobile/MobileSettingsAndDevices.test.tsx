import type { WorkspaceStatusResponse } from '@starhive/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import { MobileSettingsView } from './MobileSettingsView'

describe('MobileSettingsView order', () => {
  afterEach(() => {
    cleanup()
    delete window.__STARHIVE_ANDROID__
  })

  it('MobileSettingsView places MobileAppUpdateCard at the very top before tailnet and compact workspace members', async () => {
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({
        version: '0.176.0',
        shellVersion: '0.175.0',
        bundleSource: 'bundle',
        wsBaseUrl: 'ws://127.0.0.1:18080',
        mode: 'paired',
      }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({ checked: true, reachable: true, mode: 'embedded', latencyMs: 12 }),
      openExternal: async () => true,
      getUpdateState: async () => ({ status: 'idle', policy: 'wifi_only' }),
      checkForUpdates: async () => ({ status: 'idle', policy: 'wifi_only' }),
      installUpdate: async () => undefined,
      setAutoUpdatePolicy: async policy => ({ status: 'idle', policy }),
      onUpdateState: () => () => undefined,
    }

    const members: WorkspaceStatusResponse['members'] = Array.from({ length: 13 }, (_, i) => ({
      deviceId: `dev-${i + 1}`,
      label: `node-${i + 1}`,
      role: i === 0 ? 'root' : 'member',
      deviceKind: i < 10 ? 'node' : 'client',
      revoked: i >= 11,
      approvedAt: '2026-12-20T00:00:00.000Z',
      approvedBy: 'dev-1',
    }))
    const api = {
      getWorkspaceStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws_mobile_top',
        deviceId: 'dev-1',
        role: 'root',
        canWrite: true,
        isRoot: true,
        configEpoch: 5,
        memberCount: 13,
        revokedCount: 2,
        pendingJoinCount: 0,
        members,
        pendingRequests: [],
      } satisfies WorkspaceStatusResponse),
    } as unknown as ApiClient

    render(
      <MobileSettingsView
        api={api}
        gatewayInfo={{ version: '0.176.0' } as never}
        canWrite
        now={Date.parse('2026-12-28T08:00:00.000Z')}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    const updateCard = await screen.findByTestId('mobile-app-update-card')
    const tailnetCard = screen.getByTestId('mobile-tailnet-card')
    const membersToggle = await screen.findByTestId('workspace-members-toggle')

    // DOM 顺序：更新卡片 -> 网络诊断 -> 工作区成员折叠条
    expect(
      updateCard.compareDocumentPosition(tailnetCard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      tailnetCard.compareDocumentPosition(membersToggle) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    // 13 成员默认折叠
    expect(membersToggle.getAttribute('aria-expanded')).toBe('false')
  })
})
