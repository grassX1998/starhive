import type { DeviceSummary, Project, WorkspaceStatusResponse } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import { MobileDevicesView } from './MobileDevicesView'
import { MobileSettingsView } from './MobileSettingsView'

function makeDevice(index: number, online: boolean): DeviceSummary {
  return {
    deviceId: `dev-${index}`,
    hostname: online ? `online-node-${index}` : `offline-box-${index}`,
    os: index % 2 === 0 ? 'linux' : 'darwin',
    arch: 'arm64',
    version: '0.176.0',
    status: online ? 'online' : 'offline',
    lastSeenAt: '2026-12-28T08:00:00.000Z',
  }
}

describe('MobileSettingsView order & MobileDevicesView compact layout', () => {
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

  it('MobileDevicesView sorts online first, collapses offline by default, shows filter/search for >=8, and opens projects in sheet', async () => {
    // 交错传入 8 个在线 + 5 个离线节点（共 13 个）
    const devices: DeviceSummary[] = [
      makeDevice(1, false),
      makeDevice(2, true),
      makeDevice(3, false),
      makeDevice(4, true),
      makeDevice(5, true),
      makeDevice(6, false),
      makeDevice(7, true),
      makeDevice(8, true),
      makeDevice(9, false),
      makeDevice(10, true),
      makeDevice(11, true),
      makeDevice(12, false),
      makeDevice(13, true),
    ]
    const projects: Project[] = [
      {
        deviceId: 'dev-2',
        path: '/srv/starhive',
        addedAt: '2026-12-28T08:00:00.000Z',
      },
    ]
    const onOpenProject = vi.fn()
    const onOpenTerminal = vi.fn()

    render(
      <MobileDevicesView
        devices={devices}
        projects={projects}
        sessionsByDevice={{ 'dev-2': [] }}
        onOpenTerminal={onOpenTerminal}
        onCreateShell={vi.fn()}
        onOpenProject={onOpenProject}
      />,
    )

    // ≥8 自动显示搜索与筛选条
    expect(screen.getByTestId('mobile-devices-filter-bar')).toBeInTheDocument()

    // 在线节点置顶全部展示（8 个），离线节点默认折叠（5 个）
    const onlineList = screen.getByTestId('mobile-devices-online-list')
    expect(onlineList.querySelectorAll('[data-testid^="mobile-device-card-"]')).toHaveLength(8)
    expect(screen.getByTestId('mobile-devices-offline-toggle').getAttribute('aria-expanded')).toBe(
      'false',
    )
    expect(screen.queryByTestId('mobile-devices-offline-list')).toBeNull()

    // 点击离线折叠条展开 5 个离线节点
    fireEvent.click(screen.getByTestId('mobile-devices-offline-toggle'))
    expect(
      screen
        .getByTestId('mobile-devices-offline-list')
        .querySelectorAll('[data-testid^="mobile-device-card-"]'),
    ).toHaveLength(5)

    // 筛选「有项目」仅剩 dev-2
    fireEvent.click(screen.getByTestId('mobile-devices-filter-projects'))
    expect(screen.getByTestId('mobile-device-card-dev-2')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-device-card-dev-4')).toBeNull()

    // 切回「全部」后搜索离线节点名称，自动命中并展开
    fireEvent.click(screen.getByTestId('mobile-devices-filter-all'))
    fireEvent.click(screen.getByTestId('mobile-devices-offline-toggle')) // 先收起
    fireEvent.change(screen.getByTestId('mobile-devices-search'), {
      target: { value: 'offline-box-9' },
    })
    expect(screen.getByTestId('mobile-device-card-dev-9')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-device-card-dev-2')).toBeNull()

    // 清空搜索后点击 dev-2 行打开底部抽屉，点击托管项目触发 onOpenProject
    fireEvent.change(screen.getByTestId('mobile-devices-search'), { target: { value: '' } })
    fireEvent.click(screen.getByTestId('mobile-device-card-dev-2'))
    const projBtn = await screen.findByTestId('mobile-device-project-dev-2-starhive')
    fireEvent.click(projBtn)
    await waitFor(() => {
      expect(onOpenProject).toHaveBeenCalledWith(projects[0])
    })
  })
})
