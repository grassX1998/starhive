// @vitest-environment jsdom
import type {
  ChatStreamEvent,
  ChatSummary,
  HostAgentTaskDigest,
  MissionGetResponse,
  TaskPromoteWorkspaceResponse,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { foldChatStreamEvents } from '../../state/chatStore'
import { HostCanvasMissionPreview } from '../hostAgent/HostCanvasMissionPreview'
import { MessageList } from './MessageList'
import { MissionBoard } from './MissionBoard'
import { PlanCard } from './PlanCard'
import { TaskContextBar } from './TaskContextBar'

afterEach(cleanup)

const NOW = '2026-12-15T09:00:00.000Z'

function makePlanChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 'plan00000001',
    title: '架构方案设计',
    engine: 'claude',
    cwd: '/repo/starhive',
    mode: 'default',
    kind: 'task',
    taskIntent: 'plan',
    workspace: {
      mode: 'inplace',
      rootPath: '/repo/starhive',
      vcsKind: 'git-remote',
      readonly: true,
    },
    createdAt: NOW,
    updatedAt: NOW,
    lastSeq: 1,
    turnState: 'idle',
    pendingApprovals: 0,
    ...overrides,
  }
}

function makeMissionData(overrides: Partial<MissionGetResponse['ledger']> = {}): MissionGetResponse {
  return {
    chatId: 'miss00000001',
    title: '4 阶段落地 Mission',
    projectPath: '/repo/starhive',
    ledger: {
      schemaVersion: 1,
      goal: '落地双轨机制与关联导航',
      phase: 'planning',
      ownerPlanChatId: 'plan00000001',
      maxStageFailures: 2,
      milestones: [],
      budget: {
        maxAutoTurns: 10,
        autoTurnsUsed: 0,
        maxChildTasks: 12,
        childTasksCreated: 0,
        autoAdvanceEnabled: true,
      },
      updatedAt: NOW,
      stages: [
        {
          id: 's1',
          title: '阶段一：协议与底座',
          prompt: '实现协议层',
          projectPath: '/repo/starhive',
          dependsOn: [],
          status: 'pending',
          advanceOn: 'pr_merged',
          failureCount: 0,
          updatedAt: NOW,
        },
        {
          id: 's2',
          title: '阶段二：前端界面',
          prompt: '实现前端界面',
          projectPath: '/repo/starhive',
          dependsOn: ['s1'],
          status: 'pending',
          advanceOn: 'pr_merged',
          failureCount: 0,
          updatedAt: NOW,
        },
      ],
      ...overrides,
    },
    progress: {
      phase: overrides.phase ?? 'planning',
      doneMilestones: 0,
      totalMilestones: 0,
      activeChildCount: 0,
      autoAdvanceEnabled: true,
      totalStages: 2,
      doneStages: 0,
      runningStages: 0,
      failedStages: 0,
      pausedStages: 0,
    },
  }
}

