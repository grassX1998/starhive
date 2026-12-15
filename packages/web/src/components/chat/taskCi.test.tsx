import type { ChatSummary, Project, TaskRemoteStatus } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { makeDevice } from '../../test/fixtures'
import { SidebarProjectItem } from '../sidebar/SidebarProjectItem'
import { SessionStatusIcon, isAutoMergeWaitingCi, sessionStatusDetail, sessionStatusOf } from './SessionStatusIcon'
import { TaskArchiveDialog } from './TaskArchiveDialog'
import { TaskContextBar } from './TaskContextBar'

function makeRemoteStatus(overrides: Partial<TaskRemoteStatus> = {}): TaskRemoteStatus {
  return {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'org/starhive',
    branch: 'feat/ci-ui',
    baseBranch: 'main',
    pr: {
      number: 42,
      title: 'Add CI UI',
      url: 'https://github.com/org/starhive/pull/42',
      state: 'open',
      draft: false,
    },
    ci: {
      state: 'failed',
      total: 2,
      passed: 1,
      failed: 1,
      pending: 0,
      url: 'https://github.com/org/starhive/pull/42/checks',
      checks: [
        {
          id: 'chk-1',
          name: 'typecheck',
          status: 'completed',
          conclusion: 'success',
          durationSec: 12,
        },
        {
          id: 'chk-2',
          name: 'unit-tests',
          status: 'completed',
          conclusion: 'failure',
          url: 'https://github.com/org/starhive/runs/2',
          durationSec: 45,
        },
      ],
    },
    mergedIntoBase: false,
    syncedAt: '2026-11-25T12:00:00.000Z',
    ...overrides,
  }
}

function makeTask(remoteStatus?: TaskRemoteStatus): ChatSummary {
  return {
    chatId: 't-ci-1',
    engine: 'claude',
    cwd: '/wt/starhive/ci-ui',
    mode: 'default',
    title: 'CI 状态栏开发',
    kind: 'task',
    projectPath: '/repo/starhive',
    worktree: {
      path: '/wt/starhive/ci-ui',
      branch: 'feat/ci-ui',
      baseBranch: 'main',
      managed: true,
    },
    ...(remoteStatus !== undefined ? { remoteStatus } : {}),
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:01:00.000Z',
    lastSeq: 2,
  }
}

