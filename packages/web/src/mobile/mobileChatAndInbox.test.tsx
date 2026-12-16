import type { ChatSummary, DeviceSummary, WorkspaceStatusResponse } from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import { ChatInteractionDock } from '../components/chat/ChatInteractionDock'
import { SettingsWorkspacePane } from '../components/settings/SettingsWorkspacePane'
import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import type { UiConnection } from '../conn/UiConnection'
import { MobileChatPage } from './MobileChatPage'
import { MobileInboxView } from './MobileInboxView'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const DEV: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'box-1',
  status: 'online',
  os: 'linux',
  arch: 'x64',
  version: '0.90.1',
  lastSeenAt: '2026-12-10T00:00:00Z',
}

describe('Batch 6: QR SAS 自动切换、阻塞态折叠与移动端 Markdown / 防滚底 / 内联快审', () => {
  it('SettingsWorkspacePane 二维码弹窗 2s 轮询检测到 pendingRequest 原地切换为 SAS 核对审批卡', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let pollCount = 0
    const baseStatus: WorkspaceStatusResponse = {
      workspaceId: 'ws-1',
      deviceId: 'dev-1',
      role: 'root',
      canWrite: true,
      isRoot: true,
      configEpoch: 1,
      memberCount: 0,
      pendingJoinCount: 0,
      members: [],
      pendingRequests: [],
      revokedCount: 0,
    }
    const api = {
      getWorkspaceStatus: vi.fn(async () => {
        pollCount += 1
        if (pollCount <= 1) return baseStatus
        return {
          ...baseStatus,
          pendingJoinCount: 1,
          pendingRequests: [
            {
              requestId: 'req-1',
              deviceId: 'dev-m',
              hostname: 'My-Phone',
              os: 'android',
              arch: 'arm64',
              deviceKind: 'client' as const,
              signPubKey: 'pub-sign',
              boxPubKey: 'pub-box',
              sasCode: '789012',
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            },
          ],
        }
      }),
      createWorkspaceInvite: vi.fn(async () => ({
        workspaceId: 'ws-1',
        inviteCode: 'INV-999',
        inviteHash: 'c'.repeat(64),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        pairingToken: 'starhive-pair-v1:eyJ2IjoxLCJ0IjoiZGVtbyJ9',
      })),
      approveWorkspaceJoin: vi.fn(async () => ({ ok: true })),
      rejectWorkspaceJoin: vi.fn(async () => ({ ok: true })),
    } as unknown as ApiClient

    render(<SettingsWorkspacePane api={api} canWrite now={Date.now()} />)
    fireEvent.click(await screen.findByRole('button', { name: '生成入域邀请码' }))
    fireEvent.click(await screen.findByRole('button', { name: '展示扫码二维码' }))
    expect(await screen.findByTestId('pairing-qr-svg')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(await screen.findByTestId('pairing-qr-sas-card')).toBeInTheDocument()
    expect(screen.getByTestId('pairing-modal-sas-code')).toHaveTextContent('789 012')

    fireEvent.click(screen.getByTestId('pairing-modal-approve-btn'))
    await waitFor(() =>
      expect(api.approveWorkspaceJoin).toHaveBeenCalledWith('req-1', {
        role: 'untrusted',
        label: 'My-Phone',
      }),
    )
  })

  it('ChatInteractionDock 在存在阻塞审批时自动折叠非关键栏并支持手动展开', () => {
    render(
      <ChatInteractionDock
        visible
        engine="agy"
        v3
        offline={false}
        synced
        reconnected={false}
        features={new Set(['todo'])}
        bgTasks={[]}
        expectedRunningSubagents={2}
        todo={{
          items: [
            { id: '1', text: '任务一', status: 'completed' },
            { id: '2', text: '任务二', status: 'in_progress' },
          ],
        }}
        pendingApprovals={[
          {
            request: {
              type: 'approval_req',
              requestId: 'apr-1',
              kind: 'command',
              tool: 'bash',
              summary: '运行测试',
              command: 'pnpm test',
              choices: ['once', 'session', 'reject'],
            },
            status: 'pending',
          },
        ]}
        submittingApproval={null}
        onFocusTool={vi.fn()}
        onDecide={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    )

    expect(screen.getByTestId('dock-collapsed-noncritical')).toHaveTextContent('后台任务 (2)')
    expect(screen.getByTestId('dock-collapsed-noncritical')).toHaveTextContent('待办 (1/2)')
    fireEvent.click(screen.getByTestId('dock-expand-noncritical-btn'))
    expect(screen.getByTestId('dock-collapse-noncritical-btn')).toBeInTheDocument()
  })

  it('MobileChatPage 使用 MarkdownView 渲染助手消息且上滑阅读时不强行滚底', async () => {
    let listener: ((ev: unknown) => void) | null = null
    const conn = {
      subscribe: vi.fn((fn: (ev: unknown) => void) => {
        listener = fn
        return () => {
          listener = null
        }
      }),
      subscribeChat: vi.fn(async () => ({ subscriptionId: 'sub-1', replayTo: 1 })),
      unsubscribeChat: vi.fn(async () => undefined),
      sendChat: vi.fn(async () => undefined),
      interruptChat: vi.fn(async () => undefined),
      approveChat: vi.fn(async () => undefined),
      chatAnswer: vi.fn(async () => undefined),
    } as unknown as UiConnection

    const summary: ChatSummary = {
      chatId: 'c-md',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
    }

    render(
      <MobileChatPage
        connection={conn}
        deviceId="dev-1"
        deviceHostname="box-1"
        projectPath="/repo"
        summary={summary}
        connectionOpen
        deviceOnline
        onBack={vi.fn()}
        onOpenTerminal={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    act(() => {
      listener?.({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'c-md',
        seq: 1,
        event: {
          type: 'message',
          message: {
            id: 'm1',
            role: 'assistant',
            text: '**加粗结论** 与 `inline_code`',
          },
        },
      })
    })

    const msg = await screen.findByTestId('mobile-assistant-msg')
    expect(msg.querySelector('strong')?.textContent).toBe('加粗结论')
    expect(msg.querySelector('code')?.textContent).toBe('inline_code')

    // 模拟用户向上滚动离开底部 -> 显示「回到底部」且新消息到来不强行拉回底部
    const scroller = screen.getByTestId('mobile-chat-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
    scroller.scrollTop = 200
    fireEvent.scroll(scroller)

    expect(screen.getByTestId('mobile-scroll-bottom-btn')).toBeInTheDocument()
    act(() => {
      listener?.({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'c-md',
        seq: 2,
        event: {
          type: 'message',
          message: {
            id: 'm2',
            role: 'assistant',
            text: '第二条消息',
          },
        },
      })
    })
    expect(scroller.scrollTop).toBe(200)
  })

  it('MobileInboxView 支持卡片内联审批入域请求、提案与待审批对话', async () => {
    const onApproveJoinRequest = vi.fn(async () => undefined)
    const onApproveProposal = vi.fn(async () => undefined)
    const onQuickApproveChat = vi.fn(async () => undefined)
    const onOpenChat = vi.fn()

    const urgentChat: ChatSummary = {
      chatId: 'c-urgent',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      title: '发布前检查',
      turnState: 'idle',
      pendingApprovals: 1,
      lastSeq: 3,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
    }
    const attentionItems: UnifiedAttentionItem[] = [
      {
        kind: 'join_request',
        id: 'join:req-m1',
        priority: 1,
        updatedAtMs: 1000,
        request: {
          requestId: 'req-m1',
          deviceId: 'd-phone',
          hostname: 'Phone-X',
          os: 'android',
          arch: 'arm64',
          sasCode: '112233',
          createdAt: 1000,
        },
      },
      {
        kind: 'plan_approval',
        id: 'plan_approval:dev-1:/repo\u0000plan-high-1',
        priority: 2,
        updatedAtMs: 1000,
        severity: 'high',
        item: {
          hotkeyId: 'chat:dev-1:/repo\u0000plan-high-1',
          projectKey: 'dev-1:/repo',
          projectName: 'repo',
          projectPath: '/repo',
          duplicateProject: false,
          device: DEV,
          offline: false,
          chat: {
            chatId: 'plan-high-1',
            engine: 'claude',
            cwd: '/repo',
            mode: 'default',
            kind: 'task',
            taskIntent: 'plan',
            title: '清理过期缓存方案',
            turnState: 'idle',
            pendingApprovals: 0,
            createdAt: '2026-12-10T00:00:00Z',
            updatedAt: '2026-12-10T00:00:00Z',
            lastSeq: 1,
            findingMeta: {
              fingerprint: 'ops:disk:cache',
              category: 'maintenance',
              severity: 'high',
              occurrenceCount: 2,
            },
          },
          bucket: 'review',
          merged: false,
          unread: false,
          promotedSession: false,
        },
      },
    ]

    render(
      <MobileInboxView
        devices={[DEV]}
        projects={[]}
        chatsByDevice={{ 'dev-1': [urgentChat] }}
        attentionItems={attentionItems}
        canWrite
        now={Date.now()}
        connectionPhase="open"
        onOpenChat={onOpenChat}
        onCreateChat={vi.fn(async () => undefined)}
        onApproveJoinRequest={onApproveJoinRequest}
        onQuickApproveChat={onQuickApproveChat}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-inline-approve-join-req-m1'))
    await waitFor(() => expect(onApproveJoinRequest).toHaveBeenCalledWith('req-m1', 'Phone-X'))

    // 4A 防盲批：plan_approval 卡片严禁原地批准/升维按钮，点击直接进入 Plan Task 详情审阅
    const planCard = screen.getByTestId('mobile-attention-plan-plan-high-1')
    expect(planCard.querySelectorAll('button')).toHaveLength(0)
    fireEvent.click(planCard)
    expect(onOpenChat).toHaveBeenCalledWith('dev-1', expect.objectContaining({ chatId: 'plan-high-1' }))

    fireEvent.click(screen.getByTestId('mobile-inline-approve-chat-c-urgent'))
    await waitFor(() => expect(onQuickApproveChat).toHaveBeenCalledWith('dev-1', urgentChat, 'once'))
  })
})
