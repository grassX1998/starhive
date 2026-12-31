import type { ChatSummary, HostAgentTaskDigest, MissionGetResponse } from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import type { ConnectionEvent } from '../../conn/types'
import { resolveBotPlanMissionPair } from '../bot/BotSubtaskDualTabs'
import { BotSubtaskModal, resolveBotSubtaskDigest } from '../bot/BotSubtaskModal'
import { BotWorkspaceModals } from '../bot/BotWorkspaceModals'
import { HostCanvasTaskPreview } from './HostCanvasTaskPreview'
import { HostControlPanel } from './HostControlPanel'
import { groupMissionTasks } from './taskDigestStatus'

type Listener = (ev: ConnectionEvent) => void

function makeMockConnection() {
  const listeners = new Set<Listener>()
  const subscribe = vi.fn((fn: Listener) => {
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  })
  const subscribeChat = vi.fn(async () => ({ ok: true }))
  const unsubscribeChat = vi.fn(async () => ({ ok: true }))
  const catalogChat = vi.fn(async () => ({
    engine: 'agy' as const,
    features: [
      'subagents',
      'toolOutput',
      'childHistory',
      'reasoningEnd',
      'compaction',
      'todo',
      'usage',
    ],
    models: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', contextWindow: 200_000 }],
    modes: ['default', 'plan', 'bypassPermissions'],
    current: { mode: 'bypassPermissions', model: 'claude-sonnet-4' },
  }))
  const chatHistory = vi.fn(async () => ({
    events: [
      {
        seq: 1,
        event: {
          type: 'message' as const,
          message: {
            role: 'user' as const,
            id: 'u-old',
            text: '更早之前的历史背景消息',
            at: '2026-12-04T07:00:00.000Z',
          },
        },
      },
    ],
    hasMore: false,
  }))
  const chatChildHistory = vi.fn(async () => ({
    messages: [
      {
        role: 'assistant' as const,
        text: '子 Agent 调研报告：已完成接口梳理。',
      },
    ],
  }))
  const gitDiffBranch = vi.fn(async () => ({
    baseRef: 'master',
    aheadCommits: [{ sha: 'abc1234', subject: 'feat: preview', at: '2026-12-04T07:20:00.000Z' }],
    files: [
      {
        path: 'packages/web/src/components/hostAgent/HostCanvasTaskPreview.tsx',
        status: 'modified' as const,
        additions: 120,
        deletions: 24,
      },
      {
        path: 'packages/web/src/components/hostAgent/HostTaskStatusSidebar.tsx',
        status: 'added' as const,
        additions: 240,
        deletions: 0,
      },
    ],
  }))
  const emit = (ev: ConnectionEvent): void => {
    for (const fn of [...listeners]) fn(ev)
  }

  return {
    connection: {
      subscribe,
      subscribeChat,
      unsubscribeChat,
      catalogChat,
      chatHistory,
      chatChildHistory,
      gitDiffBranch,
    } as unknown as UiConnection,
    emit,
    subscribeChat,
    unsubscribeChat,
    chatHistory,
    chatChildHistory,
    gitDiffBranch,
  }
}

const TASK_A: HostAgentTaskDigest = {
  chatId: 'taskaaaa0001',
  title: '重构右侧任务实时预览',
  engine: 'agy',
  projectPath: '/workspace/starhive',
  turnState: 'running',
  runningSubagents: 1,
  branch: 'task/preview-a',
  workspaceMode: 'worktree',
  prNumber: 108,
  prState: 'open',
  ciState: 'running',
  deliveryPhase: 'watching',
  autoMerge: true,
  updatedAt: '2026-12-04T07:30:00.000Z',
}

const TASK_B: HostAgentTaskDigest = {
  chatId: 'taskbbbb0002',
  title: '排查测试超时问题',
  engine: 'codex',
  projectPath: '/workspace/starhive',
  turnState: 'idle',
  branch: 'task/timeout-b',
  updatedAt: '2026-12-04T07:25:00.000Z',
}

