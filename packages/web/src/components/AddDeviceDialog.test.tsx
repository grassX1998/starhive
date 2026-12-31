import type { CreateJoinTokenRequest, CreateJoinTokenResponse } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { AddDeviceDialog } from './AddDeviceDialog'

const EXPIRES = new Date(Date.now() + 3600_000).toISOString()

describe('AddDeviceDialog', () => {
  it('未配置 tailnet 时只显示原有安装命令', async () => {
    const createToken = vi.fn<(options?: CreateJoinTokenRequest) => Promise<CreateJoinTokenResponse>>(
      async () => ({
        token: 'tok-1',
        expiresAt: EXPIRES,
        installCommand: 'curl -fsS https://hub/i/tok-1 | sh',
      }),
    )

    render(
      <AddDeviceDialog
        devices={[]}
        createToken={createToken}
        onClose={() => {}}
        onStartSession={() => {}}
      />,
    )

    expect(await screen.findByText('curl -fsS https://hub/i/tok-1 | sh')).toBeInTheDocument()
    expect(createToken).toHaveBeenCalledWith(undefined)
    expect(screen.queryByLabelText('接入入口')).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/只加入网络/)).not.toBeInTheDocument()
  })

  it('配置 tailnet 时支持切换入口、只加入网络，并展示命令与接入码', async () => {
    const createToken = vi.fn<(options?: CreateJoinTokenRequest) => Promise<CreateJoinTokenResponse>>(
      async options => ({
        expiresAt: EXPIRES,
        netCommand: `curl --resolve control.hive.internal:8444:${options?.entry === 'sg' ? '2.2.2.2' : '1.1.1.1'} https://control.hive.internal:8444/bootstrap/join.sh`,
        accessCode: `sh1.${options?.entry ?? 'sh'}.${options?.netOnly === true ? 'net' : 'full'}`,
      }),
    )

    render(
      <AddDeviceDialog
        devices={[]}
        tailnetEntries={[
          { name: 'sh', label: '上海' },
          { name: 'sg', label: '新加坡' },
        ]}
        createToken={createToken}
        onClose={() => {}}
        onStartSession={() => {}}
      />,
    )

    expect(await screen.findByText('sh1.sh.full')).toBeInTheDocument()
    expect(createToken).toHaveBeenLastCalledWith({ entry: 'sh' })

    fireEvent.change(screen.getByLabelText('接入入口'), { target: { value: 'sg' } })
    await waitFor(() => expect(createToken).toHaveBeenLastCalledWith({ entry: 'sg' }))
    expect(await screen.findByText('sh1.sg.full')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText(/只加入网络/))
    await waitFor(() =>
      expect(createToken).toHaveBeenLastCalledWith({ entry: 'sg', netOnly: true }),
    )
    expect(await screen.findByText('sh1.sg.net')).toBeInTheDocument()
    expect(screen.getByText(/可直接通过内网访问此页面/)).toBeInTheDocument()
  })

  it('支持切换至客户端扫码配对标签页并展示配对二维码与邀请码', async () => {
    const createToken = vi.fn<(options?: CreateJoinTokenRequest) => Promise<CreateJoinTokenResponse>>(
      async () => ({
        token: 'tok-1',
        expiresAt: EXPIRES,
        installCommand: 'curl -fsS https://hub/i/tok-1 | sh',
      }),
    )
    const createClientInvite = vi.fn(async () => ({
      workspaceId: 'ws_demo',
      inviteCode: 'INV-QR-1234',
      inviteHash: 'a'.repeat(64),
      expiresAt: EXPIRES,
      pairingToken: 'starhive-pair-v2:eyJ2IjoyLCJ0IjoiZGVtbyJ9',
    }))

    render(
      <AddDeviceDialog
        devices={[]}
        createToken={createToken}
        createClientInvite={createClientInvite}
        onClose={() => {}}
        onStartSession={() => {}}
      />,
    )

    fireEvent.click(screen.getByTestId('add-device-tab-client'))
    expect(await screen.findByTestId('add-device-client-qr')).toBeInTheDocument()
    expect(screen.getByText('INV-QR-1234')).toBeInTheDocument()
    expect(createClientInvite).toHaveBeenCalledTimes(1)
  })

  it('客户端二维码期间 2s 轮询检测到 pendingRequest 原地切换为 SAS 核对审批卡并支持批准', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const createToken = vi.fn<(options?: CreateJoinTokenRequest) => Promise<CreateJoinTokenResponse>>(
        async () => ({
          token: 'tok-1',
          expiresAt: EXPIRES,
          installCommand: 'curl -fsS https://hub/i/tok-1 | sh',
        }),
      )
      const createClientInvite = vi.fn(async () => ({
        workspaceId: 'ws_demo',
        inviteCode: 'INV-QR-5678',
        inviteHash: 'b'.repeat(64),
        expiresAt: EXPIRES,
        pairingToken: 'starhive-pair-v2:eyJ2IjoyLCJ0IjoiZGVtbyJ9',
      }))
      const pollPendingRequests = vi.fn(async () => [
        {
          requestId: 'req-qr-1',
          deviceId: 'dev-pixel',
          hostname: 'Pixel-9',
          os: 'android',
          arch: 'arm64',
          deviceKind: 'client' as const,
          signPubKey: 'pub-sign',
          boxPubKey: 'pub-box',
          sasCode: '654321',
          createdAt: new Date().toISOString(),
          expiresAt: EXPIRES,
        },
      ])
      const onApproveJoinRequest = vi.fn(async () => undefined)
      const onClose = vi.fn()

      render(
        <AddDeviceDialog
          devices={[]}
          initialTab="client"
          isRoot={true}
          createToken={createToken}
          createClientInvite={createClientInvite}
          pollPendingRequests={pollPendingRequests}
          onApproveJoinRequest={onApproveJoinRequest}
          onClose={onClose}
          onStartSession={() => {}}
        />,
      )

      expect(await screen.findByTestId('add-device-client-qr')).toBeInTheDocument()
      await vi.advanceTimersByTimeAsync(2100)
      expect(await screen.findByTestId('add-device-sas-card')).toBeInTheDocument()
      expect(screen.getByTestId('add-device-sas-code')).toHaveTextContent('654 321')
      expect(screen.queryByText('批准为 Trusted')).not.toBeInTheDocument()

      fireEvent.click(screen.getByTestId('add-device-sas-approve'))
      await waitFor(() => expect(onApproveJoinRequest).toHaveBeenCalledWith('req-qr-1', 'Pixel-9'))
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('isRoot=false 时禁用 SAS 核对卡「批准入域」并展示提示', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const onApproveJoinRequest = vi.fn(async () => undefined)
      render(
        <AddDeviceDialog
          devices={[]}
          initialTab="client"
          isRoot={false}
          createToken={vi.fn(async () => ({ token: 'tok', expiresAt: EXPIRES }))}
          createClientInvite={vi.fn(async () => ({
            workspaceId: 'ws_demo',
            inviteCode: 'INV-1',
            inviteHash: 'c'.repeat(64),
            expiresAt: EXPIRES,
            pairingToken: 'starhive-pair-v2:eyJ2IjoyfQ',
          }))}
          pollPendingRequests={vi.fn(async () => [
            {
              requestId: 'req-m',
              deviceId: 'dev-p',
              hostname: 'Pixel-9',
              os: 'android',
              arch: 'arm64',
              deviceKind: 'client' as const,
              signPubKey: 'pub-sign',
              boxPubKey: 'pub-box',
              sasCode: '111222',
              createdAt: new Date().toISOString(),
              expiresAt: EXPIRES,
            },
          ])}
          onApproveJoinRequest={onApproveJoinRequest}
          onClose={vi.fn()}
          onStartSession={vi.fn()}
        />,
      )
      await vi.advanceTimersByTimeAsync(2100)
      expect(await screen.findByTestId('add-device-sas-approve')).toBeDisabled()
      expect(screen.getByTestId('add-device-sas-root-only-hint')).toBeInTheDocument()
      expect(onApproveJoinRequest).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
