import type { ChatSummary, Project } from '@starhive/protocol'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { projectKey } from '../../state/projects'
import { makeDevice } from '../../test/fixtures'
import { SidebarProjectItem } from '../sidebar/SidebarProjectItem'
import { selectSidebarTaskQueue } from '../sidebar/taskQueue'
import { TaskInspectorPanel } from './TaskInspectorPanel'

function makeProject(deviceId: string, path: string): Project {
  return { deviceId, path, addedAt: '2026-11-25T00:00:00.000Z' }
}

describe('TaskInspectorPanel 与跨项目 Subtask 去中心化追踪', () => {
  const devA = makeDevice({ deviceId: 'dev-a', hostname: 'glu-server', status: 'online' })
  const devB = makeDevice({ deviceId: 'dev-b', hostname: 'dev-box', status: 'online' })
  const keyA = projectKey('dev-a', '/work/starhive')
  const keyB = projectKey('dev-b', '/work/sdk')

  const parentTask: ChatSummary = {
    chatId: 't-parent',
    engine: 'claude',
    cwd: '/wt/starhive/t-parent',
    mode: 'default',
    title: '支持跨项目 Subtask',
    kind: 'task',
    projectPath: '/work/starhive',
    worktree: { path: '/wt/starhive/t-parent', branch: 'task/cross', baseBranch: 'main', managed: true },
    turnState: 'idle',
    pendingApprovals: 0,
    subtasks: [
      {
        linkId: 'sub_1',
        target: { nodeId: 'dev-b', chatId: 't-child-1', projectPath: '/work/sdk' },
        relation: 'subtask',
        goal: '同步 SDK 字段',
        idempotencyKey: 'idem-1',
        createdAt: '2026-11-25T00:00:00.000Z',
        snapshot: { title: '更新 SDK', branch: 'task/sdk' },
      },
    ],
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T01:00:00.000Z',
    lastSeq: 5,
  }

  const childSubtask: ChatSummary = {
    chatId: 't-child-1',
    engine: 'claude',
    cwd: '/wt/sdk/t-child-1',
    mode: 'default',
    title: '更新 SDK',
    kind: 'task',
    projectPath: '/work/sdk',
    worktree: { path: '/wt/sdk/t-child-1', branch: 'task/sdk', baseBranch: 'main', managed: true },
    turnState: 'idle',
    pendingApprovals: 1,
    parentTask: {
      linkId: 'sub_1',
      parent: { nodeId: 'dev-a', chatId: 't-parent', projectPath: '/work/starhive' },
      ancestors: [],
      depth: 1,
      relation: 'subtask',
      goal: '同步 SDK 字段',
      idempotencyKey: 'idem-1',
      parentTitle: '支持跨项目 Subtask',
      createdAt: '2026-11-25T00:00:00.000Z',
    },
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T01:05:00.000Z',
    lastSeq: 3,
  }

  const allProjectChats = {
    [keyA]: [parentTask],
    [keyB]: [childSubtask],
  }

  it('父 Task 视角：右侧 Task 状态面板聚合跨项目 Subtask，支持只读跳转与同步回父对话', () => {
    const onOpenProjectChat = vi.fn()
    const onSyncSubtaskSummary = vi.fn()
    render(
      <TaskInspectorPanel
        deviceId="dev-a"
        activeChat={parentTask}
        allDevices={[devA, devB]}
        allProjectChats={allProjectChats}
        onOpenProjectChat={onOpenProjectChat}
        onSyncSubtaskSummary={onSyncSubtaskSummary}
      />,
    )

    expect(screen.getByText('当前 TASK 交付态')).toBeInTheDocument()
    expect(screen.getByText('跨项目 SUBTASKS')).toBeInTheDocument()
    expect(screen.getByText('1 待处理 / 1')).toBeInTheDocument()
    expect(screen.getByText('更新 SDK')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '只读查看' }))
    expect(onOpenProjectChat).toHaveBeenCalledWith(keyB, 't-child-1')

    fireEvent.click(screen.getByRole('button', { name: '同步到父对话' }))
    expect(onSyncSubtaskSummary).toHaveBeenCalledWith(expect.stringContaining('get_subtask_detail'))
  })

  it('Subtask 视角：展示严格只读托管卡片与返回父 Task 入口', () => {
    const onOpenProjectChat = vi.fn()
    render(
      <TaskInspectorPanel
        deviceId="dev-b"
        activeChat={childSubtask}
        allDevices={[devA, devB]}
        allProjectChats={allProjectChats}
        onOpenProjectChat={onOpenProjectChat}
      />,
    )

    expect(screen.getByText('严格只读 SUBTASK')).toBeInTheDocument()
    expect(screen.getByText('支持跨项目 Subtask')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '返回父 Task' }))
    expect(onOpenProjectChat).toHaveBeenCalledWith(keyA, 't-parent')
  })

  it('左侧优先队列不独立刷屏 Subtask，且子任务待审批会把父 Task 提权到待处理；目标项目默认折叠 Subtasks 分组', () => {
    const queue = selectSidebarTaskQueue({
      groups: [
        {
          device: devA,
          groups: [{ key: keyA, path: '/work/starhive', project: makeProject('dev-a', '/work/starhive'), sessions: [] }],
          loose: [],
          suggestions: [],
        },
        {
          device: devB,
          groups: [{ key: keyB, path: '/work/sdk', project: makeProject('dev-b', '/work/sdk'), sessions: [] }],
          loose: [],
          suggestions: [],
        },
      ],
      projectChats: allProjectChats,
      scope: 'tasks',
    })

    // 队列里只出现父 Task，不单独出现 Subtask，且父 Task 被提权到 attention
    expect(queue.items).toHaveLength(1)
    expect(queue.items[0]?.chat.chatId).toBe('t-parent')
    expect(queue.items[0]?.bucket).toBe('attention')
    expect(queue.items[0]?.attentionKind).toBe('subtask_attention')

    // 目标项目侧栏默认折叠「Subtasks · 跨项目托管 (1)」
    render(
      <SidebarProjectItem
        item={{ key: keyB, path: '/work/sdk', project: makeProject('dev-b', '/work/sdk'), sessions: [] }}
        device={devB}
        offline={false}
        selected={false}
        duplicate={false}
        marks={[]}
        chats={[childSubtask]}
        expanded
        activeChatId={null}
        canCreateSession
        createMenuOpen={false}
        altPrefix="⌥"
        sessionOrder={undefined}
        onSetExpanded={vi.fn()}
        onActivateProject={vi.fn()}
        onProjectMenu={vi.fn()}
      />,
    )
    const toggle = screen.getByRole('button', { name: /Subtasks · 跨项目托管 \(1\)/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('更新 SDK')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(within(document.body).getByText('更新 SDK')).toBeInTheDocument()
  })
})