const LIVE_SUMMARY_A: ChatSummary = {
  chatId: 'taskaaaa0001',
  engine: 'agy',
  cwd: '/workspace/.worktrees/preview-a',
  projectPath: '/workspace/starhive',
  mode: 'bypassPermissions',
  title: '重构右侧任务实时预览',
  turnState: 'running',
  pendingApprovals: 0,
  runningSubagents: 1,
  kind: 'task',
  worktree: {
    path: '/workspace/.worktrees/preview-a',
    managed: true,
    branch: 'task/preview-a',
    baseBranch: 'master',
  },
  remoteStatus: {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'org/starhive',
    branch: 'task/preview-a',
    baseBranch: 'master',
    pr: {
      number: 108,
      title: 'feat(web): 右侧任务实时预览',
      url: 'https://github.com/org/starhive/pull/108',
      state: 'open',
      draft: false,
      autoMergeEnabled: true,
    },
    ci: {
      state: 'running',
      total: 3,
      passed: 2,
      failed: 0,
      pending: 1,
      checks: [
        { id: 'c1', name: 'typecheck', status: 'completed', conclusion: 'success' },
        { id: 'c2', name: 'unit-tests', status: 'completed', conclusion: 'success' },
        { id: 'c3', name: 'playwright-e2e', status: 'in_progress' },
      ],
    },
    mergedIntoBase: false,
    delivery: {
      phase: 'watching',
      policy: {
        autoMerge: true,
        mergeMethod: 'squash',
        autoFixCi: true,
        autoResolveConflict: true,
        conflictStrategy: 'rebase',
        maxCiFixRounds: 3,
        maxConflictRounds: 2,
      },
      ciFixRounds: 1,
      conflictRounds: 0,
      updatedAt: '2026-12-04T07:30:00.000Z',
    },
    syncedAt: '2026-12-04T07:30:00.000Z',
  },
  createdAt: '2026-12-04T07:00:00.000Z',
  updatedAt: '2026-12-04T07:30:00.000Z',
  lastSeq: 6,
}

afterEach(() => cleanup())

