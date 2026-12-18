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

  it('renders member role with full peer management except revoking Root', async () => {
    const status = makeStatus({
      deviceId: 'dev-trusted',
      role: 'member',
      canWrite: true,
      isRoot: false,
    })
    const api = makeMockApi(status)

    render(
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
    expect(screen.getByRole('button', { name: '批准入域' })).not.toBeDisabled()
    expect(screen.queryByRole('button', { name: '批准为 Trusted' })).not.toBeInTheDocument()

    // 列表中非本机成员为 dev-root (root) 与 dev-worker (member)
    const revokeButtons = screen.getAllByRole('button', { name: '吊销' })
    expect(revokeButtons).toHaveLength(2)
    expect(revokeButtons[0]).toBeDisabled() // 不能吊销 Root
    expect(revokeButtons[1]).not.toBeDisabled()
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
})
