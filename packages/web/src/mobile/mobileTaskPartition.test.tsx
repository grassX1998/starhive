import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type BotScopedSubtasks,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentAutoArchivedTask,
  type HostAgentStateBoard,
  type HostAgentTaskDigest,
  type MissionGetResponse,
  type Project,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../conn/UiConnection'
import { MobileBotArchivedSection } from './MobileBotArchivedSection'
import { MobileBotDisplayPane } from './MobileBotDisplayPane'
import { MobileChatPage } from './MobileChatPage'
import { MobileProjectDetail } from './MobileProjectDetail'
import {
  mergeBotBoardTasksIntoMobileChats,
  summarizeMobileBotTasks,
} from './mobileShellHelpers'
import { partitionMobileTasks } from './mobileTaskPartition'
import { MobileTasksView } from './MobileTasksView'

const NOW = Date.parse('2026-12-28T12:00:00Z')

const DEV: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'mac-studio',
  status: 'online',
  os: 'darwin',
  arch: 'arm64',
  version: '0.175.0',
  home: '/Users/dev',
  lastSeenAt: '2026-12-28T12:00:00Z',
}

const PROJ: Project = {
  deviceId: 'dev-1',
  path: '/Users/dev/starhive',
  addedAt: '2026-12-28T00:00:00Z',
}

const BOT: BotDefinition = {
  id: 'bot:starhive',
  kind: 'starhive',
  name: 'Starhive',
  avatar: '✦',
  description: '',
  personaPrompt: '',
  hostDeviceId: 'dev-1',
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  createdAt: 1,
  updatedAt: 1,
}

function makeChat(id: string, overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: id,
    engine: 'agy',
    cwd: '/Users/dev/starhive',
    projectPath: '/Users/dev/starhive',
    mode: 'default',
    kind: 'task',
    turnState: 'idle',
    pendingApprovals: 0,
    lastSeq: 1,
    title: `任务 ${id}`,
    createdAt: '2026-12-28T10:00:00Z',
    updatedAt: '2026-12-28T11:00:00Z',
    ...overrides,
  }
}

function makeDigest(id: string, overrides: Partial<HostAgentTaskDigest> = {}): HostAgentTaskDigest {
  return {
    chatId: id,
    deviceId: 'dev-1',
    deviceHostname: 'mac-studio',
    projectPath: '/Users/dev/starhive',
    title: `任务 ${id}`,
    engine: 'agy',
    turnState: 'idle',
    updatedAt: '2026-12-28T11:00:00Z',
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
})

