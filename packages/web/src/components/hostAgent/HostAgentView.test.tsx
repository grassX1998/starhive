import type {
  DeviceSummary,
  HostAgentScope,
  HostAgentStreamEvent,
  HostAgentTranscriptEntry,
  HostProposal,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { HostAgentView } from './HostAgentView'

const ONLINE_DEVICE: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'macbook-pro',
  os: 'darwin',
  arch: 'arm64',
  version: '0.2.0',
  status: 'online',
  lastSeenAt: '2026-04-20T00:00:00.000Z',
}

const PROJECT_SCOPE: HostAgentScope = {
  kind: 'project',
  projectPath: '/workspace/starhive',
}

const DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

function createMockConnection(overrides?: {
  proposals?: HostProposal[]
  entries?: HostAgentTranscriptEntry[]
  subscribeImpl?: (deviceId: string, scope: HostAgentScope) => Promise<unknown>
}) {
  const listeners = new Set<(ev: ConnectionEvent) => void>()
  const proposals: HostProposal[] = overrides?.proposals ?? []
  const entries: HostAgentTranscriptEntry[] = overrides?.entries ?? []

  const hostAgent = {
    subscribe: vi.fn(async (deviceId: string, scope: HostAgentScope) => {
      if (overrides?.subscribeImpl) return overrides.subscribeImpl(deviceId, scope)
      const isProject = scope.kind === 'project'
      return {
        hostId: isProject ? 'project:abc' : 'device:self',
        summary: {
          hostId: isProject ? 'project:abc' : 'device:self',
          scope,
          title: isProject ? 'starhive · Host Agent' : 'macbook-pro · Host Agent',
          turnState: 'idle' as const,
          modelSelection: {},
          resolvedProviderId: 'magpie',
          resolvedModel: 'claude-sonnet-4-5',
          activeTasksCount: 1,
          pendingDecisionsCount: 0,
          pendingProposalsCount: proposals.filter(p => p.status === 'pending').length,
          enabledCronsCount: 1,
          compression: {
            estimatedTokens: 1200,
            softBudgetTokens: 14000,
            hardBudgetTokens: 24000,
            compressedSpans: 0,
            prunedToolResults: 0,
            archiveDigestCount: 0,
            memoryBytes: 12,
          },
          lastSeq: 1,
          updatedAt: '2026-04-20T00:00:00.000Z',
        },
        board: {
          generatedAt: '2026-04-20T00:00:00.000Z',
          scope,
          activeTasks: [],
          pendingDecisions: [],
          pendingProposalsCount: proposals.filter(p => p.status === 'pending').length,
          enabledCronsCount: 1,
        },
        entries,
      }
    }),
    get: vi.fn(async (_deviceId: string, scope: HostAgentScope) => ({
      summary: {
        hostId: scope.kind === 'project' ? 'project:abc' : 'device:self',
        scope,
        title: scope.kind === 'project' ? 'starhive · Host Agent' : 'macbook-pro · Host Agent',
        turnState: 'idle' as const,
        modelSelection: {},
        resolvedProviderId: 'magpie',
        resolvedModel: 'claude-sonnet-4-5',
        activeTasksCount: 0,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        enabledCronsCount: 1,
        compression: {
          estimatedTokens: 1200,
          softBudgetTokens: 14000,
          hardBudgetTokens: 24000,
          compressedSpans: 0,
          prunedToolResults: 0,
          archiveDigestCount: 0,
          memoryBytes: 12,
        },
        lastSeq: 0,
        updatedAt: '2026-04-20T00:00:00.000Z',
      },
      board: {
        generatedAt: '2026-04-20T00:00:00.000Z',
        scope,
        activeTasks: [],
        pendingDecisions: [],
        pendingProposalsCount: 0,
        enabledCronsCount: 1,
      },
      memory: '请优先保证架构简洁。',
      models: [
        {
          providerId: 'magpie',
          providerName: 'Magpie',
          model: 'claude-sonnet-4-5',
          label: 'Claude Sonnet 4.5',
          protocol: 'anthropic-messages' as const,
        },
      ],
    })),
    listProposals: vi.fn(async () => ({ proposals })),
    listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
    send: vi.fn(async () => ({ hostId: 'project:abc', acceptedSeq: 1 })),
    abort: vi.fn(async () => ({})),
    retry: vi.fn(async () => ({ hostId: 'project:abc', retriedSeq: 2 })),
    configure: vi.fn(async (_deviceId: string, input: { scope: HostAgentScope }) => ({
      summary: {
        hostId: input.scope.kind === 'project' ? 'project:abc' : 'device:self',
        scope: input.scope,
        title: 'starhive · Host Agent',
        turnState: 'idle' as const,
        modelSelection: { providerId: 'magpie', model: 'claude-sonnet-4-5' },
        resolvedProviderId: 'magpie',
        resolvedModel: 'claude-sonnet-4-5',
        activeTasksCount: 0,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
        compression: {
          estimatedTokens: 1200,
          softBudgetTokens: 14000,
          hardBudgetTokens: 24000,
          compressedSpans: 0,
          prunedToolResults: 0,
          archiveDigestCount: 0,
          memoryBytes: 12,
        },
        lastSeq: 0,
        updatedAt: '2026-04-20T00:00:00.000Z',
      },
    })),
    compress: vi.fn(async () => ({
      compression: {
        estimatedTokens: 600,
        softBudgetTokens: 14000,
        hardBudgetTokens: 24000,
        compressedSpans: 1,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 12,
      },
    })),
    approveProposal: vi.fn(async () => ({
      proposal: proposals[0]!,
      taskChatId: 'task-new-1',
    })),
    rejectProposal: vi.fn(async () => ({
      proposal: { ...proposals[0]!, status: 'rejected' as const },
    })),
    upsertCron: vi.fn(async () => ({})),
    toggleCron: vi.fn(async () => ({})),
    deleteCron: vi.fn(async () => ({})),
    runCronNow: vi.fn(async () => ({ run: { status: 'succeeded' } })),
  }

  const connection = {
    hostAgent,
    subscribe: vi.fn((fn: (ev: ConnectionEvent) => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }),
    approveChat: vi.fn(async () => ({})),
    chatAnswer: vi.fn(async () => ({})),
  } as unknown as UiConnection

  return {
    connection,
    hostAgent,
    emit: (ev: ConnectionEvent) => {
      for (const fn of listeners) fn(ev)
    },
  }
}

