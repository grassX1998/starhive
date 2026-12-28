import type {
  ChatSummary,
  DeviceSummary,
  HostAgentTaskDigest,
  TaskRemoteStatus,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { HostControlPanel } from '../hostAgent/HostControlPanel'
import { isTaskDeliveryActive } from '../hostAgent/taskDigestStatus'
import { TaskContextBar } from './TaskContextBar'
import { TaskDraftView } from './TaskDraftView'

function makeDevice(): DeviceSummary {
  return {
    deviceId: 'dev-1',
    hostname: 'dev-host',
    os: 'linux',
    arch: 'x64',
    version: '1.0.0',
    protocol: 1,
    status: 'online',
    lastSeenAt: '2026-12-14T00:00:00.000Z',
    caps: ['fs', 'git', 'chat'],
    tools: { codex: false, agy: true },
    engines: {
      codex: { status: 'missing' },
      opencode: { status: 'missing' },
      agy: { status: 'ready', activeVersion: '1.5.18' },
    },
  }
}

function makeRemoteStatus(phase: NonNullable<TaskRemoteStatus['delivery']>['phase']): TaskRemoteStatus {
  return {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'org/starhive',
    branch: 'task/autopilot',
    baseBranch: 'master',
    pr: {
      number: 250,
      title: 'feat: autopilot ui',
      url: 'https://github.com/org/starhive/pull/250',
      state: 'open',
      draft: false,
      autoMergeEnabled: phase !== 'paused',
    },
    ci: { state: 'running', total: 2, passed: 1, failed: 0, pending: 1, checks: [] },
    mergedIntoBase: false,
    delivery: {
      phase,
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
      ...(phase === 'paused' ? { pausedReason: '用户一键急停并接管' } : {}),
      updatedAt: '2026-12-14T00:00:00.000Z',
    },
    syncedAt: '2026-12-14T00:00:00.000Z',
  }
}

function makeTaskChat(remoteStatus?: TaskRemoteStatus): ChatSummary {
  return {
    chatId: 'task-auto-1',
    engine: 'agy',
    mode: 'default',
    cwd: '/wt/task-auto-1',
    kind: 'task',
    projectPath: '/repo/starhive',
    title: 'Autopilot UI',
    turnState: 'idle',
    pendingApprovals: 0,
    lastSeq: 5,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    worktree: {
      path: '/wt/task-auto-1',
      branch: 'task/autopilot',
      baseBranch: 'master',
      managed: true,
    },
    ...(remoteStatus !== undefined ? { remoteStatus } : {}),
  }
}

describe('PR #2 自治交付 UI 契约（单任务覆写 / 一键急停 / 批量暂停）', () => {
  it('TaskDraftView 高级选项支持单任务 deliveryOverride 覆写并透传至 createTask', async () => {
    const createTask = vi.fn(async () => ({
      chatId: 'task-new-1',
      worktree: { path: '/wt/task-new-1', branch: 'task/new', baseBranch: 'master' },
    }))
    const connection = {
      subscribe: () => () => undefined,
      gitBranches: vi.fn(async () => ({
        current: 'master',
        branches: [{ name: 'master', current: true }],
      })),
      scm: {
        projectGet: vi.fn(async () => ({
          detected: {
            remotes: [
              {
                name: 'origin',
                url: 'git@github.com:org/starhive.git',
                transport: 'ssh' as const,
                host: 'github.com',
                ownerRepo: 'org/starhive',
                provider: 'github' as const,
              },
            ],
            defaultBranch: 'master',
          },
          config: {
            remoteName: 'origin',
            defaultBranch: 'master',
            ciMonitorEnabled: true,
            deliveryDefaults: { mode: 'prompt' as const },
          },
        })),
      },
      createTask,
    } as unknown as UiConnection

    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="dev-1"
        projectPath="/repo/starhive"
        device={makeDevice()}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('draft-advanced-toggle'))
    await screen.findByTestId('draft-delivery-override-row')
    expect(screen.getByTestId('draft-delivery-mode-inherit')).toHaveAttribute('aria-checked', 'true')

    // 选择单任务覆写为全自动直交 + 强制 Draft PR
    fireEvent.click(screen.getByTestId('draft-delivery-mode-autopilot'))
    fireEvent.click(screen.getByTestId('draft-delivery-force-draft'))

    fireEvent.change(screen.getByPlaceholderText(/描述这项任务的目标/), {
      target: { value: '实现单任务交付策略覆写' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送并创建 Task' }))

    await waitFor(() =>
      expect(createTask).toHaveBeenCalledWith(
        'dev-1',
        expect.objectContaining({
          deliveryOverride: { mode: 'autopilot', draft: true },
        }),
      ),
    )
  })

  it('TaskContextBar 在自动托管中提供防误触「急停并接管」，暂停后可一键恢复托管', async () => {
    const watchingStatus = makeRemoteStatus('watching')
    const pausedStatus: TaskRemoteStatus = {
      ...makeRemoteStatus('paused'),
      syncedAt: '2026-12-14T00:01:00.000Z',
    }
    const resumedStatus: TaskRemoteStatus = {
      ...makeRemoteStatus('watching'),
      syncedAt: '2026-12-14T00:02:00.000Z',
    }
    const taskDeliveryUpdate = vi
      .fn()
      .mockResolvedValueOnce({ delivery: pausedStatus.delivery, remoteStatus: pausedStatus })
      .mockResolvedValueOnce({ delivery: resumedStatus.delivery, remoteStatus: resumedStatus })
    const onNotice = vi.fn()
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc',
      })),
      scm: { taskDeliveryUpdate },
    } as unknown as UiConnection

    render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={makeTaskChat(watchingStatus)}
        onRequestArchive={vi.fn()}
        onNotice={onNotice}
      />,
    )

    // 先点「急停并接管」进入二次确认态，取消不会调用 RPC
    fireEvent.click(screen.getByTestId('task-emergency-stop-btn'))
    expect(screen.getByTestId('task-emergency-stop-confirm-group')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('task-emergency-stop-cancel'))
    expect(taskDeliveryUpdate).not.toHaveBeenCalled()

    // 再次点击并确认接管
    fireEvent.click(screen.getByTestId('task-emergency-stop-btn'))
    fireEvent.click(screen.getByTestId('task-emergency-stop-confirm'))

    await waitFor(() =>
      expect(taskDeliveryUpdate).toHaveBeenNthCalledWith(1, 'dev-1', {
        chatId: 'task-auto-1',
        action: 'pause',
        reason: '用户一键急停并接管',
      }),
    )
    expect(onNotice).toHaveBeenCalledWith('已急停自动托管并切回人工接管')

    // 暂停后出现「恢复托管」按钮
    const resumeBtn = await screen.findByTestId('task-delivery-resume-btn')
    fireEvent.click(resumeBtn)
    await waitFor(() =>
      expect(taskDeliveryUpdate).toHaveBeenNthCalledWith(2, 'dev-1', {
        chatId: 'task-auto-1',
        action: 'resume',
      }),
    )
    expect(onNotice).toHaveBeenCalledWith('已恢复自动交付托管')
  })

  it('HostControlPanel 识别活跃自动托管任务并提供防误触批量暂停托管', async () => {
    const baseTask: HostAgentTaskDigest = {
      chatId: 't-watch-a',
      title: '自动托管任务 A',
      engine: 'agy',
      projectPath: '/repo/a',
      turnState: 'idle',
      prNumber: 11,
      prState: 'open',
      autoMerge: true,
      deliveryPhase: 'watching',
      updatedAt: '2026-12-14T00:00:00.000Z',
    }
    const tasks: HostAgentTaskDigest[] = [
      baseTask,
      {
        ...baseTask,
        chatId: 't-fix-a',
        title: '自动修 CI 任务 A',
        prNumber: 12,
        deliveryPhase: 'fixing_ci',
      },
      {
        ...baseTask,
        chatId: 't-paused-a',
        title: '已暂停任务',
        prNumber: 13,
        deliveryPhase: 'paused',
      },
      {
        ...baseTask,
        chatId: 't-watch-b',
        title: '其他项目自动托管任务 B',
        projectPath: '/repo/b',
        prNumber: 14,
        deliveryPhase: 'watching',
      },
    ]

    expect(tasks.filter(isTaskDeliveryActive).map(t => t.chatId)).toEqual([
      't-watch-a',
      't-fix-a',
      't-watch-b',
    ])

    const onBatchPauseDelivery = vi.fn(async (_targets: readonly HostAgentTaskDigest[]) => undefined)
    render(
      <HostControlPanel
        managedProjects={['/repo/a', '/repo/b']}
        focusedProjectPath="/repo/a"
        onFocusedProjectChange={vi.fn()}
        tasks={tasks}
        decisions={[]}
        activeCanvasId="overview"
        disabled={false}
        onFocusDecision={vi.fn()}
        onPreviewTask={vi.fn()}
        onEnterTask={vi.fn()}
        onBatchPauseDelivery={onBatchPauseDelivery}
      />,
    )

    // 按当前聚焦项目 /repo/a 仅统计 2 个活跃托管任务
    const bar = screen.getByTestId('host-batch-pause-bar')
    expect(bar.textContent).toContain('自动托管中（2）')

    fireEvent.click(screen.getByTestId('host-batch-pause-delivery'))
    fireEvent.click(screen.getByTestId('host-batch-pause-confirm'))

    await waitFor(() => expect(onBatchPauseDelivery).toHaveBeenCalledTimes(1))
    const pausedTargets = onBatchPauseDelivery.mock.calls[0]?.[0] ?? []
    expect(pausedTargets.map(t => t.chatId)).toEqual(['t-watch-a', 't-fix-a'])
  })

  it('TaskDraftView 支持选择 explore/plan/execute 任务意图并透传 task.create', async () => {
    const createTask = vi.fn(async () => ({ chatId: 'new-plan-1' }))
    const connection = {
      projectInspect: vi.fn(async () => ({
        projectPath: '/repo',
        exists: true,
        vcsKind: 'git-remote',
        gitInstalled: true,
        isGitRepo: true,
        hasCommits: true,
        hasRemotes: true,
        remotes: [],
        defaultBranch: 'main',
        scmBound: true,
        supportedTaskModes: ['worktree'],
        defaultTaskMode: 'worktree',
        activeInplaceTasks: [],
      })),
      gitBranches: vi.fn(async () => ({
        current: 'main',
        branches: [{ name: 'main', upstream: 'origin/main' }],
      })),
      scm: {
        projectGet: vi.fn(async () => ({
          projectPath: '/repo',
          config: { remoteName: 'origin', ciMonitorEnabled: true },
          detected: { remotes: [] },
        })),
      },
      subscribe: vi.fn(() => () => undefined),
      createTask,
    } as unknown as UiConnection

    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="dev-1"
        projectPath="/repo"
        device={makeDevice()}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('draft-intent-plan'))
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '先出方案再执行' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(createTask).toHaveBeenCalledWith(
        'dev-1',
        expect.objectContaining({ taskIntent: 'plan' }),
      ),
    )
  })

  it('TaskContextBar 展示 explore/plan 意图标识并支持 plan 一键热切换为 execute', async () => {
    const setTaskIntent = vi.fn(async () => ({
      chatId: 'task-auto-1',
      previousIntent: 'plan' as const,
      taskIntent: 'execute' as const,
      effectiveDeliveryMode: 'autopilot' as const,
      notified: true,
    }))
    const onNotice = vi.fn()
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: false,
        hasCommits: true,
        dirtyFiles: 1,
        unpushedCommits: 1,
        headSha: 'abc',
      })),
      setTaskIntent,
    } as unknown as UiConnection

    const exploreChat: ChatSummary = { ...makeTaskChat(undefined), taskIntent: 'explore' }
    const { rerender } = render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={exploreChat}
        onRequestArchive={vi.fn()}
        onFixCi={vi.fn()}
        onNotice={onNotice}
      />,
    )
    expect(screen.getByTestId('task-intent-badge')).toHaveAttribute('data-intent', 'explore')
    expect(screen.queryByTestId('task-intent-to-execute-btn')).toBeNull()
    expect(screen.queryByTestId('task-deliver-now-btn')).toBeNull()

    const planChat: ChatSummary = { ...makeTaskChat(undefined), taskIntent: 'plan' }
    rerender(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={planChat}
        onRequestArchive={vi.fn()}
        onFixCi={vi.fn()}
        onNotice={onNotice}
      />,
    )
    expect(screen.getByTestId('task-intent-badge')).toHaveAttribute('data-intent', 'plan')
    fireEvent.click(screen.getByTestId('task-intent-to-execute-btn'))

    await waitFor(() =>
      expect(setTaskIntent).toHaveBeenCalledWith('dev-1', {
        chatId: 'task-auto-1',
        taskIntent: 'execute',
        humanConfirmed: true,
      }),
    )
    expect(screen.getByTestId('task-intent-badge')).toHaveAttribute('data-intent', 'execute')
    expect(screen.queryByTestId('task-intent-to-execute-btn')).toBeNull()
    expect(onNotice).toHaveBeenCalledWith('已热切换为执行阶段（生效交付策略：自动托管 (autopilot)）')
  })

  it.each([
    { label: 'ops intent', patch: { taskIntent: 'ops' as const } },
    { label: 'explore intent', patch: { taskIntent: 'explore' as const } },
    { label: 'plan intent', patch: { taskIntent: 'plan' as const } },
    { label: 'deliveryMode none', patch: { taskIntent: 'execute' as const, deliveryMode: 'none' as const } },
  ])('hides local merge button in TaskContextBar when $label', ({ patch }) => {
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: false,
        hasCommits: true,
        dirtyFiles: 0,
        unpushedCommits: 1,
        headSha: 'abc1234',
      })),
    } as unknown as UiConnection
    const baseChat: ChatSummary = {
      ...makeTaskChat(undefined),
      workspace: { mode: 'worktree', rootPath: '/wt/task', vcsKind: 'git-local' },
      ...patch,
    }
    render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={baseChat}
        onRequestArchive={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('local-merge-open-btn')).toBeNull()
  })

  it('TaskContextBar 展示自动归档倒计时与「保持活跃」锁定防回收，以及 PR关闭/滞留>24h 提醒', async () => {
    const setTaskRecyclePolicy = vi.fn(async () => ({
      chatId: 'task-auto-1',
      previousRecyclePolicy: 'on_idle_grace' as const,
      recyclePolicy: 'manual' as const,
    }))
    const onRequestArchive = vi.fn()
    const onNotice = vi.fn()
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: false,
        hasCommits: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc',
      })),
      setTaskRecyclePolicy,
    } as unknown as UiConnection

    const opsChat: ChatSummary = {
      ...makeTaskChat(undefined),
      taskIntent: 'ops',
      recyclePolicy: 'on_idle_grace',
      autoRecycleAt: new Date(Date.now() + 7 * 60_000).toISOString(),
    }
    const { rerender } = render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={opsChat}
        onRequestArchive={onRequestArchive}
        onNotice={onNotice}
      />,
    )

    expect(screen.getByTestId('task-auto-recycle-countdown').textContent).toContain('已完成 · 将在 7 分钟后自动归档')
    fireEvent.click(screen.getByTestId('task-recycle-now-btn'))
    expect(onRequestArchive).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('task-keep-active-btn'))
    await waitFor(() =>
      expect(setTaskRecyclePolicy).toHaveBeenCalledWith('dev-1', {
        chatId: 'task-auto-1',
        recyclePolicy: 'manual',
      }),
    )
    expect(screen.queryByTestId('task-auto-recycle-countdown')).toBeNull()
    expect(screen.getByTestId('task-recycle-locked-badge').textContent).toContain('已锁定防回收')

    // PR 已关闭未合并提示
    const closedPrChat: ChatSummary = {
      ...makeTaskChat(undefined),
      remoteStatus: {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/repo',
        branch: 'task/a1',
        baseBranch: 'main',
        pr: {
          number: 99,
          title: 'Closed PR',
          url: 'https://example.com/pr/99',
          state: 'closed',
          draft: false,
          hasConflicts: false,
          autoMergeEnabled: false,
        },
        ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
        mergedIntoBase: false,
        syncedAt: '2026-12-15T00:00:00.000Z',
      },
    }
    rerender(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={closedPrChat}
        onRequestArchive={onRequestArchive}
        onNotice={onNotice}
      />,
    )
    expect(screen.getByTestId('task-pr-closed-badge').textContent).toContain('PR已关闭 · 待确认回收')

    // 滞留 >24h 提示
    const stalledChat: ChatSummary = {
      ...makeTaskChat(undefined),
      taskIntent: 'explore',
      recyclePolicy: 'on_idle_grace',
      recycleStalled: true,
    }
    rerender(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={stalledChat}
        onRequestArchive={onRequestArchive}
        onNotice={onNotice}
      />,
    )
    expect(screen.getByTestId('task-recycle-stalled-badge').textContent).toContain('已滞留 >24h · 需手动处理/归档')
  })

  it('HostControlPanel 展示滞留>24h、PR已关闭提醒与默认折叠的「最近自动回收」回溯入口', () => {
    const onInspectArchivedTask = vi.fn()
    const onArchiveTask = vi.fn()
    render(
      <HostControlPanel
        tasks={[
          {
            chatId: 't-stalled',
            title: '滞留只读调研',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'idle',
            taskIntent: 'explore',
            recycleStalled: true,
            recycleBlockedReason: 'dirty_files',
            updatedAt: '2026-12-14T00:00:00.000Z',
          },
          {
            chatId: 't-closed-pr',
            title: '已关闭PR任务',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'idle',
            prNumber: 42,
            prState: 'closed',
            updatedAt: '2026-12-15T00:00:00.000Z',
          },
        ]}
        decisions={[]}
        recentAutoArchived={[
          {
            chatId: 't-auto-1',
            title: '磁盘巡检任务',
            projectPath: '/repo/demo',
            archivedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
            summary: '设备运维完成，自动安全归档',
            taskIntent: 'ops',
          },
        ]}
        activeCanvasId=""
        disabled={false}
        onFocusDecision={vi.fn()}
        onPreviewTask={vi.fn()}
        onEnterTask={vi.fn()}
        onArchiveTask={onArchiveTask}
        onInspectArchivedTask={onInspectArchivedTask}
      />,
    )

    expect(screen.getByTestId('host-control-task-stalled-t-stalled').textContent).toContain('已滞留 >24h · 需手动处理/归档')
    expect(screen.getByTestId('host-control-task-pr-closed-t-closed-pr').textContent).toContain('PR已关闭 · 待确认回收')

    // 最近自动回收默认折叠，不计入活跃任务数（活跃任务仅 2 个）
    expect(screen.getByText('活跃任务（2）')).toBeTruthy()
    expect(screen.queryByTestId('recent-auto-archived-list')).toBeNull()
    fireEvent.click(screen.getByTestId('recent-auto-archived-toggle'))
    expect(screen.getByTestId('recent-auto-archived-list')).toBeTruthy()
    fireEvent.click(screen.getByTestId('recent-auto-archived-item-t-auto-1'))
    expect(onInspectArchivedTask).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 't-auto-1', title: '磁盘巡检任务' }),
    )
  })

  it('TaskRecycleControls 对默认 manual 的空闲 plan/explore 展示温和待确认条与一键归档/转为执行，对已归档 inplace 任务支持一键恢复继续对话', async () => {
    const reopenTask = vi.fn(async () => ({
      reopened: true as const,
      chatId: 't-plan-1',
      recyclePolicy: 'manual' as const,
    }))
    const setTaskIntent = vi.fn(async () => ({
      chatId: 't-plan-1',
      previousIntent: 'plan' as const,
      taskIntent: 'execute' as const,
      effectiveDeliveryMode: 'autopilot' as const,
    }))
    const connection = { reopenTask, setTaskIntent } as unknown as UiConnection
    const onRequestArchive = vi.fn()
    const onNotice = vi.fn()

    const activePlanChat: ChatSummary = {
      chatId: 't-plan-1',
      engine: 'agy',
      cwd: '/repo/demo',
      projectPath: '/repo/demo',
      mode: 'default',
      title: '架构方案设计',
      kind: 'task',
      turnState: 'idle',
      pendingApprovals: 0,
      taskIntent: 'plan',
      recyclePolicy: 'manual',
      workspace: { mode: 'inplace', rootPath: '/repo/demo', vcsKind: 'git-remote', readonly: true },
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
      lastSeq: 1,
    }

    const { rerender } = render(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={activePlanChat}
        onRequestArchive={onRequestArchive}
        onNotice={onNotice}
      />,
    )

    expect(screen.getByTestId('task-awaiting-review-badge').textContent).toContain('方案已完成 · 待拍板')
    fireEvent.click(screen.getByTestId('task-review-archive-btn'))
    expect(onRequestArchive).toHaveBeenCalledWith(activePlanChat)

    // 切换为已归档的 inplace 任务：展示一键「恢复继续对话」按钮并调用 task.reopen
    rerender(
      <TaskContextBar
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={{ ...activePlanChat, archived: true, closedAt: '2026-12-15T01:00:00.000Z' }}
        onRequestArchive={onRequestArchive}
        onNotice={onNotice}
      />,
    )

    expect(screen.getByTestId('task-reopen-banner')).toBeTruthy()
    fireEvent.click(screen.getByTestId('task-reopen-btn'))
    await waitFor(() =>
      expect(reopenTask).toHaveBeenCalledWith('dev-1', { chatId: 't-plan-1' }),
    )
    expect(onNotice).toHaveBeenCalledWith('已恢复任务为活跃态，可继续对话')
  })

  it('HostControlPanel 对运行中、待拍板/调研完成、已完成未归档轻量分区，并支持在最近自动回收列表一键恢复继续', () => {
    const onArchiveTask = vi.fn()
    const onReopenArchivedTask = vi.fn()
    const onInspectArchivedTask = vi.fn()
    render(
      <HostControlPanel
        tasks={[
          {
            chatId: 't-run-1',
            title: '正在执行的开发任务',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'running',
            taskIntent: 'execute',
            updatedAt: '2026-12-15T03:00:00.000Z',
          },
          {
            chatId: 't-plan-1',
            title: '重构方案设计',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'idle',
            taskIntent: 'plan',
            recyclePolicy: 'manual',
            updatedAt: '2026-12-15T02:00:00.000Z',
          },
          {
            chatId: 't-explore-1',
            title: '日志链路调研',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'idle',
            taskIntent: 'explore',
            recyclePolicy: 'manual',
            updatedAt: '2026-12-15T01:00:00.000Z',
          },
        ]}
        decisions={[]}
        recentAutoArchived={[
          {
            chatId: 't-arch-explore',
            title: '历史只读调研',
            projectPath: '/repo/demo',
            archivedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            summary: '只读调研完成',
            taskIntent: 'explore',
          },
          {
            chatId: 't-arch-exec',
            title: '已合并开发任务',
            projectPath: '/repo/demo',
            archivedAt: new Date(Date.now() - 8 * 60_000).toISOString(),
            summary: 'PR 已合并归档',
            taskIntent: 'execute',
          },
        ]}
        activeCanvasId=""
        disabled={false}
        onFocusDecision={vi.fn()}
        onPreviewTask={vi.fn()}
        onEnterTask={vi.fn()}
        onArchiveTask={onArchiveTask}
        onInspectArchivedTask={onInspectArchivedTask}
        onReopenArchivedTask={onReopenArchivedTask}
      />,
    )

    expect(screen.getByTestId('host-task-group-head-running').textContent).toContain('运行中')
    expect(screen.getByTestId('host-task-group-head-review').textContent).toContain('待拍板 / 调研完成')
    expect(screen.getByTestId('host-control-task-primary-t-plan-1').textContent).toBe('方案待拍板')
    expect(screen.getByTestId('host-control-task-primary-t-explore-1').textContent).toBe('调研完成')

    // 待拍板/调研完成卡片直接提供便捷归档按钮
    const planArchiveBtn = screen.getByTestId('host-control-task-acts-t-plan-1').querySelector('button')!
    expect(planArchiveBtn.textContent).toBe('归档')
    fireEvent.click(planArchiveBtn)
    expect(onArchiveTask).toHaveBeenCalledWith('t-plan-1', '/repo/demo')

    // 最近自动回收：explore 项有「恢复继续」按钮，execute 项不展示
    fireEvent.click(screen.getByTestId('recent-auto-archived-toggle'))
    expect(screen.queryByTestId('recent-auto-archived-reopen-t-arch-exec')).toBeNull()
    fireEvent.click(screen.getByTestId('recent-auto-archived-reopen-t-arch-explore'))
    expect(onReopenArchivedTask).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 't-arch-explore', taskIntent: 'explore' }),
    )
    expect(onInspectArchivedTask).not.toHaveBeenCalled()
  })

  it('HostControlPanel 渲染 5 组严格分区与细化主徽标（开放 PR / 草稿 / 离线 / 空闲 / 终态）', () => {
    render(
      <HostControlPanel
        tasks={[
          {
            chatId: 't-att-ci',
            title: '开放 PR CI 失败',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'idle',
            prNumber: 48,
            prState: 'open',
            ciState: 'failed',
            updatedAt: '2026-12-16T05:00:00.000Z',
          },
          {
            chatId: 't-run',
            title: '运行中方案',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'running',
            taskIntent: 'plan',
            updatedAt: '2026-12-16T04:00:00.000Z',
          },
          {
            chatId: 't-review',
            title: '调研完成待看',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'idle',
            taskIntent: 'explore',
            updatedAt: '2026-12-16T03:00:00.000Z',
          },
          {
            chatId: 't-idle-pr',
            title: '开放 PR 待合并',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'idle',
            prNumber: 49,
            prState: 'open',
            updatedAt: '2026-12-16T02:30:00.000Z',
          },
          {
            chatId: 't-idle-offline',
            title: '远端离线任务',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'offline',
            isRemote: true,
            deviceHostname: 'mac-mini',
            updatedAt: '2026-12-16T02:00:00.000Z',
          },
          {
            chatId: 't-done-merged',
            title: '已合并终态任务',
            engine: 'agy',
            projectPath: '/repo/demo',
            turnState: 'idle',
            prNumber: 50,
            prState: 'merged',
            updatedAt: '2026-12-16T01:00:00.000Z',
          },
        ]}
        decisions={[]}
        activeCanvasId=""
        disabled={false}
        onFocusDecision={vi.fn()}
        onPreviewTask={vi.fn()}
        onEnterTask={vi.fn()}
        onArchiveTask={vi.fn()}
      />,
    )

    expect(screen.getByTestId('host-task-group-head-attention').textContent).toContain('待处理 / 待确认')
    expect(screen.getByTestId('host-task-group-head-running').textContent).toContain('运行中')
    expect(screen.getByTestId('host-task-group-head-review').textContent).toContain('待拍板 / 调研完成')
    expect(screen.getByTestId('host-task-group-head-idle').textContent).toContain('进行中 / 空闲')
    expect(screen.getByTestId('host-task-group-head-completed').textContent).toContain('已完成未归档')

    expect(screen.getByTestId('host-control-task-primary-t-run').textContent).toBe('运行中')
    expect(screen.getByTestId('host-control-task-primary-t-idle-pr').textContent).toBe('PR 待合并')
    expect(screen.getByTestId('host-control-task-primary-t-idle-offline').textContent).toBe('离线')
    expect(screen.getByTestId('host-control-task-primary-t-done-merged').textContent).toBe('已合并')
  })
})
