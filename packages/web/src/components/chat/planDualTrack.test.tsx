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
import { describeHostTool } from '../hostAgent/HostToolWorkBlock'
import { MessageList } from './MessageList'
import { MissionBoard } from './MissionBoard'
import { PlanCard } from './PlanCard'
import {
  computeDualFaceState,
  PlanMissionDualFaceBar,
  resolveChatColumnDefaultFace,
  resolvePlanMissionPair,
} from './PlanMissionDualFaceBar'
import { TaskArchiveDialog } from './TaskArchiveDialog'
import { TaskContextBar } from './TaskContextBar'
import { InspectorMissionSwitcher } from '../editor/InspectorMissionSwitcher'

afterEach(cleanup)

const NOW = '2026-12-15T09:00:00.000Z'

function makePlanChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 'plan00000001',
    title: '架构方案设计',
    engine: 'agy',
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
        humanConfirmed: true,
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
        humanConfirmed: true,
        allowInplaceExecute: true,
      }),
    )
  })

  it('shows workspace promotion controls (default fetchRemote=true) for explore tasks without propose_mission, and labels promote_task_workspace tool', async () => {
    const promoteTaskWorkspace = vi.fn(
      async (): Promise<TaskPromoteWorkspaceResponse> => ({
        promoted: true,
        chatId: 'expl00000001',
        worktree: {
          path: '/worktrees/starhive/task-expl',
          branch: 'task/expl',
          baseBranch: 'master',
        },
        workspace: {
          mode: 'worktree',
          rootPath: '/worktrees/starhive/task-expl',
          vcsKind: 'git-remote',
        },
        taskIntent: 'execute',
        deliveryMode: 'pr',
        effectiveDeliveryMode: 'autopilot',
      }),
    )
    const conn = { promoteTaskWorkspace } as unknown as UiConnection
    const onWorkspacePromoted = vi.fn()

    render(
      <TaskContextBar
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={makePlanChat({ chatId: 'expl00000001', title: '源码调研', taskIntent: 'explore' })}
        onProposeMission={vi.fn()}
        onWorkspacePromoted={onWorkspacePromoted}
        onRequestArchive={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    expect(screen.getByTestId('plan-promote-worktree-btn')).toHaveTextContent('晋升 Worktree 自执行')
    expect(screen.queryByTestId('plan-propose-mission-btn')).toBeNull()

    fireEvent.click(screen.getByTestId('plan-promote-options-btn'))
    const fetchChk = screen.getByTestId('promote-opt-fetch-remote') as HTMLInputElement
    expect(fetchChk.checked).toBe(true)

    fireEvent.click(screen.getByTestId('promote-opt-submit-btn'))
    await waitFor(() =>
      expect(promoteTaskWorkspace).toHaveBeenCalledWith('dev-1', {
        chatId: 'expl00000001',
        targetMode: 'worktree',
        humanConfirmed: true,
        fetchRemote: true,
      }),
    )
    expect(onWorkspacePromoted).toHaveBeenCalledTimes(1)

    expect(
      describeHostTool({
        callId: 'c1',
        name: 'promote_task_workspace',
        inputJson: JSON.stringify({ chatId: 'expl00000001', targetMode: 'worktree' }),
        status: 'succeeded',
      }),
    ).toEqual({
      category: '晋升',
      summary: '晋升任务 expl00000001 至隔离 Worktree',
      taskChatId: 'expl00000001',
    })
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
      engine: 'agy',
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
        engine="agy"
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

  it('folds workspace_promotion_req / res / promoted in chatStore and renders inline WorkspacePromotionCard in MessageList', async () => {
    const reqEvents: ChatStreamEvent[] = [
      {
        type: 'workspace_promotion_req',
        requestId: 'prom_inline1',
        targetMode: 'worktree',
        reason: '方案定稿，申请创建隔离 Worktree',
        baseRef: 'master',
        branch: 'fix/inline-card',
        requestedAt: NOW,
      },
    ]
    const pendingItems = foldChatStreamEvents(reqEvents)
    expect(pendingItems).toHaveLength(1)
    expect(pendingItems[0]?.kind).toBe('workspace_promotion_req')

    const onApprove = vi.fn(async () => ({ ok: true }))
    const onRespond = vi.fn(async () => true)
    render(
      <MessageList
        items={pendingItems}
        engine="agy"
        onOpenDiff={vi.fn()}
        promotionActions={{ onApprove, onRespond }}
      />,
    )
    const card = screen.getByTestId('workspace-promotion-req-card-prom_inline1')
    expect(card).toHaveAttribute('data-promotion-status', 'pending')
    expect(card).toHaveTextContent('fix/inline-card')
    fireEvent.click(screen.getByTestId('inline-promotion-approve-btn-prom_inline1'))
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'prom_inline1',
          targetMode: 'worktree',
          branch: 'fix/inline-card',
        }),
        undefined,
      ),
    )

    cleanup()
    const rejectedItems = foldChatStreamEvents([
      ...reqEvents,
      {
        type: 'workspace_promotion_res',
        requestId: 'prom_inline1',
        action: 'reject',
        note: '先补充测试清单',
        by: 'user',
        respondedAt: NOW,
      },
    ])
    expect(rejectedItems[0]).toMatchObject({
      kind: 'workspace_promotion_req',
      status: 'rejected',
      responseNote: '先补充测试清单',
    })

    const promotedItems = foldChatStreamEvents([
      ...reqEvents,
      {
        type: 'workspace_promoted',
        requestId: 'prom_inline1',
        fromMode: 'inplace',
        toMode: 'worktree',
        previousIntent: 'plan',
        taskIntent: 'execute',
        cwd: '/tmp/wt',
        branch: 'fix/inline-card',
        baseBranch: 'master',
        deliveryMode: 'pr',
        promotedAt: NOW,
      },
    ])
    expect(promotedItems[0]).toMatchObject({ kind: 'workspace_promotion_req', status: 'promoted' })
    expect(promotedItems[1]?.kind).toBe('workspace_promoted')
  })

  it('live-refreshes managed Mission capsule via useMissionLiveRefresh, deduplicates PlanCard planning button, and degrades archived Mission to read-only summary', async () => {
    const subscribers = new Set<(event: unknown) => void>()
    let phase: 'planning' | 'running' = 'planning'
    let doneStages = 0
    const missionGet = vi.fn(async () => ({
      ...makeMissionData(),
      ledger: { ...makeMissionData().ledger, phase },
      progress: { ...makeMissionData().progress, phase, doneStages, totalStages: 2 },
    }))
    const conn = {
      subscribe: (fn: (event: unknown) => void) => {
        subscribers.add(fn)
        return () => subscribers.delete(fn)
      },
      scm: { missionGet, missionControl: vi.fn() },
    } as unknown as UiConnection

    render(
      <TaskContextBar
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={makePlanChat({ managedMissionId: 'miss00000001' })}
        onOpenMission={vi.fn()}
        onRequestArchive={vi.fn()}
        onNotice={vi.fn()}
      />,
    )
    await waitFor(() =>
      expect(screen.getByTestId('plan-approve-start-mission-btn')).toBeInTheDocument(),
    )

    // 模拟 Mission 独立推进（Plan Task 自身 lastSeq 未变），触发 chats-changed 实时刷新
    phase = 'running'
    doneStages = 1
    for (const fn of subscribers) fn({ type: 'chats-changed', deviceId: 'dev-1' })
    await waitFor(() =>
      expect(screen.getByTestId('plan-open-managed-mission-btn')).toHaveTextContent('1/2'),
    )
    expect(screen.queryByTestId('plan-approve-start-mission-btn')).toBeNull()

    cleanup()

    // 防死链降级：missionArchived=true 时展示只读摘要且不渲染跳转/启动按钮
    render(
      <TaskContextBar
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={makePlanChat({ managedMissionId: 'miss00000001' })}
        missionArchived
        onOpenMission={vi.fn()}
        onRequestArchive={vi.fn()}
        onNotice={vi.fn()}
      />,
    )
    expect(screen.getByTestId('plan-archived-mission-summary')).toHaveTextContent('已归档 Mission 摘要')
    expect(screen.queryByTestId('plan-open-managed-mission-btn')).toBeNull()
    expect(screen.queryByTestId('plan-approve-start-mission-btn')).toBeNull()

    cleanup()

    // PlanCard 按钮去重：topBarHandlesMissionStart=true 时收敛为轻量定位链接
    const onOpenManagedMission = vi.fn()
    render(
      <PlanCard
        request={{
          type: 'approval_req',
          requestId: 'req-plan-dedup',
          kind: 'plan',
          tool: 'ExitPlanMode',
          summary: 'plan review',
          choices: ['once', 'reject'],
          plan: { text: '# Plan', editable: false },
        }}
        disabled={false}
        dualTrack={{
          managedMissionId: 'miss00000001',
          managedMissionPhase: 'planning',
          managedMissionStageCount: 2,
          topBarHandlesMissionStart: true,
          onApproveStartMission: vi.fn(),
          onOpenManagedMission,
        }}
        onDecide={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('plan-card-approve-mission-btn')).toBeNull()
    fireEvent.click(screen.getByTestId('plan-card-open-mission-btn'))
    expect(onOpenManagedMission).toHaveBeenCalledTimes(1)
  })

  it('supports Option 1 dual-face tabs, Inspector switcher, and archive dialog owner Plan linkage', async () => {
    const planChat = makePlanChat({ managedMissionId: 'miss00000001', title: '统一编排方案' })
    const missionChat: ChatSummary = {
      ...makePlanChat({ chatId: 'miss00000001', title: '4 阶段 Mission' }),
      taskKind: 'orchestrator',
      missionProgress: {
        phase: 'completed',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 2,
        totalStages: 2,
      },
    }
    const pairedState = computeDualFaceState({
      active: planChat,
      chats: [planChat, missionChat],
      activeChatIds: new Set(['plan00000001', 'miss00000001']),
      loaded: true,
      dualFace: 'plan',
      liveMissionData: null,
    })
    expect(pairedState.pair.paired).toBe(true)
    expect(pairedState.pair.isMissionArchived).toBe(false)

    const archivedState = computeDualFaceState({
      active: planChat,
      chats: [planChat, { ...missionChat, archived: true }],
      activeChatIds: new Set(['plan00000001']),
      loaded: true,
      dualFace: 'plan',
      liveMissionData: null,
    })
    expect(archivedState.pair.paired).toBe(false)
    expect(archivedState.pair.isMissionArchived).toBe(true)

    const onChangeFace = vi.fn()
    render(
      <PlanMissionDualFaceBar
        face="plan"
        onChangeFace={onChangeFace}
        missionPhase="paused"
        doneStages={1}
        totalStages={2}
      />,
    )
    fireEvent.click(screen.getByTestId('dual-face-tab-mission'))
    expect(onChangeFace).toHaveBeenCalledWith('mission')

    cleanup()

    const missionData = makeMissionData()
    const archiveTask = vi.fn(async () => ({
      archived: true as const,
      reason: 'completed' as const,
      cleanup: { worktreeRemoved: false, branchDeleted: false, terminalsKilled: 0, sharedByOthers: false },
      archivedOwnerPlanChatId: 'plan00000001',
    }))
    const conn = {
      archiveTask,
      scm: { missionGet: vi.fn(async () => missionData) },
    } as unknown as UiConnection

    // Inspector 右侧对照切换
    render(
      <InspectorMissionSwitcher
        activeChat={planChat}
        deviceId="dev-1"
        connection={conn}
        connectionOpen
        deviceOnline
        snapshot={null}
      />,
    )
    fireEvent.click(screen.getByTestId('inspector-tab-mission-dag'))
    await waitFor(() => expect(screen.getByTestId('mission-board')).toBeInTheDocument())

    cleanup()

    // 归档联动：复用服务端 archiveOwnerPlan 单次 RPC 同步归档，并清理 archivedOwnerPlanChatId
    const onArchived = vi.fn()
    const onSubtasksArchived = vi.fn()
    render(
      <TaskArchiveDialog
        connection={conn}
        deviceId="dev-1"
        chat={missionChat}
        ownerPlanChat={planChat}
        terminalCount={0}
        sharedForkCount={0}
        onSubtasksArchived={onSubtasksArchived}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )
    const chk = screen.getByTestId('mission-archive-owner-plan-checkbox') as HTMLInputElement
    expect(chk.checked).toBe(true)
    fireEvent.click(screen.getByTestId('archive-confirm-btn'))
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1))
    expect(archiveTask).toHaveBeenCalledTimes(1)
    expect(archiveTask).toHaveBeenCalledWith('dev-1', 'miss00000001', false, {
      archiveOwnerPlan: true,
    })
    expect(onSubtasksArchived).toHaveBeenCalledWith([
      expect.objectContaining({ nodeId: 'dev-1', chatId: 'plan00000001' }),
    ])
    expect(onArchived).toHaveBeenCalledWith(
      expect.objectContaining({ archived: true, archivedOwnerPlanChatId: 'plan00000001' }),
      expect.objectContaining({
        archivedSubtasks: [expect.objectContaining({ chatId: 'plan00000001' })],
      }),
    )

    cleanup()

    // 若 Plan 存在待审批阻塞，默认不勾选，确认时向服务端显式传 archiveOwnerPlan: false
    archiveTask.mockClear()
    const onArchivedKeepPlan = vi.fn()
    render(
      <TaskArchiveDialog
        connection={conn}
        deviceId="dev-1"
        chat={missionChat}
        ownerPlanChat={{ ...planChat, pendingApprovals: 1 }}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchivedKeepPlan}
      />,
    )
    const blockedChk = screen.getByTestId('mission-archive-owner-plan-checkbox') as HTMLInputElement
    expect(blockedChk.checked).toBe(false)
    expect(screen.getByTestId('mission-archive-keep-plan-hint')).toHaveTextContent('已归档 Mission 摘要')
    fireEvent.click(screen.getByTestId('archive-confirm-btn'))
    await waitFor(() => expect(onArchivedKeepPlan).toHaveBeenCalledTimes(1))
    expect(archiveTask).toHaveBeenCalledTimes(1)
    expect(archiveTask).toHaveBeenCalledWith('dev-1', 'miss00000001', false, {
      archiveOwnerPlan: false,
    })
  })

  it.each([
    { label: 'Mission running -> mission', phase: 'running' as const, planApprovals: 0, failedStages: 0, expected: 'mission' as const },
    { label: 'Mission paused -> mission', phase: 'paused' as const, planApprovals: 0, failedStages: 0, expected: 'mission' as const },
    { label: 'Mission waiting_trigger -> mission', phase: 'waiting_trigger' as const, planApprovals: 0, failedStages: 0, expected: 'mission' as const },
    { label: 'Mission failedStages > 0 -> mission', phase: 'running' as const, planApprovals: 0, failedStages: 1, expected: 'mission' as const },
    { label: 'Mission planning -> plan', phase: 'planning' as const, planApprovals: 0, failedStages: 0, expected: 'plan' as const },
    { label: 'Plan pendingApprovals > 0 -> plan', phase: 'running' as const, planApprovals: 1, failedStages: 0, expected: 'plan' as const },
  ])('ChatColumn 复合卡按态智能默认落面：$label', ({ phase, planApprovals, failedStages, expected }) => {
    const planChat = makePlanChat({
      chatId: 'plan-smart-1',
      pendingApprovals: planApprovals,
    })
    const missionChat: ChatSummary = {
      ...makePlanChat({ chatId: 'miss-smart-1', title: '智能落面 Mission' }),
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-smart-1',
      missionProgress: {
        phase,
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
        failedStages,
      },
    }
    const pair = resolvePlanMissionPair({
      active: missionChat,
      chats: [planChat, missionChat],
      activeChatIds: new Set(['plan-smart-1', 'miss-smart-1']),
      loaded: true,
    })
    expect(pair.paired).toBe(true)
    expect(
      resolveChatColumnDefaultFace({
        active: planChat,
        pair,
        liveMissionData: null,
      }),
    ).toBe(expected)
  })

  it('renders inplace branch drift warning badge with tooltip in TaskContextBar when drifted, and hides when healthy', () => {
    const conn = {} as unknown as UiConnection
    const driftedChat = makePlanChat({
      chatId: 'expl00000099',
      title: '旧分支调研',
      taskIntent: 'explore',
      workspace: {
        mode: 'inplace',
        rootPath: '/workspace/starhive',
        vcsKind: 'git-remote',
        readonly: true,
        inplaceBranchHealth: {
          currentBranch: 'feat/legacy',
          defaultBranch: 'master',
          isDetached: false,
          behindDefaultBranch: 3,
          dirty: true,
          inspectedAt: '2026-12-15T00:00:00.000Z',
        },
      },
    })

    render(
      <TaskContextBar
        connection={conn}
        connectionOpen={true}
        deviceOnline={true}
        deviceId="dev-1"
        chat={driftedChat}
        onRequestArchive={vi.fn()}
      />,
    )

    const warnBadge = screen.getByTestId('task-inplace-branch-warn')
    expect(warnBadge).toHaveTextContent('主目录分支: feat/legacy · 落后 3')
    expect(warnBadge.getAttribute('title')).toContain('默认分支为 master')
    expect(warnBadge.getAttribute('title')).toContain('存在未提交改动')

    cleanup()

    const healthyChat = makePlanChat({
      chatId: 'expl00000100',
      title: '健康主目录调研',
      taskIntent: 'explore',
      workspace: {
        mode: 'inplace',
        rootPath: '/workspace/starhive',
        vcsKind: 'git-remote',
        readonly: true,
        inplaceBranchHealth: {
          currentBranch: 'master',
          defaultBranch: 'master',
          isDetached: false,
          behindDefaultBranch: 0,
          dirty: false,
          inspectedAt: '2026-12-15T00:00:00.000Z',
        },
      },
    })

    render(
      <TaskContextBar
        connection={conn}
        connectionOpen={true}
        deviceOnline={true}
        deviceId="dev-1"
        chat={healthyChat}
        onRequestArchive={vi.fn()}
      />,
    )

    expect(screen.queryByTestId('task-inplace-branch-warn')).toBeNull()
  })

  it('resolves cross-device missionDeviceId and planDeviceId when Plan and Mission live on different devices', () => {
    const planChat = makePlanChat({ chatId: 'plan-local', managedMissionId: 'miss-remote' })
    const missionChat: ChatSummary = {
      ...makePlanChat({ chatId: 'miss-remote', title: '远端 Mission' }),
      taskKind: 'orchestrator',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 3,
      },
    }
    const computed = computeDualFaceState({
      active: planChat,
      chats: [planChat],
      allDeviceChats: {
        'dev-local': [planChat],
        'dev-remote': [missionChat],
      },
      activeChatIds: new Set(['plan-local', 'miss-remote']),
      loaded: true,
      dualFace: 'mission',
      liveMissionData: null,
    })
    expect(computed.pair.paired).toBe(true)
    expect(computed.pair.planDeviceId).toBe('dev-local')
    expect(computed.pair.missionDeviceId).toBe('dev-remote')
    expect(computed.effectiveMissionDeviceId).toBe('dev-remote')
    expect(computed.renderMissionFace).toBe(true)
  })
})
