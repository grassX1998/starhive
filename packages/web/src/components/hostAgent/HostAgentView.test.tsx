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

  it('去重渲染系统事件标签、运行态展示思考提示，并支持多题交互决策直接作答与跳转任务', async () => {
    const mock = createMockConnection({
      subscribeImpl: async (_deviceId, scope) => ({
        hostId: 'project:abc',
        summary: {
          hostId: 'project:abc',
          scope,
          title: 'starhive · Host Agent',
          turnState: 'running' as const,
          modelSelection: {},
          resolvedProviderId: 'magpie',
          resolvedModel: 'neon',
          activeTasksCount: 1,
          pendingDecisionsCount: 1,
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
          compression: {
            estimatedTokens: 800,
            softBudgetTokens: 14000,
            hardBudgetTokens: 24000,
            compressedSpans: 0,
            prunedToolResults: 0,
            archiveDigestCount: 0,
            memoryBytes: 0,
          },
          lastSeq: 3,
          updatedAt: '2026-12-03T08:00:00.000Z',
        },
        board: {
          generatedAt: '2026-12-03T08:00:00.000Z',
          scope,
          activeTasks: [],
          pendingDecisions: [
            {
              chatId: 't5giaq458m83',
              taskTitle: '重新设计交互原型',
              projectPath: '/workspace/starhive',
              kind: 'question',
              requestId: '0tlm22rj-1',
              summary: '是否提交当前改动并创建 PR/MR?',
              multiQuestion: true,
              questions: [
                {
                  key: 'submit_pr',
                  question: '是否提交当前改动并创建 PR/MR?',
                  options: [
                    { label: '提交并创建 PR（推荐）', value: 'commit_pr' },
                    { label: '仅本地提交', value: 'commit_only' },
                  ],
                  required: true,
                  allowOther: true,
                },
                {
                  key: 'auto_merge',
                  question: '是否开启自动合并与 CI 自动修复?',
                  options: [
                    { label: '开启自动合并（推荐）', value: 'auto_merge' },
                    { label: '手动合并', value: 'manual' },
                  ],
                  required: true,
                  allowOther: false,
                },
              ],
              createdAt: '2026-12-03T08:00:00.000Z',
            },
          ],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
        },
        entries: [
          {
            seq: 1,
            at: '2026-12-03T07:59:00.000Z',
            kind: 'user' as const,
            text: '你自动清理吧',
          },
          {
            seq: 2,
            at: '2026-12-03T07:59:10.000Z',
            kind: 'system_event' as const,
            source: 'task.completed',
            summary: '[task.completed] 任务「Agy Session New Timeout」(3hlzak7cqqr1) 已进入 idle（reason=done）',
          },
          {
            seq: 3,
            at: '2026-12-03T07:59:20.000Z',
            kind: 'system_event' as const,
            source: 'task.decision_needed',
            summary:
              '1. [task.decision_needed] 任务「重新设计交互原型」(t5giaq458m83) 需要你决策：是否提交当前改动并创建 PR/MR?\n2. [task.completed] 任务「重新设计交互原型」(t5giaq458m83) 已进入 idle（reason=done）',
          },
        ],
      }),
    })
    const onOpenTask = vi.fn()

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onOpenTask={onOpenTask}
        onToast={vi.fn()}
      />,
    )

    // 1. 系统事件无重复 [task.completed] 前缀且使用中文标签
    const eventNodes = await screen.findAllByTestId('host-agent-system-event')
    expect(eventNodes).toHaveLength(2)
    expect(eventNodes[0]!.textContent).not.toContain('[task.completed]')
    expect(eventNodes[0]!.textContent).toContain('任务完成')
    expect(eventNodes[1]!.textContent).not.toContain('[task.decision_needed]')
    expect(eventNodes[1]!.textContent).toContain('待决策')

    // 2. 运行态且尚未吐字时依然显示「正在思考…」提示
    expect(screen.getByTestId('host-agent-streaming').textContent).toContain('正在思考…')

    // 3. 多题待拍板决策可直接逐题点选并提交，同时支持跳转至对应任务
    expect(screen.getByText('1. 是否提交当前改动并创建 PR/MR?')).toBeTruthy()
    expect(screen.getByText('2. 是否开启自动合并与 CI 自动修复?')).toBeTruthy()
    const submitBtn = screen.getByRole('button', { name: '提交答复' }) as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '提交并创建 PR（推荐）' }))
    expect(submitBtn.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '开启自动合并（推荐）' }))
    expect(submitBtn.disabled).toBe(false)

    fireEvent.click(submitBtn)
    await waitFor(() =>
      expect(mock.connection.chatAnswer).toHaveBeenCalledWith('dev-1', 't5giaq458m83', '0tlm22rj-1', {
        answers: {
          submit_pr: ['commit_pr'],
          auto_merge: ['auto_merge'],
        },
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: '打开任务 ↗' }))
    expect(onOpenTask).toHaveBeenCalledWith('t5giaq458m83', '/workspace/starhive')
  })
})
