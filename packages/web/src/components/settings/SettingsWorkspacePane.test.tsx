import type { WorkspaceStatusResponse } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../../api/client'
import { SettingsWorkspacePane } from './SettingsWorkspacePane'

function makeStatus(overrides: Partial<WorkspaceStatusResponse> = {}): WorkspaceStatusResponse {
  return {
    workspaceId: 'ws_abcdef123456',
    deviceId: 'dev-root',
    role: 'root',
    canWrite: true,
    isRoot: true,
    configEpoch: 2,
    memberCount: 3,
    revokedCount: 0,
    pendingJoinCount: 1,
    members: [
      {
        deviceId: 'dev-root',
        label: 'macbook-root',
        role: 'root',
        revoked: false,
        approvedAt: '2026-11-27T01:00:00.000Z',
        approvedBy: 'dev-root',
      },
      {
        deviceId: 'dev-trusted',
        label: 'studio-admin',
        role: 'member',
        revoked: false,
        approvedAt: '2026-11-27T02:00:00.000Z',
        approvedBy: 'dev-root',
      },
      {
        deviceId: 'dev-worker',
        label: 'hub-node',
        role: 'member',
        revoked: false,
        approvedAt: '2026-11-27T03:00:00.000Z',
        approvedBy: 'dev-root',
      },
    ],
    pendingRequests: [
      {
        requestId: 'req-1',
        deviceId: 'dev-new',
        hostname: 'linux-gpu',
        os: 'linux',
        arch: 'x64',
        sasCode: '482910',
        signPubKey: 'pub-sign',
        boxPubKey: 'pub-box',
        createdAt: '2026-11-27T04:00:00.000Z',
        expiresAt: '2026-11-27T05:00:00.000Z',
      },
    ],
    ...overrides,
  }
}

function makeMockApi(status: WorkspaceStatusResponse): ApiClient {
  return {
    getWorkspaceStatus: vi.fn().mockResolvedValue(status),
    createWorkspaceInvite: vi.fn().mockResolvedValue({
      workspaceId: status.workspaceId,
      inviteCode: 'INV-TEST-9999',
      inviteHash: 'a'.repeat(64),
      expiresAt: '2026-11-27T06:00:00.000Z',
    }),
    approveWorkspaceJoin: vi.fn().mockResolvedValue({
      approved: true,
      deviceId: 'dev-new',
      role: 'member',
    }),
    rejectWorkspaceJoin: vi.fn().mockResolvedValue({
      rejected: true,
      requestId: 'req-1',
    }),
    revokeWorkspaceMember: vi.fn().mockResolvedValue({
      revoked: true,
      deviceId: 'dev-worker',
    }),
  } as unknown as ApiClient
}

