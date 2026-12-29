import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type { ChatSummary, DeviceSummary, Project, WorkspaceStatusResponse } from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ApiError, type ApiClient } from '../api/client'
import type { UiConnection } from '../conn/UiConnection'
import { SubtaskViewer } from '../components/editor/SubtaskViewer'
import { ClientOnboarding } from '../components/onboarding/ClientOnboarding'
import { SettingsWorkspacePane } from '../components/settings/SettingsWorkspacePane'
import { initDesktopPlatformAttr } from '../lib/clientBridge'
import { buildQrSvgData, encodeQrMatrix } from '../lib/qrSvg'
import { MobileChatPage } from './MobileChatPage'
import { computeSimpleUnifiedDiff } from './MobileDiffSheet'
import { MobileNewChatSheet } from './MobileNewChatSheet'
import { MobileSettingsView } from './MobileSettingsView'
import { MobileShell } from './MobileShell'
import { applyTerminalModifiers, MobileTerminalKeybar } from './MobileTerminalKeybar'
import { MobileTerminalPage } from './MobileTerminalPage'

afterEach(() => {
  cleanup()
  delete window.__STARHIVE_ANDROID__
  delete window.__STARHIVE_DESKTOP__
  delete document.documentElement.dataset.desktopPlatform
})

/** 独立验证 ISO/IEC 18004 矩阵结构：两份 Format Info 一致、V7+ 第 6 行/列对齐图案完整、解掩码还原 Byte 模式载荷。 */
function verifyAndDecodeQrMatrix(
  matrix: { size: number; modules: boolean[][] },
  alignmentCoords: readonly number[],
  blockLayout: readonly [number, number][],
): string {
  const { size, modules } = matrix
  const version = (size - 17) / 4

  // 1. Verify both copies of 15-bit Format Info match identically (ECC-L Mask 0 = 0x77c4)
  let fmt1 = 0
  for (let i = 0; i <= 5; i += 1) if (modules[i]![8]) fmt1 |= 1 << i
  if (modules[7]![8]) fmt1 |= 1 << 6
  if (modules[8]![8]) fmt1 |= 1 << 7
  if (modules[8]![7]) fmt1 |= 1 << 8
  for (let i = 9; i < 15; i += 1) if (modules[8]![14 - i]) fmt1 |= 1 << i

  let fmt2 = 0
  for (let i = 0; i < 8; i += 1) if (modules[8]![size - 1 - i]) fmt2 |= 1 << i
  for (let i = 8; i < 15; i += 1) if (modules[size - 15 + i]![8]) fmt2 |= 1 << i

  expect(fmt1).toBe(0x77c4)
  expect(fmt2).toBe(0x77c4)

  // 2. Build function mask independently and verify alignment patterns on row 6 / col 6 exist
  const isFunc = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const markFunc = (r: number, c: number): void => {
    if (r >= 0 && r < size && c >= 0 && c < size) isFunc[r]![c] = true
  }
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      markFunc(dr, dc)
      markFunc(dr, size - 7 + dc)
      markFunc(size - 7 + dr, dc)
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    markFunc(6, i)
    markFunc(i, 6)
  }
  const last = alignmentCoords.length - 1
  for (let ri = 0; ri < alignmentCoords.length; ri += 1) {
    for (let ci = 0; ci < alignmentCoords.length; ci += 1) {
      if ((ri === 0 && ci === 0) || (ri === 0 && ci === last) || (ri === last && ci === 0)) continue
      const r = alignmentCoords[ri]!
      const c = alignmentCoords[ci]!
      // Center of alignment pattern MUST be dark, ring at dist=1 MUST be light
      expect(modules[r]![c]).toBe(true)
      expect(modules[r - 1]![c]).toBe(false)
      expect(modules[r + 2]![c + 2]).toBe(true)
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) markFunc(r + dr, c + dc)
      }
    }
  }
  for (let i = 0; i <= 8; i += 1) {
    markFunc(8, i)
    markFunc(i, 8)
  }
  for (let i = size - 8; i < size; i += 1) {
    markFunc(8, i)
    markFunc(i, 8)
  }
  if (version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      const r = Math.floor(i / 3)
      const c = size - 11 + (i % 3)
      markFunc(r, c)
      markFunc(c, r)
    }
  }

  // 3. Unmask (mask 0: (r + c) % 2 === 0) and read zig-zag codewords
  const bits: number[] = []
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step
      for (let j = 0; j < 2; j += 1) {
        const c = right - j
        if (isFunc[r]![c]) continue
        let dark = modules[r]![c]!
        if ((r + c) % 2 === 0) dark = !dark
        bits.push(dark ? 1 : 0)
      }
    }
  }
  const codewords: number[] = []
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let byte = 0
    for (let b = 0; b < 8; b += 1) byte = (byte << 1) | bits[i + b]!
    codewords.push(byte)
  }

  // 4. De-interleave data blocks and decode Byte-mode stream
  const blocks: number[][] = []
  for (const [count, len] of blockLayout) {
    for (let k = 0; k < count; k += 1) blocks.push(new Array<number>(len).fill(0))
  }
  const maxDataLen = Math.max(...blocks.map(b => b.length))
  let pos = 0
  for (let col = 0; col < maxDataLen; col += 1) {
    for (const blk of blocks) {
      if (col < blk.length) blk[col] = codewords[pos++]!
    }
  }
  const dataBytes = blocks.flat()
  const dataBits: number[] = []
  for (const byte of dataBytes) {
    for (let i = 7; i >= 0; i -= 1) dataBits.push((byte >>> i) & 1)
  }
  const readBits = (offset: number, count: number): number => {
    let val = 0
    for (let i = 0; i < count; i += 1) val = (val << 1) | dataBits[offset + i]!
    return val
  }
  expect(readBits(0, 4)).toBe(0b0100) // Byte mode
  const lenBits = version <= 9 ? 8 : 16
  const byteLen = readBits(4, lenBits)
  const decoded = new Uint8Array(byteLen)
  for (let i = 0; i < byteLen; i += 1) {
    decoded[i] = readBits(4 + lenBits + i * 8, 8)
  }
  return new TextDecoder().decode(decoded)
}