describe('partitionMobileTasks 5 级注意力分组与 Mission 折叠', () => {
  it('严格按 attention > running > review > idle > completed 分组并折叠 Mission 阶段子任务', () => {
    const chats: ChatSummary[] = [
      makeChat('t-attention', { pendingApprovals: 1, title: '需审批任务' }),
      makeChat('t-running', { turnState: 'running', title: '执行中任务' }),
      makeChat('t-review', { taskIntent: 'plan', title: '方案待拍板' }),
      makeChat('t-idle', { title: '普通空闲任务' }),
      makeChat('t-merged', { title: 'PR 已合并任务' }),
      makeChat('t-mission', {
        taskKind: 'orchestrator',
        title: '主 Mission',
        missionProgress: {
          phase: 'running',
          autoAdvanceEnabled: true,
          activeChildCount: 1,
          doneMilestones: 1,
          totalMilestones: 2,
          runningStages: 1,
          failedStages: 0,
        },
      }),
      makeChat('t-stage-1', {
        title: '阶段 1 子任务',
        orchestrator: {
          deviceId: 'dev-1',
          hostId: 'host-1',
          boundAt: '2026-12-28T10:00:00Z',
          parentTaskId: 't-mission',
        },
      }),
      makeChat('t-archived', { archived: true, title: '已归档不应出现在非归档区' }),
    ]

    const boardSubtasks: BotScopedSubtasks = {
      tasks: [
        makeDigest('t-attention', { blockedKind: 'approval' }),
        makeDigest('t-running', { turnState: 'running' }),
        makeDigest('t-review', { taskIntent: 'plan' }),
        makeDigest('t-idle'),
        makeDigest('t-merged', { prNumber: 42, prState: 'merged' }),
        makeDigest('t-mission', {
          taskKind: 'orchestrator',
          missionProgress: {
            phase: 'running',
            autoAdvanceEnabled: true,
            activeChildCount: 1,
            doneMilestones: 1,
            totalMilestones: 2,
            runningStages: 1,
            failedStages: 0,
          },
        }),
        makeDigest('t-stage-1', {
          orchestrator: {
            deviceId: 'dev-1',
            hostId: 'host-1',
            boundAt: '2026-12-28T10:00:00Z',
            parentTaskId: 't-mission',
          },
        }),
      ],
      decisions: [],
      confirmations: [],
    }

    const res = partitionMobileTasks({
      devices: [DEV],
      chatsByDevice: { 'dev-1': chats },
      boardSubtasks,
      filter: 'all',
    })

    // 已归档任务被严格过滤，阶段子任务被折叠到 Mission 下
    expect(res.groups.map(g => g.key)).toEqual([
      'attention',
      'running',
      'review',
      'idle',
      'completed',
    ])
    expect(res.counts).toEqual({
      all: 6,
      attention: 1,
      running: 2,
      completed: 1,
      merged: 1,
    })
    expect(res.mergedDigests.map(d => d.chatId)).toEqual(['t-merged'])

    const missionEntry = res.allItems.find(item => item.chat.chatId === 't-mission')
    expect(missionEntry?.missionChildren.map(c => c.chat.chatId)).toEqual(['t-stage-1'])
  })
})

