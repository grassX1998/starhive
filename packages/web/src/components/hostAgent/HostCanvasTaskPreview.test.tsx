import type { ChatSummary, HostAgentTaskDigest } from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import type { ConnectionEvent } from '../../conn/types'
import { HostCanvasTaskPreview } from './HostCanvasTaskPreview'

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
    engine: 'claude' as const,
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
  engine: 'claude',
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
  engine: 'claude',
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
    expect(screen.getByText('最新流式进展：单测已全部通过。')).toBeTruthy()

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
})
