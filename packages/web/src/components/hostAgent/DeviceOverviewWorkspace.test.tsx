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
})