describe('MobileTasksView 分组、筛选、单卡归档与一键归档已合并', () => {
  it('展示 5 级分组、4 枚升级筛选芯片、单卡归档与顶栏一键归档已合并', () => {
    const onArchiveTask = vi.fn(async () => undefined)
    const onArchiveMergedTasks = vi.fn(async () => undefined)
    const onOpenChat = vi.fn()

    const chats: ChatSummary[] = [
      makeChat('t-att', { pendingApprovals: 1, title: '审批任务' }),
      makeChat('t-run', { turnState: 'running', title: '运行任务' }),
      makeChat('t-done', { title: '已合并任务' }),
    ]
    const boardSubtasks: BotScopedSubtasks = {
      tasks: [
        makeDigest('t-att', { blockedKind: 'approval' }),
        makeDigest('t-run', { turnState: 'running' }),
        makeDigest('t-done', { prNumber: 88, prState: 'merged' }),
      ],
      decisions: [],
      confirmations: [],
    }

    render(
      <MobileTasksView
        embedded
        noScrollWrapper
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': chats }}
        boardSubtasks={boardSubtasks}
        now={NOW}
        onOpenChat={onOpenChat}
        onArchiveTask={onArchiveTask}
        onArchiveMergedTasks={onArchiveMergedTasks}
      />,
    )

    expect(screen.getByTestId('mobile-task-group-attention')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-task-group-running')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-task-group-completed')).toBeInTheDocument()

    // 顶栏一键归档已合并
    const bulkBtn = screen.getByTestId('mobile-tasks-archive-all-merged')
    expect(bulkBtn).toHaveTextContent('一键归档已合并 (1)')
    fireEvent.click(bulkBtn)
    expect(onArchiveMergedTasks).toHaveBeenCalledTimes(1)

    // 单卡快捷归档
    fireEvent.click(screen.getByTestId('mobile-task-archive-t-done'))
    expect(onArchiveTask).toHaveBeenCalledWith({
      chatId: 't-done',
      deviceId: 'dev-1',
      kind: 'task',
    })

    // 筛选芯片：已完成未归档
    fireEvent.click(screen.getByTestId('mobile-tasks-filter-completed'))
    expect(screen.getByTestId('mobile-task-card-t-done')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-task-card-t-run')).toBeNull()

    // 筛选芯片：待处理
    fireEvent.click(screen.getByTestId('mobile-tasks-filter-attention'))
    expect(screen.getByTestId('mobile-task-card-t-att')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-task-card-t-done')).toBeNull()
  })

  it('复合 Plan+Mission 卡片展示真实阶段进度(3/9、0/6)、waiting_trigger 与 waitingReason，按需展开全量阶段且概览不重复渲染顶部时间轴，顶栏与列表计数统一为 2', async () => {
    const nowIso = '2026-12-30T07:00:00.000Z'
    const orch = { deviceId: 'dev-1', hostId: 'bot:trade', botId: 'bot:trade', boundAt: nowIso }
    const progress9 = {
      phase: 'running' as const,
      doneMilestones: 0,
      totalMilestones: 0,
      activeChildCount: 1,
      autoAdvanceEnabled: true,
      doneStages: 3,
      totalStages: 9,
      runningStages: 1,
      currentStageIds: ['stage4'],
    }
    const progress6 = {
      phase: 'waiting_trigger' as const,
      doneMilestones: 0,
      totalMilestones: 0,
      activeChildCount: 0,
      waitingReason: '等待 15:30 盘后时间门禁放行',
      autoAdvanceEnabled: true,
      doneStages: 0,
      totalStages: 6,
      runningStages: 1,
      currentStageIds: ['gate_1530'],
    }
    const chats: ChatSummary[] = [
      makeChat('plan-9', {
        title: '[规划] 供给侧四项补强联合编排',
        taskIntent: 'plan',
        managedMissionId: 'mission-9',
        orchestrator: orch,
      }),
      makeChat('mission-9', {
        title: '9 阶段联合编排 Mission',
        taskKind: 'orchestrator',
        missionProgress: progress9,
        orchestrator: orch,
      }),
      makeChat('child-stage4', {
        title: '阶段 4：特征物化',
        turnState: 'running',
        orchestrator: { ...orch, parentTaskId: 'mission-9', milestoneId: 'stage4' },
      }),
      makeChat('plan-6', {
        title: '[规划] 盘后分批修复方案',
        taskIntent: 'plan',
        managedMissionId: 'mission-6',
        orchestrator: orch,
      }),
      makeChat('mission-6', {
        title: '6 阶段盘后修复 Mission',
        taskKind: 'orchestrator',
        missionProgress: progress6,
        orchestrator: orch,
      }),
    ]
    const boardSubtasks: BotScopedSubtasks = {
      tasks: [
        makeDigest('plan-9', { title: '[规划] 供给侧四项补强联合编排', taskIntent: 'plan', managedMissionId: 'mission-9', orchestrator: orch }),
        makeDigest('mission-9', { title: '9 阶段联合编排 Mission', taskKind: 'orchestrator', ownerPlanChatId: 'plan-9', missionProgress: progress9, orchestrator: orch }),
        makeDigest('child-stage4', { title: '阶段 4：特征物化', turnState: 'running', orchestrator: { ...orch, parentTaskId: 'mission-9', milestoneId: 'stage4' } }),
        makeDigest('plan-6', { title: '[规划] 盘后分批修复方案', taskIntent: 'plan', managedMissionId: 'mission-6', orchestrator: orch }),
        makeDigest('mission-6', { title: '6 阶段盘后修复 Mission', taskKind: 'orchestrator', ownerPlanChatId: 'plan-6', missionProgress: progress6, orchestrator: orch }),
      ],
      decisions: [],
      confirmations: [],
    }

    // 统一计数口径：合并后顶层活跃任务为 2，运行中为 2
    expect(summarizeMobileBotTasks({ 'dev-1': chats })).toEqual({
      total: 2,
      activeCount: 2,
      runningCount: 2,
      pendingApprovalCount: 0,
    })

    const missionGet = vi.fn(async (_devId: string, missionChatId: string): Promise<MissionGetResponse> => {
      if (missionChatId === 'mission-9') {
        return {
          chatId: 'mission-9',
          title: '9 阶段联合编排 Mission',
          projectPath: '/Users/dev/starhive',
          ledger: {
            schemaVersion: 1,
            goal: '9 阶段联合编排',
            phase: 'running',
            milestones: [],
            stages: Array.from({ length: 9 }, (_, i) => ({
              id: `stage${i + 1}`,
              title: i === 3 ? '阶段 4：特征物化' : `阶段 ${i + 1}`,
              prompt: `执行阶段 ${i + 1}`,
              projectPath: '/Users/dev/starhive',
              dependsOn: i === 0 ? [] : [`stage${i}`],
              status: i < 3 ? 'completed' : i === 3 ? 'running' : 'pending',
              advanceOn: 'completed',
              failureCount: 0,
              ...(i < 3 ? { chatId: `arch-stage-${i + 1}` } : i === 3 ? { chatId: 'child-stage4' } : {}),
              updatedAt: nowIso,
            })),
            budget: { maxAutoTurns: 10, autoTurnsUsed: 0, maxChildTasks: 12, childTasksCreated: 4, autoAdvanceEnabled: true },
            updatedAt: nowIso,
          },
          progress: progress9,
        }
      }
      return {
        chatId: 'mission-6',
        title: '6 阶段盘后修复 Mission',
        projectPath: '/Users/dev/starhive',
        ledger: {
          schemaVersion: 1,
          goal: '6 阶段盘后修复',
          phase: 'waiting_trigger',
          waitingReason: progress6.waitingReason,
          milestones: [],
          stages: [
            {
              id: 'gate_1530',
              kind: 'time_gate',
              title: '盘后 15:30 时间门禁',
              prompt: '等待收盘',
              projectPath: '/Users/dev/starhive',
              dependsOn: [],
              status: 'running',
              advanceOn: 'completed',
              timeGate: { notBefore: '2026-12-30T07:30:00.000Z', reason: '等待收盘后放行' },
              waitingUntil: '2026-12-30T07:30:00.000Z',
              failureCount: 0,
              updatedAt: nowIso,
            },
            ...Array.from({ length: 5 }, (_, i) => ({
              id: `fix_${i + 1}`,
              title: `修复批次 ${i + 1}`,
              prompt: `修复批次 ${i + 1}`,
              projectPath: '/Users/dev/starhive',
              dependsOn: [i === 0 ? 'gate_1530' : `fix_${i}`],
              status: 'pending' as const,
              advanceOn: 'completed' as const,
              failureCount: 0,
              updatedAt: nowIso,
            })),
          ],
          budget: { maxAutoTurns: 10, autoTurnsUsed: 0, maxChildTasks: 12, childTasksCreated: 0, autoAdvanceEnabled: true },
          updatedAt: nowIso,
        },
        progress: progress6,
      }
    })
    const conn = { scm: { missionGet } } as unknown as UiConnection
    const onOpenChat = vi.fn()
    const onOpenStageTask = vi.fn()

    render(
      <MobileTasksView
        embedded
        noScrollWrapper
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': chats }}
        boardSubtasks={boardSubtasks}
        connection={conn}
        connectionOpen
        now={NOW}
        onOpenChat={onOpenChat}
        onOpenStageTask={onOpenStageTask}
      />,
    )

    // 嵌入概览不再重复渲染顶部 MobileMissionTimeline
    expect(screen.queryByTestId('mobile-mission-timeline')).toBeNull()
    expect(screen.getByTestId('mobile-tasks-filter-all')).toHaveTextContent('全部 (2)')
    expect(screen.getByTestId('mobile-tasks-filter-running')).toHaveTextContent('运行中 (2)')

    // 卡片 1：9 阶段（已完成 3，运行第 4）
    expect(screen.getByTestId('mobile-task-composite-badge-plan-9')).toHaveTextContent('方案+监护')
    expect(screen.getByTestId('mobile-task-mission-badge-plan-9')).toHaveTextContent('Mission 3/9')
    expect(screen.getByTestId('mobile-task-mission-children-toggle-plan-9')).toHaveTextContent('▸ 阶段 3/9')

    // 卡片 2：6 阶段 time_gate（waiting_trigger + waitingReason + 阶段 0/6）
    expect(screen.getByTestId('mobile-task-primary-badge-plan-6')).toHaveTextContent('等待触发')
    expect(screen.getByTestId('mobile-task-mission-badge-plan-6')).toHaveTextContent('等待触发 0/6')
    expect(screen.getByTestId('mobile-task-waiting-reason-plan-6')).toHaveTextContent('等待 15:30 盘后时间门禁放行')
    expect(screen.getByTestId('mobile-task-mission-children-toggle-plan-6')).toHaveTextContent('▸ 阶段 0/6')

    // 点击展开卡片 1：按需拉取并展示全部 9 个阶段
    fireEvent.click(screen.getByTestId('mobile-task-mission-children-toggle-plan-9'))
    await waitFor(() => {
      expect(missionGet).toHaveBeenCalledWith('dev-1', 'mission-9')
      expect(screen.getByTestId('mobile-task-stage-stage1')).toHaveTextContent('已完成')
      expect(screen.getByTestId('mobile-task-stage-stage4')).toHaveTextContent('执行中')
      expect(screen.getByTestId('mobile-task-stage-stage9')).toHaveTextContent('待派发')
    })
    fireEvent.click(screen.getByTestId('mobile-task-stage-stage4'))
    expect(onOpenChat).toHaveBeenCalledWith('dev-1', expect.objectContaining({ chatId: 'child-stage4' }))
    fireEvent.click(screen.getByTestId('mobile-task-open-mission-plan-9'))
    expect(onOpenStageTask).toHaveBeenCalledWith('mission-9', '/Users/dev/starhive', 'dev-1')

    // 点击展开卡片 2：按需拉取并展示全部 6 个阶段与 time_gate 提示
    fireEvent.click(screen.getByTestId('mobile-task-mission-children-toggle-plan-6'))
    await waitFor(() => {
      expect(missionGet).toHaveBeenCalledWith('dev-1', 'mission-6')
      expect(screen.getByTestId('mobile-task-stage-gate_1530')).toHaveTextContent('等待触发')
      expect(screen.getByTestId('mobile-task-stage-fix_5')).toHaveTextContent('待派发')
    })
  })
})

describe('MobileBotArchivedSection 折叠懒加载、去重合并、只读查看与恢复', () => {
  it('默认折叠展示 recentAutoArchived 计数；展开按需懒拉并去重合并，支持只读查看与恢复', async () => {
    const autoItems: HostAgentAutoArchivedTask[] = [
      {
        chatId: 'arch-auto-1',
        title: '自动回收调研任务',
        projectPath: '/Users/dev/starhive',
        archivedAt: '2026-12-28T11:30:00Z',
        summary: '已完成调研并自动回收',
        taskIntent: 'explore',
        deviceId: 'dev-1',
        deviceHostname: 'mac-studio',
      },
    ]
    const listChats = vi.fn(async () => ({
      chats: [
        makeChat('arch-auto-1', { archived: true, title: '自动回收调研任务', taskIntent: 'explore' }),
        makeChat('arch-manual-2', { archived: true, title: '手动归档方案任务', taskIntent: 'plan' }),
        makeChat('active-3', { archived: false, title: '活跃任务不应进入已归档' }),
      ],
    }))
    const conn = { listChats } as unknown as UiConnection
    const onInspectArchived = vi.fn()
    const onReopenTask = vi.fn(async () => true)

    render(
      <MobileBotArchivedSection
        bot={BOT}
        allBots={[BOT]}
        devices={[DEV]}
        recentAutoArchived={autoItems}
        connection={conn}
        online
        canWrite
        now={NOW}
        refreshNonce={0}
        onInspectArchived={onInspectArchived}
        onReopenTask={onReopenTask}
      />,
    )

    // 折叠态不触发 listChats，仅显示 recentAutoArchived 计数
    expect(listChats).not.toHaveBeenCalled()
    expect(screen.getByTestId('mobile-bot-overview-archived-count')).toHaveTextContent('最近回收 1')
    expect(screen.queryByTestId('mobile-bot-section-archived')).toBeNull()

    // 展开后懒拉 listChats({ includeClosed: true, includeArchived: true }) 并去重合并
    fireEvent.click(screen.getByTestId('mobile-bot-overview-archived-toggle'))
    await waitFor(() => {
      expect(listChats).toHaveBeenCalledWith('dev-1', {
        includeClosed: true,
        includeArchived: true,
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId('mobile-archived-item-arch-auto-1')).toBeInTheDocument()
      expect(screen.getByTestId('mobile-archived-item-arch-manual-2')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('mobile-archived-item-active-3')).toBeNull()
    expect(screen.getByTestId('mobile-bot-overview-archived-count')).toHaveTextContent('2 项')

    // 点击条目标记 archived: true 只读查看
    fireEvent.click(screen.getByTestId('mobile-archived-item-arch-manual-2'))
    expect(onInspectArchived).toHaveBeenCalledWith(
      'dev-1',
      expect.objectContaining({ chatId: 'arch-manual-2', archived: true }),
    )

    // 点击一键恢复继续
    fireEvent.click(screen.getByTestId('mobile-archived-reopen-arch-auto-1'))
    expect(onReopenTask).toHaveBeenCalledWith({
      chatId: 'arch-auto-1',
      title: '自动回收调研任务',
      deviceId: 'dev-1',
      kind: 'task',
    })
  })

  it('MobileBotDisplayPane 完整透传 board.recentAutoArchived 与 subtasks 至概览区', async () => {
    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-28T12:00:00Z',
      scope: { kind: 'device' },
      activeTasks: [makeDigest('t-m1', { prNumber: 12, prState: 'merged' })],
      pendingDecisions: [],
      enabledCronsCount: 0,
      recentAutoArchived: [
        {
          chatId: 'arch-b1',
          title: 'Board 自动回收项',
          projectPath: '/Users/dev/starhive',
          archivedAt: '2026-12-28T11:45:00Z',
          summary: '已回收',
          taskIntent: 'explore',
        },
      ],
    }
    const conn = {
      state: 'open',
      subscribe: vi.fn(() => () => undefined),
      listChats: vi.fn(async () => ({ chats: [] })),
      bot: {
        ideas: { list: vi.fn(async () => ({ ideas: [], updatedAt: 1 })) },
        ui: { listPages: vi.fn(async () => ({ schemaVersion: 1, rev: 'r1', lastKnownGoodCommit: null, pages: [] })) },
      },
    } as unknown as UiConnection

    render(
      <MobileBotDisplayPane
        bot={BOT}
        allBots={[BOT]}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': [makeChat('t-m1', { title: '已合并任务' })] }}
        connection={conn}
        connectionOpen
        online
        canWrite
        board={board}
        busyAction={false}
        onPrefillChat={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenQuickIdea={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    expect(screen.getByTestId('mobile-task-group-completed')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-tasks-archive-all-merged')).toHaveTextContent('一键归档已合并 (1)')
    expect(screen.getByTestId('mobile-bot-overview-archived-count')).toHaveTextContent('最近回收 1')
  })
})

describe('MobileChatPage 归档只读保护与恢复入口', () => {
  it('summary.archived === true 时展示只读态横幅、禁用输入，点击恢复继续后调用 reopenTask 并恢复输入', async () => {
    const reopenTask = vi.fn(async () => ({ alreadyActive: false }))
    const conn = {
      state: 'open',
      subscribe: vi.fn(() => () => undefined),
      subscribeChat: vi.fn(() => () => undefined),
      getChatCatalog: vi.fn(async () => ({ features: [] })),
      reopenTask,
    } as unknown as UiConnection
    const onReopened = vi.fn()
    const onToast = vi.fn()

    render(
      <MobileChatPage
        connection={conn}
        deviceId="dev-1"
        deviceHostname="mac-studio"
        projectPath="/Users/dev/starhive"
        summary={makeChat('arch-1', { archived: true, title: '已归档历史任务' })}
        connectionOpen
        deviceOnline
        onBack={vi.fn()}
        onOpenTerminal={vi.fn()}
        onReopened={onReopened}
        onToast={onToast}
      />,
    )

    // 只读横幅可见，输入框被禁用/隐藏
    expect(screen.getByTestId('mobile-chat-archived-banner')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-chat-composer-input')).toBeNull()

    // 点击「恢复继续」调用 reopenTask 并解除只读保护
    fireEvent.click(screen.getByTestId('mobile-chat-reopen-btn'))
    await waitFor(() => {
      expect(reopenTask).toHaveBeenCalledWith('dev-1', {
        chatId: 'arch-1',
        recyclePolicy: 'manual',
      })
    })
    await waitFor(() => {
      expect(screen.queryByTestId('mobile-chat-archived-banner')).toBeNull()
      expect(screen.getByTestId('mobile-chat-composer-input')).toBeInTheDocument()
    })
    expect(onReopened).toHaveBeenCalledTimes(1)
  })
})

describe('Stage 3 统一折叠器：MobileProjectDetail 单卡折叠、ownerPlanChatId 零反写与 archiveOwnerPlan 联动归档', () => {
  it('MobileProjectDetail 复用 Protocol 唯一折叠器折叠 Plan↔Mission 与阶段子任务，且区分点击卡片与查看推进图', () => {
    const plan = makeChat('proj-plan-1', {
      title: '[规划] 移动端双 Tab 融合方案',
      taskIntent: 'plan',
    })
    const mission = makeChat('proj-mission-1', {
      title: '移动端双 Tab 融合 Mission',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'proj-plan-1',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 3,
        runningStages: 1,
      },
    })
    const stageChild = makeChat('proj-stage-1', {
      title: 'Stage 1 协议折叠器',
      turnState: 'running',
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'bot:starhive',
        boundAt: '2026-12-28T10:00:00Z',
        parentTaskId: 'proj-mission-1',
      },
    })
    const onOpenChat = vi.fn()
    const onOpenMission = vi.fn()

    render(
      <MobileProjectDetail
        project={PROJ}
        device={DEV}
        chats={[plan, mission, stageChild]}
        sessions={[]}
        connection={null}
        now={NOW}
        onBack={vi.fn()}
        onOpenChat={onOpenChat}
        onOpenMission={onOpenMission}
        onOpenTerminal={vi.fn()}
        onCreateShell={vi.fn()}
      />,
    )

    // 3 条原始会话折叠为 1 张复合卡
    expect(screen.getByTestId('mobile-project-tab-chats')).toHaveTextContent('对话 (1)')
    expect(screen.getByTestId('mobile-project-chat-proj-plan-1')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-project-chat-proj-mission-1')).toBeNull()
    expect(screen.queryByTestId('mobile-project-chat-proj-stage-1')).toBeNull()
    expect(screen.getByTestId('mobile-project-composite-badge-proj-plan-1')).toHaveTextContent('方案+监护')
    expect(screen.getByTestId('mobile-project-mission-badge-proj-plan-1')).toHaveTextContent('Mission 1/3')

    // 点击卡片主体打开 Plan 复合条目，点击「查看推进图 ↗」显式打开 Mission
    fireEvent.click(screen.getByTestId('mobile-project-chat-proj-plan-1'))
    expect(onOpenChat).toHaveBeenCalledWith(plan)

    fireEvent.click(screen.getByTestId('mobile-project-open-mission-proj-plan-1'))
    expect(onOpenMission).toHaveBeenCalledWith(mission)

    // 展开折叠阶段子任务并点击进入
    fireEvent.click(screen.getByTestId('mobile-project-mission-toggle-proj-plan-1'))
    expect(screen.getByTestId('mobile-project-stage-child-proj-stage-1')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('mobile-project-stage-child-proj-stage-1'))
    expect(onOpenChat).toHaveBeenCalledWith(stageChild)
  })

  it('mergeBotBoardTasksIntoMobileChats 不再单向反写 plan.managedMissionId，summarizeMobileBotTasks 与 partitionMobileTasks 均凭 ownerPlanChatId 双向折叠', () => {
    const remoteDev: DeviceSummary = { ...DEV, deviceId: 'dev-remote', hostname: 'gpu-node' }
    const planWithoutBacklink = makeChat('plan-x', { title: '跨机规划', taskIntent: 'plan' })
    const missionDigest = makeDigest('mission-x', {
      deviceId: 'dev-remote',
      deviceHostname: 'gpu-node',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-x',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 2,
        runningStages: 1,
      },
    })

    const merged = mergeBotBoardTasksIntoMobileChats(
      { 'dev-1': [planWithoutBacklink] },
      [missionDigest],
      BOT,
      [BOT],
    )
    // 验证未污染 planChat.managedMissionId，且 mission 保留 ownerPlanChatId
    expect(merged['dev-1']?.[0]?.managedMissionId).toBeUndefined()
    expect(merged['dev-remote']?.[0]?.ownerPlanChatId).toBe('plan-x')

    // 唯一折叠器跨设备完成单卡折叠与统计
    expect(summarizeMobileBotTasks(merged)).toEqual({
      total: 1,
      activeCount: 1,
      runningCount: 1,
      pendingApprovalCount: 0,
    })
    const part = partitionMobileTasks({
      devices: [DEV, remoteDev],
      chatsByDevice: merged,
      filter: 'all',
    })
    expect(part.counts.all).toBe(1)
    expect(part.allItems[0]?.boundMission?.chatId).toBe('mission-x')
    expect(part.allItems[0]?.defaultFace).toBe('mission')
  })

  it('MobileBotDisplayPane 归档已完成复合卡时透传 archiveOwnerPlan: true 并按 archivedOwnerPlanChatId 刷新双端列表', async () => {
    const completedProgress = {
      phase: 'completed' as const,
      doneMilestones: 0,
      totalMilestones: 0,
      activeChildCount: 0,
      autoAdvanceEnabled: true,
      doneStages: 2,
      totalStages: 2,
    }
    const plan = makeChat('plan-done-1', { title: '已完成方案', taskIntent: 'plan', managedMissionId: 'mission-done-1' })
    const mission = makeChat('mission-done-1', {
      title: '已完成 Mission',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-done-1',
      missionProgress: completedProgress,
    })
    const archiveTask = vi.fn(async () => ({
      archived: true as const,
      reason: 'completed' as const,
      cleanup: { worktreeRemoved: false, branchDeleted: false, terminalsKilled: 0, sharedByOthers: false },
      archivedOwnerPlanChatId: 'plan-done-1',
    }))
    const conn = {
      state: 'open',
      subscribe: vi.fn(() => () => undefined),
      archiveTask,
      listChats: vi.fn(async () => ({ chats: [] })),
      bot: {
        ideas: { list: vi.fn(async () => ({ ideas: [], updatedAt: 1 })) },
        ui: { listPages: vi.fn(async () => ({ schemaVersion: 1, rev: 'r1', lastKnownGoodCommit: null, pages: [] })) },
      },
    } as unknown as UiConnection
    const onRefreshChats = vi.fn()
    const onToast = vi.fn()

    render(
      <MobileBotDisplayPane
        bot={BOT}
        allBots={[BOT]}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': [plan, mission] }}
        connection={conn}
        connectionOpen
        online
        canWrite
        board={{
          generatedAt: '2026-12-28T12:00:00Z',
          scope: { kind: 'device' },
          activeTasks: [
            makeDigest('plan-done-1', { taskIntent: 'plan', managedMissionId: 'mission-done-1' }),
            makeDigest('mission-done-1', { taskKind: 'orchestrator', ownerPlanChatId: 'plan-done-1', missionProgress: completedProgress }),
          ],
          pendingDecisions: [],
          enabledCronsCount: 0,
        }}
        busyAction={false}
        onPrefillChat={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenQuickIdea={vi.fn()}
        onRefreshChats={onRefreshChats}
        onToast={onToast}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-task-archive-plan-done-1'))
    await waitFor(() =>
      expect(archiveTask).toHaveBeenCalledWith('dev-1', 'mission-done-1', false, {
        archiveOwnerPlan: true,
      }),
    )
    expect(onRefreshChats).toHaveBeenCalledWith('dev-1')
    expect(onToast).toHaveBeenCalledWith('已归档 Mission 与来源 Plan')
  })
})