describe('Phase 3 Web: TaskContextBar、Checks 面板、合并门禁与侧栏徽标', () => {
  it('TaskContextBar 展示 PR/CI 胶囊与 Checks 明细，点击「让 Agent 修复 CI」拉取失败日志并回填', async () => {
    const onFixCi = vi.fn()
    const onNotice = vi.fn()
    const scm = {
      taskRefreshRemote: vi.fn(async () => ({ remoteStatus: makeRemoteStatus() })),
      taskFailedCheckLog: vi.fn(async () => ({
        name: 'unit-tests',
        excerpt: 'AssertionError: expected 1 to be 2',
        truncated: false,
        url: 'https://github.com/org/starhive/runs/2',
      })),
    }
    const connection = {
      scm,
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc',
      })),
    } as unknown as UiConnection

    render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={makeTask(makeRemoteStatus())}
        onRequestArchive={vi.fn()}
        onFixCi={onFixCi}
        onNotice={onNotice}
      />,
    )

    const prLink = await screen.findByRole('link', { name: /PR #42/ })
    expect(prLink).toHaveAttribute('href', 'https://github.com/org/starhive/pull/42')

    const ciBtn = screen.getByRole('button', { name: 'CI 失败 1/2' })
    fireEvent.click(ciBtn)
    expect(await screen.findByRole('dialog', { name: 'CI 检查明细' })).toBeInTheDocument()
    expect(screen.getByText('typecheck')).toBeInTheDocument()
    expect(screen.getByText('unit-tests')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '让 Agent 修复 CI' }))
    await waitFor(() =>
      expect(scm.taskFailedCheckLog).toHaveBeenCalledWith('d-1', 't-ci-1', 'chk-2'),
    )
    expect(onFixCi).toHaveBeenCalledWith(
      expect.stringContaining('AssertionError: expected 1 to be 2'),
    )
    expect(onNotice).toHaveBeenCalled()

    // 手动刷新触发 taskRefreshRemote
    fireEvent.click(screen.getByRole('button', { name: '重新检查合并状态' }))
    await waitFor(() => expect(scm.taskRefreshRemote).toHaveBeenCalledWith('d-1', 't-ci-1'))
  })

  it('TaskContextBar 在父组件重渲染或 lastSeq 更新期间不重置合并状态、不重复闪烁', async () => {
    let resolveSecondCheck:
      | ((res: {
          isAncestor: boolean
          hasCommits: boolean
          dirtyFiles: number
          unpushedCommits: number
          headSha: string
        }) => void)
      | undefined
    const gitMergeCheck = vi
      .fn()
      .mockResolvedValueOnce({
        isAncestor: true,
        hasCommits: true,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc',
      })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveSecondCheck = resolve
          }),
      )
    const connection = { gitMergeCheck } as unknown as UiConnection

    const { rerender } = render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={makeTask()}
        onRequestArchive={vi.fn()}
        onRemoteUpdated={() => undefined}
      />,
    )

    expect(await screen.findByRole('button', { name: '已合并 · 归档并回收' })).toBeInTheDocument()
    expect(gitMergeCheck).toHaveBeenCalledTimes(1)

    // 父组件重渲染传入新的回调引用和新的 worktree 对象引用，不应重复触发 gitMergeCheck
    rerender(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={makeTask()}
        onRequestArchive={vi.fn()}
        onRemoteUpdated={() => undefined}
      />,
    )
    expect(gitMergeCheck).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '已合并 · 归档并回收' })).toBeInTheDocument()

    // 同一 Task 的 lastSeq 推进：后台重查期间保留旧的已合并按钮状态，不闪回「归档 Task」也不禁用刷新按钮
    const nextChat = { ...makeTask(), lastSeq: 3 }
    rerender(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={nextChat}
        onRequestArchive={vi.fn()}
        onRemoteUpdated={() => undefined}
      />,
    )
    await waitFor(() => expect(gitMergeCheck).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('button', { name: '已合并 · 归档并回收' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新检查合并状态' })).toBeEnabled()

    // 新结果返回工作区变脏后平滑切换为「归档 Task」
    resolveSecondCheck?.({
      isAncestor: false,
      hasCommits: true,
      dirtyFiles: 2,
      unpushedCommits: 0,
      headSha: 'abc',
    })
    expect(await screen.findByRole('button', { name: '归档 Task' })).toBeInTheDocument()
    expect(screen.getByText('2 个未提交改动')).toBeInTheDocument()
  })

  it('TaskContextBar 在分支尚未产生提交时（isAncestor=true, hasCommits=false）不显示已合并状态', async () => {
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: true,
        hasCommits: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'base123',
      })),
    } as unknown as UiConnection

    render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={makeTask()}
        onRequestArchive={vi.fn()}
      />,
    )

    await waitFor(() => expect(connection.gitMergeCheck).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: '归档 Task' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '已合并 · 归档并回收' })).not.toBeInTheDocument()
  })

  it('TaskContextBar 在本地提交已并入基线且工作区干净时显示已合并状态', async () => {
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: true,
        hasCommits: true,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'merged456',
      })),
    } as unknown as UiConnection

    render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={makeTask()}
        onRequestArchive={vi.fn()}
      />,
    )

    expect(await screen.findByRole('button', { name: '已合并 · 归档并回收' })).toBeInTheDocument()
  })

  it('TaskArchiveDialog 在 PR Squash Merge 已合并时无需强制确认，可直接安全回收', async () => {
    const mergedStatus = makeRemoteStatus({
      pr: {
        number: 42,
        title: 'Add CI UI',
        url: 'https://github.com/org/starhive/pull/42',
        state: 'merged',
        draft: false,
      },
      mergedIntoBase: true,
    })
    const onArchived = vi.fn()
    const connection = {
      gitMergeCheck: vi.fn(),
      archiveTask: vi.fn(async () => ({
        archived: true as const,
        reason: 'merged' as const,
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      })),
    } as unknown as UiConnection

    render(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTask(mergedStatus)}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    expect(await screen.findByText(/远端 PR\/MR #42 已合并/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '归档并回收工作区' }))
    await waitFor(() => expect(connection.archiveTask).toHaveBeenCalledWith('d-1', 't-ci-1', false))
    expect(onArchived).toHaveBeenCalled()
  })

  it('SidebarProjectItem 为已合并与失败 CI 的 Task 展示「可回收」与 CI 徽标', () => {
    const project: Project = {
      deviceId: 'd-1',
      path: '/repo/starhive',
      addedAt: '2026-11-25T00:00:00.000Z',
    }
    const device = makeDevice({ deviceId: 'd-1', status: 'online' })
    const failedChat = makeTask(makeRemoteStatus())
    const mergedChat = makeTask(
      makeRemoteStatus({
        mergedIntoBase: true,
        pr: {
          number: 99,
          title: 'Merged',
          url: 'https://github.com/org/starhive/pull/99',
          state: 'merged',
          draft: false,
        },
      }),
    )
    mergedChat.chatId = 't-ci-2'

    const onArchiveProjectChat = vi.fn()
    render(
      <SidebarProjectItem
        item={{ key: 'd-1:/repo/starhive', path: '/repo/starhive', project, sessions: [] }}
        device={device}
        offline={false}
        selected={true}
        duplicate={false}
        marks={[]}
        chats={[failedChat, mergedChat]}
        expanded={true}
        activeChatId={null}
        canCreateSession={true}
        altPrefix="Alt+"
        sessionOrder={undefined}
        onSetExpanded={vi.fn()}
        onActivateProject={vi.fn()}
        onArchiveProjectChat={onArchiveProjectChat}
        onProjectMenu={vi.fn()}
      />,
    )

    expect(screen.getByText('#42')).toBeInTheDocument()
    expect(screen.getByText('CI✕')).toBeInTheDocument()
    expect(screen.getByText('可回收')).toBeInTheDocument()
    const recycleBtn = screen.getByRole('button', { name: /已合并 · 点击手动回收 Worktree/ })
    expect(recycleBtn).toHaveClass('recyclable')
    fireEvent.click(recycleBtn)
    expect(onArchiveProjectChat).toHaveBeenCalledWith(mergedChat)
  })

  it('TaskContextBar 展示冲突徽标与交付托管浮层，并可调用 taskDeliveryUpdate 暂停/配置托管', async () => {
    const taskDeliveryUpdate = vi.fn(async () => ({
      delivery: {
        phase: 'paused' as const,
        policy: {
          autoMerge: true,
          mergeMethod: 'squash' as const,
          autoFixCi: true,
          autoResolveConflict: true,
          conflictStrategy: 'merge' as const,
          maxCiFixRounds: 3,
          maxConflictRounds: 2,
        },
        ciFixRounds: 1,
        conflictRounds: 0,
        pausedReason: '已手动暂停自动托管',
        updatedAt: '2026-11-25T10:10:00.000Z',
      },
      remoteStatus: makeRemoteStatus({
        delivery: {
          phase: 'paused',
          policy: {
            autoMerge: true,
            mergeMethod: 'squash',
            autoFixCi: true,
            autoResolveConflict: true,
            conflictStrategy: 'merge',
            maxCiFixRounds: 3,
            maxConflictRounds: 2,
          },
          ciFixRounds: 1,
          conflictRounds: 0,
          pausedReason: '已手动暂停自动托管',
          updatedAt: '2026-11-25T10:10:00.000Z',
        },
      }),
    }))
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc',
      })),
      scm: {
        taskDeliveryUpdate,
      },
    } as unknown as UiConnection

    const status = makeRemoteStatus({
      pr: {
        ...makeRemoteStatus().pr!,
        hasConflicts: true,
        mergeState: 'dirty',
      },
      delivery: {
        phase: 'watching',
        policy: {
          autoMerge: true,
          autoMergeMode: 'native',
          mergeMethod: 'squash',
          autoFixCi: true,
          autoResolveConflict: true,
          conflictStrategy: 'merge',
          maxCiFixRounds: 3,
          maxConflictRounds: 2,
        },
        ciFixRounds: 0,
        conflictRounds: 0,
        updatedAt: '2026-11-25T10:00:00.000Z',
      },
    })

    render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={makeTask(status)}
        onRequestArchive={vi.fn()}
      />,
    )

    expect(screen.getByText('存在冲突')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '托管 · 自动合并' }))
    expect(screen.getByText('PR 自动合并与 CI 托管')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '暂停托管' }))
    await waitFor(() =>
      expect(taskDeliveryUpdate).toHaveBeenCalledWith('d-1', {
        chatId: 't-ci-1',
        action: 'pause',
      }),
    )
    expect(await screen.findByText('已手动暂停自动托管')).toBeInTheDocument()
  })

  it('托管自动合并且等待 CI 时，顶栏胶囊与侧栏 SessionStatusIcon 展示专属 autoMergeCi 图标', () => {
    const waitingCiStatus = makeRemoteStatus({
      ci: {
        state: 'running',
        total: 4,
        passed: 1,
        failed: 0,
        pending: 3,
        checks: [],
      },
      delivery: {
        phase: 'watching',
        policy: {
          autoMerge: true,
          autoMergeMode: 'native',
          mergeMethod: 'squash',
          autoFixCi: true,
          autoResolveConflict: true,
          conflictStrategy: 'merge',
          maxCiFixRounds: 3,
          maxConflictRounds: 2,
        },
        ciFixRounds: 0,
        conflictRounds: 0,
        updatedAt: '2026-11-26T13:00:00.000Z',
      },
    })

    const waitingTask = makeTask(waitingCiStatus)
    expect(isAutoMergeWaitingCi(waitingCiStatus)).toBe(true)
    expect(sessionStatusOf(waitingTask)).toBe('automerge')
    expect(sessionStatusDetail(waitingTask)).toBe('托管自动合并 · 等待 CI (1/4)')

    // 优先级：主 Agent 运行中 > 托管自动合并等 CI
    expect(sessionStatusOf({ ...waitingTask, turnState: 'running' })).toBe('running')
    expect(sessionStatusOf({ ...waitingTask, pendingApprovals: 1 })).toBe('waiting')

    // CI 已失败或未开启自动合并时不命中
    expect(
      isAutoMergeWaitingCi({
        ...waitingCiStatus,
        ci: { ...waitingCiStatus.ci, state: 'failed', failed: 1 },
      }),
    ).toBe(false)
    expect(
      isAutoMergeWaitingCi({
        ...waitingCiStatus,
        delivery: {
          ...waitingCiStatus.delivery!,
          policy: { ...waitingCiStatus.delivery!.policy, autoMerge: false },
        },
      }),
    ).toBe(false)

    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc',
      })),
    } as unknown as UiConnection

    const { container: barContainer, rerender } = render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={waitingTask}
        onRequestArchive={vi.fn()}
      />,
    )

    const deliveryBtn = screen.getByRole('button', { name: '托管 · 自动合并' })
    expect(deliveryBtn).toHaveClass('watching', 'waiting-ci')
    expect(barContainer.querySelector('.task-delivery-pill .amc-arc')).not.toBeNull()

    // CI 变为 passed 后，不再显示专属等 CI 图标
    rerender(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={makeTask({
          ...waitingCiStatus,
          ci: { ...waitingCiStatus.ci, state: 'passed', passed: 4, pending: 0 },
        })}
        onRequestArchive={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: '托管 · 自动合并' })).not.toHaveClass('waiting-ci')
    expect(barContainer.querySelector('.task-delivery-pill .amc-arc')).toBeNull()

    // 侧栏与 SessionStatusIcon 展示专属 automerge 状态而非 done/ready
    const { container: iconContainer, rerender: rerenderIcon } = render(
      <SessionStatusIcon chat={waitingTask} />,
    )
    expect(iconContainer.querySelector('.sst.automerge .amc-arc')).not.toBeNull()
    expect(iconContainer.querySelector('.sst.done')).toBeNull()
    expect(iconContainer.querySelector('.sst.ready')).toBeNull()
    expect(screen.getByLabelText('托管自动合并 · 等待 CI (1/4)')).toBeInTheDocument()

    // 未合并且空闲时静默不展示常驻图标；传入 unread 时展示亮核双环；仅已合并时展示绿色对号 done
    const idleUnmerged = makeTask({
      ...waitingCiStatus,
      ci: { ...waitingCiStatus.ci, state: 'passed', passed: 4, pending: 0 },
    })
    expect(sessionStatusOf(idleUnmerged)).toBe('ready')
    rerenderIcon(<SessionStatusIcon chat={idleUnmerged} />)
    expect(iconContainer.querySelector('.sst.ready')).toBeNull()
    expect(iconContainer.querySelector('.sst.done')).toBeNull()
    expect(iconContainer).toBeEmptyDOMElement()

    rerenderIcon(<SessionStatusIcon chat={idleUnmerged} unread />)
    expect(iconContainer.querySelector('.sst.ready.unread')).not.toBeNull()

    const mergedTask = makeTask({
      ...waitingCiStatus,
      mergedIntoBase: true,
    })
    expect(sessionStatusOf(mergedTask)).toBe('done')
    rerenderIcon(<SessionStatusIcon chat={mergedTask} />)
    expect(iconContainer.querySelector('.sst.done')).not.toBeNull()
  })

  it('TaskContextBar 收敛交付与审阅操作为单行主 CTA，不再重复渲染 TaskReviewSummaryCard', async () => {
    const conn = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: false,
        hasCommits: true,
        dirtyFiles: 2,
        unpushedCommits: 1,
        headSha: 'abc123',
      })),
    } as unknown as UiConnection
    const onOpenTaskPanel = vi.fn()
    const onFixCi = vi.fn()
    render(
      <TaskContextBar
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={makeTask(undefined)}
        onOpenTaskPanel={onOpenTaskPanel}
        onFixCi={onFixCi}
        onRequestArchive={vi.fn()}
      />,
    )

    const openDiffBtn = await screen.findByTestId('task-review-open-diff')
    expect(screen.queryByTestId('task-review-summary-card')).toBeNull()
    expect(screen.getAllByTestId('task-deliver-now-btn')).toHaveLength(1)
    expect(screen.getAllByTestId('local-merge-open-btn')).toHaveLength(1)

    fireEvent.click(openDiffBtn)
    expect(onOpenTaskPanel).toHaveBeenCalledTimes(1)
  })
})
