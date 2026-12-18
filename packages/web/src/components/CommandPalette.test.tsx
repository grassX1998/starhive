import { createGenesisStarhiveBot, type BotDefinition, type ChatSummary, type DeviceSummary, type Project } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { keyForProject } from '../state/workspaceState'
import { CommandPalette } from './CommandPalette'
import { StatusBar } from './StatusBar'

afterEach(() => cleanup())

const DEVICE: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'alpha-box',
  os: 'linux',
  arch: 'x64',
  version: '0.45.0',
  home: '/home/demo',
  status: 'online',
  lastSeenAt: '2026-12-10T08:00:00.000Z',
}

const PROJECT: Project = {
  deviceId: 'dev-1',
  path: '/workspace/starhive',
  addedAt: '2026-12-10T08:00:00.000Z',
}

const BOT: BotDefinition = {
  ...createGenesisStarhiveBot('dev-1'),
  id: 'bot:scn_release',
  kind: 'scenario',
  name: '发布助手',
  avatar: '🚀',
  description: '负责版本发布',
  personaPrompt: '',
  hostDeviceId: 'dev-1',
  scope: { mode: 'scoped' },
}

describe('CommandPalette 快捷入口', () => {
  it('提供 Scenario Bot、设备概览与新建 AI Task 入口并支持搜索与触发，不再展示 Device Host 双轨条目', () => {
    const onOpenBot = vi.fn()
    const onOpenDevice = vi.fn()
    const onCreateTask = vi.fn()
    const onClose = vi.fn()

    const renderPalette = () =>
      render(
        <CommandPalette
          devices={[DEVICE]}
          sessions={{}}
          projects={[PROJECT]}
          bots={[BOT]}
          connection="open"
          activeDeviceId="dev-1"
          activeProjectKey={keyForProject(PROJECT)}
          onClose={onClose}
          onOpenBot={onOpenBot}
          onOpenDevice={onOpenDevice}
          onCreateTask={onCreateTask}
          onOpenSession={vi.fn()}
          onQuickCreate={vi.fn()}
          onOpenFolder={vi.fn()}
          onRunPanel={vi.fn()}
          onAddDevice={vi.fn()}
          onSettings={vi.fn()}
          onAgentConfig={vi.fn()}
          onToggleSidebar={vi.fn()}
          onLogout={vi.fn()}
          onDeviceInfo={vi.fn()}
        />,
      )

    renderPalette()
    const input = screen.getByLabelText('搜索')

    // 1. 搜索并打开 Scenario Bot
    fireEvent.change(input, { target: { value: '发布助手' } })
    fireEvent.click(screen.getByRole('option', { name: /发布助手/ }))
    expect(onOpenBot).toHaveBeenCalledWith('bot:scn_release')

    // 2. 搜索 Device Host 应无结果；搜索设备概览可打开纯设备面板
    cleanup()
    renderPalette()
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: 'Device Host' } })
    expect(screen.queryByRole('option', { name: /Device Host/ })).toBeNull()
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '设备概览' } })
    fireEvent.click(screen.getByRole('option', { name: /alpha-box · 设备概览/ }))
    expect(onOpenDevice).toHaveBeenCalledWith('dev-1')

    // 3. 搜索并触发新建 AI Task
    cleanup()
    renderPalette()
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '新建 AI Task' } })
    fireEvent.click(screen.getByRole('option', { name: /新建 AI Task/ }))
    expect(onCreateTask).toHaveBeenCalledWith(keyForProject(PROJECT))
  })

  it('聚合 4 类阻塞项置顶「待处理决策」分组、支持搜索 Task/Chat，且 StatusBar 展示可点击计数胶囊', () => {
    const pKey = keyForProject(PROJECT)
    const onOpenProjectChat = vi.fn()
    const onNextAttention = vi.fn()
    const chats: ChatSummary[] = [
      {
        chatId: 'c-normal',
        engine: 'agy',
        cwd: PROJECT.path,
        mode: 'default',
        kind: 'task',
        title: '常规重构任务',
        turnState: 'idle',
        pendingApprovals: 0,
        lastSeq: 1,
        createdAt: '2026-12-10T08:00:00Z',
        updatedAt: '2026-12-10T08:00:00Z',
      },
      {
        chatId: 'c-wait',
        engine: 'claude',
        cwd: PROJECT.path,
        mode: 'default',
        kind: 'task',
        title: '修复生产构建',
        turnState: 'idle',
        pendingApprovals: 1,
        lastSeq: 2,
        createdAt: '2026-12-10T08:01:00Z',
        updatedAt: '2026-12-10T08:01:00Z',
      },
    ]

    render(
      <CommandPalette
        devices={[DEVICE]}
        sessions={{}}
        projects={[PROJECT]}
        projectChats={{ [pKey]: chats }}
        pendingHostAttention={[
          {
            id: 'bot:scn_release',
            sourceKind: 'bot',
            targetId: 'bot:scn_release',
            label: '发布助手',
            pendingDecisionsCount: 1,
            unconfirmedTasksCount: 0,
            updatedAtMs: 1000,
          },
        ]}
        pendingJoinRequests={[
          {
            requestId: 'req-1',
            deviceId: 'd-new',
            hostname: 'pixel-9',
            os: 'android',
            arch: 'arm64',
            sasCode: '123456',
            createdAt: 1000,
          },
        ]}
        connection="open"
        activeDeviceId="dev-1"
        onClose={vi.fn()}
        onOpenProjectChat={onOpenProjectChat}
        onOpenSession={vi.fn()}
        onQuickCreate={vi.fn()}
        onOpenFolder={vi.fn()}
        onRunPanel={vi.fn()}
        onAddDevice={vi.fn()}
        onSettings={vi.fn()}
        onAgentConfig={vi.fn()}
        onToggleSidebar={vi.fn()}
        onLogout={vi.fn()}
        onDeviceInfo={vi.fn()}
      />,
    )

    // 「待处理决策」分组仅出现一次并置顶
    expect(screen.getAllByText('待处理决策')).toHaveLength(1)
    expect(screen.getByRole('option', { name: /修复生产构建/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /待确认 · 发布助手/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /入域审批 · pixel-9/ })).toBeInTheDocument()

    // 搜索普通 Task 并点击直达
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '常规重构' } })
    fireEvent.click(screen.getByRole('option', { name: /常规重构任务/ }))
    expect(onOpenProjectChat).toHaveBeenCalledWith(pKey, 'c-normal')

    // StatusBar 常驻注意力计数胶囊
    cleanup()
    render(
      <StatusBar
        connection="open"
        gatewayUpdating={false}
        gatewayVersion="0.90.1"
        gatewayUpdateAvailable={undefined}
        deviceId="dev-1"
        projectPath={PROJECT.path}
        devices={[DEVICE]}
        attentionCount={3}
        onNextAttention={onNextAttention}
        onOpenUpdates={vi.fn()}
      />,
    )
    const pill = screen.getByTestId('statusbar-attention-pill')
    expect(pill).toHaveTextContent('3 项待处理')
    fireEvent.click(pill)
    expect(onNextAttention).toHaveBeenCalledTimes(1)
  })
})
