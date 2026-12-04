import type { DeviceSummary, HostAgentScope, HostProposal } from '@starhive/protocol'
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
  subscribeImpl?: (deviceId: string, scope: HostAgentScope) => Promise<unknown>
}) {
  const listeners = new Set<(ev: ConnectionEvent) => void>()
  const proposals: HostProposal[] = overrides?.proposals ?? []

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
        entries: [],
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

  it('Broker 重启重连后自动清理残留流式气泡并同步最新回复与恢复中状态', async () => {
    let phase: 'initial' | 'recovered_idle' | 'recovered_running' = 'initial'
    const mock = createMockConnection({
      subscribeImpl: async (_deviceId, scope) => ({
        hostId: 'project:abc',
        summary: {
          hostId: 'project:abc',
          scope,
          title: 'starhive · Host Agent',
          turnState: phase === 'recovered_running' ? ('running' as const) : ('idle' as const),
          modelSelection: {},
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
            memoryBytes: 0,
          },
          lastSeq: phase === 'recovered_idle' ? 2 : 1,
          updatedAt: '2026-04-20T00:00:00.000Z',
        },
        board: {
          generatedAt: '2026-04-20T00:00:00.000Z',
          scope,
          activeTasks: [],
          pendingDecisions: [],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
        },
        entries:
          phase === 'recovered_idle'
            ? [
                { seq: 1, at: '2026-04-20T00:00:00.000Z', kind: 'user', text: '汇报状态' },
                {
                  seq: 2,
                  at: '2026-04-20T00:00:05.000Z',
                  kind: 'assistant',
                  text: '重启恢复后已全部完成。',
                  origin: 'user',
                },
              ]
            : [{ seq: 1, at: '2026-04-20T00:00:00.000Z', kind: 'user', text: '汇报状态' }],
      }),
    })

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))

    // 模拟断线前正在输出流式内容与工具调用
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'project:abc',
      scope: PROJECT_SCOPE,
      event: { type: 'turn_start', origin: 'user' },
    })
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'project:abc',
      scope: PROJECT_SCOPE,
      event: { type: 'text_delta', delta: '断线前的半截流式输出…' },
    })
    await waitFor(() => expect(screen.getByText('断线前的半截流式输出…')).toBeTruthy())

    // 模拟 Broker 重启后仍在自动续跑（turnState === 'running'）：应清掉旧残片并显示正在处理占位
    phase = 'recovered_running'
    mock.emit({ type: 'state', state: 'open' })
    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(2))
    await waitFor(() => {
      expect(screen.queryByText('断线前的半截流式输出…')).toBeNull()
      expect(screen.getByTestId('host-agent-streaming')).toBeTruthy()
      expect(screen.getByText('正在处理…')).toBeTruthy()
    })

    // 模拟再次重连时后端已恢复完成（turnState === 'idle'）：应清空流式气泡并显示落盘最终回复
    phase = 'recovered_idle'
    mock.emit({ type: 'state', state: 'open' })
    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(3))
    await waitFor(() => {
      expect(screen.queryByTestId('host-agent-streaming')).toBeNull()
      expect(screen.getByText('重启恢复后已全部完成。')).toBeTruthy()
    })
  })
})
