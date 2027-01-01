import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
  type WorkspaceStatusResponse,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import { resetChatImagePreviews } from '../components/chat/chatImages'
import { ChatInteractionDock } from '../components/chat/ChatInteractionDock'
import { SettingsWorkspacePane } from '../components/settings/SettingsWorkspacePane'
import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import type { UiConnection } from '../conn/UiConnection'
import { isLongUserPrompt, MobileChatMessageItem } from './MobileChatMessageItem'
import { MobileChatPage } from './MobileChatPage'
import { MobileShell } from './MobileShell'
import {
  classifyHostAttentionBatchAction,
  countMobilePendingApprovals,
  sortMobileBots,
  type HostAttentionExplicitItem,
} from './mobileShellHelpers'
import { MobileTasksView } from './MobileTasksView'
import { buildMobileUrgentInbox } from './mobileUrgentInbox'
import { MobileUrgentInboxSheet } from './MobileUrgentInboxSheet'
import { quickApproveMobileChat } from './useMobileHostConfirmations'

afterEach(() => {
  cleanup()
  resetChatImagePreviews()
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
        pairingToken: 'starhive-pair-v2:eyJ2IjoyLCJ0IjoiZGVtbyJ9',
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
        role: 'member',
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

  it('MobileUrgentInboxSheet 支持卡片内联审批入域请求、方案待审与待审批对话，且跳转前自动关闭抽屉', async () => {
    const onApproveJoinRequest = vi.fn(async () => undefined)
    const onQuickApproveChat = vi.fn(async () => undefined)
    const onOpenChat = vi.fn()
    const onClose = vi.fn()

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
            engine: 'agy',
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
      <MobileUrgentInboxSheet
        open={true}
        devices={[DEV]}
        chatsByDevice={{ 'dev-1': [urgentChat] }}
        attentionItems={attentionItems}
        chatApprovalPreviews={{
          'dev-1\u0000c-urgent': {
            requestId: 'req-safe-1',
            kind: 'approval',
            tool: 'Bash',
            command: 'pnpm test',
            summary: '运行发布前检查',
          },
        }}
        canWrite
        now={Date.now()}
        onClose={onClose}
        onOpenChat={onOpenChat}
        onApproveJoinRequest={onApproveJoinRequest}
        onQuickApproveChat={onQuickApproveChat}
      />,
    )

    expect(screen.getByTestId('mobile-approval-summary-c-urgent')).toHaveTextContent('Bash: pnpm test')
    fireEvent.click(screen.getByTestId('mobile-inline-approve-join-req-m1'))
    await waitFor(() => expect(onApproveJoinRequest).toHaveBeenCalledWith('req-m1', 'Phone-X'))

    // 4A 防盲批：plan_approval 卡片严禁原地批准/升维按钮，点击先关抽屉再进 Plan Task 详情审阅
    const planCard = screen.getByTestId('mobile-attention-plan-plan-high-1')
    expect(planCard.querySelectorAll('button')).toHaveLength(0)
    fireEvent.click(planCard)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onOpenChat).toHaveBeenCalledWith('dev-1', expect.objectContaining({ chatId: 'plan-high-1' }))

    fireEvent.click(screen.getByTestId('mobile-inline-approve-chat-c-urgent'))
    await waitFor(() => expect(onQuickApproveChat).toHaveBeenCalledWith('dev-1', urgentChat, 'once'))
  })

  it('MobileUrgentInboxSheet host_attention 卡片可点击且严格遵守 tainted/高危 Fail-Closed 门禁', async () => {
    const baseConfirm = (
      id: string,
      overrides: Partial<HostAgentTaskConfirmation>,
    ): HostAgentTaskConfirmation => ({
      id,
      taskRef: { deviceId: 'dev-1', projectPath: '/repo', chatId: `c-${id}`, title: `任务 ${id}` },
      category: 'plan_approval',
      summary: `摘要 ${id}`,
      state: 'pending',
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
      reportSeq: 12,
      ...overrides,
    })

    const explicitOk = baseConfirm('ok', {
      recommendedAction: { label: '按推荐执行', prompt: '按推荐方案执行' },
    })
    const taintedItem = baseConfirm('tainted', {
      tainted: true,
      recommendedAction: { label: '污点直发', prompt: '不应发送' },
    })
    const highRiskPlan = baseConfirm('high', {
      severity: 'high',
      recommendedAction: { label: '高危直发', prompt: '不应发送' },
    })
    const nonRecommendable = baseConfirm('ci', {
      category: 'ci_or_error',
      recommendedAction: { label: 'CI直发', prompt: '不应发送' },
    })
    const plainPlanPrefill = baseConfirm('prefill', {})

    const batch = classifyHostAttentionBatchAction([
      explicitOk,
      taintedItem,
      highRiskPlan,
      nonRecommendable,
      plainPlanPrefill,
    ])
    expect(batch.explicit.map(x => x.item.id)).toEqual(['ok'])
    expect(batch.prefill.map(x => x.item.id)).toEqual(['prefill'])
    expect(batch.blockedCount).toBe(3)

    const onOpenBot = vi.fn()
    const onConfirmHostRecommended = vi.fn(
      async (_attention: unknown, _items: readonly HostAttentionExplicitItem[]) => undefined,
    )
    const attentionItems: UnifiedAttentionItem[] = [
      {
        kind: 'host_attention',
        id: 'bot:bot-safe',
        priority: 1,
        updatedAtMs: 2000,
        attention: {
          id: 'bot:bot-safe',
          sourceKind: 'bot',
          targetId: 'bot-safe',
          hostDeviceId: 'dev-1',
          label: '安全助手',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: 2000,
        },
      },
      {
        kind: 'host_attention',
        id: 'bot:bot-tainted',
        priority: 1,
        updatedAtMs: 1500,
        attention: {
          id: 'bot:bot-tainted',
          sourceKind: 'bot',
          targetId: 'bot-tainted',
          hostDeviceId: 'dev-1',
          label: '污点助手',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: 1500,
        },
      },
      {
        kind: 'host_attention',
        id: 'bot:bot-prefill',
        priority: 2,
        updatedAtMs: 1000,
        attention: {
          id: 'bot:bot-prefill',
          sourceKind: 'bot',
          targetId: 'bot-prefill',
          hostDeviceId: 'dev-1',
          label: '预填助手',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: 1000,
        },
      },
    ]

    render(
      <MobileUrgentInboxSheet
        open={true}
        devices={[DEV]}
        chatsByDevice={{}}
        attentionItems={attentionItems}
        confirmationsByAttentionId={{
          'bot:bot-safe': [explicitOk, taintedItem],
          'bot:bot-tainted': [taintedItem, highRiskPlan],
          'bot:bot-prefill': [plainPlanPrefill],
        }}
        canWrite
        now={Date.now()}
        onClose={vi.fn()}
        onOpenChat={vi.fn()}
        onOpenBot={onOpenBot}
        onConfirmHostRecommended={onConfirmHostRecommended}
      />,
    )

    // 1. 显式推荐项可原地直发，且仅发送通过 Fail-Closed 的条目（排除 taintedItem）
    fireEvent.click(screen.getByTestId('mobile-inline-confirm-recommended-bot:bot-safe'))
    await waitFor(() => expect(onConfirmHostRecommended).toHaveBeenCalledTimes(1))
    const sentItems = onConfirmHostRecommended.mock.calls[0]?.[1]
    expect(sentItems?.map(x => x.item.id)).toEqual(['ok'])

    // 2. 污点/高危卡片严禁渲染直发按钮，点击卡片可正常跳转 Bot 详情
    expect(screen.queryByTestId('mobile-inline-confirm-recommended-bot:bot-tainted')).toBeNull()
    expect(screen.getByTestId('mobile-attention-blocked-bot:bot-tainted')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('mobile-attention-host-bot:bot-tainted'))
    expect(onOpenBot).toHaveBeenCalledWith('bot-tainted', undefined)

    // 3. 普通无 recommendedAction 的 plan_approval 仅预填不直发
    expect(screen.queryByTestId('mobile-inline-confirm-recommended-bot:bot-prefill')).toBeNull()
    fireEvent.click(screen.getByTestId('mobile-inline-prefill-confirm-bot:bot-prefill'))
    expect(onOpenBot).toHaveBeenCalledWith('bot-prefill', expect.stringContaining('全部按推荐确认'))
  })

  it('MobileSettingsView 展示 Tailnet 诊断卡并调用 probeTailnet / openTailscaleApp，MobileShell 透传 Bot 数据', async () => {
    const probeTailnet = vi.fn(async () => ({
      checked: true,
      reachable: true,
      tailnetIp: '100.64.0.9',
      activeNodeLabel: 'home-mac',
      latencyMs: 18,
    }))
    const openTailscaleApp = vi.fn(async () => true)
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({ version: '0.150.0', wsBaseUrl: null, mode: 'paired' }),
      scanQrCode: async () => null,
      probeTailnet,
      openTailscaleApp,
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
    }

    const api = {
      getWorkspaceStatus: vi.fn().mockRejectedValue(new Error('skip')),
    } as unknown as ApiClient
    const bot: BotDefinition = {
      id: 'bot-ops',
      name: '运维巡检助手',
      kind: 'scenario',
      description: '',
      personaPrompt: '',
      attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
      hostDeviceId: 'dev-1',
      createdAt: 1000,
      updatedAt: 2000,
    }
    const botSummary = {
      hostId: 'bot:bot-ops',
      scope: { kind: 'device' as const },
      title: '运维巡检助手',
      turnState: 'idle' as const,
      modelSelection: {},
      activeTasksCount: 0,
      pendingDecisionsCount: 2,
      unconfirmedTasksCount: 0,
      enabledCronsCount: 1,
      compression: {
        estimatedTokens: 0,
        softBudgetTokens: 100_000,
        hardBudgetTokens: 160_000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      lastSeq: 5,
      previewText: '2 项巡检待确认',
      updatedAt: '2026-12-10T00:00:00Z',
    } satisfies HostAgentSummary

    render(
      <MobileShell
        api={api}
        connection={null}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[bot]}
        botSummaries={{ 'bot-ops': botSummary }}
        offlineBotIds={new Set()}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    // 左侧 Bot Rail 展示助手并直出完整 Bot 工作区
    expect(screen.getByTestId('mobile-rail-bot-bot-ops')).toBeTruthy()
    expect(screen.getByTestId('mobile-bot-workspace')).toHaveTextContent('运维巡检助手')

    // 点击左下角 ⚙️ 打开全屏设置页，验证 Tailnet 诊断卡
    fireEvent.click(screen.getByTestId('mobile-open-settings-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-tailnet-status')).toHaveTextContent('已连通 Tailnet'),
    )
    expect(screen.getByTestId('mobile-tailnet-card')).toHaveTextContent('100.64.0.9')
    expect(screen.getByTestId('mobile-tailnet-card')).toHaveTextContent('18ms')

    fireEvent.click(screen.getByTestId('mobile-tailnet-probe-btn'))
    await waitFor(() => expect(probeTailnet).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByTestId('mobile-open-tailscale-btn'))
    await waitFor(() => expect(openTailscaleApp).toHaveBeenCalledTimes(1))

    delete window.__STARHIVE_ANDROID__
  })

  it('移动端 Inbox / Tasks / quickApproveMobileChat 对高危与无摘要审批执行双重 Fail-Closed 门禁', async () => {
    const onOpenChat = vi.fn()
    const onQuickApproveChat = vi.fn(async () => undefined)
    const highRiskChat: ChatSummary = {
      chatId: 'c-high-cmd',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      title: '清理磁盘',
      turnState: 'idle',
      pendingApprovals: 1,
      lastSeq: 3,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
    }
    const noPreviewChat: ChatSummary = {
      ...highRiskChat,
      chatId: 'c-no-preview',
      title: '未知审批',
    }
    const previews = {
      'dev-1\u0000c-high-cmd': {
        requestId: 'req-rm',
        kind: 'approval' as const,
        tool: 'Bash',
        command: 'rm -rf /var/data',
        summary: '删除数据目录',
      },
    }

    render(
      <MobileUrgentInboxSheet
        open={true}
        devices={[DEV]}
        chatsByDevice={{ 'dev-1': [highRiskChat, noPreviewChat] }}
        chatApprovalPreviews={previews}
        canWrite
        now={Date.now()}
        onClose={vi.fn()}
        onOpenChat={onOpenChat}
        onQuickApproveChat={onQuickApproveChat}
      />,
    )

    // 高危审批：展示摘要与高风险徽标，禁用原地「允许本次」，改为「进入详情确认」并保留「拒绝」
    expect(screen.getByTestId('mobile-approval-summary-c-high-cmd')).toHaveTextContent('rm -rf /var/data')
    expect(screen.getByTestId('mobile-approval-high-risk-c-high-cmd')).toHaveTextContent('高风险')
    expect(screen.queryByTestId('mobile-inline-approve-chat-c-high-cmd')).toBeNull()
    expect(screen.getByTestId('mobile-inline-open-detail-c-high-cmd')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-inline-reject-chat-c-high-cmd')).toBeInTheDocument()
    // 无预览摘要：Fail-Closed 禁用原地「允许本次」
    expect(screen.queryByTestId('mobile-inline-approve-chat-c-no-preview')).toBeNull()
    expect(screen.getByTestId('mobile-inline-open-detail-c-no-preview')).toBeInTheDocument()

    // MobileTasksView 同样拦截高危命令
    cleanup()
    render(
      <MobileTasksView
        devices={[DEV]}
        projects={[]}
        chatsByDevice={{ 'dev-1': [highRiskChat] }}
        chatApprovalPreviews={previews}
        canWrite
        now={Date.now()}
        onOpenChat={onOpenChat}
        onCreateChat={vi.fn(async () => undefined)}
        onQuickApproveChat={onQuickApproveChat}
      />,
    )
    expect(screen.getByTestId('mobile-task-high-risk-c-high-cmd')).toHaveTextContent('高风险')
    expect(screen.getByTestId('mobile-task-approval-summary-c-high-cmd')).toHaveTextContent('rm -rf /var/data')
    expect(screen.queryByTestId('mobile-task-approve-chat-c-high-cmd')).toBeNull()
    expect(screen.getByTestId('mobile-task-open-detail-c-high-cmd')).toBeInTheDocument()

    // 执行层 quickApproveMobileChat 二次拦截高危 once
    const approveChat = vi.fn(async () => undefined)
    const onToast = vi.fn()
    const onOpenMobileChat = vi.fn()
    let listener: ((ev: unknown) => void) | null = null
    const conn = {
      subscribe: vi.fn((fn: (ev: unknown) => void) => {
        listener = fn
        return () => {
          listener = null
        }
      }),
      subscribeChat: vi.fn(async () => {
        listener?.({
          type: 'chat-event',
          deviceId: 'dev-1',
          chatId: 'c-high-cmd',
          seq: 1,
          event: {
            type: 'snapshot',
            pending: [
              {
                type: 'approval_req',
                requestId: 'req-rm',
                kind: 'command',
                tool: 'Bash',
                command: 'rm -rf /var/data',
                summary: '删除数据目录',
                choices: ['once', 'reject'],
              },
            ],
          },
        })
        return { subscriptionId: 'sub-1', replayTo: 1 }
      }),
      unsubscribeChat: vi.fn(async () => undefined),
      approveChat,
    } as unknown as UiConnection

    await quickApproveMobileChat({
      connection: conn,
      deviceId: 'dev-1',
      chat: highRiskChat,
      decision: 'once',
      bridge: { haptic: vi.fn() } as never,
      onOpenChat: onOpenMobileChat,
      onRefreshChats: vi.fn(),
      onToast,
    })
    expect(approveChat).not.toHaveBeenCalled()
    expect(onOpenMobileChat).toHaveBeenCalledTimes(1)
    expect(onToast).toHaveBeenCalledWith('高风险操作请在对话内确认')
  })

  it('countMobilePendingApprovals 与 countBadgeAttentionItems 口径一致，且 MobileShell host_attention 路由正确', () => {
    const planEntry: UnifiedAttentionItem = {
      kind: 'plan_approval',
      id: 'plan:high-1',
      priority: 2,
      updatedAtMs: 1000,
      severity: 'high',
      item: {
        hotkeyId: 'h1',
        projectKey: 'dev-1\u0000/repo',
        projectName: 'repo',
        projectPath: '/repo',
        duplicateProject: false,
        device: DEV,
        offline: false,
        chat: {
          chatId: 'plan-1',
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          turnState: 'idle',
          pendingApprovals: 0,
          lastSeq: 1,
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:00:00Z',
        },
        bucket: 'review',
        merged: false,
        unread: false,
        promotedSession: false,
      },
    }
    const fixingCiEntry: UnifiedAttentionItem = {
      kind: 'chat',
      id: 'chat:fix-ci',
      priority: 4,
      updatedAtMs: 900,
      item: {
        ...planEntry.item,
        chat: {
          ...planEntry.item.chat,
          chatId: 'fix-ci',
          remoteStatus: {
            ci: { state: 'failed' },
            delivery: { phase: 'fixing_ci' },
          } as ChatSummary['remoteStatus'],
        },
        bucket: 'attention',
        attentionKind: 'ci_failed',
      },
    }
    const hostAttentionEntry: UnifiedAttentionItem = {
      kind: 'host_attention',
      id: 'host:dev-1',
      priority: 1,
      updatedAtMs: 1200,
      attention: {
        id: 'host:dev-1',
        sourceKind: 'host',
        targetId: 'dev-1',
        label: 'box-1 Host',
        pendingDecisionsCount: 1,
        unconfirmedTasksCount: 0,
        updatedAtMs: 1200,
      },
    }

    // high plan_approval + host_attention(pendingDecisionsCount=1) = 2；fixing_ci 静默不计入
    expect(countMobilePendingApprovals({}, [planEntry, fixingCiEntry, hostAttentionEntry])).toBe(2)

    render(
      <MobileShell
        api={{ getWorkspaceStatus: vi.fn().mockRejectedValue(new Error('skip')) } as unknown as ApiClient}
        connection={null}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        unifiedAttention={[hostAttentionEntry]}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )
    // 点击顶栏 🔔 打开全局急件抽屉，无匹配项目时点击 host_attention 降级切换至「节点」Tab 并关闭抽屉
    fireEvent.click(screen.getByTestId('mobile-open-urgent-inbox-btn'))
    expect(screen.getByTestId('mobile-urgent-inbox-sheet')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('mobile-attention-host-host:dev-1'))
    expect(screen.getByTestId('mobile-devices-view')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-urgent-inbox-sheet')).toBeNull()
  })

  it('sortMobileBots 保持固定默认顺序（禁止按待处理/活跃度/离线动态重排）；buildMobileUrgentInbox 补齐 ci_failed/mission/stalled 与 4A 降噪', () => {
    const mkBot = (
      id: string,
      kind: 'starhive' | 'scenario',
      name: string,
      createdAt: number,
      updatedAt: number,
    ): BotDefinition => ({
      id,
      kind,
      name,
      description: '',
      personaPrompt: '',
      attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
      hostDeviceId: 'dev-1',
      createdAt,
      updatedAt,
    })
    const starBot = mkBot('bot:starhive', 'starhive', 'Starhive', 3000, 1000)
    const idleRecent = mkBot('bot-recent', 'scenario', 'Recent', 1000, 5000)
    const offlineWithCrossNodeApproval = mkBot('bot-offline-urgent', 'scenario', 'OfflineUrgent', 2000, 2000)
    const onlinePending = mkBot('bot-pending', 'scenario', 'Pending', 3000, 3000)

    const crossNodeChat: ChatSummary = {
      chatId: 'c-cross',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 1,
      lastSeq: 2,
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'bot-offline-urgent',
        botId: 'bot-offline-urgent',
        boundAt: '2026-12-10T00:00:00Z',
      },
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
    }
    const baseSummary = (pendingDecisionsCount: number, updatedAt: string): HostAgentSummary => ({
      hostId: 'h',
      scope: { kind: 'device' },
      title: 't',
      turnState: 'idle',
      modelSelection: {},
      activeTasksCount: 0,
      pendingDecisionsCount,
      unconfirmedTasksCount: 0,
      enabledCronsCount: 0,
      compression: {
        estimatedTokens: 0,
        softBudgetTokens: 100_000,
        hardBudgetTokens: 160_000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      lastSeq: 1,
      updatedAt,
    })

    // 1. 即使存在待处理、运行态、离线与更新活跃时间，仍严格保持 bot:starhive 首位 + createdAt 升序固定顺序
    //    且跨节点任务待审批仍准确计入 urgentCount 供角标展示
    const ordered = sortMobileBots({
      bots: [onlinePending, offlineWithCrossNodeApproval, idleRecent, starBot],
      botSummaries: {
        'bot-pending': { ...baseSummary(2, '2026-12-10T09:00:00Z'), turnState: 'running', lastSeq: 99 },
        'bot-offline-urgent': baseSummary(5, '2026-12-10T02:00:00Z'),
      },
      offlineBotIds: new Set(['bot-offline-urgent']),
      chatsByDevice: { 'dev-2': [crossNodeChat] },
    })
    expect(ordered.map(e => e.bot.id)).toEqual([
      'bot:starhive',
      'bot-recent',
      'bot-offline-urgent',
      'bot-pending',
    ])
    expect(ordered.find(e => e.bot.id === 'bot-offline-urgent')?.urgentCount).toBe(1)
    expect(ordered.find(e => e.bot.id === 'bot-pending')?.urgentCount).toBe(2)

    // 2. 清空待处理、变更离线态与活跃时间后，顺序完全一致（严禁跳动）
    const calmOrdered = sortMobileBots({
      bots: [idleRecent, starBot, onlinePending, offlineWithCrossNodeApproval],
      botSummaries: {
        'bot-recent': baseSummary(0, '2026-12-10T12:00:00Z'),
      },
      offlineBotIds: new Set(['bot-recent']),
    })
    expect(calmOrdered.map(e => e.bot.id)).toEqual([
      'bot:starhive',
      'bot-recent',
      'bot-offline-urgent',
      'bot-pending',
    ])

    // 3. buildMobileUrgentInbox：ci_failed 计红点，fixing_ci & stalled_task 归柔和提醒，orphan_approval 补漏计红点
    const stalledChat: ChatSummary = {
      chatId: 'c-stalled',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      turnState: 'running',
      stallLevel: 'warn',
      stalledSince: '2026-12-10T00:00:00Z',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:05:00Z',
    }
    const ciFailChat: ChatSummary = {
      chatId: 'c-ci',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:06:00Z',
    }
    const fixingCiChat: ChatSummary = {
      ...ciFailChat,
      chatId: 'c-fixing',
      remoteStatus: { ci: { state: 'failed' }, delivery: { phase: 'fixing_ci' } } as ChatSummary['remoteStatus'],
    }
    const mkTaskItem = (chat: ChatSummary, attentionKind: 'ci_failed' | 'mission_attention') => ({
      hotkeyId: chat.chatId,
      projectKey: 'dev-1:/repo',
      projectName: 'repo',
      projectPath: '/repo',
      duplicateProject: false,
      device: DEV,
      offline: false,
      chat,
      bucket: 'attention' as const,
      attentionKind,
      merged: false,
      unread: false,
      promotedSession: false,
    })
    const urgent = buildMobileUrgentInbox({
      devices: [DEV],
      chatsByDevice: { 'dev-1': [stalledChat, crossNodeChat] },
      unifiedAttention: [
        { kind: 'chat', id: 'chat:ci', priority: 4, updatedAtMs: 2000, item: mkTaskItem(ciFailChat, 'ci_failed') },
        { kind: 'chat', id: 'chat:fix', priority: 4, updatedAtMs: 1500, item: mkTaskItem(fixingCiChat, 'ci_failed') },
      ],
    })
    // badgeCount = ci_failed(1) + orphan_approval(crossNodeChat, 1) = 2；fixing_ci + stalled_task 归入 softCount(2)
    expect(urgent.badgeCount).toBe(2)
    expect(urgent.softCount).toBe(2)
    expect(urgent.blockingItems).toHaveLength(2)
    expect(urgent.softItems).toHaveLength(2)
    expect(urgent.blockingApprovalsCount).toBe(1)
    expect(urgent.blockingAlertsCount).toBe(1)
    expect(urgent.items.map(i => i.kind)).toEqual(['orphan_approval', 'chat', 'chat', 'stalled_task'])
  })

  it('MobileUrgentInboxSheet 严格按 4A 口径区分阻塞急件与柔和提醒，消除标题与 Tab 计数不一致', () => {
    const mkChat = (id: string, overrides?: Partial<ChatSummary>): ChatSummary => ({
      chatId: id,
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      title: `任务 ${id}`,
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:05:00Z',
      ...overrides,
    })
    const mkAttention = (
      chat: ChatSummary,
      attentionKind: 'mission_attention' | 'waiting',
      priority: number,
    ): UnifiedAttentionItem => ({
      kind: 'chat',
      id: `chat:${chat.chatId}`,
      priority,
      updatedAtMs: 2000,
      item: {
        hotkeyId: chat.chatId,
        projectKey: 'dev-1:/repo',
        projectName: 'starhive',
        projectPath: '/repo',
        duplicateProject: false,
        device: DEV,
        offline: false,
        chat,
        bucket: 'attention',
        attentionKind,
        merged: false,
        unread: false,
        promotedSession: false,
      },
    })

    const stalledChat = mkChat('c-stalled-54m', {
      turnState: 'running',
      stallLevel: 'warn',
      stalledSince: '2026-12-10T00:00:00Z',
    })
    const missions = ['m-1', 'm-2', 'm-3'].map(id =>
      mkAttention(mkChat(id), 'mission_attention', 3),
    )

    // 场景 1（现场复现）：3 条 paused Mission + 1 条已静默任务 → 标题为「全局急件 (3)」，不冗余显示筛选栏，静默任务独立归入柔和提醒分区
    const { rerender } = render(
      <MobileUrgentInboxSheet
        open={true}
        devices={[DEV]}
        chatsByDevice={{ 'dev-1': [stalledChat] }}
        attentionItems={missions}
        now={Date.parse('2026-12-10T00:54:00Z')}
        onClose={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    )
    const sheet = screen.getByTestId('mobile-urgent-inbox-sheet')
    expect(sheet).toHaveAttribute('aria-label', '全局急件 (3)')
    expect(screen.queryByTestId('mobile-urgent-filter-all')).toBeNull()
    expect(screen.getByTestId('mobile-urgent-inbox-list').querySelectorAll('.m-card')).toHaveLength(3)
    const softSection = screen.getByTestId('mobile-urgent-soft-section')
    expect(softSection).toHaveTextContent('柔和提醒 / 稍后处理 (1)')
    expect(screen.getByTestId('mobile-urgent-stalled-c-stalled-54m')).toBeInTheDocument()

    // 柔和提醒分区支持折叠/展开
    fireEvent.click(screen.getByTestId('mobile-urgent-soft-toggle'))
    expect(screen.queryByTestId('mobile-urgent-soft-list')).toBeNull()
    fireEvent.click(screen.getByTestId('mobile-urgent-soft-toggle'))
    expect(screen.getByTestId('mobile-urgent-soft-list')).toBeInTheDocument()

    // 场景 2（筛选栏开启）：4 条阻塞急件（2 待审批 + 2 Mission）+ 1 条静默任务 → 标题与 Tab 严格均为 4 = 2 + 2
    const approvals = ['a-1', 'a-2'].map(id =>
      mkAttention(mkChat(id, { pendingApprovals: 1 }), 'waiting', 0),
    )
    rerender(
      <MobileUrgentInboxSheet
        open={true}
        devices={[DEV]}
        chatsByDevice={{ 'dev-1': [stalledChat] }}
        attentionItems={[...approvals, ...missions.slice(0, 2)]}
        now={Date.parse('2026-12-10T00:54:00Z')}
        onClose={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    )
    expect(screen.getByTestId('mobile-urgent-inbox-sheet')).toHaveAttribute('aria-label', '全局急件 (4)')
    expect(screen.getByTestId('mobile-urgent-filter-all')).toHaveTextContent('全部急件 (4)')
    expect(screen.getByTestId('mobile-urgent-filter-approvals')).toHaveTextContent('待审批与确认 (2)')
    expect(screen.getByTestId('mobile-urgent-filter-alerts')).toHaveTextContent('异常与方案 (2)')
    expect(screen.getByTestId('mobile-urgent-soft-toggle')).toHaveTextContent('柔和提醒 / 稍后处理 (1)')

    fireEvent.click(screen.getByTestId('mobile-urgent-filter-approvals'))
    expect(screen.getByTestId('mobile-urgent-inbox-list').querySelectorAll('.m-card')).toHaveLength(2)

    // 场景 3（纯柔和态）：0 阻塞 + 1 柔和 → 标题为「全局急件」（不回退显示 (1)），不显示空态遮挡，直接展示柔和分区
    rerender(
      <MobileUrgentInboxSheet
        open={true}
        devices={[DEV]}
        chatsByDevice={{ 'dev-1': [stalledChat] }}
        attentionItems={[]}
        now={Date.parse('2026-12-10T00:54:00Z')}
        onClose={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    )
    expect(screen.getByTestId('mobile-urgent-inbox-sheet')).toHaveAttribute('aria-label', '全局急件')
    expect(screen.queryByTestId('mobile-urgent-inbox-empty')).toBeNull()
    expect(screen.queryByTestId('mobile-urgent-inbox-list')).toBeNull()
    expect(screen.getByTestId('mobile-urgent-soft-section')).toHaveTextContent('柔和提醒 / 稍后处理 (1)')
    expect(screen.getByTestId('mobile-urgent-stalled-c-stalled-54m')).toBeInTheDocument()
  })

  it('AC-3: MobileChatPage 渲染用户带图/纯图缩略图、点击弹出并关闭全屏 Lightbox，且 MarkdownView 传入 loadImage', async () => {
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:mobile-task-img'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => undefined),
    })
    try {
      let listener: ((ev: unknown) => void) | null = null
      const readFileBytes = vi.fn(async () => new Uint8Array([137, 80, 78, 71]))
      const conn = {
        subscribe: vi.fn((fn: (ev: unknown) => void) => {
          listener = fn
          return () => {
            listener = null
          }
        }),
        subscribeChat: vi.fn(async () => ({ subscriptionId: 'sub-img', replayTo: 3 })),
        unsubscribeChat: vi.fn(async () => undefined),
        sendChat: vi.fn(async () => undefined),
        interruptChat: vi.fn(async () => undefined),
        approveChat: vi.fn(async () => undefined),
        chatAnswer: vi.fn(async () => undefined),
        readFileBytes,
      } as unknown as UiConnection

      const summary: ChatSummary = {
        chatId: 'c-img',
        engine: 'agy',
        cwd: '/repo',
        mode: 'default',
        turnState: 'idle',
        pendingApprovals: 0,
        lastSeq: 3,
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
          chatId: 'c-img',
          seq: 1,
          event: {
            type: 'message',
            message: {
              id: 'u-img-1',
              role: 'user',
              text: '请看这张报错截图',
              attachments: [{ kind: 'image', path: '/repo/error.png', mimeType: 'image/png' }],
            },
          },
        })
        listener?.({
          type: 'chat-event',
          deviceId: 'dev-1',
          chatId: 'c-img',
          seq: 2,
          event: {
            type: 'message',
            message: {
              id: 'u-img-2',
              role: 'user',
              text: '',
              attachments: [{ kind: 'image', path: '/repo/pure.png', mimeType: 'image/png' }],
            },
          },
        })
        listener?.({
          type: 'chat-event',
          deviceId: 'dev-1',
          chatId: 'c-img',
          seq: 3,
          event: {
            type: 'message',
            message: {
              id: 'a-img-3',
              role: 'assistant',
              text: '修复后效果图：\n\n![修复图](/repo/result.png)',
            },
          },
        })
      })

      const errThumb = await screen.findByAltText('error.png')
      const pureThumb = await screen.findByAltText('pure.png')
      expect(errThumb).toHaveAttribute('src', 'blob:mobile-task-img')
      expect(pureThumb).toHaveAttribute('src', 'blob:mobile-task-img')
      expect(pureThumb.closest('[data-testid="mobile-user-msg"]')?.querySelector('.m-chat-user-bubble')).toBeNull()

      // MarkdownView 传入 loadImage 并加载助手回复中的图片
      await waitFor(() =>
        expect(readFileBytes).toHaveBeenCalledWith('dev-1', '/repo/result.png', expect.any(Number)),
      )

      // 点击用户图片缩略图打开全屏 Lightbox，支持按钮关闭与 Esc 关闭
      fireEvent.click(errThumb.closest('button')!)
      expect(await screen.findByTestId('mobile-chat-lightbox')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('mobile-chat-lightbox-close'))
      expect(screen.queryByTestId('mobile-chat-lightbox')).toBeNull()

      fireEvent.click(pureThumb.closest('button')!)
      expect(await screen.findByTestId('mobile-chat-lightbox')).toBeInTheDocument()
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.queryByTestId('mobile-chat-lightbox')).toBeNull()
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: origCreate })
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: origRevoke })
    }
  })

  it.each([
    ['短消息不触发折叠', '帮我看一下构建报错', false],
    ['恰好 260 字不折叠', '字'.repeat(260), false],
    ['超过 260 字触发折叠', '字'.repeat(261), true],
    ['恰好 6 行不折叠', ['1', '2', '3', '4', '5', '6'].join('\n'), false],
    ['超过 6 行触发折叠', ['1', '2', '3', '4', '5', '6', '7'].join('\n'), true],
  ])('isLongUserPrompt 阈值判断：%s', (_label, text, expected) => {
    expect(isLongUserPrompt(text)).toBe(expected)
  })

  it('MobileChatMessageItem 短消息不折叠、长 Prompt 默认折叠并可切换展开/收起、纯图片不渲染空气泡', () => {
    const longPrompt = Array.from({ length: 10 }, (_, idx) => `第 ${idx + 1} 条任务要求：核对移动端气泡排版与主题对比度`).join('\n')

    const { rerender } = render(
      <MobileChatMessageItem
        item={{ kind: 'user', id: 'u-short', text: '短消息测试' }}
      />,
    )
    expect(screen.getByTestId('mobile-user-bubble')).not.toHaveClass('is-collapsed')
    expect(screen.queryByTestId('mobile-user-bubble-toggle')).toBeNull()

    rerender(
      <MobileChatMessageItem
        item={{ kind: 'user', id: 'u-long', text: longPrompt }}
      />,
    )
    const bubble = screen.getByTestId('mobile-user-bubble')
    const textEl = screen.getByTestId('mobile-user-bubble-text')
    const toggleBtn = screen.getByTestId('mobile-user-bubble-toggle')
    expect(bubble).toHaveClass('is-collapsed')
    expect(textEl).toHaveClass('is-collapsed')
    expect(toggleBtn).toHaveTextContent('展开全部')
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(toggleBtn)
    expect(bubble).not.toHaveClass('is-collapsed')
    expect(textEl).not.toHaveClass('is-collapsed')
    expect(toggleBtn).toHaveTextContent('收起')
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(toggleBtn)
    expect(bubble).toHaveClass('is-collapsed')
    expect(toggleBtn).toHaveTextContent('展开全部')

    rerender(
      <MobileChatMessageItem
        item={{
          kind: 'user',
          id: 'u-pure-img',
          text: '   ',
          attachments: [{ kind: 'image', path: '/repo/snap.png', mimeType: 'image/png' }],
        }}
      />,
    )
    expect(screen.queryByTestId('mobile-user-bubble')).toBeNull()
    expect(screen.getByTestId('mobile-user-msg').querySelector('.cimages')).not.toBeNull()
  })

  it('MobileUrgentInboxSheet：Member 隐藏批准入域、复合 boundMission 精准路由、question 显示等待回答', async () => {
    const onOpenChat = vi.fn()
    const onRejectJoinRequest = vi.fn(async () => undefined)
    const onQuickApproveChat = vi.fn(async () => undefined)
    const planChat: ChatSummary = {
      chatId: 'plan-1',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      title: '发布计划',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
    }
    const missionChat: ChatSummary = {
      chatId: 'miss-1',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      title: '发布 Mission',
      taskKind: 'orchestrator',
      turnState: 'idle',
      pendingApprovals: 1,
      lastSeq: 2,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:01:00Z',
    }
    const qChat: ChatSummary = {
      ...planChat,
      chatId: 'c-question',
      title: '等待回答任务',
      pendingApprovals: 1,
    }
    const attentionItems: UnifiedAttentionItem[] = [
      {
        kind: 'chat',
        id: 'chat:dev-1:/repo\u0000plan-1',
        priority: 0,
        updatedAtMs: 2000,
        item: {
          hotkeyId: 'chat:dev-1:/repo\u0000plan-1',
          projectKey: 'dev-1:/repo',
          projectName: 'repo',
          projectPath: '/repo',
          duplicateProject: false,
          device: DEV,
          offline: false,
          chat: planChat,
          boundMission: missionChat,
          bucket: 'attention',
          attentionKind: 'waiting',
          merged: false,
          unread: false,
          promotedSession: false,
        },
      },
      {
        kind: 'chat',
        id: 'chat:dev-1:/repo\u0000c-question',
        priority: 0,
        updatedAtMs: 1900,
        item: {
          hotkeyId: 'chat:dev-1:/repo\u0000c-question',
          projectKey: 'dev-1:/repo',
          projectName: 'repo',
          projectPath: '/repo',
          duplicateProject: false,
          device: DEV,
          offline: false,
          chat: qChat,
          bucket: 'attention',
          attentionKind: 'waiting',
          merged: false,
          unread: false,
          promotedSession: false,
        },
      },
      {
        kind: 'join_request',
        id: 'join:req-member-1',
        priority: 1,
        updatedAtMs: 1800,
        request: {
          requestId: 'req-member-1',
          deviceId: 'd-new',
          hostname: 'tablet-1',
          os: 'android',
          arch: 'arm64',
          sasCode: '998877',
          createdAt: 1800,
        },
      },
    ]

    render(
      <MobileUrgentInboxSheet
        open={true}
        devices={[DEV]}
        chatsByDevice={{ 'dev-1': [planChat, missionChat, qChat] }}
        attentionItems={attentionItems}
        chatApprovalPreviews={{
          'dev-1\u0000miss-1': {
            requestId: 'req-miss',
            kind: 'approval',
            tool: 'Bash',
            command: 'pnpm deploy',
            summary: '执行发布',
          },
          'dev-1\u0000c-question': {
            requestId: 'req-q',
            kind: 'question',
            summary: '确认灰度比例？',
          },
        }}
        canWrite
        canApproveJoin={false}
        now={Date.now()}
        onClose={vi.fn()}
        onOpenChat={onOpenChat}
        onRejectJoinRequest={onRejectJoinRequest}
        onQuickApproveChat={onQuickApproveChat}
      />,
    )

    // 1. Member 隐藏批准入域并展示提示，保留拒绝
    expect(screen.queryByTestId('mobile-inline-approve-join-req-member-1')).toBeNull()
    expect(screen.getByTestId('mobile-join-root-only-hint-req-member-1')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('mobile-inline-reject-join-req-member-1'))
    await waitFor(() => expect(onRejectJoinRequest).toHaveBeenCalledWith('req-member-1', 'tablet-1'))

    // 2. 复合 Plan↔Mission 查到 boundMission 预览并直接审批/打开 boundMission
    expect(screen.getByTestId('mobile-approval-summary-miss-1')).toHaveTextContent('Bash: pnpm deploy')
    fireEvent.click(screen.getByTestId('mobile-urgent-chat-miss-1'))
    expect(onOpenChat).toHaveBeenCalledWith('dev-1', missionChat)

    // 3. question 类型显示「等待回答」与「点击查看详情并回答」
    const qCard = screen.getByTestId('mobile-urgent-chat-c-question')
    expect(qCard.textContent).toContain('等待回答 (1) · 点击查看详情并回答')
  })
})
