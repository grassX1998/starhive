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
    tools: { claude: true, codex: false },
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

function makeTaskChat(remoteStatus: TaskRemoteStatus): ChatSummary {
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
    remoteStatus,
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
        proposals={[]}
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
})
