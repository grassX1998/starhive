// @vitest-environment jsdom
import type { ChatSummary, DeviceSummary, MissionGetResponse } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../conn/UiConnection'
import { MobileBackStackProvider } from './mobileBackStack'
import {
  formatMobileChatSubtitle,
  isMobileMissionChat,
  MobileChatOrMissionRoute,
  MobileMissionPage,
} from './MobileMissionPage'
import { resolveMobileTaskRoute } from './mobileShellHelpers'
import { MobileTasksView } from './MobileTasksView'

afterEach(() => {
  cleanup()
})

const NOW_ISO = '2026-12-30T10:00:00.000Z'

const REMOTE_DEV: DeviceSummary = {
  deviceId: 'dev-glu',
  hostname: 'glu-research',
  status: 'online',
  os: 'linux',
  arch: 'x64',
  version: '0.180.0',
  home: '/home/dev',
  lastSeenAt: NOW_ISO,
}

const LOCAL_DEV: DeviceSummary = {
  deviceId: 'dev-local',
  hostname: 'mac-studio',
  status: 'online',
  os: 'darwin',
  arch: 'arm64',
  version: '0.180.0',
  home: '/Users/dev',
  lastSeenAt: NOW_ISO,
}

function makeMissionSummary(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: '82i4mgvpfuli',
    engine: 'agy',
    cwd: '/home/dev/.local/share/starhive/state/chats/82i4mgvpfuli',
    mode: 'default',
    kind: 'task',
    taskKind: 'orchestrator',
    workspace: {
      mode: 'none',
      rootPath: '/home/dev/.local/share/starhive/state/chats/82i4mgvpfuli',
      vcsKind: 'non-git',
      readonly: true,
    },
    turnState: 'idle',
    pendingApprovals: 0,
    lastSeq: 2,
    title: 'P1-1~P1-4 模型与策略深度优化',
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
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  }
}

function makePlanSummary(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 'plan00000001',
    engine: 'agy',
    cwd: '/Users/dev/gluttonous',
    projectPath: '/Users/dev/gluttonous',
    mode: 'default',
    kind: 'task',
    taskIntent: 'plan',
    managedMissionId: '82i4mgvpfuli',
    turnState: 'idle',
    pendingApprovals: 0,
    lastSeq: 4,
    title: '[规划] 模型与策略优化方案',
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  }
}

function makeMissionResponse(phase: 'running' | 'paused' = 'running'): MissionGetResponse {
  return {
    chatId: '82i4mgvpfuli',
    title: 'P1-1~P1-4 模型与策略深度优化',
    projectPath: '/home/dev/gluttonous',
    ledger: {
      schemaVersion: 1,
      goal: '分阶段落地模型训练与策略回测',
      phase,
      ownerPlanChatId: 'plan00000001',
      milestones: [],
      stages: [
        {
          id: 's1',
          title: 'P1-1 数据管道校验',
          prompt: '校验数据管道',
          projectPath: '/home/dev/gluttonous',
          dependsOn: [],
          status: 'completed',
          advanceOn: 'completed',
          failureCount: 0,
          updatedAt: NOW_ISO,
        },
        {
          id: 's2',
          title: 'P1-2 特征工程与回测',
          prompt: '执行特征工程',
          projectPath: '/home/dev/gluttonous',
          deviceId: 'dev-glu',
          chatId: 'stage-chat-2',
          dependsOn: ['s1'],
          status: 'running',
          advanceOn: 'completed',
          failureCount: 0,
          updatedAt: NOW_ISO,
        },
        {
          id: 's3',
          kind: 'time_gate',
          title: 'P1-3 盘后时间门禁',
          prompt: '等待收盘',
          projectPath: '/home/dev/gluttonous',
          dependsOn: ['s2'],
          status: 'pending',
          advanceOn: 'completed',
          timeGate: { notBefore: '2026-12-30T15:30:00.000Z', reason: '等待收盘后放行' },
          failureCount: 0,
          updatedAt: NOW_ISO,
        },
      ],
      budget: {
        maxAutoTurns: 10,
        autoTurnsUsed: 1,
        maxChildTasks: 8,
        childTasksCreated: 2,
        autoAdvanceEnabled: true,
      },
      updatedAt: NOW_ISO,
    },
    progress: {
      phase,
      doneMilestones: 0,
      totalMilestones: 0,
      activeChildCount: 1,
      autoAdvanceEnabled: true,
      doneStages: 1,
      totalStages: 3,
      runningStages: phase === 'running' ? 1 : 0,
      pausedStages: phase === 'paused' ? 1 : 0,
    },
  }
}