describe('M4 ClientOnboarding, Workspace QR/client badge & Android Mobile UI', () => {
  it('encodes V1 short text and V12 long starhive-pair-v2 token into ISO-valid QR matrices that decode back identically', () => {
    // V1 short payload
    const shortText = 'starhive-v1'
    const shortMatrix = encodeQrMatrix(shortText)
    expect(shortMatrix.size).toBe(21)
    expect(verifyAndDecodeQrMatrix(shortMatrix, [], [[1, 19]])).toBe(shortText)

    // V12 long pairing token (~340 bytes -> exercises alignment on row 6 / col 6 + version info + 4-block interleaving)
    const sampleToken = `starhive-pair-v2:${'AbCdEf0123456789-_'.repeat(18)}`
    const matrix = encodeQrMatrix(sampleToken)
    expect(matrix.size).toBe(65) // Version 12: 12*4 + 17 = 65
    expect(
      verifyAndDecodeQrMatrix(
        matrix,
        [6, 32, 58],
        [
          [2, 92],
          [2, 93],
        ],
      ),
    ).toBe(sampleToken)

    const svg = buildQrSvgData(sampleToken)
    expect(svg.viewBoxSize).toBe(matrix.size + 8)
    expect(svg.path).toContain('M')

    // V20 extra-long multi-endpoint pairing token (~800 bytes) must also encode and decode cleanly
    const longToken = `starhive-pair-v2:${'AbCdEf0123456789-_'.repeat(44)}`
    const v20Matrix = encodeQrMatrix(longToken)
    expect(v20Matrix.size).toBe(97) // Version 20: 20*4 + 17 = 97
    expect(
      verifyAndDecodeQrMatrix(
        v20Matrix,
        [6, 34, 62, 90],
        [
          [3, 107],
          [5, 108],
        ],
      ),
    ).toBe(longToken)
  })

  it('ClientOnboarding QR scan normalizes valid tokens, rejects unrelated QR codes, and surfaces camera permission errors', async () => {
    const startDesktopPairing = vi.fn().mockResolvedValue({
      mode: 'unpaired',
      localBrokerAvailable: false,
      pairing: {
        phase: 'pending',
        requestId: 'req-qr-1',
        sasCode: '123456',
        workspaceId: 'ws_demo',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    })
    const api = {
      getDesktopStatus: vi.fn().mockResolvedValue({
        mode: 'unpaired',
        localBrokerAvailable: false,
        pairing: { phase: 'idle' },
      }),
      startDesktopPairing,
      cancelDesktopPairing: vi.fn(),
    } as unknown as ApiClient

    const scanQrCode = vi
      .fn<() => Promise<{ text: string } | null>>()
      .mockResolvedValueOnce({ text: 'https://example.com/unrelated' })
      .mockResolvedValueOnce({ text: 'starhive-pair-v1:eyJ2IjoxfQ' })
      .mockRejectedValueOnce(new Error('需要相机权限才能扫描二维码'))
      .mockResolvedValueOnce({ text: '  STARHIVE-PAIR-V2:eyJ2Ijoy\nfQ  ' })

    const win = window as unknown as { __STARHIVE_ANDROID__?: Record<string, unknown> }
    const prevAndroid = win.__STARHIVE_ANDROID__
    win.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: vi.fn(async () => ({ version: '0.1.0', wsBaseUrl: null, mode: 'unpaired' })),
      scanQrCode,
      probeTailnet: vi.fn(async () => ({ checked: true, reachable: true })),
      openExternal: vi.fn(async () => true),
      checkForUpdates: vi.fn(async () => ({ status: 'idle' })),
      installUpdate: vi.fn(async () => undefined),
    }

    try {
      render(<ClientOnboarding api={api} onPaired={vi.fn()} />)
      const scanBtn = await screen.findByRole('button', { name: '扫描二维码连接' })

      // 1. Unrelated QR code shows clear error without polluting textarea
      fireEvent.click(scanBtn)
      expect(await screen.findByRole('alert')).toHaveTextContent('未识别到有效的 Starhive 配对二维码')
      expect((screen.getByLabelText('配对令牌') as HTMLTextAreaElement).value).toBe('')
      expect(startDesktopPairing).not.toHaveBeenCalled()

      // 2. Legacy v1 QR token is rejected
      fireEvent.click(scanBtn)
      expect(await screen.findByRole('alert')).toHaveTextContent('未识别到有效的 Starhive 配对二维码')
      expect(startDesktopPairing).not.toHaveBeenCalled()

      // 3. Camera permission rejection surfaces error message
      fireEvent.click(scanBtn)
      expect(await screen.findByRole('alert')).toHaveTextContent('需要相机权限才能扫描二维码')

      // 4. Valid v2 QR token with whitespace/uppercase prefix normalizes and submits
      fireEvent.click(scanBtn)
      await waitFor(() => {
        expect(startDesktopPairing).toHaveBeenCalledWith({
          pairingToken: 'starhive-pair-v2:eyJ2IjoyfQ',
        })
      })
    } finally {
      if (prevAndroid === undefined) delete win.__STARHIVE_ANDROID__
      else win.__STARHIVE_ANDROID__ = prevAndroid
    }
  })

  it('encodes realistic starhive-pair-v2 tokens (with and without tn) into ISO-valid QR matrices that decode back identically', () => {
    const basePayload = {
      v: 2,
      workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
      endpoints: [{ host: '100.64.0.2', port: 8445, webPort: 8443 }],
      lanEndpoints: [{ host: '192.168.1.100', port: 8445, webPort: 8443 }],
      serverPin: `sha256//${'A'.repeat(43)}=`,
      inviteCode: 'AbCdEf0123456789-_AbCd',
      expiresAt: '2026-12-23T13:00:00.000Z',
    }
    const lanOnlyToken = `starhive-pair-v2:${btoa(JSON.stringify(basePayload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
    expect(lanOnlyToken.length).toBeLessThanOrEqual(520)
    const lanMatrix = encodeQrMatrix(lanOnlyToken)
    expect(lanMatrix.size).toBeLessThanOrEqual(77) // ≤ V15
    expect(buildQrSvgData(lanOnlyToken).path).toContain('M')

    const fullPayload = {
      ...basePayload,
      tn: {
        h: 'control.hive.internal',
        ip: '203.0.113.10',
        p: 8444,
        pin: `sha256//${'B'.repeat(43)}=`,
        ca: 'C'.repeat(43),
        k: 'hskey-auth-0123456789abcdef0123456789abcdef0123456789ab',
      },
    }
    const fullToken = `starhive-pair-v2:${btoa(JSON.stringify(fullPayload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
    expect(fullToken.length).toBeLessThanOrEqual(858) // ≤ V20
    const fullMatrix = encodeQrMatrix(fullToken)
    expect(fullMatrix.size).toBe(93) // Version 19: 19*4 + 17 = 93
    expect(
      verifyAndDecodeQrMatrix(
        fullMatrix,
        [6, 30, 58, 86],
        [
          [3, 113],
          [4, 114],
        ],
      ),
    ).toBe(fullToken)
    const fullSvg = buildQrSvgData(fullToken)
    expect(fullSvg.viewBoxSize).toBe(fullMatrix.size + 8)
    expect(fullSvg.path).toContain('M')
  })

  it('ClientOnboarding submits pairing token, renders big 6-digit SAS code, and supports cancel', async () => {
    const startDesktopPairing = vi.fn().mockResolvedValue({
      mode: 'unpaired',
      localBrokerAvailable: false,
      pairing: {
        phase: 'pending',
        requestId: 'req-1',
        sasCode: '482910',
        workspaceId: 'ws_demo',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    })
    const cancelDesktopPairing = vi.fn().mockResolvedValue({
      mode: 'unpaired',
      localBrokerAvailable: false,
      pairing: { phase: 'idle' },
    })
    const api = {
      getDesktopStatus: vi.fn().mockResolvedValue({
        mode: 'unpaired',
        localBrokerAvailable: false,
        pairing: { phase: 'idle' },
      }),
      startDesktopPairing,
      cancelDesktopPairing,
    } as unknown as ApiClient

    render(<ClientOnboarding api={api} onPaired={vi.fn()} />)
    expect(screen.getByTestId('onboarding-stepper')).toBeInTheDocument()
    const textarea = await screen.findByLabelText('配对令牌')
    fireEvent.change(textarea, { target: { value: 'starhive-pair-v2:eyJ2IjoyfQ' } })
    fireEvent.click(screen.getByRole('button', { name: '提交配对申请' }))

    const sasEl = await screen.findByTestId('sas-code-display')
    expect(sasEl.textContent).toBe('482 910')
    expect(startDesktopPairing).toHaveBeenCalledWith({
      pairingToken: 'starhive-pair-v2:eyJ2IjoyfQ',
    })

    fireEvent.click(screen.getByRole('button', { name: '取消配对' }))
    await waitFor(() => expect(cancelDesktopPairing).toHaveBeenCalled())
  })

  it('ClientOnboarding renders 502 BAD_GATEWAY Chinese network error directly without mislabeling as bad request', async () => {
    const netMsg = '无法连接到配对节点 100.64.0.42:8445，请确认手机已开启 Tailscale 并加入同一 Starhive Tailnet'
    const api = {
      getDesktopStatus: vi.fn().mockResolvedValue({
        mode: 'unpaired',
        localBrokerAvailable: false,
        pairing: { phase: 'idle' },
      }),
      startDesktopPairing: vi.fn().mockRejectedValue(new ApiError(502, 'BAD_GATEWAY', netMsg, netMsg)),
    } as unknown as ApiClient

    render(<ClientOnboarding api={api} onPaired={vi.fn()} />)
    const textarea = await screen.findByLabelText('配对令牌')
    expect(textarea.style.resize).toBe('none')
    expect(textarea.style.boxSizing).toBe('border-box')
    fireEvent.change(textarea, { target: { value: 'starhive-pair-v2:eyJ2IjoyfQ' } })
    fireEvent.click(screen.getByRole('button', { name: '提交配对申请' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(netMsg)
  })

  it('SettingsWorkspacePane displays QR code modal (closable via Escape) and client deviceKind badge', async () => {
    const status: WorkspaceStatusResponse = {
      workspaceId: 'ws_prod',
      deviceId: 'dev-root',
      role: 'root',
      canWrite: true,
      isRoot: true,
      configEpoch: 3,
      memberCount: 2,
      revokedCount: 0,
      pendingJoinCount: 0,
      pendingRequests: [],
      members: [
        {
          deviceId: 'dev-root',
          label: 'Linux Hub',
          role: 'root',
          deviceKind: 'node',
          revoked: false,
          approvedAt: '2026-12-01T00:00:00.000Z',
          approvedBy: 'dev-root',
        },
        {
          deviceId: 'dev-android-1',
          label: 'Pixel 9',
          role: 'member',
          deviceKind: 'client',
          revoked: false,
          approvedAt: '2026-12-02T00:00:00.000Z',
          approvedBy: 'dev-root',
        },
      ],
    }
    const api = {
      getWorkspaceStatus: vi.fn().mockResolvedValue(status),
      createWorkspaceInvite: vi.fn().mockResolvedValue({
        inviteCode: 'inv-1234',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        pairingToken: 'starhive-pair-v2:eyJ2IjoyLCJ3b3Jrc3BhY2VJZCI6IndzX3Byb2QifQ',
      }),
    } as unknown as ApiClient

    render(<SettingsWorkspacePane api={api} canWrite={true} now={Date.now()} />)

    const clientBadge = await screen.findByTestId('member-kind-dev-android-1')
    expect(clientBadge.textContent).toBe('桌面/移动客户端')
    expect(screen.getByTestId('member-kind-dev-root').textContent).toBe('计算节点')

    fireEvent.click(screen.getByRole('button', { name: '生成入域邀请码' }))
    const qrBtn = await screen.findByRole('button', { name: '展示扫码二维码' })
    fireEvent.click(qrBtn)
    expect(screen.getByTestId('pairing-qr-svg')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('pairing-qr-svg')).toBeNull()
  })

  it('MobileShell honors Android back-button priority (BottomSheet before route/tab), LCS Diff aligns insertions, and MobileTerminalPage cleans up via removeTerminal', async () => {
    let registeredBack: (() => boolean) | null = null
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({ version: '0.26.0', wsBaseUrl: null, mode: 'paired' }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({ checked: true, reachable: true }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
      onBackButton: listener => {
        registeredBack = listener
        return () => {
          registeredBack = null
        }
      },
    }

    const devices: DeviceSummary[] = [
      {
        deviceId: 'dev-linux',
        hostname: 'gpu-box',
        os: 'linux',
        arch: 'x64',
        version: '0.26.0',
        status: 'online',
        engines: {
          agy: { status: 'ready', activeVersion: '1.0.0' },
          codex: { status: 'missing' },
          opencode: { status: 'missing' },
          dsh: { status: 'missing' },
        },
        lastSeenAt: '2026-12-02T00:00:00.000Z',
      },
      {
        deviceId: 'dev-win',
        hostname: 'win-hub',
        os: 'win32',
        arch: 'x64',
        version: '0.26.0',
        status: 'online',
        engines: {
          codex: { status: 'ready', activeVersion: '1.0.0' },
          opencode: { status: 'missing' },
          dsh: { status: 'missing' },
        },
        lastSeenAt: '2026-12-02T00:00:00.000Z',
      },
    ]
    const projects: Project[] = [
      { deviceId: 'dev-linux', path: '/srv/starhive', addedAt: '2026-12-01T00:00:00.000Z' },
    ]
    const chatsByDevice: Record<string, ChatSummary[]> = {
      'dev-linux': [
        {
          chatId: 'c-done',
          engine: 'agy',
          cwd: '/srv/starhive',
          mode: 'default',
          turnState: 'idle',
          pendingApprovals: 0,
          lastSeq: 1,
          title: '已完成任务',
          createdAt: '2026-12-02T01:00:00.000Z',
          updatedAt: '2026-12-02T02:00:00.000Z',
        },
        {
          chatId: 'c-urgent',
          engine: 'codex',
          cwd: '/srv/starhive',
          mode: 'default',
          turnState: 'running',
          title: '待审批部署任务',
          pendingApprovals: 2,
          lastSeq: 2,
          createdAt: '2026-12-02T00:30:00.000Z',
          updatedAt: '2026-12-02T01:30:00.000Z',
        },
      ],
    }

    render(
      <MobileShell
        api={{ getWorkspaceStatus: vi.fn().mockRejectedValue(new Error('skip')) } as unknown as ApiClient}
        connection={null}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={devices}
        projects={projects}
        chatsByDevice={chatsByDevice}
        sessionsByDevice={{}}
        canWrite={true}
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    // 冷启动直出左侧 52px Bot Icon Rail + 主工作区，彻底取消底部 2-Tab 导航栏
    expect(screen.getByTestId('mobile-bot-rail')).toBeTruthy()
    expect(screen.queryByTestId('mobile-tab-inbox')).toBeNull()
    expect(screen.queryByTestId('mobile-tab-tasks')).toBeNull()
    expect(screen.queryByTestId('mobile-tab-bots')).toBeNull()
    expect(screen.queryByTestId('mobile-tab-nodes')).toBeNull()

    // 左下角 🔔 (N) 弹出急件抽屉，展示待审批任务；Android 返回键优先关闭抽屉
    expect(screen.getByTestId('mobile-urgent-inbox-badge')).toHaveTextContent('1')
    fireEvent.click(screen.getByTestId('mobile-open-urgent-inbox-btn'))
    expect(screen.getByTestId('mobile-urgent-inbox-sheet')).toBeTruthy()
    expect(screen.getByTestId('mobile-urgent-chat-c-urgent')).toHaveTextContent('待审批部署任务')
    expect(registeredBack).not.toBeNull()
    expect(registeredBack!()).toBe(true)
    await waitFor(() => {
      expect(screen.queryByTestId('mobile-urgent-inbox-sheet')).toBeNull()
    })

    // 全屏设置页与节点抽屉 -> Android 返回键依次退栈并回到主工作区
    fireEvent.click(screen.getByTestId('mobile-open-settings-btn'))
    expect(screen.getByTestId('mobile-settings-view')).toBeTruthy()
    expect(registeredBack!()).toBe(true)
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bot-rail')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('mobile-rail-nodes-btn'))
    expect(screen.getByTestId('mobile-nodes-drawer')).toBeTruthy()
    expect(screen.getByTestId('mobile-devices-view')).toBeTruthy()
    expect(registeredBack!()).toBe(true)
    await waitFor(() => {
      expect(screen.queryByTestId('mobile-nodes-drawer')).toBeNull()
    })

    // MobileNewChatSheet 按设备过滤引擎：默认 agy，切换设备回落 codex
    const newSheet = render(
      <MobileNewChatSheet
        open={true}
        devices={devices}
        projects={projects}
        onClose={vi.fn()}
        onCreateChat={vi.fn(async () => undefined)}
      />,
    )
    const engineSelect = newSheet.getByLabelText('选择引擎') as HTMLSelectElement
    expect(engineSelect.value).toBe('agy')
    expect(Array.from(engineSelect.options).map(o => o.value)).toEqual(['agy'])
    fireEvent.change(newSheet.getByLabelText('选择设备'), { target: { value: 'dev-win' } })
    expect(Array.from(engineSelect.options).map(o => o.value)).toEqual(['codex'])
    expect(engineSelect.value).toBe('codex')
    newSheet.unmount()

    // LCS Unified Diff handles top-line insertion without misaligning untouched tail lines
    const diff = computeSimpleUnifiedDiff('line1\nline2\nline3\nline4', 'inserted\nline1\nline2\nline3\nline4')
    expect(diff).toContain('+inserted')
    expect(diff).toContain(' line1')
    expect(diff).not.toContain('-line1')
    expect(diff).not.toContain('-line2')

    // MobileTerminalPage calls removeTerminal(termKey, true) on unmount
    const removeTerminal = vi.fn()
    const fakeConn = {
      addTerminal: vi.fn(),
      attachTerminal: vi.fn(),
      subscribeTerminalData: vi.fn().mockReturnValue(() => undefined),
      removeTerminal,
      writeTerminal: vi.fn(),
      resizeTerminal: vi.fn(),
      reopenTerminal: vi.fn(),
    } as unknown as UiConnection
    const termView = render(
      <MobileTerminalPage
        connection={fakeConn}
        deviceId="dev-linux"
        deviceHostname="gpu-box"
        sessions={[{ name: 'sh-1', kind: 'shell', cwd: '/srv', createdAt: '2026-12-02T00:00:00.000Z', pid: null, attachedClients: 0 }]}
        onBack={vi.fn()}
        onCreateShell={vi.fn()}
        onToast={vi.fn()}
      />,
    )
    termView.unmount()
    expect(removeTerminal).toHaveBeenCalledWith('terminal\u0000dev-linux\u0000sh-1', true)

    // Keybar modifier synthesis
    expect(applyTerminalModifiers('c', { ctrl: true, alt: false })).toBe('\x03')
    expect(applyTerminalModifiers('x', { ctrl: false, alt: true })).toBe('\x1bx')
    const onSend = vi.fn()
    render(
      <MobileTerminalKeybar
        ctrlLocked={true}
        altLocked={false}
        onToggleCtrl={vi.fn()}
        onToggleAlt={vi.fn()}
        onSendSequence={onSend}
        onPaste={vi.fn()}
        onHideKeyboard={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Escape' }))
    expect(onSend).toHaveBeenCalledWith('\x1b')
  })

  it('packages/web/src/mobile/ has zero imports of monaco-editor', () => {
    const mobileDir = resolve(process.cwd(), 'packages/web/src/mobile')
    for (const name of readdirSync(mobileDir)) {
      if (!name.endsWith('.ts') && !name.endsWith('.tsx')) continue
      if (name.endsWith('.test.tsx') || name.endsWith('.test.ts')) continue
      const content = readFileSync(resolve(mobileDir, name), 'utf8')
      expect(content).not.toMatch(/from\s+['"][^'"]*(?:monaco|EditorWorkspace)[^'"]*['"]/)
      expect(content).not.toMatch(/import\s*\(\s*['"][^'"]*(?:monaco|EditorWorkspace)[^'"]*['"]/)
    }
  })

  it('ClientOnboarding surfaces real local broker attach errors and initDesktopPlatformAttr tags macOS desktop', async () => {
    const attachLocalBroker = vi.fn().mockResolvedValue({
      ok: false,
      error: 'listen EADDRINUSE: address already in use 127.0.0.1:8443',
    })
    window.__STARHIVE_DESKTOP__ = {
      platform: 'darwin',
      arch: 'arm64',
      getBackendInfo: async () => ({
        platform: 'darwin',
        arch: 'arm64',
        version: '0.25.0',
        isPackaged: true,
        wsBaseUrl: null,
        mode: 'unpaired',
        localBrokerAvailable: true,
      }),
      openExternal: async () => true,
      probeLocalBroker: async () => ({
        available: true,
        brokerRoot: '/Users/demo/.local/share/starhive-broker2',
        deviceId: 'dev_local_mac',
      }),
      attachLocalBroker,
      restartHost: async () => ({ ok: true }),
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
    }

    initDesktopPlatformAttr()
    expect(document.documentElement.dataset.desktopPlatform).toBe('darwin')

    const api = {
      getDesktopStatus: vi.fn().mockResolvedValue({
        mode: 'unpaired',
        localBrokerAvailable: true,
        pairing: { phase: 'idle' },
      }),
    } as unknown as ApiClient

    render(<ClientOnboarding api={api} onPaired={vi.fn()} />)
    // 检测到本机 Broker 时首屏仅展示一键接入主卡，不展开远程配对表单
    expect(await screen.findByTestId('onboarding-local-card')).toBeInTheDocument()
    expect(screen.queryByLabelText('配对令牌')).toBeNull()
    const attachBtn = await screen.findByRole('button', { name: '一键接入本机工作区' })
    fireEvent.click(attachBtn)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('端口已被占用')
    expect(alert.textContent).toContain('EADDRINUSE')
    expect(alert.textContent).not.toContain('无法连接 starhive 服务')

    // 可按需切换至远程 3 步向导
    fireEvent.click(screen.getByTestId('onboarding-switch-remote'))
    expect(screen.getByTestId('onboarding-stepper')).toBeInTheDocument()
    expect(screen.getByLabelText('配对令牌')).toBeInTheDocument()
  })

  it('SubtaskViewer 忽略过期文件 Diff 响应；MobileChatPage 禁用只读 Subtask 编辑与离线输入；MobileNewChatSheet 选中设备离线后回退', async () => {
    let resolveSlowDiff!: (val: string) => void
    const slowDiff = new Promise<string>(resolve => {
      resolveSlowDiff = resolve
    })
    const conn = {
      subscribe: () => () => undefined,
      gitDiffBranch: vi.fn(async () => ({
        files: [
          { path: 'a.ts', status: 'M' },
          { path: 'b.ts', status: 'M' },
        ],
      })),
      gitStatus: vi.fn(async () => ({ changes: [] })),
      gitDiffBase: vi.fn((_dev: string, _wt: string, filePath: string) =>
        filePath === 'a.ts' ? slowDiff : Promise.resolve('base-b'),
      ),
      readFile: vi.fn(async (_dev: string, fullPath: string) => ({
        content: fullPath.endsWith('b.ts') ? 'modified-b' : 'modified-a',
      })),
    }

    render(
      <SubtaskViewer
        doc={{
          id: 'sub:1',
          kind: 'subtask',
          name: 'Sub 1',
          path: 'sub:1',
          targetNodeId: 'dev-1',
          targetChatId: 'chat-sub-1',
          targetProjectKey: 'dev-1:/repo',
          targetProjectName: 'repo',
          targetProjectPath: '/repo',
          engine: 'agy',
          worktreePath: '/wt',
          baseBranch: 'main',
          viewTab: 'diff',
        }}
        connection={conn as never}
        connectionOpen
        online
        refreshSeq={0}
      />,
    )

    await waitFor(() => expect(screen.getByText('b.ts')).toBeTruthy())
    fireEvent.click(screen.getByText('b.ts'))
    await waitFor(() => expect(screen.getByText(/modified-b/)).toBeTruthy())

    await act(async () => {
      resolveSlowDiff('base-a')
      await Promise.resolve()
    })
    expect(screen.getByText(/modified-b/)).toBeTruthy()
    expect(screen.queryByText(/modified-a/)).toBeNull()

    const roSummary: ChatSummary = {
      chatId: 'sub-ro',
      engine: 'agy',
      cwd: '/repo',
      kind: 'task',
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      parentTask: {
        linkId: 'link-1',
        idempotencyKey: 'idem-1',
        parent: { nodeId: 'dev-p', chatId: 'chat-p', projectPath: '/parent' },
        ancestors: [],
        relation: 'subtask',
        depth: 1,
        goal: 'fix bug',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    }
    const mobileRo = render(
      <MobileChatPage
        connection={null}
        deviceId="dev-1"
        deviceHostname="box-1"
        projectPath="/repo"
        summary={roSummary}
        connectionOpen
        deviceOnline
        onBack={vi.fn()}
        onOpenTerminal={vi.fn()}
        onToast={vi.fn()}
      />,
    )
    expect(mobileRo.getByTestId('mobile-subtask-readonly-banner')).toBeTruthy()
    expect(mobileRo.queryByLabelText('输入消息')).toBeNull()

    const onlineDev: DeviceSummary = {
      deviceId: 'dev-1',
      hostname: 'box-1',
      status: 'online',
      os: 'linux',
      arch: 'x64',
      version: '0.45.0',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    }
    const sheet = render(
      <MobileNewChatSheet
        open={true}
        devices={[onlineDev]}
        projects={[]}
        onClose={vi.fn()}
        onCreateChat={vi.fn(async () => undefined)}
      />,
    )
    fireEvent.change(sheet.getByLabelText('选择设备'), { target: { value: 'dev-1' } })
    sheet.rerender(
      <MobileNewChatSheet
        open={true}
        devices={[{ ...onlineDev, status: 'offline' }]}
        projects={[]}
        onClose={vi.fn()}
        onCreateChat={vi.fn(async () => undefined)}
      />,
    )
    expect((sheet.getByRole('button', { name: '创建并进入对话' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('Android ClientOnboarding skips external Tailscale gate, renders 2-step QR flow, and accepts starhive-pair-v2', async () => {
    const startDesktopPairing = vi.fn().mockResolvedValue({
      mode: 'unpaired',
      localBrokerAvailable: false,
      pairing: {
        phase: 'pending',
        requestId: 'req-v2',
        sasCode: '619204',
        workspaceId: 'ws_android_v2',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    })
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({ version: '0.160.0', wsBaseUrl: null, mode: 'unpaired' }),
      scanQrCode: async () => ({ text: '  STARHIVE-PAIR-V2:eyJ2IjoyfQ \n' }),
      probeTailnet: async () => ({
        checked: true,
        reachable: false,
        mode: 'none',
        embeddedAvailable: true,
        hint: '已内置安全网络引擎，扫码即可一键直连或自动入网',
      }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
    }
    const api = {
      getDesktopStatus: vi.fn().mockResolvedValue({
        mode: 'unpaired',
        localBrokerAvailable: false,
        pairing: { phase: 'idle' },
      }),
      startDesktopPairing,
    } as unknown as ApiClient

    render(<ClientOnboarding api={api} onPaired={vi.fn()} />)
    // Never blocked by external Tailscale step on Android
    expect(screen.queryByTestId('onboarding-step-network')).toBeNull()
    expect(screen.queryByRole('button', { name: '打开 Tailscale' })).toBeNull()
    expect(screen.getByTestId('onboarding-stepper').textContent).toContain('1. 扫码配对')
    expect(screen.getByTestId('onboarding-stepper').textContent).toContain('2. 核对确认码')

    fireEvent.click(screen.getByTestId('onboarding-scan-qr-btn'))
    const sasEl = await screen.findByTestId('sas-code-display')
    expect(sasEl.textContent).toBe('619 204')
    expect(startDesktopPairing).toHaveBeenCalledWith({
      pairingToken: 'starhive-pair-v2:eyJ2IjoyfQ',
    })
  })

  it('MobileSettingsView displays LAN / embedded / external connection modes and hides external Tailscale button when embedded or LAN', async () => {
    const probeTailnet = vi
      .fn()
      .mockResolvedValueOnce({
        checked: true,
        reachable: true,
        mode: 'lan',
        embeddedAvailable: true,
        activeNodeLabel: 'Mac Studio',
        latencyMs: 3,
        hint: '当前通过局域网直连，低延迟免中继',
      })
      .mockResolvedValueOnce({
        checked: true,
        reachable: true,
        mode: 'embedded',
        embeddedAvailable: true,
        tailnetIp: '100.64.0.77',
        activeNodeLabel: 'Mac Studio',
        latencyMs: 24,
        hint: '已通过内嵌安全网络接入集群，无需安装外部 Tailscale',
      })
      .mockResolvedValueOnce({
        checked: true,
        reachable: true,
        mode: 'external',
        embeddedAvailable: false,
        tailnetIp: '100.64.0.88',
        activeNodeLabel: 'Linux Hub',
        latencyMs: 31,
        hint: '已通过外部 Tailscale 网络接入',
      })
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({ version: '0.160.0', wsBaseUrl: null, mode: 'paired' }),
      scanQrCode: async () => null,
      probeTailnet,
      openTailscaleApp: async () => true,
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
    }
    const api = {
      getWorkspaceStatus: vi.fn().mockRejectedValue(new Error('skip')),
    } as unknown as ApiClient

    render(
      <MobileSettingsView
        api={api}
        gatewayInfo={undefined}
        canWrite={true}
        now={Date.now()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    expect(await screen.findByTestId('mobile-connection-mode')).toHaveTextContent('局域网直连')
    expect(screen.getByTestId('mobile-tailnet-latency')).toHaveTextContent('3ms')
    expect(screen.queryByTestId('mobile-open-tailscale-btn')).toBeNull()

    fireEvent.click(screen.getByTestId('mobile-tailnet-probe-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('mobile-connection-mode')).toHaveTextContent('内嵌安全网络')
    })
    expect(screen.queryByTestId('mobile-open-tailscale-btn')).toBeNull()

    fireEvent.click(screen.getByTestId('mobile-tailnet-probe-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('mobile-connection-mode')).toHaveTextContent('外部 Tailnet')
    })
    expect(screen.getByTestId('mobile-open-tailscale-btn')).toBeTruthy()
  })
})
