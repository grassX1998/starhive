import type { ChatSummary, Project } from '@starhive/protocol'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ConnectionError, type ConnectionEvent, type UiConnection } from '../../conn/UiConnection'
import { projectKey } from '../../state/projects'
import { makeDevice } from '../../test/fixtures'
import { Sidebar } from '../Sidebar'
import { ScmView } from '../editor/ScmView'
import { TaskArchiveDialog } from './TaskArchiveDialog'
import { TaskDraftView } from './TaskDraftView'

function makeTaskChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 't-1',
    engine: 'claude',
    cwd: '/wt/starhive/feat-1',
    mode: 'default',
    title: '实现 Worktree 隔离',
    kind: 'task',
    projectPath: '/home/alpha/starhive',
    worktree: {
      path: '/wt/starhive/feat-1',
      branch: 'feat/worktree',
      baseBranch: 'main',
      managed: true,
    },
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:01:00.000Z',
    lastSeq: 3,
    ...overrides,
  }
}

describe('TaskDraftView & WorktreeSetupCard', () => {
  it('发送第一条消息时才调用 task.create，支持实时 5 阶段进度与取消回滚', async () => {
    let emit: ((event: ConnectionEvent) => void) | undefined
    let resolveCreate: ((res: { chatId: string; worktree: { path: string; branch: string; baseBranch: string } }) => void) | undefined

    const connection = {
      subscribe: (listener: (event: ConnectionEvent) => void) => {
        emit = listener
        return () => undefined
      },
      gitBranches: vi.fn(async () => ({
        current: 'main',
        branches: [
          { name: 'main', current: true },
          { name: 'dev', current: false },
        ],
      })),
      createTask: vi.fn(
        () =>
          new Promise(resolve => {
            resolveCreate = resolve
          }),
      ),
      cancelTaskSetup: vi.fn(async () => ({ cancelled: true })),
    } as unknown as UiConnection

    const onCreated = vi.fn()
    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/starhive"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'git', 'chat'],
          tools: { claude: true, codex: false },
        })}
        onDismiss={vi.fn()}
        onCreated={onCreated}
        onNotice={vi.fn()}
      />,
    )

    const baseSelect = await screen.findByRole('combobox')
    expect(baseSelect).toHaveValue('main')
    expect(connection.createTask).not.toHaveBeenCalled()

    const textarea = screen.getByPlaceholderText(/描述这项任务的目标/)
    fireEvent.change(textarea, { target: { value: '修复认证流程' } })
    fireEvent.click(screen.getByRole('button', { name: '发送并创建 Task' }))

    await waitFor(() => expect(connection.createTask).toHaveBeenCalledTimes(1))
    const callBody = (connection.createTask as ReturnType<typeof vi.fn>).mock.calls[0]![1] as {
      opId: string
      initialInput: { text: string }
    }
    expect(callBody.initialInput.text).toBe('修复认证流程')

    act(() => {
      emit?.({
        type: 'task-setup-progress',
        deviceId: 'd-1',
        opId: callBody.opId,
        phase: 'running',
        stages: [
          { id: 'fetch', status: 'skipped' },
          { id: 'checkout', status: 'done', detail: 'feat/fix-auth' },
          { id: 'files', status: 'done', detail: '已复制 2 个文件' },
          { id: 'setup-script', status: 'running', tail: ['installing deps...'] },
          { id: 'agent', status: 'pending' },
        ],
        branch: 'feat/fix-auth',
      })
    })
    expect(await screen.findByText('installing deps...')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '取消并回滚' }))
    expect(connection.cancelTaskSetup).toHaveBeenCalledWith('d-1', callBody.opId)

    resolveCreate?.({
      chatId: 't-new',
      worktree: { path: '/wt/feat', branch: 'feat/fix-auth', baseBranch: 'main' },
    })
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('t-new', 'claude'))
  })

  it('非 Git 仓库自动退回 Session 模式并直接新建普通对话', async () => {
    const connection = {
      subscribe: () => () => undefined,
      gitBranches: vi.fn(async () => {
        throw new ConnectionError('NOT_FOUND', 'not a git repository')
      }),
      createChat: vi.fn(async () => ({ chatId: 'c-plain' })),
      sendChatV3: vi.fn(async () => undefined),
    } as unknown as UiConnection

    const onCreated = vi.fn()
    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/plain-dir"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'git', 'chat'],
          tools: { claude: true, codex: false },
        })}
        onDismiss={vi.fn()}
        onCreated={onCreated}
        onNotice={vi.fn()}
      />,
    )

    expect(await screen.findByText(/当前目录不是 Git 仓库/)).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText(/描述这项任务的目标/), {
      target: { value: '整理目录结构' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送并开始对话' }))

    await waitFor(() =>
      expect(connection.createChat).toHaveBeenCalledWith('d-1', 'claude', '/home/alpha/plain-dir'),
    )
    expect(connection.sendChatV3).toHaveBeenCalledWith(
      'd-1',
      'c-plain',
      expect.objectContaining({ input: { kind: 'prompt', text: '整理目录结构' } }),
    )
    expect(onCreated).toHaveBeenCalledWith('c-plain', 'claude')
  })
})

