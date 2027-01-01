import type { ChatSummary, Project } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { keyForProject } from '../../state/workspaceState'
import { makeDevice } from '../../test/fixtures'
import { DeviceOverviewWorkspace } from './DeviceOverviewWorkspace'

afterEach(() => cleanup())

describe('DeviceOverviewWorkspace 纯设备 / 节点管理面板', () => {
  it('展示节点信息、快捷操作、托管项目与活跃任务，且不渲染任何 Host Agent 聊天输入框', () => {
    const device = makeDevice({
      deviceId: 'dev-1',
      hostname: 'workstation-1',
      os: 'linux',
      arch: 'x64',
      version: '0.150.0',
      home: '/home/dev',
      status: 'online',
      caps: ['fs', 'git', 'chat'],
      metrics: {
        cpuLoad: { load1: 1.25, load5: 1.0, load15: 0.8 },
        mem: { usedBytes: 8 * 1024 ** 3, totalBytes: 32 * 1024 ** 3 },
        disk: { usedBytes: 100 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 },
        uptimeSec: 3600,
      },
    })
    const projA: Project = { deviceId: 'dev-1', path: '/home/dev/repo-a', addedAt: '2026-12-10T00:00:00Z' }
    const projB: Project = { deviceId: 'dev-1', path: '/home/dev/repo-b', addedAt: '2026-12-10T00:00:00Z' }
    const chats: ChatSummary[] = [
      {
        chatId: 'c-1',
        engine: 'agy',
        cwd: projA.path,
        projectPath: projA.path,
        mode: 'default',
        kind: 'task',
        title: '修复登录鉴权',
        turnState: 'running',
        pendingApprovals: 1,
        createdAt: '2026-12-10T01:00:00Z',
        updatedAt: '2026-12-10T01:05:00Z',
        lastSeq: 5,
      },
      {
        chatId: 'c-2',
        engine: 'agy',
        cwd: projB.path,
        projectPath: projB.path,
        mode: 'default',
        kind: 'task',
        title: '重构文档站',
        turnState: 'idle',
        pendingApprovals: 0,
        createdAt: '2026-12-10T00:30:00Z',
        updatedAt: '2026-12-10T00:40:00Z',
        lastSeq: 2,
      },
      {
        chatId: 'c-archived',
        engine: 'agy',
        cwd: projA.path,
        projectPath: projA.path,
        mode: 'default',
        kind: 'task',
        title: '已归档任务',
        turnState: 'idle',
        pendingApprovals: 0,
        archived: true,
        createdAt: '2026-12-09T00:00:00Z',
        updatedAt: '2026-12-09T01:00:00Z',
        lastSeq: 1,
      },
    ]

    const onOpenProjectChat = vi.fn()
    const onOpenProject = vi.fn()
    const onArchiveProjectChat = vi.fn()
    const onOpenFolder = vi.fn()
    const onNewSession = vi.fn()
    const onDeviceInfo = vi.fn()
    const onDeviceUpdate = vi.fn()

    render(
      <DeviceOverviewWorkspace
        device={device}
        projects={[projA, projB]}
        deviceChats={chats}
        sidebarVisible
        onShowSidebar={vi.fn()}
        onOpenProjectChat={onOpenProjectChat}
        onOpenProject={onOpenProject}
        onArchiveProjectChat={onArchiveProjectChat}
        deviceOps={{
          connectionPhase: 'open',
          canWrite: true,
          now: Date.parse('2026-12-10T01:10:00Z'),
          availableVersion: '0.151.0',
          onOpenFolder,
          onNewSession,
          onDeviceInfo,
          onDeviceUpdate,
        }}
        onToast={vi.fn()}
      />,
    )

    const root = screen.getByTestId('device-overview-workspace')
    expect(root.querySelector('textarea')).toBeNull()
    expect(screen.queryByTestId('device-chat-pane')).toBeNull()

    expect(screen.getByTestId('device-overview-meta')).toHaveTextContent('Linux (x64)')
    expect(screen.getByTestId('device-overview-meta')).toHaveTextContent('v0.150.0')
    expect(screen.getByTestId('device-overview-meta')).toHaveTextContent('托管项目 2')
    expect(screen.getByTestId('device-overview-meta')).toHaveTextContent('活跃任务 2')

    // 活跃任务列表不包含已归档任务，并支持进入与归档
    expect(screen.getByTestId('device-active-task-c-1')).toHaveTextContent('修复登录鉴权')
    expect(screen.getByTestId('device-active-task-c-2')).toHaveTextContent('重构文档站')
    expect(screen.queryByTestId('device-active-task-c-archived')).toBeNull()

    fireEvent.click(within(screen.getByTestId('device-active-task-c-1')).getByRole('button', { name: '进入' }))
    expect(onOpenProjectChat).toHaveBeenCalledWith(keyForProject(projA), 'c-1')

    fireEvent.click(within(screen.getByTestId('device-active-task-c-2')).getByRole('button', { name: '归档' }))
    expect(onArchiveProjectChat).toHaveBeenCalledWith(keyForProject(projB), chats[1])

    // 通过右侧托管项目卡片聚焦筛选活跃任务
    const cardA = screen.getByTestId('host-project-card-repo-a')
    fireEvent.click(within(cardA).getByRole('button', { name: '聚焦筛选' }))
    expect(screen.getByTestId('device-active-task-c-1')).toBeInTheDocument()
    expect(screen.queryByTestId('device-active-task-c-2')).toBeNull()

    fireEvent.click(within(cardA).getByRole('button', { name: '进入工作区 ↗' }))
    expect(onOpenProject).toHaveBeenCalledWith(projA.path, 'dev-1')

    // 快捷入口触发
    fireEvent.click(screen.getByRole('button', { name: '更新到 0.151.0' }))
    expect(onDeviceUpdate).toHaveBeenCalledWith('0.151.0')
    fireEvent.click(screen.getByRole('button', { name: '新建终端' }))
    expect(onNewSession).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('device-overview-device-info'))
    expect(onDeviceInfo).toHaveBeenCalledTimes(1)
  })

  it('Windows 节点（loadavg=[0,0,0]）在概览条优先展示 cpuPercent 百分比', () => {
    const winDevice = makeDevice({
      deviceId: 'dev-win',
      hostname: 'win-builder',
      os: 'win32',
      arch: 'x64',
      version: '0.160.0',
      status: 'online',
      metrics: {
        cpuLoad: { load1: 0, load5: 0, load15: 0 },
        cpuPercent: 42.6,
        cpuCores: 16,
        mem: { usedBytes: 16 * 1024 ** 3, totalBytes: 64 * 1024 ** 3 },
        disk: { usedBytes: 200 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 },
        uptimeSec: 1200,
      },
    })
    render(
      <DeviceOverviewWorkspace
        device={winDevice}
        projects={[]}
        sidebarVisible
        onShowSidebar={vi.fn()}
        onToast={vi.fn()}
      />,
    )
    const metricsEl = screen.getByTestId('device-overview-metrics-dev-win')
    expect(metricsEl).toHaveTextContent('CPU')
    expect(metricsEl).toHaveTextContent('43%')
    expect(metricsEl).toHaveTextContent('25%')
    expect(metricsEl).toHaveTextContent('20%')
    expect(metricsEl.getAttribute('title')).toContain('CPU 42.6%')
  })

  it('复用 Protocol 折叠器将 Plan↔Mission 与阶段子任务单卡折叠，对齐活跃计数、展开阶段与归档目标', () => {
    const device = makeDevice({
      deviceId: 'dev-1',
      hostname: 'workstation-1',
      os: 'linux',
      arch: 'x64',
      version: '0.183.0',
      home: '/home/dev',
      status: 'online',
      caps: ['fs', 'git', 'chat'],
    })
    const projA: Project = { deviceId: 'dev-1', path: '/home/dev/repo-a', addedAt: '2026-12-10T00:00:00Z' }
    const planChat: ChatSummary = {
      chatId: 'plan-dev-1',
      engine: 'agy',
      cwd: projA.path,
      projectPath: projA.path,
      mode: 'default',
      kind: 'task',
      taskIntent: 'plan',
      title: '统一方案 A',
      turnState: 'idle',
      pendingApprovals: 0,
      createdAt: '2026-12-10T01:00:00Z',
      updatedAt: '2026-12-10T01:01:00Z',
      lastSeq: 2,
    }
    const missionChat: ChatSummary = {
      chatId: 'miss-dev-1',
      engine: 'agy',
      cwd: projA.path,
      projectPath: projA.path,
      mode: 'default',
      kind: 'task',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-dev-1',
      title: '统一方案 A Mission',
      turnState: 'idle',
      pendingApprovals: 0,
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 2,
        runningStages: 1,
      },
      createdAt: '2026-12-10T01:02:00Z',
      updatedAt: '2026-12-10T01:05:00Z',
      lastSeq: 3,
    }
    const stageChild: ChatSummary = {
      chatId: 'stage-dev-1',
      engine: 'agy',
      cwd: projA.path,
      projectPath: projA.path,
      mode: 'default',
      kind: 'task',
      title: 'Stage 2 前端收口',
      turnState: 'running',
      pendingApprovals: 1,
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'mission:miss-dev-1',
        parentTaskId: 'miss-dev-1',
        parentTaskTitle: '统一方案 A Mission',
        milestoneId: 's2',
        boundAt: '2026-12-10T01:03:00Z',
      },
      createdAt: '2026-12-10T01:03:00Z',
      updatedAt: '2026-12-10T01:06:00Z',
      lastSeq: 4,
    }

    const onOpenProjectChat = vi.fn()
    const onArchiveProjectChat = vi.fn()

    render(
      <DeviceOverviewWorkspace
        device={device}
        projects={[projA]}
        deviceChats={[planChat, missionChat, stageChild]}
        sidebarVisible
        onShowSidebar={vi.fn()}
        onOpenProjectChat={onOpenProjectChat}
        onArchiveProjectChat={onArchiveProjectChat}
        onToast={vi.fn()}
      />,
    )

    // 3 条底层记录折叠为 1 张复合卡，活跃计数对齐为 1
    expect(screen.getByTestId('device-overview-meta')).toHaveTextContent('活跃任务 1')
    expect(screen.getByTestId('device-active-tasks-card')).toHaveTextContent('本机活跃任务（1）')
    expect(screen.getByTestId('device-active-task-plan-dev-1')).toBeInTheDocument()
    expect(screen.queryByTestId('device-active-task-miss-dev-1')).toBeNull()
    expect(screen.queryByTestId('device-active-task-stage-dev-1')).toBeNull()
    expect(screen.getByTestId('device-composite-badge-plan-dev-1')).toHaveTextContent('方案+监护')
    expect(screen.getByTestId('device-mission-badge-miss-dev-1')).toBeInTheDocument()
    expect(screen.getByTestId('device-active-task-plan-dev-1')).toHaveTextContent('1 待审批')

    // 展开阶段子任务并支持点击进入阶段子任务
    fireEvent.click(screen.getByTestId('device-mission-toggle-plan-dev-1'))
    expect(screen.getByTestId('device-stage-child-stage-dev-1')).toHaveTextContent('Stage 2 前端收口')
    fireEvent.click(within(screen.getByTestId('device-stage-child-stage-dev-1')).getByRole('button', { name: '进入' }))
    expect(onOpenProjectChat).toHaveBeenCalledWith(keyForProject(projA), 'stage-dev-1')

    // 归档复合卡默认指向 Mission 以触发服务端 archiveOwnerPlan 联动归档
    fireEvent.click(within(screen.getByTestId('device-active-task-plan-dev-1')).getByRole('button', { name: '归档' }))
    expect(onArchiveProjectChat).toHaveBeenCalledWith(keyForProject(projA), missionChat)
  })
})