describe('PR 4 · Plan Task dual-track controls, dirty modal, milestone & bidirectional navigation', () => {
  it('supports promoting inplace Plan Task with custom baseRef/branch/delivery options popover and fallback inplace switch', async () => {
    const promoteTaskWorkspace = vi.fn(
      async (): Promise<TaskPromoteWorkspaceResponse> => ({
        promoted: true,
        chatId: 'plan00000001',
        worktree: {
          path: '/worktrees/starhive/task-custom',
          branch: 'feat/custom-plan',
          baseBranch: 'release/v2',
        },
        workspace: {
          mode: 'worktree',
          rootPath: '/worktrees/starhive/task-custom',
          vcsKind: 'git-remote',
        },
        taskIntent: 'execute',
        deliveryMode: 'pr',
        effectiveDeliveryMode: 'prompt',
      }),
    )
    const setTaskIntent = vi.fn(async () => ({
      chatId: 'plan00000001',
      previousIntent: 'plan' as const,
      taskIntent: 'execute' as const,
      effectiveDeliveryMode: 'none' as const,
    }))
    const conn = {
      promoteTaskWorkspace,
      setTaskIntent,
      scm: { missionGet: vi.fn(), missionControl: vi.fn() },
    } as unknown as UiConnection
    const onProposeMission = vi.fn()
    const onWorkspacePromoted = vi.fn()
    const onNotice = vi.fn()

    render(
      <TaskContextBar
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={makePlanChat()}
        onProposeMission={onProposeMission}
        onWorkspacePromoted={onWorkspacePromoted}
        onRequestArchive={vi.fn()}
        onNotice={onNotice}
      />,
    )

    expect(screen.getByTestId('plan-promote-worktree-btn')).toHaveTextContent('晋升 Worktree 自执行')
    fireEvent.click(screen.getByTestId('plan-propose-mission-btn'))
    expect(onProposeMission).toHaveBeenCalledWith(expect.stringContaining('propose_mission'))

    fireEvent.click(screen.getByTestId('plan-promote-options-btn'))
    expect(screen.getByTestId('promote-workspace-popover')).toBeInTheDocument()

    fireEvent.change(screen.getByTestId('promote-opt-base-ref'), { target: { value: 'release/v2' } })
    fireEvent.change(screen.getByTestId('promote-opt-branch'), { target: { value: 'feat/custom-plan' } })
    fireEvent.click(screen.getByTestId('promote-opt-fetch-remote'))
    fireEvent.change(screen.getByTestId('promote-opt-delivery'), { target: { value: 'prompt' } })
    fireEvent.click(screen.getByTestId('promote-opt-submit-btn'))

    await waitFor(() =>
      expect(promoteTaskWorkspace).toHaveBeenCalledWith('dev-1', {
        chatId: 'plan00000001',
        targetMode: 'worktree',
        baseRef: 'release/v2',
        branch: 'feat/custom-plan',
        fetchRemote: false,
        deliveryOverride: { mode: 'prompt' },
      }),
    )
    expect(onWorkspacePromoted).toHaveBeenCalledTimes(1)
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('feat/custom-plan'))

    // 再次打开选项验证「仅原地转为执行」回退路径
    fireEvent.click(screen.getByTestId('plan-promote-options-btn'))
    fireEvent.click(screen.getByTestId('promote-fallback-inplace-btn'))
    await waitFor(() =>
      expect(setTaskIntent).toHaveBeenCalledWith('dev-1', {
        chatId: 'plan00000001',
        taskIntent: 'execute',
      }),
    )
  })

  it('opens dirty-workspace choice modal when inplace writable repo has uncommitted changes and dispatches none vs patch', async () => {
    const promoteTaskWorkspace = vi
      .fn()
      .mockResolvedValueOnce({
        promoted: false,
        chatId: 'plan00000001',
        blocked: {
          reason: 'dirty_workspace',
          dirtyFiles: 2,
          samplePaths: ['packages/web/src/a.ts', 'packages/web/src/b.ts'],
        },
      } satisfies TaskPromoteWorkspaceResponse)
      .mockResolvedValueOnce({
        promoted: true,
        chatId: 'plan00000001',
        worktree: {
          path: '/worktrees/starhive/task-clean',
          branch: 'task/clean',
          baseBranch: 'master',
        },
        workspace: {
          mode: 'worktree',
          rootPath: '/worktrees/starhive/task-clean',
          vcsKind: 'git-remote',
        },
        taskIntent: 'execute',
        deliveryMode: 'pr',
        effectiveDeliveryMode: 'autopilot',
      } satisfies TaskPromoteWorkspaceResponse)
      .mockResolvedValueOnce({
        promoted: false,
        chatId: 'plan00000001',
        blocked: {
          reason: 'dirty_workspace',
          dirtyFiles: 2,
          samplePaths: ['packages/web/src/a.ts', 'packages/web/src/b.ts'],
        },
      } satisfies TaskPromoteWorkspaceResponse)
      .mockResolvedValueOnce({
        promoted: true,
        chatId: 'plan00000001',
        worktree: {
          path: '/worktrees/starhive/task-patch',
          branch: 'task/patch',
          baseBranch: 'master',
        },
        workspace: {
          mode: 'worktree',
          rootPath: '/worktrees/starhive/task-patch',
          vcsKind: 'git-remote',
        },
        taskIntent: 'execute',
        deliveryMode: 'pr',
        effectiveDeliveryMode: 'autopilot',
        carriedUncommitted: true,
      } satisfies TaskPromoteWorkspaceResponse)

    const conn = { promoteTaskWorkspace } as unknown as UiConnection
    const onNotice = vi.fn()

    render(
      <TaskContextBar
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={makePlanChat({
          workspace: {
            mode: 'inplace',
            rootPath: '/repo/starhive',
            vcsKind: 'git-remote',
            readonly: false,
          },
        })}
        onRequestArchive={vi.fn()}
        onNotice={onNotice}
      />,
    )

    fireEvent.click(screen.getByTestId('plan-promote-worktree-btn'))
    await waitFor(() => expect(screen.getByTestId('promote-dirty-workspace-modal')).toBeInTheDocument())
    expect(screen.getByTestId('promote-dirty-sample-paths')).toHaveTextContent('packages/web/src/a.ts')

    // 选项 1：基于干净 HEAD 新建
    fireEvent.click(screen.getByTestId('promote-dirty-clean-head-btn'))
    await waitFor(() =>
      expect(promoteTaskWorkspace).toHaveBeenNthCalledWith(
        2,
        'dev-1',
        expect.objectContaining({ carryUncommitted: 'none' }),
      ),
    )
    await waitFor(() => expect(screen.queryByTestId('promote-dirty-workspace-modal')).toBeNull())

    // 选项 2：以 patch 携带未提交改动迁移到新 worktree
    fireEvent.click(screen.getByTestId('plan-promote-worktree-btn'))
    await waitFor(() => expect(screen.getByTestId('promote-dirty-workspace-modal')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('promote-dirty-carry-patch-btn'))
    await waitFor(() =>
      expect(promoteTaskWorkspace).toHaveBeenNthCalledWith(
        4,
        'dev-1',
        expect.objectContaining({ carryUncommitted: 'patch' }),
      ),
    )
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('已迁移未提交改动'))
  })

  it('shows approve-and-start & navigate buttons on Plan Task bound to planning Mission, and bidirectional owner Plan navigation on MissionBoard / HostCanvasMissionPreview', async () => {
    const missionData = makeMissionData()
    const missionControl = vi.fn(async () => ({
      chatId: 'miss00000001',
      ledger: { ...missionData.ledger, phase: 'running' as const },
      progress: { ...missionData.progress, phase: 'running' as const, runningStages: 1 },
    }))
    const conn = {
      scm: {
        missionGet: vi.fn(async () => missionData),
        missionControl,
      },
    } as unknown as UiConnection
    const onOpenMission = vi.fn()

    render(
      <TaskContextBar
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={makePlanChat({ managedMissionId: 'miss00000001' })}
        onOpenMission={onOpenMission}
        onRequestArchive={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('plan-approve-start-mission-btn')).toBeInTheDocument())
    // 绑定活跃 Mission 期间禁止晋升 Worktree 自执行
    expect(screen.queryByTestId('plan-promote-worktree-btn')).toBeNull()
    expect(screen.getByTestId('plan-approve-start-mission-btn')).toHaveTextContent(
      '批准并启动关联 Mission (2 阶段)',
    )

    fireEvent.click(screen.getByTestId('plan-open-managed-mission-btn'))
    expect(onOpenMission).toHaveBeenCalledWith('miss00000001')

    fireEvent.click(screen.getByTestId('plan-approve-start-mission-btn'))
    await waitFor(() =>
      expect(missionControl).toHaveBeenCalledWith('dev-1', {
        chatId: 'miss00000001',
        action: 'start',
      }),
    )

    cleanup()

    // 反向导航 1：MissionBoard 顶栏「查看来源 Plan」
    const onOpenOwnerPlan = vi.fn()
    render(
      <MissionBoard
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chatId="miss00000001"
        initialData={missionData}
        onOpenOwnerPlan={onOpenOwnerPlan}
      />,
    )
    fireEvent.click(screen.getByTestId('mission-open-owner-plan-btn'))
    expect(onOpenOwnerPlan).toHaveBeenCalledWith({
      chatId: 'plan00000001',
      projectPath: '/repo/starhive',
    })

    cleanup()

    // 反向导航 2：HostCanvasMissionPreview 顶栏「查看来源 Plan」
    const onEnterTask = vi.fn()
    const digest: HostAgentTaskDigest = {
      chatId: 'miss00000001',
      title: '4 阶段落地 Mission',
      projectPath: '/repo/starhive',
      engine: 'claude',
      turnState: 'idle',
      taskKind: 'orchestrator',
      updatedAt: NOW,
      missionProgress: missionData.progress,
    }
    render(
      <HostCanvasMissionPreview
        deviceId="dev-1"
        connection={conn}
        connectionOpen
        deviceOnline
        task={digest}
        disabled={false}
        onEnterTask={onEnterTask}
      />,
    )
    await waitFor(() =>
      expect(screen.getByTestId('host-mission-open-owner-plan-btn')).toBeInTheDocument(),
    )
    fireEvent.click(screen.getByTestId('host-mission-open-owner-plan-btn'))
    expect(onEnterTask).toHaveBeenCalledWith('plan00000001', '/repo/starhive', 'dev-1')
  })

  it('renders workspace_promoted milestone card in MessageList and dual-track actions in PlanCard', () => {
    const events: ChatStreamEvent[] = [
      {
        type: 'workspace_promoted',
        fromMode: 'inplace',
        toMode: 'worktree',
        previousIntent: 'plan',
        taskIntent: 'execute',
        cwd: '/home/dev/worktrees/starhive/task-8e7a3215',
        branch: 'task/8e7a3215',
        baseBranch: 'master',
        deliveryMode: 'pr',
        effectiveDeliveryMode: 'autopilot',
        carriedUncommitted: true,
        promotedAt: NOW,
      },
    ]
    const items = foldChatStreamEvents(events)
    expect(items).toHaveLength(1)
    expect(items[0]?.kind).toBe('workspace_promoted')

    render(
      <MessageList
        items={items}
        engine="claude"
        onOpenDiff={vi.fn()}
      />,
    )
    const milestone = screen.getByTestId('workspace-promoted-milestone')
    expect(milestone).toHaveTextContent('已晋升为隔离 Worktree')
    expect(milestone).toHaveTextContent('task/8e7a3215')
    expect(milestone).toHaveTextContent('master')
    expect(milestone).toHaveTextContent('已启用 PR 自动托管')
    expect(milestone).toHaveTextContent('已迁移未提交改动')

    cleanup()

    const onPromoteWorktree = vi.fn()
    const onApproveStartMission = vi.fn()
    render(
      <PlanCard
        request={{
          type: 'approval_req',
          requestId: 'req-plan-1',
          kind: 'plan',
          tool: 'ExitPlanMode',
          summary: 'plan review',
          choices: ['once', 'reject'],
          plan: { text: '# 实施计划\n1. 晋升 Worktree', editable: false },
        }}
        disabled={false}
        dualTrack={{
          canPromoteWorktree: true,
          onPromoteWorktree,
          managedMissionId: 'miss00000001',
          managedMissionPhase: 'planning',
          managedMissionStageCount: 3,
          onApproveStartMission,
        }}
        onDecide={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('plan-card-promote-worktree-btn'))
    expect(onPromoteWorktree).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('plan-card-approve-mission-btn'))
    expect(onApproveStartMission).toHaveBeenCalledTimes(1)
  })
})