describe('MobileMissionPage 与移动端 Mission 路由分流', () => {
  it('跨节点 Mission 调用远端 scm.missionGet、无空聊天态/Diff/输入框、副标题不泄露裸 chatId，并支持抽屉返回栈与暂停控制', async () => {
    const missionData = makeMissionResponse('running')
    const pausedData = makeMissionResponse('paused')
    const missionGet = vi.fn(async () => missionData)
    const missionControl = vi.fn(async () => ({
      chatId: '82i4mgvpfuli',
      ledger: pausedData.ledger,
      progress: pausedData.progress,
    }))
    const conn = {
      state: 'open',
      subscribe: vi.fn(() => () => undefined),
      scm: { missionGet, missionControl },
    } as unknown as UiConnection

    const backStackRef: { current: { register: (h: () => boolean) => () => void; dispatch: () => boolean } | null } = {
      current: null,
    }
    const onBack = vi.fn()
    const onOpenStageTask = vi.fn()
    const onToast = vi.fn()

    render(
      <MobileBackStackProvider apiRef={backStackRef}>
        <MobileMissionPage
          connection={conn}
          deviceId="dev-glu"
          deviceHostname="glu-research"
          chatsByDevice={{
            'dev-glu': [
              makeMissionSummary(),
              {
                ...makePlanSummary({ chatId: 'stage-chat-2', managedMissionId: undefined, title: '阶段 2 子任务' }),
                cwd: '/home/dev/gluttonous',
                projectPath: '/home/dev/gluttonous',
              },
            ],
            'dev-local': [makePlanSummary()],
          }}
          summary={makeMissionSummary()}
          connectionOpen
          deviceOnline
          onBack={onBack}
          onOpenStageTask={onOpenStageTask}
          onToast={onToast}
        />
      </MobileBackStackProvider>,
    )

    await waitFor(() => expect(missionGet).toHaveBeenCalledWith('dev-glu', '82i4mgvpfuli'))
    await waitFor(() => expect(screen.getByTestId('mission-dag-canvas')).toBeInTheDocument())

    // 断言不渲染聊天空态、Diff 按钮、输入框，且副标题正确取 projectPath 而非裸 chatId
    expect(screen.queryByText(/暂无消息/)).toBeNull()
    expect(screen.queryByTestId('mobile-chat-diff-btn')).toBeNull()
    expect(screen.queryByTestId('mobile-chat-composer-input')).toBeNull()
    expect(screen.getByTestId('mobile-mission-subtitle')).toHaveTextContent('glu-research · gluttonous')
    expect(screen.getByTestId('mobile-mission-subtitle').textContent).not.toContain('82i4mgvpfuli')

    // 内部状态目录兜底测试：无 projectPath 时只展示主机名，不泄露裸目录名
    expect(
      formatMobileChatSubtitle('glu-research', '/home/dev/.local/share/starhive/state/chats/82i4mgvpfuli'),
    ).toBe('glu-research')

    // 首屏阶段详情抽屉默认收起（defaultDrawerOpen=false），不遮挡 DAG
    const drawer = screen.getByTestId('mission-stage-drawer')
    expect(drawer.getAttribute('aria-hidden')).toBe('true')

    // 点击阶段节点展开抽屉；Android 返回键优先收起抽屉而非直接退出页面
    fireEvent.click(screen.getByTestId('mission-stage-s2'))
    expect(drawer.getAttribute('aria-hidden')).toBeNull()
    expect(backStackRef.current?.dispatch()).toBe(true)
    await waitFor(() => expect(drawer.getAttribute('aria-hidden')).toBe('true'))
    expect(onBack).not.toHaveBeenCalled()

    // 暂停控制正确透传远端 deviceId
    fireEvent.click(screen.getByTestId('mission-btn-pause'))
    await waitFor(() =>
      expect(missionControl).toHaveBeenCalledWith(
        'dev-glu',
        expect.objectContaining({ chatId: '82i4mgvpfuli', action: 'pause' }),
      ),
    )
    await waitFor(() => expect(screen.getByTestId('mission-btn-resume')).toBeInTheDocument())
  })

  it('MobileChatOrMissionRoute 支持跨节点 Plan ↔ Mission 双面无缝切换，且对非 Git 工作区隐藏 Diff 按钮', async () => {
    const missionSummary = makeMissionSummary()
    const planSummary = makePlanSummary({
      workspace: { mode: 'none', rootPath: '/Users/dev/gluttonous', vcsKind: 'non-git', readonly: true },
    })
    const chatsByDevice: Record<string, readonly ChatSummary[]> = {
      'dev-glu': [missionSummary],
      'dev-local': [planSummary],
    }
    const conn = {
      state: 'open',
      subscribe: vi.fn(() => () => undefined),
      subscribeChat: vi.fn(() => () => undefined),
      getChatCatalog: vi.fn(async () => ({ features: [] })),
      scm: { missionGet: vi.fn(async () => makeMissionResponse()) },
    } as unknown as UiConnection

    const onReplaceChatRoute = vi.fn()
    const { rerender } = render(
      <MobileChatOrMissionRoute
        connection={conn}
        connectionOpen
        devices={[LOCAL_DEV, REMOTE_DEV]}
        chatsByDevice={chatsByDevice}
        routeDeviceId="dev-glu"
        routeChat={missionSummary}
        onBack={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenTaskById={vi.fn()}
        onReplaceChatRoute={onReplaceChatRoute}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    expect(screen.getByTestId('mobile-mission-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('dual-face-tab-plan'))
    expect(onReplaceChatRoute).toHaveBeenCalledWith('dev-local', planSummary)

    // 切到来源 Plan 后展示 MobileChatPage，带双面切换栏且隐藏非 Git Diff 按钮
    rerender(
      <MobileChatOrMissionRoute
        connection={conn}
        connectionOpen
        devices={[LOCAL_DEV, REMOTE_DEV]}
        chatsByDevice={chatsByDevice}
        routeDeviceId="dev-local"
        routeChat={planSummary}
        onBack={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenTaskById={vi.fn()}
        onReplaceChatRoute={onReplaceChatRoute}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    expect(screen.getByTestId('mobile-chat-page')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-chat-diff-btn')).toBeNull()
    fireEvent.click(screen.getByTestId('dual-face-tab-mission'))
    expect(onReplaceChatRoute).toHaveBeenCalledWith('dev-glu', missionSummary)
  })

  it('跨机未入 chatsByDevice 缓存时 resolveMobileTaskRoute 保留 Mission hint，且独立 Mission 卡片展开区展示查看推进图入口', () => {
    const resolved = resolveMobileTaskRoute({
      chatsByDevice: {},
      devices: [REMOTE_DEV],
      chatId: '82i4mgvpfuli',
      projectPath: '/home/dev/gluttonous',
      deviceId: 'dev-glu',
      hint: {
        taskKind: 'orchestrator',
        title: '远端独立 Mission',
        projectPath: '/home/dev/gluttonous',
      },
    })
    expect(resolved).not.toBeNull()
    expect(isMobileMissionChat(resolved!.chat)).toBe(true)
    expect(resolved!.chat.title).toBe('远端独立 Mission')
    expect(resolved!.chat.projectPath).toBe('/home/dev/gluttonous')

    // 独立 Mission 卡片展开区补齐「查看推进图 ↗」按钮
    const standaloneMission = makeMissionSummary({ chatId: 'standalone-m1', title: '独立编排 Mission' })
    const onOpenMission = vi.fn()
    render(
      <MobileTasksView
        embedded
        noScrollWrapper
        devices={[REMOTE_DEV]}
        projects={[]}
        chatsByDevice={{ 'dev-glu': [standaloneMission] }}
        initialMissionDataByChatId={{ 'standalone-m1': { ...makeMissionResponse(), chatId: 'standalone-m1' } }}
        now={Date.parse(NOW_ISO)}
        onOpenChat={vi.fn()}
        onOpenMission={onOpenMission}
      />,
    )
    fireEvent.click(screen.getByTestId('mobile-task-mission-children-toggle-standalone-m1'))
    fireEvent.click(screen.getByTestId('mobile-task-open-mission-standalone-m1'))
    expect(onOpenMission).toHaveBeenCalledWith('dev-glu', standaloneMission)
  })
})
