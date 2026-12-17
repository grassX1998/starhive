import type { ChatSummary, Project } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { projectKey } from '../../state/projects'
import { makeDevice } from '../../test/fixtures'
import { TaskArchiveDialog } from '../chat/TaskArchiveDialog'
import { TaskContextBar } from '../chat/TaskContextBar'
import { SidebarProjectItem } from '../sidebar/SidebarProjectItem'
import { resolveSubtasksForParent } from '../../state/subtaskGraph'
import { selectSidebarTaskQueue } from '../sidebar/taskQueue'
import { SubtaskViewer } from './SubtaskViewer'
import { TaskInspectorPanel } from './TaskInspectorPanel'

function makeProject(deviceId: string, path: string): Project {
  return { deviceId, path, addedAt: '2026-11-25T00:00:00.000Z' }
}

describe('TaskInspectorPanel 与跨项目 Subtask 去中心化追踪', () => {
  const devA = makeDevice({ deviceId: 'dev-a', hostname: 'hub-node', status: 'online' })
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

    // 目标项目侧栏默认折叠「Subtasks · 跨项目托管 (1)」，展开后可点击「跳转到父 Task」
    const onJumpToParentTask = vi.fn()
    const onActivateProjectChat = vi.fn()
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
        altPrefix="⌥"
        sessionOrder={undefined}
        onSetExpanded={vi.fn()}
        onActivateProject={vi.fn()}
        onActivateProjectChat={onActivateProjectChat}
        onJumpToParentTask={onJumpToParentTask}
        onProjectMenu={vi.fn()}
      />,
    )
    const toggle = screen.getByRole('button', { name: /Subtasks · 跨项目托管 \(1\)/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('更新 SDK')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(within(document.body).getByText('更新 SDK')).toBeInTheDocument()
    expect(within(document.body).getByText('↑ starhive')).toBeInTheDocument()

    const jumpBtn = screen.getByRole('button', { name: /跳转到父 Task/ })
    fireEvent.click(jumpBtn)
    expect(onJumpToParentTask).toHaveBeenCalledWith(keyA, 't-parent')
    expect(onActivateProjectChat).not.toHaveBeenCalled()
  })

  it('父 Task 视角：提供编辑器内只读下钻（过程 + Diff）与直接归档子任务快捷按钮', () => {
    const onInspectSubtask = vi.fn()
    const onRequestArchiveSubtask = vi.fn()
    const onOpenProjectChat = vi.fn()
    render(
      <TaskInspectorPanel
        deviceId="dev-a"
        activeChat={parentTask}
        allDevices={[devA, devB]}
        allProjectChats={allProjectChats}
        onInspectSubtask={onInspectSubtask}
        onRequestArchiveSubtask={onRequestArchiveSubtask}
        onOpenProjectChat={onOpenProjectChat}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '只读查看' }))
    expect(onInspectSubtask).toHaveBeenCalledWith(expect.objectContaining({ targetChatId: 't-child-1' }), 'process')
    expect(onOpenProjectChat).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '查看 Diff' }))
    expect(onInspectSubtask).toHaveBeenCalledWith(expect.objectContaining({ targetChatId: 't-child-1' }), 'diff')

    fireEvent.click(screen.getByRole('button', { name: '归档' }))
    expect(onRequestArchiveSubtask).toHaveBeenCalledWith(keyB, childSubtask)

    fireEvent.click(screen.getByRole('button', { name: '打开项目' }))
    expect(onOpenProjectChat).toHaveBeenCalledWith(keyB, 't-child-1')
  })

  it('父 Task 视角：运行中的子任务提供停止快捷按钮，空闲子任务不展示停止按钮', () => {
    const onInterruptSubtask = vi.fn()
    const runningChild: ChatSummary = {
      ...childSubtask,
      turnState: 'running',
      pendingApprovals: 0,
    }
    const { rerender } = render(
      <TaskInspectorPanel
        deviceId="dev-a"
        activeChat={parentTask}
        allDevices={[devA, devB]}
        allProjectChats={{ [keyA]: [parentTask], [keyB]: [runningChild] }}
        onInterruptSubtask={onInterruptSubtask}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    expect(onInterruptSubtask).toHaveBeenCalledWith(expect.objectContaining({ targetChatId: 't-child-1' }))

    rerender(
      <TaskInspectorPanel
        deviceId="dev-a"
        activeChat={parentTask}
        allDevices={[devA, devB]}
        allProjectChats={{ [keyA]: [parentTask], [keyB]: [{ ...childSubtask, turnState: 'idle', pendingApprovals: 0 }] }}
        onInterruptSubtask={onInterruptSubtask}
      />,
    )
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
  })

  it('SubtaskViewer：右侧编辑器内只读展示对话过程与变更 Diff，不切离父 Task 且无输入框', async () => {
    const fakeConn = {
      chatHistory: vi.fn().mockResolvedValue({
        events: [
          {
            seq: 1,
            event: {
              type: 'message',
              message: { id: 'm1', role: 'user', text: '同步 SDK 类型字段', at: '2026-11-25T01:00:00Z' },
            },
          },
          {
            seq: 2,
            event: {
              type: 'message',
              message: { id: 'm2', role: 'assistant', text: '已完成 SDK 字段补齐与单测', at: '2026-11-25T01:02:00Z' },
            },
          },
        ],
        hasMore: false,
      }),
      gitDiffBranch: vi.fn().mockResolvedValue({
        baseRef: 'main',
        aheadCommits: [],
        files: [{ path: 'src/types.ts', status: 'modified', additions: 2, deletions: 1 }],
      }),
      gitStatus: vi.fn().mockResolvedValue({ branch: 'task/sdk', changes: [] }),
      gitDiffBase: vi.fn().mockResolvedValue('export const version = 1\n'),
      readFile: vi.fn().mockResolvedValue({ content: 'export const version = 2\nexport const ok = true\n' }),
    } as unknown as UiConnection

    const baseDoc = {
      kind: 'subtask' as const,
      id: 'subtask:dev-b:t-child-1',
      path: 'subtask:dev-b:t-child-1',
      name: '更新 SDK',
      targetNodeId: 'dev-b',
      targetChatId: 't-child-1',
      targetProjectKey: keyB,
      targetProjectName: 'sdk',
      targetProjectPath: '/work/sdk',
      worktreePath: '/wt/sdk/t-child-1',
      branch: 'task/sdk',
      baseBranch: 'main',
      engine: 'claude' as const,
      viewTab: 'process' as const,
    }

    const { rerender } = render(
      <SubtaskViewer
        connection={fakeConn}
        connectionOpen
        doc={baseDoc}
        liveSummary={childSubtask}
        online
        refreshSeq={0}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('已完成 SDK 字段补齐与单测')).toBeInTheDocument()
    })
    expect(screen.getByText(/严格只读托管/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    const processScroller = screen.getByLabelText('Subtask 执行记录')
    expect(processScroller).toHaveAttribute('tabindex', '0')
    expect(processScroller.className).toContain('ed-child-scroll')

    rerender(
      <SubtaskViewer
        connection={fakeConn}
        connectionOpen
        doc={{ ...baseDoc, viewTab: 'diff' }}
        liveSummary={childSubtask}
        online
        refreshSeq={0}
      />,
    )

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /src\/types\.ts/ })).toBeInTheDocument()
      expect(screen.getByText(/export const version = 2/)).toBeInTheDocument()
    })
    const diffScroller = screen.getByLabelText('Subtask 变更 Diff')
    expect(diffScroller).toHaveAttribute('tabindex', '0')
    expect(diffScroller.className).toContain('subtask-diff-scroll')
  })

  it('TaskArchiveDialog：归档含未合并/运行中 Subtask 的父 Task 时默认勾选一并归档，确认后先归档子任务再归档父任务；取消勾选则仅归档父任务', async () => {
    const archiveTask = vi.fn(async (_dev: string, chatId: string, force?: boolean) => {
      if (chatId === 't-child-1' && force !== true) {
        return {
          archived: false as const,
          blocked: {
            reason: 'not_merged' as const,
            branch: 'task/sdk',
            baseBranch: 'main',
            dirtyFiles: 1,
            unpushedCommits: 0,
          },
        }
      }
      return {
        archived: true as const,
        reason: force ? ('abandoned' as const) : ('merged' as const),
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      }
    })
    const fakeConn = {
      gitMergeCheck: vi.fn().mockResolvedValue({
        isAncestor: true,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc123',
        hasCommits: true,
      }),
      archiveTask,
    } as unknown as UiConnection

    const rollup = resolveSubtasksForParent({
      parentNodeId: 'dev-a',
      parentChat: parentTask,
      allProjectChats,
      devices: [devA, devB],
    })
    const onOpenSubtask = vi.fn()
    const onCancel = vi.fn()
    const onArchived = vi.fn()
    const onSubtasksArchived = vi.fn()

    const { unmount } = render(
      <TaskArchiveDialog
        connection={fakeConn}
        deviceId="dev-a"
        chat={parentTask}
        terminalCount={0}
        sharedForkCount={0}
        subtaskRollup={rollup}
        onOpenSubtask={onOpenSubtask}
        onSubtasksArchived={onSubtasksArchived}
        onCancel={onCancel}
        onArchived={onArchived}
      />,
    )

    const warnRegion = await screen.findByRole('region', { name: '未归档关联 Subtask 提醒' })
    expect(within(warnRegion).getByText('待审批')).toBeInTheDocument()

    const cascadeCheckbox = within(warnRegion).getByRole('checkbox', {
      name: /同时归档并回收以上 1 个关联 Subtask/,
    })
    expect(cascadeCheckbox).toBeChecked()

    // 未勾选子任务风险确认前，归档提交按钮保持禁用。
    const submitBtn = screen.getByRole('button', { name: /归档并回收工作区/ })
    expect(submitBtn).toBeDisabled()

    const riskCheckbox = within(warnRegion).getByRole('checkbox', {
      name: /我确认放弃未合并改动，强制归档并清理以上运行中或未合并的子任务/,
    })
    fireEvent.click(riskCheckbox)
    expect(submitBtn).toBeEnabled()

    // 点击子任务「查看」关闭弹窗并跳转。
    fireEvent.click(within(warnRegion).getByRole('button', { name: '查看' }))
    expect(onCancel).toHaveBeenCalled()
    expect(onOpenSubtask).toHaveBeenCalledWith(keyB, 't-child-1')

    // 点击提交：先尝试普通归档子任务遇 blocked 后自动强制归档子任务，再归档父任务。
    fireEvent.click(submitBtn)
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1))
    expect(archiveTask).toHaveBeenNthCalledWith(1, 'dev-b', 't-child-1', false)
    expect(archiveTask).toHaveBeenNthCalledWith(2, 'dev-b', 't-child-1', true)
    expect(archiveTask).toHaveBeenNthCalledWith(3, 'dev-a', 't-parent', false)
    expect(onSubtasksArchived).toHaveBeenCalledWith([
      { nodeId: 'dev-b', projectKey: keyB, chatId: 't-child-1' },
    ])
    expect(onArchived).toHaveBeenCalledWith(
      expect.objectContaining({ archived: true }),
      { archivedSubtasks: [{ nodeId: 'dev-b', projectKey: keyB, chatId: 't-child-1' }] },
    )
    unmount()

    // 取消勾选「同时归档」后，仅归档父 Task，不触发子任务 archiveTask。
    archiveTask.mockClear()
    onArchived.mockClear()
    render(
      <TaskArchiveDialog
        connection={fakeConn}
        deviceId="dev-a"
        chat={parentTask}
        terminalCount={0}
        sharedForkCount={0}
        subtaskRollup={rollup}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )
    const warnRegion2 = await screen.findByRole('region', { name: '未归档关联 Subtask 提醒' })
    fireEvent.click(
      within(warnRegion2).getByRole('checkbox', { name: /同时归档并回收以上 1 个关联 Subtask/ }),
    )
    expect(within(warnRegion2).getByText(/本次仅归档父 Task/)).toBeInTheDocument()
    fireEvent.click(
      within(warnRegion2).getByRole('checkbox', {
        name: /已知晓存在运行中或未合并的子任务，仍继续归档父 Task/,
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: /归档并回收工作区/ }))
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1))
    expect(archiveTask).toHaveBeenCalledTimes(1)
    expect(archiveTask).toHaveBeenCalledWith('dev-a', 't-parent', false, { archiveSubtasks: false })
  })

  it('TaskArchiveDialog：关联 Subtask 均已合并时默认一键连同父 Task 归档；子任务失败时阻断父 Task 归档并支持重试', async () => {
    const mergedChild: ChatSummary = {
      ...childSubtask,
      pendingApprovals: 0,
      remoteStatus: {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/sdk',
        branch: 'task/sdk',
        baseBranch: 'main',
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        mergedIntoBase: true,
        syncedAt: '2026-11-25T01:05:00.000Z',
      },
    }
    const rollup = resolveSubtasksForParent({
      parentNodeId: 'dev-a',
      parentChat: parentTask,
      allProjectChats: { [keyA]: [parentTask], [keyB]: [mergedChild] },
      devices: [devA, devB],
    })

    let childAttempts = 0
    const archiveTask = vi.fn(async (_dev: string, chatId: string) => {
      if (chatId === 't-child-1' && childAttempts === 0) {
        childAttempts += 1
        throw new Error('network hiccup')
      }
      return {
        archived: true as const,
        reason: 'merged' as const,
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      }
    })
    const fakeConn = {
      gitMergeCheck: vi.fn().mockResolvedValue({
        isAncestor: true,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc123',
        hasCommits: true,
      }),
      archiveTask,
    } as unknown as UiConnection
    const onArchived = vi.fn()

    render(
      <TaskArchiveDialog
        connection={fakeConn}
        deviceId="dev-a"
        chat={parentTask}
        terminalCount={0}
        sharedForkCount={0}
        subtaskRollup={rollup}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    const region = await screen.findByRole('region', { name: '未归档关联 Subtask 提醒' })
    expect(within(region).getByText(/将随父 Task 一并归档/)).toBeInTheDocument()
    const submitBtn = screen.getByRole('button', { name: '归档并回收工作区' })
    // 全部已合并时无需额外风险确认，直接可点击
    expect(submitBtn).toBeEnabled()

    // 首次提交子任务失败 -> 父任务不应被归档
    fireEvent.click(submitBtn)
    expect(await screen.findByText(/有 1 个关联子任务归档失败，父 Task 暂未归档/)).toBeInTheDocument()
    expect(archiveTask).toHaveBeenCalledTimes(1)
    expect(archiveTask).toHaveBeenCalledWith('dev-b', 't-child-1', false)
    expect(onArchived).not.toHaveBeenCalled()

    // 重试后子任务与父任务均成功归档
    fireEvent.click(submitBtn)
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1))
    expect(archiveTask).toHaveBeenNthCalledWith(2, 'dev-b', 't-child-1', false)
    expect(archiveTask).toHaveBeenNthCalledWith(3, 'dev-a', 't-parent', false)
  })

  it('已手动归档的 Subtask 在在线设备完成列表加载后不再误报为「离线 / 未归档」', () => {
    const rollup = resolveSubtasksForParent({
      parentNodeId: 'dev-a',
      parentChat: parentTask,
      allProjectChats: { [keyA]: [parentTask] },
      allDeviceChats: { 'dev-a': [parentTask], 'dev-b': [] },
      loadedDeviceIds: new Set(['dev-a', 'dev-b']),
      devices: [devA, devB],
    })

    expect(rollup.items).toHaveLength(1)
    expect(rollup.items[0]?.archived).toBe(true)
    expect(rollup.items[0]?.status).toBe('finished')
    expect(rollup.offline).toBe(0)

    // TaskInspectorPanel 显示「已归档」而非「节点离线」
    render(
      <TaskInspectorPanel
        deviceId="dev-a"
        activeChat={parentTask}
        allDevices={[devA, devB]}
        allProjectChats={{ [keyA]: [parentTask] }}
        allDeviceChats={{ 'dev-a': [parentTask], 'dev-b': [] }}
        loadedChatDevices={new Set(['dev-a', 'dev-b'])}
      />,
    )
    expect(screen.getByText(/已归档/)).toBeInTheDocument()
    expect(screen.queryByText(/节点离线/)).not.toBeInTheDocument()
  })

  it('主目录普通会话派发跨项目 Subtask 后：TaskInspectorPanel、TaskContextBar 与级联归档均正常工作', async () => {
    const mainSession: ChatSummary = {
      chatId: 's-main',
      engine: 'agy',
      cwd: '/work/starhive',
      mode: 'default',
      title: 'Create Sentry Skill',
      kind: 'session',
      turnState: 'idle',
      pendingApprovals: 0,
      subtasks: [
        {
          linkId: 'sub_main_1',
          target: { nodeId: 'dev-b', chatId: 't-sub-main-1', projectPath: '/work/sdk' },
          relation: 'subtask',
          goal: '同步 SDK 字段',
          idempotencyKey: 'idem-main-1',
          createdAt: '2026-11-25T00:00:00.000Z',
          snapshot: { title: '更新 SDK', branch: 'task/sdk' },
        },
      ],
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T01:00:00.000Z',
      lastSeq: 5,
    }
    const mergedSub: ChatSummary = {
      ...childSubtask,
      chatId: 't-sub-main-1',
      pendingApprovals: 0,
      parentTask: {
        ...childSubtask.parentTask!,
        linkId: 'sub_main_1',
        parent: { nodeId: 'dev-a', chatId: 's-main', projectPath: '/work/starhive' },
        parentTitle: 'Create Sentry Skill',
      },
      remoteStatus: {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/sdk',
        branch: 'task/sdk',
        baseBranch: 'main',
        mergedIntoBase: true,
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        syncedAt: '2026-11-25T01:10:00.000Z',
      },
    }
    const chatsMap = {
      [keyA]: [mainSession],
      [keyB]: [mergedSub],
    }
    const rollup = resolveSubtasksForParent({
      parentNodeId: 'dev-a',
      parentChat: mainSession,
      allProjectChats: chatsMap,
      devices: [devA, devB],
    })

    // 1. TaskContextBar 为主目录会话展示跨项目子任务入口
    const onOpenTaskPanel = vi.fn()
    const { unmount: unmountBar } = render(
      <TaskContextBar
        connection={null}
        connectionOpen={true}
        deviceOnline={true}
        deviceId="dev-a"
        chat={mainSession}
        subtaskRollup={rollup}
        onOpenTaskPanel={onOpenTaskPanel}
        onRequestArchive={vi.fn()}
      />,
    )
    expect(screen.getByText('主目录')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '1 个子任务' }))
    expect(onOpenTaskPanel).toHaveBeenCalledTimes(1)
    unmountBar()

    // 2. TaskInspectorPanel 不再显示空态，而是展示主目录会话 + 跨项目 SUBTASKS
    const { unmount: unmountPanel } = render(
      <TaskInspectorPanel
        deviceId="dev-a"
        activeChat={mainSession}
        allDevices={[devA, devB]}
        allProjectChats={chatsMap}
      />,
    )
    expect(screen.getByText('当前主目录会话')).toBeInTheDocument()
    expect(screen.getByText('跨项目 SUBTASKS')).toBeInTheDocument()
    expect(screen.getByText('更新 SDK')).toBeInTheDocument()
    unmountPanel()

    // 3. TaskArchiveDialog 对主目录会话先归档 Subtask，再走 closeChat + chatArchive（而非 task.archive）
    const archiveTask = vi.fn().mockResolvedValue({
      archived: true,
      reason: 'merged',
      cleanup: { worktreeRemoved: true, branchDeleted: true, terminalsKilled: 0, sharedByOthers: false },
    })
    const closeChat = vi.fn().mockResolvedValue(undefined)
    const chatArchive = vi.fn().mockResolvedValue(undefined)
    const fakeConn = { archiveTask, closeChat, chatArchive } as unknown as UiConnection
    const onArchived = vi.fn()

    render(
      <TaskArchiveDialog
        connection={fakeConn}
        deviceId="dev-a"
        chat={mainSession}
        terminalCount={0}
        sharedForkCount={0}
        subtaskRollup={rollup}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    expect(screen.getByText('归档主目录会话')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '归档会话' }))
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1))
    expect(archiveTask).toHaveBeenCalledTimes(1)
    expect(archiveTask).toHaveBeenCalledWith('dev-b', 't-sub-main-1', false)
    expect(closeChat).toHaveBeenCalledWith('dev-a', 's-main')
    expect(chatArchive).toHaveBeenCalledWith('dev-a', 's-main', true)
  })

  it('非 Git Task 与 Subtask（无 worktree）均展示工作区模式与归档按钮，已归档或已清理时隐藏', () => {
    const onRequestArchive = vi.fn()
    const onRequestArchiveSubtask = vi.fn()
    const nonGitSubtask: ChatSummary = {
      ...childSubtask,
      chatId: 't-nongit-sub',
      cwd: '/work/notes',
      projectPath: '/work/notes',
      workspace: { mode: 'inplace', rootPath: '/work/notes', vcsKind: 'non-git' },
    }
    delete nonGitSubtask.worktree

    const nonGitParent: ChatSummary = {
      ...parentTask,
      chatId: 't-nongit-parent',
      cwd: '/wt/copy/t-nongit-parent',
      projectPath: '/work/docs',
      workspace: { mode: 'copy', rootPath: '/wt/copy/t-nongit-parent', vcsKind: 'non-git' },
      subtasks: [
        {
          linkId: 'sub_ng',
          target: { nodeId: 'dev-b', chatId: 't-nongit-sub', projectPath: '/work/notes' },
          relation: 'subtask',
          goal: '同步非 Git 文档',
          idempotencyKey: 'idem-ng',
          createdAt: '2026-11-25T00:00:00.000Z',
          snapshot: { title: '同步文档' },
        },
      ],
    }
    delete nonGitParent.worktree

    const keyNotes = projectKey('dev-b', '/work/notes')
    const { rerender } = render(
      <TaskInspectorPanel
        deviceId="dev-a"
        activeChat={nonGitParent}
        allDevices={[devA, devB]}
        allProjectChats={{ [keyA]: [nonGitParent], [keyNotes]: [nonGitSubtask] }}
        onRequestArchive={onRequestArchive}
        onRequestArchiveSubtask={onRequestArchiveSubtask}
      />,
    )

    expect(screen.getByText('副本隔离')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '归档 Task' }))
    expect(onRequestArchive).toHaveBeenCalledWith(nonGitParent)

    fireEvent.click(screen.getByRole('button', { name: '归档' }))
    expect(onRequestArchiveSubtask).toHaveBeenCalledWith(keyNotes, nonGitSubtask)

    // 已清理（workspace.cleanedAt 存在）时隐藏归档按钮，同时验证 inplace 显示「主目录」
    const cleanedInplace: ChatSummary = {
      ...nonGitParent,
      subtasks: [],
      workspace: {
        mode: 'inplace',
        rootPath: '/work/docs',
        vcsKind: 'non-git',
        cleanedAt: '2026-11-26T00:00:00.000Z',
      },
    }
    rerender(
      <TaskInspectorPanel
        deviceId="dev-a"
        activeChat={cleanedInplace}
        allDevices={[devA, devB]}
        onRequestArchive={onRequestArchive}
      />,
    )
    expect(screen.getByText('主目录')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '归档 Task' })).toBeNull()
  })
})