describe('TaskArchiveDialog', () => {
  it('已合并 Task 展示回收清单并执行一键归档', async () => {
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        merged: true,
        isAncestor: true,
        dirtyFiles: 0,
        unpushedCommits: 0,
      })),
      archiveTask: vi.fn(async () => ({
        archived: true as const,
        reason: 'merged' as const,
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 2,
          sharedByOthers: false,
        },
      })),
    } as unknown as UiConnection
    const onArchived = vi.fn()

    render(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTaskChat()}
        terminalCount={2}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    expect(await screen.findByText(/关闭该 Worktree 下的 2 个专属终端/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '归档并回收工作区' }))
    await waitFor(() => expect(connection.archiveTask).toHaveBeenCalledWith('d-1', 't-1', false))
    expect(onArchived).toHaveBeenCalled()
  })

  it('未合并 Task 需勾选确认后才允许 force 废弃', async () => {
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        merged: false,
        isAncestor: false,
        dirtyFiles: 3,
        unpushedCommits: 2,
      })),
      archiveTask: vi.fn(async () => ({
        archived: true as const,
        reason: 'abandoned' as const,
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      })),
    } as unknown as UiConnection
    const onArchived = vi.fn()

    render(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTaskChat()}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    expect(await screen.findByText('3 个未提交改动')).toBeInTheDocument()
    expect(screen.getByText('2 个未推送提交')).toBeInTheDocument()
    const forceBtn = screen.getByRole('button', { name: '强制废弃并销毁工作区' })
    expect(forceBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('checkbox'))
    expect(forceBtn).toBeEnabled()
    fireEvent.click(forceBtn)
    await waitFor(() => expect(connection.archiveTask).toHaveBeenCalledWith('d-1', 't-1', true))
    expect(onArchived).toHaveBeenCalled()
  })
})

describe('ScmView 分支总改动与 Sidebar Tasks 分组', () => {
  it('ScmView 传入 baseBranch 后支持切换分支总改动并打开 MERGE_BASE Diff', async () => {
    const onOpenDiff = vi.fn()
    const connection = {
      gitStatus: vi.fn(async () => ({
        branch: 'feat/worktree',
        ahead: 1,
        behind: 0,
        changes: [],
      })),
      gitBranches: vi.fn(async () => ({ current: 'feat/worktree', branches: [] })),
      gitDiffBranch: vi.fn(async () => ({
        baseRef: 'main',
        aheadCommits: [{ sha: 'abc1234', subject: 'feat: init', at: '2026-11-25T00:00:00.000Z' }],
        files: [{ path: 'src/task.ts', status: 'modified' as const, additions: 12, deletions: 3 }],
      })),
    } as unknown as UiConnection

    render(
      <ScmView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        rootPath="/wt/starhive/feat-1"
        canWrite
        refreshToken={0}
        baseBranch="main"
        onOpenDiff={onOpenDiff}
      />,
    )

    fireEvent.click(await screen.findByRole('tab', { name: '分支总改动 vs main' }))
    await waitFor(() =>
      expect(connection.gitDiffBranch).toHaveBeenCalledWith('d-1', '/wt/starhive/feat-1', 'main'),
    )
    expect(await screen.findByText('领先基线 1 个提交')).toBeInTheDocument()
    fireEvent.click(screen.getByText('src/task.ts'))
    expect(onOpenDiff).toHaveBeenCalledWith('src/task.ts', 'MERGE_BASE', 'main')
  })

  it('Sidebar 区分 Tasks (Worktree) 与 Sessions (主目录)，+ 菜单提供新建 Task 入口', () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      caps: ['fs', 'git', 'chat'],
      tools: { claude: true, codex: false },
    })
    const key = projectKey('d-1', '/home/alpha/starhive')
    const project: Project = {
      deviceId: 'd-1',
      path: '/home/alpha/starhive',
      addedAt: '2026-11-25T00:00:00.000Z',
    }
    const onStartTaskDraft = vi.fn()
    render(
      <Sidebar
        devices={[device]}
        groups={[
          {
            device,
            groups: [{ project, path: project.path, key, sessions: [] }],
            loose: [],
            suggestions: [],
          },
        ]}
        expanded={{ 'd-1': true }}
        newDeviceIds={[]}
        updates={[]}
        ackedUpdates={[]}
        availableVersionFor={() => undefined}
        connection="open"
        now={Date.now()}
        canWrite
        active={{ type: 'project', key }}
        projectMarks={{}}
        projectChats={{
          [key]: [
            makeTaskChat(),
            {
              chatId: 'c-1',
              engine: 'claude',
              cwd: '/home/alpha/starhive',
              mode: 'default',
              title: '主目录排查',
              kind: 'session',
              turnState: 'idle',
              pendingApprovals: 0,
              createdAt: '2026-11-25T00:00:00.000Z',
              updatedAt: '2026-11-25T00:00:30.000Z',
              lastSeq: 1,
            },
          ],
        }}
        projectOrder={[key]}
        hints={[]}
        orphans={[]}
        onToggleDevice={vi.fn()}
        onActivateProject={vi.fn()}
        onCreateProjectChat={vi.fn()}
        onStartTaskDraft={onStartTaskDraft}
        onActivateLoose={vi.fn()}
        onOpenFolder={vi.fn()}
        onAddProject={vi.fn()}
        onDismissSuggestion={vi.fn()}
        onProjectMenu={vi.fn()}
        onDeviceInfo={vi.fn()}
        onDeviceMenu={vi.fn()}
        onDeviceUpdate={vi.fn()}
        onClearNew={vi.fn()}
        onAddDevice={vi.fn()}
        onAgentConfig={vi.fn()}
        onSettings={vi.fn()}
        onPalette={vi.fn()}
        onUnsupported={vi.fn()}
      />,
    )

    expect(screen.getByText('Tasks · Worktree')).toBeInTheDocument()
    expect(screen.getByText('Sessions · 主目录')).toBeInTheDocument()
    expect(screen.getByText('feat/worktree')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '在 starhive 中新建对话' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '新建 Task（独立 Worktree）' }))
    expect(onStartTaskDraft).toHaveBeenCalledWith(key)
  })
})
