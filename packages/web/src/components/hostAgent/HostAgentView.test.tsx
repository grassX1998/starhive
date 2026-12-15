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
  estimatedTokens?: number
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
            estimatedTokens: overrides?.estimatedTokens ?? 1200,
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
    archiveTask: vi.fn(async () => ({ archived: true, chatId: '23igs0b8sago' })),
    chatAnswer: vi.fn(async () => ({})),
    makeDirectory: vi.fn(async () => ({})),
    writeFileBytes: vi.fn(async () => ({})),
    readFileBytes: vi.fn(async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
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

    // 待确认提案自动内联呈现在对话区，未指定建议引擎时默认使用 agy 派发
    expect(screen.getByTestId('proposal-card-prop-1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '确认派发执行' }))
    await waitFor(() =>
      expect(mock.hostAgent.approveProposal).toHaveBeenCalledWith(
        'dev-1',
        expect.objectContaining({ proposalId: 'prop-1', engine: 'agy' }),
      ),
    )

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

    // 底部栏弹出模型胶囊菜单切换模型
    fireEvent.click(screen.getByRole('button', { name: '选择路由模型' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Claude Sonnet 4.5/ }))
    await waitFor(() => expect(mock.hostAgent.configure).toHaveBeenCalled())
  })

  it('支持粘贴图片上传发送、控制面工具展开明细与思考过程折叠展示', async () => {
    const mock = createMockConnection({
      subscribeImpl: async (_deviceId, scope) => ({
        hostId: 'project:abc',
        summary: {
          hostId: 'project:abc',
          scope,
          title: 'starhive · Host Agent',
          turnState: 'idle' as const,
          modelSelection: {},
          resolvedProviderId: 'magpie',
          resolvedModel: 'claude-sonnet-4-5',
          activeTasksCount: 1,
          pendingDecisionsCount: 0,
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
          compression: {
            estimatedTokens: 3200,
            softBudgetTokens: 14000,
            hardBudgetTokens: 24000,
            compressedSpans: 0,
            prunedToolResults: 0,
            archiveDigestCount: 0,
            memoryBytes: 0,
          },
          lastSeq: 2,
          updatedAt: '2026-12-03T08:00:00.000Z',
        },
        board: {
          generatedAt: '2026-12-03T08:00:00.000Z',
          scope,
          activeTasks: [],
          pendingDecisions: [],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
        },
        entries: [
          {
            seq: 1,
            at: '2026-12-03T07:59:00.000Z',
            kind: 'user' as const,
            text: '检查任务状态',
          },
          {
            seq: 2,
            at: '2026-12-03T07:59:10.000Z',
            kind: 'assistant' as const,
            text: '当前有 **1 个** 活跃任务。',
            reasoning: '先查询活跃任务列表，再核对阻塞决策。',
            toolCalls: [
              {
                callId: 'c-1',
                name: 'list_tasks',
                inputJson: '{}',
                outputText: '[{"chatId":"t1"}]',
              },
              {
                callId: 'c-2',
                name: 'get_task_detail',
                inputJson: '{"chatId":"t1"}',
                outputText: '{"status":"running"}',
              },
            ],
            usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 800 },
            origin: 'user' as const,
          },
        ],
        hasMore: false,
      }),
    })

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={{ ...ONLINE_DEVICE, home: '/home/dev' }}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    // 控制面工具工作块可展开查看中文摘要与参数/输出
    const workBlock = await screen.findByTestId('host-tool-work-block')
    expect(workBlock.textContent).toContain('已调用 2 个控制面工具')
    fireEvent.click(workBlock.querySelector('button.ctool-head')!)
    expect(workBlock.textContent).toContain('查询活跃任务列表')
    expect(workBlock.textContent).toContain('查看任务 t1 详情')

    // 粘贴图片后自动上传并随发送携带 attachments
    const textarea = screen.getByLabelText('向 Host Agent 发送消息')
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])], 'shot.png', {
      type: 'image/png',
    })
    fireEvent.paste(textarea, {
      clipboardData: {
        getData: () => '',
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => pngFile }],
        files: [pngFile],
      },
    })

    await waitFor(() => expect(mock.connection.writeFileBytes).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(mock.hostAgent.send).toHaveBeenCalledWith(
        'dev-1',
        PROJECT_SCOPE,
        '',
        expect.arrayContaining([
          expect.objectContaining({ kind: 'image', mimeType: 'image/png' }),
        ]),
      )
    })
  })

  it('Host 视图隐藏定时任务入口，仅在开启 showCronMenu（Scenario Bot）时按需打开定时任务弹层', async () => {
    const mock = createMockConnection()
    const onToast = vi.fn()

    const { rerender } = render(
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

    // Host Device 默认不展示定时任务、长期记忆与压缩上下文菜单项（压缩统一收敛到底部 ContextRing）
    fireEvent.click(screen.getByRole('button', { name: 'Host Agent 选项' }))
    expect(screen.queryByRole('menuitem', { name: /定时任务/ })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: /长期记忆/ })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: /压缩上下文/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Host Agent 选项' }))
    fireEvent.click(screen.getByTestId('context-ring-trigger'))
    fireEvent.click(screen.getByTestId('context-ring-compact-btn'))
    await waitFor(() => expect(mock.hostAgent.compress).toHaveBeenCalledWith('dev-1', DEVICE_SCOPE))

    // Scenario Bot 开启 showCronMenu 时展示定时任务入口，新建表单默认选中 agy
    rerender(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="alpha-bot"
        connection={mock.connection}
        connectionOpen
        showCronMenu
        onToast={onToast}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Host Agent 选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /定时任务/ }))
    expect(screen.getByTestId('host-agent-modal-crons')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '+ 新建定时任务' }))
    expect((screen.getByLabelText('执行引擎') as HTMLSelectElement).value).toBe('agy')
    expect((screen.getByLabelText('产出模式') as HTMLSelectElement).value).toBe('proposal')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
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

  it('折叠美化历史重复前缀系统事件，并在运行态尚未吐字时展示思考提示', async () => {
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
          pendingDecisionsCount: 0,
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
          pendingDecisions: [],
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
            source: 'proposal.created',
            summary: '新自动化提案 prop-1：优化缓存策略',
          },
          {
            seq: 4,
            at: '2026-12-03T08:09:20.000Z',
            kind: 'system_event' as const,
            source: 'task.auto_archived',
            summary: '任务「每日代码巡检」(cron-scout-1) 为定时巡检任务（提案巡检）且无未合并改动，静置宽限期满已由 0-Token 规则自动安全归档回收 Worktree',
          },
        ],
        hasMore: false,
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

    // 1. 连续系统事件折叠为清爽动态条，展开后无重复 [task.completed] 前缀且包含新提案标签
    const strip = await screen.findByTestId('host-agent-activity-strip')
    fireEvent.click(strip.querySelector('button')!)
    expect(strip.textContent).not.toContain('[task.completed]')
    expect(strip.textContent).toContain('已完成')
    expect(strip.textContent).toContain('新提案')
    expect(strip.textContent).toContain('已自动回收')
    expect(strip.textContent).toContain('每日代码巡检')

    // 2. 运行态且尚未吐字时依然显示「正在思考…」提示
    expect(screen.getByTestId('host-agent-streaming').textContent).toContain('正在思考…')
  })

  it('聚合展示待确认任务与选择卡锚点条，并支持消息引用回复携带 replyTo 与关联 Task 发送', async () => {
    const mock = createMockConnection({
      subscribeImpl: async (_deviceId, scope) => ({
        hostId: 'device:self',
        summary: {
          hostId: 'device:self',
          scope,
          singleHostMode: true,
          title: 'dev-box · Host Agent',
          turnState: 'idle' as const,
          modelSelection: {},
          activeTasksCount: 1,
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 1,
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
          compression: {
            estimatedTokens: 1200,
            softBudgetTokens: 18000,
            hardBudgetTokens: 32000,
            compressedSpans: 0,
            prunedToolResults: 0,
            archiveDigestCount: 0,
            memoryBytes: 0,
          },
          lastSeq: 2,
          updatedAt: '2026-12-03T08:05:00.000Z',
        },
        board: {
          generatedAt: '2026-12-03T08:05:00.000Z',
          scope,
          activeTasks: [
            {
              chatId: 'task-auth',
              title: '修复鉴权超时',
              engine: 'claude',
              projectPath: '/workspace/starhive',
              branch: 'fix/auth-timeout',
              turnState: 'idle',
              updatedAt: '2026-12-03T08:04:00.000Z',
            },
          ],
          pendingDecisions: [
            {
              chatId: 'task-card',
              taskTitle: '数据库迁移',
              projectPath: '/workspace/starhive',
              kind: 'question',
              requestId: 'q-db-1',
              summary: '是否启用零停机双写方案？',
              questionKey: 'strategy',
              options: ['启用双写', '停机窗口直接迁移'],
              allowOther: true,
              createdAt: '2026-12-03T08:04:30.000Z',
            },
          ],
          pendingTaskConfirmations: [
            {
              id: 'conf-auth',
              taskRef: {
                chatId: 'task-auth',
                title: '修复鉴权超时',
                projectPath: '/workspace/starhive',
                branch: 'fix/auth-timeout',
              },
              category: 'review_result',
              state: 'pending',
              summary: '鉴权超时修复已通过 14 项单测，请确认是否提交 PR',
              reportSeq: 2,
              createdAt: '2026-12-03T08:04:00.000Z',
              updatedAt: '2026-12-03T08:05:00.000Z',
            },
          ],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
        },
        entries: [
          {
            seq: 2,
            at: '2026-12-03T08:05:00.000Z',
            kind: 'assistant' as const,
            origin: 'user' as const,
            text: '任务「修复鉴权超时」已完成，请确认是否直接建 PR。',
            relatedTasks: [
              {
                chatId: 'task-auth',
                title: '修复鉴权超时',
                projectPath: '/workspace/starhive',
                branch: 'fix/auth-timeout',
              },
            ],
          },
        ],
        hasMore: false,
      }),
    })

    render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={{ kind: 'device' }}
        title="dev-box"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    // 1. DecisionDeck 展开时顶部待验收条与决策卡共存（且待验收条仅展示待验收汇报，不重复展示选择卡）
    await screen.findByTestId('host-agent-decision-bar')
    const strip = await screen.findByTestId('host-pending-confirmations-strip')
    expect(strip.textContent).toContain('1 个任务待验收汇报')
    expect(strip.textContent).not.toContain('数据库迁移')
    expect(screen.getByTestId('host-agent-decision-bar').textContent).toContain('数据库迁移')

    // 2. 点击快速回复芯片自动挂载引用预览条，发送时附带 replyTo 与关联 Task
    fireEvent.click(screen.getByTitle(/修复鉴权超时.*点击快速回复/))
    const replyBanner = await screen.findByTestId('host-reply-banner')
    expect(replyBanner.textContent).toContain('回复 #2')
    expect(replyBanner.textContent).toContain('修复鉴权超时')

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '可以，直接建 PR 并开启自动合并' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(mock.hostAgent.send).toHaveBeenCalledWith(
        'dev-1',
        { kind: 'device' },
        '可以，直接建 PR 并开启自动合并',
        undefined,
        expect.objectContaining({
          replyToSeq: 2,
          confirmationId: 'conf-auth',
          taskRef: expect.objectContaining({ chatId: 'task-auth' }),
        }),
      )
    })
  })

  it('将 delegate_to_project_host / create_task 等委派工具从思考与控制面工具折叠块中拆分为独立卡片，并支持流式卡片与跳转', async () => {
    const mock = createMockConnection({
      entries: [
        {
          seq: 1,
          at: '2026-04-20T00:00:00.000Z',
          kind: 'assistant',
          origin: 'user',
          reasoning: '先列出活跃任务，再派发修复任务并委派文档项目。',
          text: '已向 starhive 派发修复任务并委派项目 Host 核查构建。',
          toolCalls: [
            {
              callId: 'call-list',
              name: 'list_tasks',
              inputJson: '{}',
              outputText: '[]',
            },
            {
              callId: 'call-create',
              name: 'create_task',
              inputJson: JSON.stringify({
                title: '修复消息流卡片渲染',
                prompt: '拆分委派工具为独立卡片',
                engine: 'claude',
              }),
              outputText: JSON.stringify({ chatId: 'chat_task_88', branch: 'fix/delegation-card' }),
            },
            {
              callId: 'call-deleg',
              name: 'delegate_to_project_host',
              inputJson: JSON.stringify({
                projectPath: '/workspace/starhive-docs',
                instruction: '同步更新架构文档',
              }),
              outputText: '文档项目已登记更新计划。',
            },
          ],
        },
      ],
    })
    const onOpenTask = vi.fn()
    const onOpenProject = vi.fn()

    const { container } = render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="macbook-pro"
        connection={mock.connection}
        connectionOpen
        onOpenTask={onOpenTask}
        onOpenProject={onOpenProject}
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))

    // 2 个委派类工具拆为独立 .cdeleg 卡片（不在 .cwork 折叠块内），仅 1 个常规控制面工具留在 HostToolWorkBlock
    const workBlock = screen.getByTestId('host-tool-work-block')
    expect(workBlock.textContent).toContain('查询活跃任务列表')
    expect(workBlock.querySelectorAll('.cdeleg')).toHaveLength(0)
    expect(container.querySelectorAll('.cwork .cdeleg')).toHaveLength(0)
    expect(container.querySelectorAll('.cdeleg')).toHaveLength(2)
    expect(screen.getByText('修复消息流卡片渲染')).toBeTruthy()
    expect(screen.getByText('#chat_task_88')).toBeTruthy()
    expect(screen.getByText('starhive-docs')).toBeTruthy()

    // 快捷跳转任务与项目
    fireEvent.click(screen.getByRole('button', { name: '打开任务' }))
    expect(onOpenTask).toHaveBeenCalledWith('chat_task_88', '')
    fireEvent.click(screen.getByRole('button', { name: '打开项目' }))
    expect(onOpenProject).toHaveBeenCalledWith('/workspace/starhive-docs', undefined)

    // 展开 delegate_to_project_host 卡片查看指令与返回结果
    fireEvent.click(screen.getByRole('button', { name: /委派项目 Host/ }))
    expect(screen.getAllByText('同步更新架构文档').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('文档项目已登记更新计划。')).toBeTruthy()

    // 实时流式 tool_start -> tool_end：委派工具实时呈现独立卡片
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: DEVICE_SCOPE,
      event: {
        type: 'tool_start',
        callId: 'live-1',
        name: 'send_to_task',
        inputJson: JSON.stringify({
          chatId: 'chat_live_9',
          text: '补充 Playwright 截图',
          delivery: 'steer',
        }),
      },
    })
    await waitFor(() => {
      const streaming = screen.getByTestId('host-agent-streaming')
      expect(streaming.querySelector('.cdeleg.tone-run')).not.toBeNull()
      expect(streaming.textContent).toContain('发送任务指令')
      expect(streaming.textContent).toContain('#chat_live_9')
    })

    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: DEVICE_SCOPE,
      event: {
        type: 'tool_end',
        callId: 'live-1',
        name: 'send_to_task',
        outputText: '{"ok":true}',
      },
    })
    await waitFor(() => {
      const streaming = screen.getByTestId('host-agent-streaming')
      expect(streaming.querySelector('.cdeleg.tone-ok')).not.toBeNull()
    })
  })

  it('中止运行中的 Host Agent 时防重复点击、自动对账并避免虚假已中止提示', async () => {
    let serverTurnState: 'running' | 'idle' = 'running'
    const onToast = vi.fn()
    const abortGate: { resolve: (() => void) | null } = { resolve: null }
    const mock = createMockConnection({
      subscribeImpl: async (_deviceId, scope) => ({
        hostId: 'device:self',
        summary: {
          hostId: 'device:self',
          scope,
          title: 'macbook-pro · Host Agent',
          turnState: serverTurnState,
          modelSelection: {},
          resolvedProviderId: 'magpie',
          resolvedModel: 'group/neon',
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
          lastSeq: 1,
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
        entries: [
          {
            seq: 1,
            at: '2026-04-20T00:00:00.000Z',
            kind: 'user',
            text: '这个需要我确认什么？',
            replyTo: {
              replyToSeq: 50,
              quotedRole: 'assistant',
              quotedExcerpt:
                '任务「Host Agent 的 steer 与 queue 支持」(1qlgvlpjlc18) 已完成全部修改并通过全量本地验证',
              taskRef: {
                chatId: '1qlgvlpjlc18',
                title: 'Host Agent 的 steer 与 queue 支持',
                projectPath: '/workspace/starhive',
              },
            },
          },
        ],
      }),
    })
    mock.hostAgent.abort.mockImplementation(
      () =>
        new Promise<Record<string, never>>(resolve => {
          abortGate.resolve = () => resolve({})
        }),
    )

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="macbook-pro"
        connection={mock.connection}
        connectionOpen
        onToast={onToast}
      />,
    )

    const stopBtn = await screen.findByRole('button', { name: '停止' })
    expect(screen.getByTestId('host-agent-streaming').textContent).toContain('正在思考…')
    expect(screen.getByTestId('host-quote-ref-1')).toBeTruthy()

    // 点击停止按钮后进入中止中禁用态，防止重复点击
    fireEvent.click(stopBtn)
    await waitFor(() => {
      const abortingBtn = screen.getByRole('button', { name: '正在中止' }) as HTMLButtonElement
      expect(abortingBtn.disabled).toBe(true)
    })
    expect(mock.hostAgent.abort).toHaveBeenCalledTimes(1)

    // 场景 1：RPC 返回但前端未收到 turn_end 且后端实际已 idle -> 自动 subscribe 对账并恢复空闲、提示「已中止」
    serverTurnState = 'idle'
    abortGate.resolve?.()
    await waitFor(() => {
      expect(screen.queryByTestId('host-agent-streaming')).toBeNull()
      expect(screen.getByRole('button', { name: '发送' })).toBeTruthy()
    })
    expect(onToast).toHaveBeenCalledWith('已中止')

    // 场景 2：再次进入运行态，若 RPC 返回且对账后后端仍在 running，则提示等待而非虚假「已中止」
    serverTurnState = 'running'
    onToast.mockClear()
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: DEVICE_SCOPE,
      event: { type: 'turn_start', origin: 'user' },
    })
    const stopBtn2 = await screen.findByRole('button', { name: '停止' })
    mock.hostAgent.abort.mockResolvedValueOnce({})
    fireEvent.click(stopBtn2)
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith('已发送中止指令，等待当前步骤结束')
    })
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
      Object.assign(new Error('device dev-1 does not support hostAgent.retry.v1'), {
        code: 'UNSUPPORTED_BY_DEVICE',
      }),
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

  it('末条错误带 sideEffects=true 时隐藏重试按钮并展示不可重试提示', async () => {
    const errorEntry: HostAgentTranscriptEntry = {
      seq: 2,
      at: '2026-04-20T00:00:01.000Z',
      kind: 'error',
      message: 'aborted',
      sideEffects: true,
    }
    const mock = createMockConnection({ entries: [errorEntry] })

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
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    expect(screen.getByText(/本轮已执行过写操作工具.*不支持直接重试/)).toBeTruthy()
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

  it('Broker 断线重连后立即清理残留流式片段，并在服务端恢复续跑时保持运行态占位', async () => {
    let subCalls = 0
    const mock = createMockConnection({
      subscribeImpl: async (_deviceId, scope) => {
        subCalls += 1
        const running = subCalls >= 2
        return {
          hostId: 'device:self',
          summary: {
            hostId: 'device:self',
            scope,
            title: 'macbook-pro · Host Agent',
            turnState: running ? ('running' as const) : ('idle' as const),
            modelSelection: {},
            resolvedProviderId: 'magpie',
            resolvedModel: 'claude-sonnet-4-5',
            activeTasksCount: 0,
            pendingDecisionsCount: 0,
            pendingProposalsCount: 0,
            enabledCronsCount: 0,
            compression: {
              estimatedTokens: 600,
              softBudgetTokens: 14000,
              hardBudgetTokens: 24000,
              compressedSpans: 0,
              prunedToolResults: 0,
              archiveDigestCount: 0,
              memoryBytes: 0,
            },
            lastSeq: 1,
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
          entries: [
            { seq: 1, at: '2026-04-20T00:00:00.000Z', kind: 'user', text: '继续执行任务' },
          ],
          hasMore: false,
        }
      },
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

    // 重启前已输出半截流式内容
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: DEVICE_SCOPE,
      event: { type: 'text_delta', delta: '旧进程半截流式输出' },
    })
    await waitFor(() =>
      expect(screen.getByTestId('host-agent-streaming').textContent).toContain('旧进程半截流式输出'),
    )

    // 模拟 Broker 重启后连接重新建立：应清掉旧进程残留流式内容，并展示新进程 running 状态
    mock.emit({ type: 'state', state: 'open' })
    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.getByTestId('host-agent-streaming').textContent).not.toContain('旧进程半截流式输出'),
    )
    expect(screen.getByTestId('host-agent-streaming')).toBeTruthy()
  })

  it('提案派发遇 INPLACE_LOCKED 时弹出友好解除弹窗，支持归档并重试、查看占用任务与共享主目录并行派发', async () => {
    const proposal: HostProposal = {
      id: 'prop-lock',
      hostId: 'project:nas',
      scope: PROJECT_SCOPE,
      status: 'pending',
      title: '更新 NAS 影视推荐脚本',
      category: 'maintenance',
      severity: 'high',
      fingerprint: 'nas:anime-sync',
      summary: '同步本周影视推荐清单',
      context: '非 Git 原地项目',
      proposedPlan: '更新推荐列表脚本',
      affectedFiles: ['scripts/recommend.sh'],
      createdAt: '2026-12-09T10:00:00.000Z',
      updatedAt: '2026-12-09T10:00:00.000Z',
    }
    const mock = createMockConnection({
      proposals: [proposal],
    })
    mock.hostAgent.approveProposal
      .mockRejectedValueOnce(new Error('INPLACE_LOCKED:23igs0b8sago:Starhive 周五影视动漫推荐任务'))
      .mockResolvedValueOnce({
        proposal: { ...proposal, status: 'dispatched' as const, dispatchedTaskChatId: 'task-retry-1' },
        taskChatId: 'task-retry-1',
      })
      .mockRejectedValueOnce(new Error('INPLACE_LOCKED:23igs0b8sago:Starhive 周五影视动漫推荐任务'))
      .mockResolvedValueOnce({
        proposal: { ...proposal, status: 'dispatched' as const, dispatchedTaskChatId: 'task-shared-2' },
        taskChatId: 'task-shared-2',
      })

    const onToast = vi.fn()
    const onOpenTask = vi.fn()

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="nas-config"
        connection={mock.connection}
        connectionOpen
        onToast={onToast}
        onOpenTask={onOpenTask}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('proposal-card-prop-lock')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '确认派发执行' }))

    // 应弹出友好解除弹窗，而不是弹出原始 INPLACE_LOCKED 错误 Toast
    const dialog = await screen.findByTestId('inplace-lock-conflict-dialog')
    expect(dialog.textContent).toContain('Starhive 周五影视动漫推荐任务')
    expect(dialog.textContent).toContain('初始化 Git')
    expect(onToast).not.toHaveBeenCalledWith(expect.stringContaining('INPLACE_LOCKED:'))

    // 点击「归档占用任务并派发」应先归档再重试派发
    fireEvent.click(screen.getByTestId('inplace-lock-archive-retry'))
    await waitFor(() =>
      expect((mock.connection as unknown as { archiveTask: ReturnType<typeof vi.fn> }).archiveTask).toHaveBeenCalledWith(
        'dev-1',
        '23igs0b8sago',
        false,
      ),
    )
    await waitFor(() => expect(mock.hostAgent.approveProposal).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('已归档旧任务并派发执行任务 task-retry-1'))

    // 再次触发锁冲突：测试「查看占用任务」与「共享主目录并行派发」
    fireEvent.click(screen.getByRole('button', { name: '确认派发执行' }))
    await screen.findByTestId('inplace-lock-conflict-dialog')
    const sharedBtn = screen.getByTestId('inplace-lock-proceed-shared') as HTMLButtonElement
    expect(sharedBtn.disabled).toBe(true)
    fireEvent.click(screen.getByTestId('inplace-lock-confirm-shared'))
    expect(sharedBtn.disabled).toBe(false)
    fireEvent.click(sharedBtn)
    await waitFor(() =>
      expect(mock.hostAgent.approveProposal).toHaveBeenLastCalledWith(
        'dev-1',
        expect.objectContaining({ proposalId: 'prop-lock', allowSharedInplace: true }),
      ),
    )
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('已共享主目录并派发执行任务 task-shared-2'))
  })

  it('上下文占用 >=80% 时统一 ContextRing 标红高亮并作为唯一压缩入口，不再渲染重复提示横幅', async () => {
    const mock = createMockConnection({ estimatedTokens: 20_400 })
    render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={{ kind: 'device' }}
        title="dev-box"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    const trigger = await screen.findByTestId('context-ring-trigger')
    expect(trigger.className).toContain('err')
    expect(trigger.textContent).toContain('85%')
    expect(screen.queryByTestId('host-context-warning-banner')).toBeNull()

    fireEvent.click(trigger)
    expect(screen.getByTestId('context-ring-compressed-spans').textContent).toContain('0 段')
    expect(screen.queryByText(/DCP/)).toBeNull()

    fireEvent.click(screen.getByTestId('context-ring-compact-btn'))
    await waitFor(() => expect(mock.hostAgent.compress).toHaveBeenCalledTimes(1))
  })

  it('提案审批失败时仅弹出 Toast，不污染 Host Agent 对话顶部错误横幅或触发重试上一条按钮', async () => {
    const deviceProposal: HostProposal = {
      id: 'prop-dev-fail',
      hostId: 'device:self',
      scope: { kind: 'device' },
      status: 'pending',
      title: '设备级提案审批失败测试',
      category: 'engine_adapter',
      severity: 'high',
      fingerprint: 'engine:dev-fail',
      summary: '验证审批失败只走 Toast',
      context: 'ctx',
      proposedPlan: 'plan',
      affectedFiles: [],
      applyAction: 'dispatch_task',
      createdAt: '2026-12-15T10:00:00.000Z',
      updatedAt: '2026-12-15T10:00:00.000Z',
    }
    const mock = createMockConnection({
      proposals: [deviceProposal],
      entries: [
        { seq: 1, kind: 'user', text: '之前发过的一条对话', at: '2026-12-15T09:50:00.000Z' },
      ],
    })
    mock.hostAgent.approveProposal.mockRejectedValueOnce(new Error('模拟后端临时故障'))
    const onToast = vi.fn()

    render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={{ kind: 'device' }}
        title="dev-box"
        connection={mock.connection}
        connectionOpen
        onToast={onToast}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('proposal-card-prop-dev-fail')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '派发设备运维任务' }))

    await waitFor(() => expect(onToast).toHaveBeenCalledWith('操作失败：模拟后端临时故障'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: '重试上一条' })).toBeNull()
  })

  it('派发任务卡片按子任务实时状态同步（运行中/已完成/已归档），工具折叠栏标明另含派发数，且流式态无双重转圈', async () => {
    const entry: HostAgentTranscriptEntry = {
      seq: 1,
      at: '2026-12-15T08:22:00.000Z',
      kind: 'assistant',
      origin: 'user',
      text: '已向 tencent-sh1 派发只读排查任务。',
      toolCalls: [
        {
          callId: 'c1',
          name: 'list_projects',
          inputJson: '{"deviceId":"dev-b"}',
          outputText: '{"projects":[]}',
        },
        {
          callId: 'c2',
          name: 'get_state_board',
          isError: true,
          inputJson: '{"deviceId":"dev-b"}',
          outputText: '{"error":"timeout"}',
        },
        {
          callId: 'c3',
          name: 'create_task',
          inputJson: JSON.stringify({
            deviceId: 'dev-b',
            projectPath: '/home/ubuntu/magpie-docker',
            title: '排查 Magpie 容器异常',
            prompt: 'check logs',
          }),
          outputText: JSON.stringify({
            chatId: 'jg9vav6my3i4',
            projectPath: '/home/ubuntu/magpie-docker',
            deviceId: 'dev-b',
          }),
        },
      ],
    }

    const mock = createMockConnection({ entries: [entry] })

    const emit = (event: HostAgentStreamEvent): void =>
      mock.emit({
        type: 'host-agent-event',
        deviceId: 'dev-1',
        hostId: 'device:self',
        scope: DEVICE_SCOPE,
        event,
      })

    const { container } = render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="infra-ops"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    // 1. 工具折叠栏标明「另含 1 项派发」，消除与下方独立派发卡片的计数割裂
    const workBlock = await screen.findByTestId('host-tool-work-block')
    expect(workBlock.textContent).toContain('已调用 2 个控制面工具 · 另含 1 项派发')

    // 2. 派发任务卡片实时绑定子任务态：运行中 -> 已完成 -> 已归档
    const delegCard = container.querySelector('.cdeleg') as HTMLElement
    expect(delegCard).not.toBeNull()
    emit({
      type: 'state_board',
      board: {
        scope: DEVICE_SCOPE,
        generatedAt: '2026-12-15T08:22:01.000Z',
        activeTasks: [
          {
            chatId: 'jg9vav6my3i4',
            title: '排查 Magpie 容器异常',
            engine: 'claude',
            projectPath: '/home/ubuntu/magpie-docker',
            turnState: 'running',
            deviceId: 'dev-b',
            deviceHostname: 'tencent-sh1',
            isRemote: true,
            updatedAt: '2026-12-15T08:22:01.000Z',
          },
        ],
        pendingDecisions: [],
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
      },
    })
    await waitFor(() =>
      expect(delegCard.querySelector('.cdeleg-status')?.textContent).toBe('运行中'),
    )

    emit({
      type: 'state_board',
      board: {
        scope: DEVICE_SCOPE,
        generatedAt: '2026-12-15T08:25:00.000Z',
        activeTasks: [
          {
            chatId: 'jg9vav6my3i4',
            title: '排查 Magpie 容器异常',
            engine: 'claude',
            projectPath: '/home/ubuntu/magpie-docker',
            turnState: 'idle',
            deviceId: 'dev-b',
            deviceHostname: 'tencent-sh1',
            isRemote: true,
            updatedAt: '2026-12-15T08:25:00.000Z',
          },
        ],
        pendingDecisions: [],
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
      },
    })
    await waitFor(() =>
      expect(delegCard.querySelector('.cdeleg-status')?.textContent).toBe('已完成'),
    )

    emit({
      type: 'state_board',
      board: {
        scope: DEVICE_SCOPE,
        generatedAt: '2026-12-15T09:16:15.000Z',
        activeTasks: [],
        pendingDecisions: [],
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
      },
    })
    await waitFor(() =>
      expect(delegCard.querySelector('.cdeleg-status')?.textContent).toBe('已归档'),
    )

    // 3. 流式态不出现双重转圈：思考中仅 1 个 spinner；工具开始/完成后顶部思考块收尾，不卡在「正在思考…」
    emit({ type: 'turn_start', origin: 'user' })
    emit({ type: 'reasoning_delta', delta: '先查询远端任务详情' })
    const streamingEl = await screen.findByTestId('host-agent-streaming')
    await waitFor(() => expect(streamingEl.textContent).toContain('正在思考…'))
    expect(streamingEl.querySelectorAll('.spin')).toHaveLength(1)

    emit({ type: 'tool_start', callId: 't1', name: 'get_task_detail', inputJson: '{"chatId":"jg9vav6my3i4"}' })
    await waitFor(() => expect(streamingEl.textContent).toContain('思考过程'))
    expect(streamingEl.textContent).not.toContain('正在思考…')
    expect(streamingEl.textContent).not.toContain('正在处理…')
    expect(streamingEl.textContent).not.toContain('正在生成回复…')

    emit({ type: 'tool_end', callId: 't1', name: 'get_task_detail', outputText: '{"ok":true}' })
    await waitFor(() => expect(streamingEl.textContent).toContain('正在生成回复…'))
    expect(streamingEl.textContent).not.toContain('正在思考…')
    expect(streamingEl.querySelectorAll('.spin')).toHaveLength(1)
  })
})
