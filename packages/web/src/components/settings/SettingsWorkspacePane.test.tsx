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
        role: 'trusted',
        revoked: false,
        approvedAt: '2026-11-27T02:00:00.000Z',
        approvedBy: 'dev-root',
      },
      {
        deviceId: 'dev-worker',
        label: 'glu-server',
        role: 'untrusted',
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
      role: 'trusted',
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
  it('allows Root admin to generate invites, approve as Trusted/worker, and revoke members', async () => {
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

    // 生成入域邀请码
    fireEvent.click(screen.getByRole('button', { name: '生成入域邀请码' }))
    await waitFor(() => {
      expect(screen.getByText('INV-TEST-9999')).toBeInTheDocument()
    })
    expect(api.createWorkspaceInvite).toHaveBeenCalledTimes(1)

    // Root 可以批准为 Trusted 管理员
    const approveTrustedBtn = screen.getByRole('button', { name: '批准为 Trusted' })
    expect(approveTrustedBtn).not.toBeDisabled()
    fireEvent.click(approveTrustedBtn)
    await waitFor(() => {
      expect(api.approveWorkspaceJoin).toHaveBeenCalledWith('req-1', {
        role: 'trusted',
        label: 'linux-gpu',
      })
    })

    // Root 可以吊销其他成员（含 Trusted 与普通工作节点）
    const revokeButtons = screen.getAllByRole('button', { name: '吊销' })
    expect(revokeButtons).toHaveLength(2)
    expect(revokeButtons[0]).not.toBeDisabled()
    expect(revokeButtons[1]).not.toBeDisabled()
    fireEvent.click(revokeButtons[1]!)
    await waitFor(() => {
      expect(api.revokeWorkspaceMember).toHaveBeenCalledWith('dev-worker', 'revoked_in_web')
    })
  })

  it('restricts Trusted admin from granting Trusted role or revoking Root', async () => {
    const status = makeStatus({
      deviceId: 'dev-trusted',
      role: 'trusted',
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
      expect(screen.getByText(/当前角色：Trusted 管理员/)).toBeInTheDocument()
    })

    expect(screen.getByRole('button', { name: '生成入域邀请码' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: '批准为工作节点' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: '批准为 Trusted' })).toBeDisabled()

    // 列表中非本机成员为 dev-root (root) 与 dev-worker (untrusted)
    const revokeButtons = screen.getAllByRole('button', { name: '吊销' })
    expect(revokeButtons).toHaveLength(2)
    expect(revokeButtons[0]).toBeDisabled() // 不能吊销 Root
    expect(revokeButtons[1]).not.toBeDisabled() // 可以吊销普通工作节点
  })

  it('renders read-only banner and disables all mutations on Untrusted worker node', async () => {
    const status = makeStatus({
      deviceId: 'dev-worker',
      role: 'untrusted',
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
      expect(screen.getByText('当前节点为普通工作节点（只读）')).toBeInTheDocument()
    })

    expect(screen.getByRole('button', { name: '生成入域邀请码' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '批准为工作节点' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '批准为 Trusted' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '拒绝' })).toBeDisabled()
    for (const btn of screen.getAllByRole('button', { name: '吊销' })) {
      expect(btn).toBeDisabled()
    }
  })
})
