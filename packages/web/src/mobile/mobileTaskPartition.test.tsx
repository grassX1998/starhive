import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type BotScopedSubtasks,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentAutoArchivedTask,
  type HostAgentStateBoard,
  type HostAgentTaskDigest,
  type Project,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../conn/UiConnection'
import { MobileBotArchivedSection } from './MobileBotArchivedSection'
import { MobileBotDisplayPane } from './MobileBotDisplayPane'
import { MobileChatPage } from './MobileChatPage'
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
        crons={[]}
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