describe('SettingsWorkspacePane', () => {
  it('allows Root admin to generate invites, approve as Member, and revoke members without Trusted/untrusted selectors', async () => {
    const status = makeStatus()
    const api = makeMockApi(status)
    const onToast = vi.fn()

    render(
      <SettingsWorkspacePane
        api={api}
        canWrite={true}
        now={Date.parse('2026-11-27T04:10:00.000Z')}
        onToast={onToast}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(/工作区 ID · ws_abcdef123456/)).toBeInTheDocument()
    })
    expect(screen.getByText('482910')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '批准为 Trusted' })).not.toBeInTheDocument()

    // 生成入域邀请码
    fireEvent.click(screen.getByRole('button', { name: '生成入域邀请码' }))
    await waitFor(() => {
      expect(screen.getByText('INV-TEST-9999')).toBeInTheDocument()
    })
    expect(api.createWorkspaceInvite).toHaveBeenCalledTimes(1)

    // 统一批准入域为 Member
    const approveBtn = screen.getByRole('button', { name: '批准入域' })
    expect(approveBtn).not.toBeDisabled()
    fireEvent.click(approveBtn)
    await waitFor(() => {
      expect(api.approveWorkspaceJoin).toHaveBeenCalledWith('req-1', {
        role: 'member',
        label: 'linux-gpu',
      })
    })

    // Root 可以吊销其他成员
    const revokeButtons = screen.getAllByRole('button', { name: '吊销' })
    expect(revokeButtons).toHaveLength(2)
    expect(revokeButtons[0]).not.toBeDisabled()
    expect(revokeButtons[1]).not.toBeDisabled()
    fireEvent.click(revokeButtons[1]!)
    await waitFor(() => {
      expect(api.revokeWorkspaceMember).toHaveBeenCalledWith('dev-worker', 'revoked_in_web')
    })
  })

  it('restricts member role from approving join requests or revoking any member (list, QR modal, and compact view)', async () => {
    const status = makeStatus({
      deviceId: 'dev-trusted',
      role: 'member',
      canWrite: true,
      isRoot: false,
    })
    const api = makeMockApi(status)
    ;(api.createWorkspaceInvite as ReturnType<typeof vi.fn>).mockResolvedValue({
      workspaceId: status.workspaceId,
      inviteCode: 'INV-MEMBER-1',
      inviteHash: 'b'.repeat(64),
      expiresAt: '2026-11-27T06:00:00.000Z',
      pairingToken: 'starhive-pair-v2:eyJ2IjoyfQ',
    })

    const { rerender } = render(
      <SettingsWorkspacePane
        api={api}
        canWrite={true}
        now={Date.parse('2026-11-27T04:10:00.000Z')}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(/当前角色：入域成员（Member）/)).toBeInTheDocument()
    })

    expect(screen.getByRole('button', { name: '生成入域邀请码' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: '拒绝' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: '批准入域' })).toBeDisabled()
    expect(screen.getByTestId('workspace-pending-root-only-hint')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '批准为 Trusted' })).not.toBeInTheDocument()

    // 列表中非本机成员为 dev-root (root) 与 dev-worker (member)，Member 角色一律禁止吊销
    const revokeButtons = screen.getAllByRole('button', { name: '吊销' })
    expect(revokeButtons).toHaveLength(2)
    expect(revokeButtons[0]).toBeDisabled()
    expect(revokeButtons[1]).toBeDisabled()

    // 扫码弹窗内 SAS 核对卡同样禁用「批准入域」并展示提示，「拒绝」可用
    fireEvent.click(screen.getByRole('button', { name: '生成入域邀请码' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '展示扫码二维码' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '展示扫码二维码' }))
    expect(screen.getByTestId('pairing-modal-approve-btn')).toBeDisabled()
    expect(screen.getByTestId('pairing-modal-reject-btn')).not.toBeDisabled()
    expect(screen.getByTestId('pairing-modal-root-only-hint')).toBeInTheDocument()

    // compact 移动端模式下所有「吊销」按钮同样禁用
    rerender(
      <SettingsWorkspacePane
        api={api}
        canWrite={true}
        compact
        now={Date.parse('2026-11-27T04:10:00.000Z')}
      />,
    )
    const compactRevokes = screen.getAllByRole('button', { name: '吊销' })
    expect(compactRevokes).toHaveLength(2)
    for (const btn of compactRevokes) expect(btn).toBeDisabled()
  })

  it('disables all mutations when canWrite is false without legacy untrusted read-only banner', async () => {
    const status = makeStatus({
      deviceId: 'dev-worker',
      role: 'member',
      canWrite: false,
      isRoot: false,
    })
    const api = makeMockApi(status)

    render(
      <SettingsWorkspacePane
        api={api}
        canWrite={false}
        now={Date.parse('2026-11-27T04:10:00.000Z')}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(/工作区 ID · ws_abcdef123456/)).toBeInTheDocument()
    })
    expect(screen.queryByText('当前节点为普通工作节点（只读）')).not.toBeInTheDocument()

    expect(screen.getByRole('button', { name: '生成入域邀请码' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '批准入域' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '拒绝' })).toBeDisabled()
    for (const btn of screen.getAllByRole('button', { name: '吊销' })) {
      expect(btn).toBeDisabled()
    }
  })

  it('compact mode collapses >5 members by default, keeps pending requests open, filters >8, and nests revoked', async () => {
    const members: WorkspaceStatusResponse['members'] = [
      {
        deviceId: 'dev-root',
        label: 'macbook-root',
        role: 'root',
        deviceKind: 'node',
        revoked: false,
        approvedAt: '2026-11-27T01:00:00.000Z',
        approvedBy: 'dev-root',
      },
      ...Array.from({ length: 6 }, (_, i) => ({
        deviceId: `dev-node-${i + 1}`,
        label: `gpu-node-${i + 1}`,
        role: 'member' as const,
        deviceKind: 'node' as const,
        revoked: false,
        approvedAt: '2026-11-27T02:00:00.000Z',
        approvedBy: 'dev-root',
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        deviceId: `dev-client-${i + 1}`,
        label: `phone-client-${i + 1}`,
        role: 'member' as const,
        deviceKind: 'client' as const,
        revoked: false,
        approvedAt: '2026-11-27T02:30:00.000Z',
        approvedBy: 'dev-root',
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        deviceId: `dev-revoked-${i + 1}`,
        label: `old-box-${i + 1}`,
        role: 'member' as const,
        deviceKind: 'node' as const,
        revoked: true,
        approvedAt: '2026-11-26T01:00:00.000Z',
        approvedBy: 'dev-root',
      })),
    ]
    const status = makeStatus({
      memberCount: members.length,
      revokedCount: 3,
      members,
    })
    const api = makeMockApi(status)

    render(
      <SettingsWorkspacePane
        api={api}
        canWrite={true}
        compact
        now={Date.parse('2026-11-27T04:10:00.000Z')}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('workspace-members-toggle')).toBeInTheDocument()
    })

    // 待审批申请永不折叠
    expect(screen.getByText('482910')).toBeInTheDocument()
    // 13 成员默认折叠
    expect(screen.getByTestId('workspace-members-toggle').getAttribute('aria-expanded')).toBe(
      'false',
    )
    expect(screen.getByTestId('workspace-members-toggle').textContent).toContain(
      '活跃 10（节点 7 · 客户端 3） · 已吊销 3',
    )
    expect(screen.queryByTestId('workspace-member-row-dev-node-1')).toBeNull()

    // 点击展开紧凑成员列表
    fireEvent.click(screen.getByTestId('workspace-members-toggle'))
    expect(screen.getByTestId('workspace-members-expanded')).toBeInTheDocument()
    expect(screen.getByTestId('workspace-member-row-dev-root')).toBeInTheDocument()
    expect(screen.getByTestId('workspace-member-row-dev-node-1')).toBeInTheDocument()
    // 已吊销成员仍处于二级折叠态
    expect(screen.getByTestId('workspace-revoked-toggle').getAttribute('aria-expanded')).toBe(
      'false',
    )
    expect(screen.queryByTestId('workspace-member-row-dev-revoked-1')).toBeNull()

    // >8 自动显示类型筛选条，切换到客户端仅显示客户端成员
    expect(screen.getByTestId('workspace-members-filter')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('workspace-members-filter-client'))
    expect(screen.getByTestId('workspace-member-row-dev-client-1')).toBeInTheDocument()
    expect(screen.queryByTestId('workspace-member-row-dev-node-1')).toBeNull()

    // 点击成员行展开次要元数据
    const clientRowMain = screen
      .getByTestId('workspace-member-row-dev-client-1')
      .querySelector('[role="button"]')!
    fireEvent.click(clientRowMain)
    expect(screen.getByTestId('workspace-member-detail-dev-client-1').textContent).toContain(
      'dev-client-1',
    )

    // 展开已吊销二级分组
    fireEvent.click(screen.getByTestId('workspace-revoked-toggle'))
    expect(screen.getByTestId('workspace-member-row-dev-revoked-1')).toBeInTheDocument()
  })
})