describe('HostAgentView', () => {
  afterEach(() => {
    cleanup()
  })

  it('在项目对话列中以极简形态渲染，支持发消息、流式展示、模型切换与内联提案审批', async () => {
    const proposal: HostProposal = {
      id: 'prop-1',
      hostId: 'project:abc',
      scope: PROJECT_SCOPE,
      status: 'pending',
      title: '修复空指针风险',
      category: 'bugfix',
      severity: 'high',
      fingerprint: 'bug:npe',
      summary: '在解析配置时缺少空值检查',
      context: 'packages/broker/src/config.ts',
      proposedPlan: '补充空值防御并添加单测',
      affectedFiles: ['packages/broker/src/config.ts'],
      createdAt: '2026-04-20T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:00.000Z',
    }
    const mock = createMockConnection({ proposals: [proposal] })
    const onToast = vi.fn()

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={onToast}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('project-host-agent-view')).toBeTruthy()
    expect(document.body.textContent).not.toContain('管家')

    // 待确认提案自动内联呈现在对话区
    expect(screen.getByTestId('proposal-card-prop-1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '确认派发执行' }))
    await waitFor(() => expect(mock.hostAgent.approveProposal).toHaveBeenCalledTimes(1))

    // 输入消息发送并渲染流式事件
    const textarea = screen.getByLabelText('向 Host Agent 发送消息')
    fireEvent.change(textarea, { target: { value: '梳理当前任务状态' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() =>
      expect(mock.hostAgent.send).toHaveBeenCalledWith('dev-1', PROJECT_SCOPE, '梳理当前任务状态'),
    )

    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'project:abc',
      scope: PROJECT_SCOPE,
      event: { type: 'text_delta', delta: '当前一切正常。' },
    })
    await waitFor(() => expect(screen.getByTestId('host-agent-streaming').textContent).toContain('当前一切正常。'))

    // 底部栏切换模型
    fireEvent.change(screen.getByLabelText('选择路由模型'), {
      target: { value: 'magpie::claude-sonnet-4-5' },
    })
    await waitFor(() => expect(mock.hostAgent.configure).toHaveBeenCalled())
  })

  it('通过右上角轻量菜单按需打开定时任务、长期记忆并触发上下文压缩', async () => {
    const mock = createMockConnection()
    const onToast = vi.fn()

    render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="macbook-pro"
        connection={mock.connection}
        connectionOpen
        onToast={onToast}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('device-host-agent-view')).toBeTruthy()

    // 打开轻量菜单 -> 定时任务弹层
    fireEvent.click(screen.getByRole('button', { name: 'Host Agent 选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /定时任务/ }))
    expect(screen.getByTestId('host-agent-modal-crons')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    // 打开轻量菜单 -> 长期记忆弹层
    fireEvent.click(screen.getByRole('button', { name: 'Host Agent 选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /长期记忆/ }))
    expect(screen.getByTestId('host-agent-modal-memory')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '保存记忆' }))
    await waitFor(() => expect(mock.hostAgent.configure).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    // 打开轻量菜单 -> 压缩上下文
    fireEvent.click(screen.getByRole('button', { name: 'Host Agent 选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /压缩上下文/ }))
    await waitFor(() => expect(mock.hostAgent.compress).toHaveBeenCalledWith('dev-1', DEVICE_SCOPE))
  })

  it('在设备不支持 hostAgent.v1 时优雅降级展示升级提示', async () => {
    const mock = createMockConnection({
      subscribeImpl: async () => {
        throw new Error('PROTOCOL_UNSUPPORTED: device dev-1 does not support hostAgent.v1')
      },
    })
    const onOpenUpdates = vi.fn()

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onOpenUpdates={onOpenUpdates}
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByText('需要升级设备版本')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '查看版本与更新' }))
    expect(onOpenUpdates).toHaveBeenCalledTimes(1)
  })

  it('收到 turn_retrying 时展示自动重试提示，并按 discardChars 截断流式文本', async () => {
    const mock = createMockConnection()
    const emit = (event: HostAgentStreamEvent): void =>
      mock.emit({
        type: 'host-agent-event',
        deviceId: 'dev-1',
        hostId: 'device:self',
        scope: DEVICE_SCOPE,
        event,
      })

    render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="macbook-pro"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))

    emit({ type: 'turn_start', origin: 'user' })
    emit({ type: 'text_delta', delta: '正在生成内容' })
    await waitFor(() =>
      expect(screen.getByTestId('host-agent-streaming').textContent).toContain('正在生成内容'),
    )

    emit({
      type: 'turn_retrying',
      attempt: 1,
      maxRetries: 2,
      delayMs: 800,
      message: '上游暂时不可用 (503)',
      discardChars: 4,
    })
    await waitFor(() =>
      expect(screen.getByTestId('host-agent-retry-notice').textContent).toContain(
        '正在自动重试 (1/2)',
      ),
    )
    expect(screen.getByTestId('host-agent-retry-notice').textContent).toContain('上游暂时不可用')
    // discardChars=4：尾部「生成内容」被丢弃，仅保留「正在」
    expect(screen.getByTestId('host-agent-streaming').textContent).toContain('正在')
    expect(screen.getByTestId('host-agent-streaming').textContent).not.toContain('生成内容')

    // 重试产出新的 text_delta 后提示消失
    emit({ type: 'text_delta', delta: '（重试成功）' })
    await waitFor(() => expect(screen.queryByTestId('host-agent-retry-notice')).toBeNull())
    await waitFor(() =>
      expect(screen.getByTestId('host-agent-streaming').textContent).toContain(
        '正在（重试成功）',
      ),
    )

    // 再次进入重试后，turn_end 也会清除提示
    emit({
      type: 'turn_retrying',
      attempt: 2,
      maxRetries: 2,
      delayMs: 1600,
      message: '上游暂时不可用 (503)',
      discardChars: 0,
    })
    await waitFor(() =>
      expect(screen.getByTestId('host-agent-retry-notice').textContent).toContain(
        '正在自动重试 (2/2)',
      ),
    )
    emit({ type: 'turn_end' })
    await waitFor(() => expect(screen.queryByTestId('host-agent-retry-notice')).toBeNull())
  })

  it('末条错误卡片提供重试按钮并调用 hostAgent.retry', async () => {
    const userEntry: HostAgentTranscriptEntry = {
      seq: 1,
      at: '2026-04-20T00:00:00.000Z',
      kind: 'user',
      text: '帮我看看构建失败',
    }
    const errorEntry: HostAgentTranscriptEntry = {
      seq: 2,
      at: '2026-04-20T00:00:01.000Z',
      kind: 'error',
      message: '上游持续返回 503',
    }
    const mock = createMockConnection({ entries: [userEntry, errorEntry] })

    render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="macbook-pro"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('host-agent-error-2')).toBeTruthy())
    expect(screen.getByTestId('host-agent-error-2').textContent).toContain('上游持续返回 503')

    const retryButton = screen.getByRole('button', { name: '重试' })
    fireEvent.click(retryButton)
    await waitFor(() =>
      expect(mock.hostAgent.retry).toHaveBeenCalledWith('dev-1', DEVICE_SCOPE),
    )
  })

  it('重试请求失败时在错误卡片内提示，旧 broker 给出升级提示', async () => {
    const errorEntry: HostAgentTranscriptEntry = {
      seq: 1,
      at: '2026-04-20T00:00:00.000Z',
      kind: 'error',
      message: '上游持续返回 503',
    }
    const mock = createMockConnection({ entries: [errorEntry] })
    mock.hostAgent.retry.mockRejectedValueOnce(
      new Error('UNSUPPORTED_BY_DEVICE: broker does not support hostAgent.retry.v1'),
    )

    render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="macbook-pro"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('host-agent-error-1')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() =>
      expect(screen.getByText('设备 broker 版本过旧，不支持重试')).toBeTruthy(),
    )
  })

  it('非末条错误或轮次运行中不显示重试按钮', async () => {
    const userEntry: HostAgentTranscriptEntry = {
      seq: 1,
      at: '2026-04-20T00:00:00.000Z',
      kind: 'user',
      text: '帮我看看构建失败',
    }
    const errorEntry: HostAgentTranscriptEntry = {
      seq: 2,
      at: '2026-04-20T00:00:01.000Z',
      kind: 'error',
      message: '上游持续返回 503',
    }
    const assistantEntry: HostAgentTranscriptEntry = {
      seq: 3,
      at: '2026-04-20T00:00:02.000Z',
      kind: 'assistant',
      text: '已恢复',
      origin: 'user',
    }
    const mock = createMockConnection({ entries: [userEntry, errorEntry, assistantEntry] })

    const view = render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="macbook-pro"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('host-agent-error-2')).toBeTruthy())
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()

    // 末条错误在运行中同样隐藏按钮
    view.unmount()
    const runningMock = createMockConnection({ entries: [userEntry, errorEntry] })
    render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="macbook-pro"
        connection={runningMock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByRole('button', { name: '重试' })).toBeTruthy())
    runningMock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: DEVICE_SCOPE,
      event: { type: 'turn_start', origin: 'event' },
    })
    await waitFor(() => expect(screen.queryByRole('button', { name: '重试' })).toBeNull())
  })
})