describe('HostCanvasTaskPreview', () => {
  it('订阅真实会话流并同步展示消息、活跃工具、Plan 进度、子 Agent、PR/CI 与变更摘要', async () => {
    const mock = makeMockConnection()
    const onOpenFile = vi.fn()

    render(
      <HostCanvasTaskPreview
        deviceId="dev-1"
        connection={mock.connection}
        connectionOpen
        deviceOnline
        task={TASK_A}
        liveSummary={LIVE_SUMMARY_A}
        decisions={[]}
        confirmation={undefined}
        disabled={false}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onOpenFile={onOpenFile}
      />,
    )

    await waitFor(() => {
      expect(mock.subscribeChat).toHaveBeenCalledWith('dev-1', 'taskaaaa0001', 0)
    })

    act(() => {
      mock.emit({
        type: 'chat-subscribed',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
        subscriptionId: 'sub-1',
        summary: LIVE_SUMMARY_A,
        replayTo: 6,
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
        seq: 2,
        event: {
          type: 'message',
          message: {
            role: 'user',
            id: 'u1',
            text: '请帮我把右侧任务预览接入真实会话与运行状态',
            at: '2026-12-04T07:10:00.000Z',
          },
        },
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
        seq: 3,
        event: {
          type: 'todo',
          items: [
            { id: 's1', text: '抽离公共运行时快照函数', status: 'completed' },
            { id: 's2', text: '实现双栏自适应任务预览组件', status: 'in_progress' },
            { id: 's3', text: '完成全量测试与 Playwright 验证', status: 'pending' },
          ],
        },
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
        seq: 4,
        event: {
          type: 'tool_call',
          id: 'tool-bash-1',
          name: 'run_command',
          status: 'running',
          summary: '正在执行 pnpm --filter @starhive/web test',
          kind: 'command',
        },
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
        seq: 5,
        event: {
          type: 'tool_call',
          id: 'tool-sub-1',
          name: 'Agent',
          status: 'running',
          summary: '调研现有 HostControlPanel 组件结构',
          kind: 'subagent',
          childRef: 'sub-ref-1',
        },
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
        seq: 6,
        event: {
          type: 'message',
          message: {
            role: 'assistant',
            id: 'a1',
            text: '已完成核心组件拆分，正在运行测试校验。',
            at: '2026-12-04T07:29:00.000Z',
          },
        },
      })
      mock.emit({
        type: 'chat-live',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
      })
    })

    // 1) 左侧实时只读会话流展示真实消息
    expect(screen.getByTestId('host-task-stream-pane')).toBeTruthy()
    expect(screen.getByText('请帮我把右侧任务预览接入真实会话与运行状态')).toBeTruthy()
    expect(screen.getByText('已完成核心组件拆分，正在运行测试校验。')).toBeTruthy()

    // 2) 右侧状态栏展示活跃工具、Plan/Todo 进度、子 Agent、PR/CI 与变更文件
    const sidebar = screen.getByTestId('host-task-status-sidebar')
    expect(sidebar.textContent).toContain('run_command')
    expect(sidebar.textContent).toContain('正在执行 pnpm --filter @starhive/web test')
    expect(sidebar.textContent).toContain('1 / 3')
    expect(sidebar.textContent).toContain('实现双栏自适应任务预览组件')
    expect(sidebar.textContent).toContain('调研现有 HostControlPanel 组件结构')
    expect(sidebar.textContent).toContain('#108')
    expect(sidebar.textContent).toContain('2/3 通过')
    expect(sidebar.textContent).toContain('playwright-e2e')

    // 变更摘要加载并支持点击文件跳转
    await waitFor(() => {
      expect(screen.getByTestId('host-task-diff-card').textContent).toContain('+360')
    })
    fireEvent.click(
      screen.getByRole('button', {
        name: /packages\/web\/src\/components\/hostAgent\/HostCanvasTaskPreview\.tsx/,
      }),
    )
    expect(onOpenFile).toHaveBeenCalledWith(
      'packages/web/src/components/hostAgent/HostCanvasTaskPreview.tsx',
      undefined,
      '/workspace/.worktrees/preview-a',
    )

    // 3) 接收增量流式事件实时更新
    act(() => {
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
        seq: 7,
        event: { type: 'text_delta', text: '最新流式进展：单测已全部通过。' },
      })
    })
    expect(await screen.findByText('最新流式进展：单测已全部通过。')).toBeTruthy()

    // 4) 支持在状态栏折叠/展开
    const toggleBtn = screen.getByTestId('host-task-toggle-status-rail')
    fireEvent.click(toggleBtn)
    expect(screen.queryByTestId('host-task-status-sidebar')).toBeNull()
    fireEvent.click(toggleBtn)
    expect(screen.getByTestId('host-task-status-sidebar')).toBeTruthy()
  })

  it('切换任务时释放旧订阅并重新订阅新任务，支持查看子 Agent 会话并返回', async () => {
    const mock = makeMockConnection()

    const { rerender } = render(
      <HostCanvasTaskPreview
        deviceId="dev-1"
        connection={mock.connection}
        connectionOpen
        deviceOnline
        task={TASK_A}
        liveSummary={LIVE_SUMMARY_A}
        decisions={[]}
        confirmation={undefined}
        disabled={false}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mock.subscribeChat).toHaveBeenCalledWith('dev-1', 'taskaaaa0001', 0)
    })

    act(() => {
      mock.emit({
        type: 'chat-subscribed',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
        subscriptionId: 'sub-2',
        summary: LIVE_SUMMARY_A,
        replayTo: 2,
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
        seq: 2,
        event: {
          type: 'tool_call',
          id: 'tool-sub-1',
          name: 'Agent',
          status: 'succeeded',
          summary: '前端样式调研',
          kind: 'subagent',
          childRef: 'sub-ref-1',
        },
      })
      mock.emit({
        type: 'chat-live',
        deviceId: 'dev-1',
        chatId: 'taskaaaa0001',
      })
    })

    // 点击子 Agent 「查看」按钮进入只读子会话并支持返回
    const viewButtons = screen.getAllByRole('button', { name: '查看' })
    fireEvent.click(viewButtons[0]!)
    await waitFor(() => {
      expect(screen.getByTestId('host-task-child-breadcrumb')).toBeTruthy()
      expect(screen.getByText('子 Agent 调研报告：已完成接口梳理。')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '← 返回主任务会话' }))
    expect(screen.queryByTestId('host-task-child-breadcrumb')).toBeNull()

    // 切换到任务 B：旧任务 unsubscribe，新任务 subscribe
    rerender(
      <HostCanvasTaskPreview
        deviceId="dev-1"
        connection={mock.connection}
        connectionOpen
        deviceOnline
        task={TASK_B}
        decisions={[]}
        confirmation={undefined}
        disabled={false}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mock.unsubscribeChat).toHaveBeenCalledWith('dev-1', 'taskaaaa0001')
      expect(mock.subscribeChat).toHaveBeenCalledWith('dev-1', 'taskbbbb0002', 0)
    })
    expect(screen.getByTestId('host-canvas-task-taskbbbb0002')).toBeTruthy()
  })

  it('Mission 任务预览直接展示阶段拓扑、进度条、状态侧栏与控制操作，而非空白会话', async () => {
    const mock = makeMockConnection()
    const missionLedger: MissionGetResponse = {
      chatId: 'mission00001',
      title: '自动化发布 Mission',
      projectPath: '/workspace/starhive',
      ledger: {
        schemaVersion: 1,
        goal: '分阶段完成协议、后端与前端发布',
        phase: 'running',
        milestones: [],
        ownerBotId: 'bot:starhive',
        stages: [
          {
            id: 's1',
            title: '阶段1：协议层',
            prompt: '定义协议',
            projectPath: '/workspace/starhive',
            dependsOn: [],
            status: 'merged',
            advanceOn: 'pr_merged',
            chatId: 'stagechat001',
            artifacts: { branch: 'task/s1', prNumber: 247, prState: 'merged' },
            summary: 'PR #247 已合入',
            failureCount: 0,
            updatedAt: '2026-12-14T10:00:00.000Z',
          },
          {
            id: 's2',
            title: '阶段2：前端 UI',
            prompt: '落地前端',
            projectPath: '/workspace/starhive',
            dependsOn: ['s1'],
            status: 'running',
            advanceOn: 'completed',
            chatId: 'stagechat002',
            failureCount: 0,
            updatedAt: '2026-12-14T10:05:00.000Z',
          },
        ],
        budget: {
          maxAutoTurns: 10,
          autoTurnsUsed: 0,
          maxChildTasks: 8,
          childTasksCreated: 2,
          autoAdvanceEnabled: true,
        },
        updatedAt: '2026-12-14T10:05:00.000Z',
      },
      progress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 2,
        runningStages: 1,
        failedStages: 0,
        pausedStages: 0,
      },
      triggers: [],
    }
    const missionGet = vi.fn(async () => missionLedger)
    const missionControl = vi.fn(async () => ({
      chatId: 'mission00001',
      ledger: { ...missionLedger.ledger, phase: 'paused' as const, pausedReason: '用户手动暂停 Mission' },
      progress: { ...missionLedger.progress, phase: 'paused' as const, runningStages: 0, pausedStages: 1 },
    }))
    ;(mock.connection as unknown as { scm: { missionGet: typeof missionGet; missionControl: typeof missionControl } }).scm = {
      missionGet,
      missionControl,
    }

    const missionTask: HostAgentTaskDigest = {
      chatId: 'mission00001',
      title: '自动化发布 Mission',
      engine: 'agy',
      projectPath: '/workspace/starhive',
      turnState: 'idle',
      taskKind: 'orchestrator',
      missionProgress: missionLedger.progress,
      updatedAt: '2026-12-14T10:05:00.000Z',
    }
    const onPreviewStageTask = vi.fn()
    const onMissionChanged = vi.fn()

    render(
      <HostCanvasTaskPreview
        deviceId="dev-1"
        connection={mock.connection}
        connectionOpen
        deviceOnline
        task={missionTask}
        decisions={[]}
        confirmation={undefined}
        disabled={false}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onPreviewStageTask={onPreviewStageTask}
        onMissionChanged={onMissionChanged}
      />,
    )

    await waitFor(() => {
      expect(missionGet).toHaveBeenCalledWith('dev-1', 'mission00001')
      expect(screen.getByTestId('mission-dag-layers')).toBeTruthy()
    })

    // 绝不订阅空对话流，也绝不显示普通 Task 空白兜底文案；右侧默认让渡给节点详情抽屉
    expect(mock.subscribeChat).not.toHaveBeenCalled()
    expect(screen.queryByText('暂无会话消息')).toBeNull()
    expect(screen.queryByText('暂无计划步骤')).toBeNull()
    expect(screen.getByTestId('mission-progress-bar')).toBeTruthy()
    expect(screen.queryByTestId('host-mission-status-sidebar')).toBeNull()
    expect(screen.getByTestId('mission-stage-drawer')).toBeTruthy()
    expect(screen.getByText('分阶段完成协议、后端与前端发布')).toBeTruthy()

    // 按需展开右侧概览栏可查看预算与阶段计数，且不重复渲染控制按钮
    fireEvent.click(screen.getByTestId('host-task-toggle-status-rail'))
    expect(screen.getByTestId('host-mission-status-sidebar')).toBeTruthy()
    expect(screen.queryByTestId('host-mission-rail-controls')).toBeNull()

    // 点击阶段关联子任务触发原地预览回调
    fireEvent.click(screen.getByTestId('mission-stage-open-task-s1'))
    expect(onPreviewStageTask).toHaveBeenCalledWith({
      chatId: 'stagechat001',
      projectPath: '/workspace/starhive',
      workspaceTarget: 'project',
    })

    // 点击暂停控制按钮调用 missionControl 并同步状态
    fireEvent.click(screen.getByTestId('mission-btn-pause'))
    await waitFor(() => {
      expect(missionControl).toHaveBeenCalledWith('dev-1', {
        chatId: 'mission00001',
        action: 'pause',
        reason: '用户手动暂停 Mission',
      })
      expect(onMissionChanged).toHaveBeenCalled()
      expect(screen.getByTestId('mission-paused-reason')).toBeTruthy()
    })
  })

  it('BotSubtaskModal 打开 Mission 时隐藏 LLM 补充指令输入框，且 resolveBotSubtaskDigest 保留 Mission 标识', async () => {
    const liveSummary: ChatSummary = {
      chatId: 'mission00002',
      engine: 'agy',
      cwd: '/workspace/starhive',
      projectPath: '/workspace/starhive',
      mode: 'default',
      title: '历史卡片 Mission',
      turnState: 'idle',
      pendingApprovals: 0,
      taskKind: 'orchestrator',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 4,
        runningStages: 1,
      },
      createdAt: '2026-12-14T09:00:00.000Z',
      updatedAt: '2026-12-14T10:00:00.000Z',
      lastSeq: 0,
    }

    const resolved = resolveBotSubtaskDigest({
      target: { chatId: 'mission00002' },
      subtaskList: [],
      board: null,
      chatsByDevice: { 'dev-1': [liveSummary] },
      defaultDeviceId: 'dev-1',
      devices: [],
    })
    expect(resolved.task.taskKind).toBe('orchestrator')
    expect(resolved.task.missionProgress?.totalStages).toBe(4)

    render(
      <BotSubtaskModal
        connection={null}
        connectionOpen={false}
        canWrite
        hostDeviceId="dev-1"
        hostOffline={false}
        task={resolved.task}
        liveSummary={liveSummary}
        decisions={[]}
        confirmation={undefined}
        onReloadBoard={vi.fn(async () => undefined)}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    expect(screen.getByTestId('bot-subtask-modal')).toBeTruthy()
    expect(screen.getByTestId('host-mission-topology-pane')).toBeTruthy()
    expect(screen.queryByTestId('host-mission-status-sidebar')).toBeNull()
    expect(screen.queryByTestId('bot-subtask-composer')).toBeNull()
    expect(screen.queryByTestId('bot-subtask-stop-btn')).toBeNull()
    expect(screen.queryByText('暂无会话消息')).toBeNull()
  })

  it('BotSubtaskModal 打开绑定 ownerPlanChatId 的 Mission 时支持弹窗内原地切换「推进图 ⇄ 来源 Plan」，且 groupMissionTasks 合并复合条目', () => {
    const onEnterTask = vi.fn()
    const onClose = vi.fn()
    const missionDigest: HostAgentTaskDigest = {
      chatId: 'miss00000010',
      title: '统一编排 Mission',
      projectPath: '/workspace/starhive',
      engine: 'agy',
      turnState: 'idle',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan00000010',
      updatedAt: '2026-12-16T10:00:00.000Z',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 2,
        runningStages: 1,
      },
    }
    const planDigest: HostAgentTaskDigest = {
      chatId: 'plan00000010',
      title: '统一编排方案',
      projectPath: '/workspace/starhive',
      engine: 'agy',
      turnState: 'idle',
      taskIntent: 'plan',
      managedMissionId: 'miss00000010',
      updatedAt: '2026-12-16T09:55:00.000Z',
    }
    const stageDigest: HostAgentTaskDigest = {
      chatId: 'stage0000010',
      title: 'Stage 1',
      projectPath: '/workspace/starhive',
      engine: 'agy',
      turnState: 'running',
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'mission:miss00000010',
        parentTaskId: 'miss00000010',
        parentTaskTitle: '统一编排 Mission',
        milestoneId: 's1',
        boundAt: '2026-12-16T10:01:00.000Z',
      },
      updatedAt: '2026-12-16T10:01:00.000Z',
    }

    const grouped = groupMissionTasks([planDigest, missionDigest, stageDigest], () => false)
    expect(grouped.topLevelTasks).toHaveLength(1)
    expect(grouped.topLevelTasks[0]?.chatId).toBe('plan00000010')
    expect(grouped.boundMissionByPlanId.get('plan00000010')?.chatId).toBe('miss00000010')
    expect(grouped.childrenByMissionId.get('plan00000010')?.children.map(c => c.chatId)).toEqual([
      'stage0000010',
    ])

    render(
      <BotSubtaskModal
        connection={null}
        connectionOpen={false}
        canWrite
        hostDeviceId="dev-1"
        hostOffline={false}
        task={missionDigest}
        decisions={[]}
        confirmation={undefined}
        onReloadBoard={vi.fn(async () => undefined)}
        onFocusDecision={vi.fn()}
        onEnterTask={onEnterTask}
        onClose={onClose}
        onToast={vi.fn()}
      />,
    )

    expect(screen.getByTestId('bot-modal-dual-tabs')).toBeTruthy()
    expect(screen.getByTestId('host-mission-topology-pane')).toBeTruthy()

    // 点击「来源 Plan」在弹窗内原地切换，不关闭弹窗也不跳离 Bot 页面
    fireEvent.click(screen.getByTestId('bot-modal-tab-plan'))
    expect(screen.queryByTestId('host-mission-topology-pane')).toBeNull()
    expect(screen.getByTestId('bot-subtask-composer')).toBeTruthy()
    expect(onEnterTask).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    // 再切回「推进图」
    fireEvent.click(screen.getByTestId('bot-modal-tab-mission'))
    expect(screen.getByTestId('host-mission-topology-pane')).toBeTruthy()
  })

  it('resolveBotPlanMissionPair 支持全量 chatsByDevice 跨设备反查与 ownerPlanChatId 配对', () => {
    const planSummary: ChatSummary = {
      ...LIVE_SUMMARY_A,
      chatId: 'plan-remote-1',
      title: '远端来源方案',
      taskIntent: 'plan',
      managedMissionId: 'miss-remote-1',
      turnState: 'idle',
      pendingApprovals: 0,
    }
    const missionSummary: ChatSummary = {
      ...LIVE_SUMMARY_A,
      chatId: 'miss-remote-1',
      title: '跨节点 Mission',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-remote-1',
      turnState: 'idle',
      pendingApprovals: 0,
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 2,
        runningStages: 1,
      },
    }
    const missionDigest: HostAgentTaskDigest = {
      chatId: 'miss-remote-1',
      title: '跨节点 Mission',
      projectPath: '/workspace/starhive',
      engine: 'agy',
      deviceId: 'dev-mission',
      turnState: 'idle',
      taskKind: 'orchestrator',
      updatedAt: '2026-12-16T10:00:00.000Z',
      missionProgress: missionSummary.missionProgress,
    }
    // 1. 打开 Mission（dev-mission），跨设备反查 dev-plan 上的 Plan
    const pairFromMission = resolveBotPlanMissionPair({
      task: missionDigest,
      liveSummary: missionSummary,
      chatsByDevice: { 'dev-plan': [planSummary], 'dev-mission': [missionSummary] },
      defaultDeviceId: 'dev-host',
    })
    expect(pairFromMission.paired).toBe(true)
    expect(pairFromMission.planTask?.chatId).toBe('plan-remote-1')
    expect(pairFromMission.planTask?.deviceId).toBe('dev-plan')

    // 2. 打开 Plan（dev-plan），未携带 managedMissionId 时靠 dev-mission 上的 ownerPlanChatId 反向配对
    const planDigestNoManaged: HostAgentTaskDigest = {
      chatId: 'plan-remote-1',
      title: '远端来源方案',
      projectPath: '/workspace/starhive',
      engine: 'agy',
      deviceId: 'dev-plan',
      taskIntent: 'plan',
      turnState: 'idle',
      updatedAt: '2026-12-16T09:55:00.000Z',
    }
    const pairFromPlan = resolveBotPlanMissionPair({
      task: planDigestNoManaged,
      chatsByDevice: { 'dev-plan': [{ ...planSummary, managedMissionId: undefined }], 'dev-mission': [missionSummary] },
      defaultDeviceId: 'dev-host',
    })
    expect(pairFromPlan.paired).toBe(true)
    expect(pairFromPlan.missionTask?.chatId).toBe('miss-remote-1')
    expect(pairFromPlan.missionTask?.deviceId).toBe('dev-mission')
  })

  it('BotWorkspaceModals 与 HostControlPanel 复合卡按 resolveDefaultPlanMissionFace 智能默认落面并保留手动切 Tab', () => {
    const planRunning: HostAgentTaskDigest = {
      chatId: 'plan-smart-run',
      title: '运行中复合方案',
      projectPath: '/workspace/starhive',
      engine: 'agy',
      turnState: 'idle',
      taskIntent: 'plan',
      managedMissionId: 'miss-smart-run',
      updatedAt: '2026-12-16T10:00:00.000Z',
    }
    const missionRunning: HostAgentTaskDigest = {
      chatId: 'miss-smart-run',
      title: '运行中复合 Mission',
      projectPath: '/workspace/starhive',
      engine: 'agy',
      turnState: 'idle',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-smart-run',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
        runningStages: 1,
      },
      updatedAt: '2026-12-16T10:01:00.000Z',
    }
    const planPlanning: HostAgentTaskDigest = {
      chatId: 'plan-smart-draft',
      title: '草案态复合方案',
      projectPath: '/workspace/starhive',
      engine: 'agy',
      turnState: 'idle',
      taskIntent: 'plan',
      managedMissionId: 'miss-smart-draft',
      updatedAt: '2026-12-16T09:50:00.000Z',
    }
    const missionPlanning: HostAgentTaskDigest = {
      chatId: 'miss-smart-draft',
      title: '草案态复合 Mission',
      projectPath: '/workspace/starhive',
      engine: 'agy',
      turnState: 'idle',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-smart-draft',
      missionProgress: {
        phase: 'planning',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
      },
      updatedAt: '2026-12-16T09:51:00.000Z',
    }

    // 1. HostControlPanel 点击复合卡：running -> missionChatId，planning -> planChatId
    const onPreviewTask = vi.fn()
    render(
      <HostControlPanel
        tasks={[planRunning, missionRunning, planPlanning, missionPlanning]}
        decisions={[]}
        activeCanvasId=""
        disabled={false}
        onFocusDecision={vi.fn()}
        onPreviewTask={onPreviewTask}
        onEnterTask={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('host-control-task-plan-smart-run'))
    expect(onPreviewTask).toHaveBeenLastCalledWith('miss-smart-run')
    fireEvent.click(screen.getByTestId('host-control-task-plan-smart-draft'))
    expect(onPreviewTask).toHaveBeenLastCalledWith('plan-smart-draft')

    cleanup()

    // 2. BotWorkspaceModals 即便按 planChatId 打开 running 复合卡也自动落入推进图，且保留用户手动切换 Tab
    const filePreview = { active: undefined, canGoBack: false, openFile: vi.fn(), goBack: vi.fn(), close: vi.fn() }
    const { rerender } = render(
      <BotWorkspaceModals
        connection={null}
        connectionOpen={false}
        canWrite
        hostDeviceId="dev-1"
        hostOffline={false}
        devices={[]}
        subtaskList={[planRunning, missionRunning, planPlanning, missionPlanning]}
        board={null}
        inspectedTaskRef={{ chatId: 'plan-smart-run' }}
        filePreview={filePreview}
        onReloadBoard={vi.fn(async () => undefined)}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onCloseTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )
    expect(screen.getByTestId('bot-modal-tab-mission')).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByTestId('bot-modal-tab-plan'))
    expect(screen.getByTestId('bot-modal-tab-plan')).toHaveAttribute('aria-selected', 'true')

    // 打开 planning 复合卡（即便按 missionChatId 打开）自动落入来源 Plan
    rerender(
      <BotWorkspaceModals
        connection={null}
        connectionOpen={false}
        canWrite
        hostDeviceId="dev-1"
        hostOffline={false}
        devices={[]}
        subtaskList={[planRunning, missionRunning, planPlanning, missionPlanning]}
        board={null}
        inspectedTaskRef={{ chatId: 'miss-smart-draft' }}
        filePreview={filePreview}
        onReloadBoard={vi.fn(async () => undefined)}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onCloseTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )
    expect(screen.getByTestId('bot-modal-tab-plan')).toHaveAttribute('aria-selected', 'true')
  })

  it('分叉 2A：BotSubtaskModal 解耦主 Turn 与后台子任务，主 Turn 空闲时显示「发送指令」并隐藏主 Turn 停止按钮', async () => {
    const mock = makeMockConnection()
    const idleWithBgTask: HostAgentTaskDigest = {
      chatId: 'taskbgonly01',
      title: '后台子任务运行中的空闲主会话',
      engine: 'agy',
      projectPath: '/workspace/starhive',
      turnState: 'idle',
      runningSubagents: 2,
      updatedAt: '2026-12-30T08:00:00.000Z',
    }
    const idleSummary: ChatSummary = {
      ...LIVE_SUMMARY_A,
      chatId: 'taskbgonly01',
      title: idleWithBgTask.title,
      turnState: 'idle',
      runningSubagents: 2,
      runningBgTasks: 0,
    }

    render(
      <BotSubtaskModal
        connection={mock.connection}
        connectionOpen
        canWrite
        hostDeviceId="dev-1"
        hostOffline={false}
        task={idleWithBgTask}
        liveSummary={idleSummary}
        decisions={[]}
        confirmation={undefined}
        onReloadBoard={vi.fn(async () => undefined)}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mock.subscribeChat).toHaveBeenCalledWith('dev-1', 'taskbgonly01', 0)
    })

    act(() => {
      mock.emit({
        type: 'chat-subscribed',
        deviceId: 'dev-1',
        chatId: 'taskbgonly01',
        subscriptionId: 'sub-bg-1',
        summary: idleSummary,
        replayTo: 2,
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskbgonly01',
        seq: 1,
        event: {
          type: 'tool_call',
          id: 'sub-1',
          name: 'invoke_subagent',
          kind: 'task',
          status: 'running',
          summary: '排查日志 A',
          childRef: 'ref-a',
        },
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskbgonly01',
        seq: 2,
        event: {
          type: 'tool_call',
          id: 'sub-2',
          name: 'invoke_subagent',
          kind: 'task',
          status: 'running',
          summary: '排查日志 B',
          childRef: 'ref-b',
        },
      })
      mock.emit({ type: 'chat-live', deviceId: 'dev-1', chatId: 'taskbgonly01' })
    })

    // 主 Turn 空闲但后台有 2 个子任务运行中：显示「发送指令」、隐藏「停止」主 Turn、placeholder 温和提示
    expect(screen.getByTestId('bot-subtask-send-btn').textContent).toBe('发送指令')
    expect(screen.queryByTestId('bot-subtask-stop-btn')).toBeNull()
    expect(screen.getByLabelText('向子任务发送补充指令')).toHaveAttribute(
      'placeholder',
      '后台仍有 2 个子任务运行中，可直接发送新指令（Enter 发送，Shift+Enter 换行）…',
    )

    // 当主 Turn 切为 running 时：切换为「插话发送」并显示「停止」按钮
    act(() => {
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'taskbgonly01',
        seq: 3,
        event: { type: 'turn_state', state: 'running', turnId: 'turn-live-1' },
      })
    })
    expect(screen.getByTestId('bot-subtask-send-btn').textContent).toBe('插话发送')
    expect(screen.getByTestId('bot-subtask-stop-btn')).toBeTruthy()
  })
})
