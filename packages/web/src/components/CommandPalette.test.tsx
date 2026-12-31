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
        engine: 'agy',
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

  it('消费 unifiedAttention 时与 countBadgeAttentionItems 同口径：含高危 plan_approval、过滤 fixing_ci 且 AI 任务去重', () => {
    const pKey = keyForProject(PROJECT)
    const onOpenProjectChat = vi.fn()
    const planChat: ChatSummary = {
      chatId: 'c-plan-high',
      engine: 'agy',
      cwd: PROJECT.path,
      mode: 'default',
      kind: 'task',
      taskIntent: 'plan',
      title: '高危巡检修复方案',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-12-10T08:00:00Z',
      updatedAt: '2026-12-10T08:00:00Z',
    }
    const fixingCiChat: ChatSummary = {
      chatId: 'c-fixing-ci',
      engine: 'codex',
      cwd: PROJECT.path,
      mode: 'default',
      kind: 'task',
      title: '自动修复 CI 任务',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-12-10T08:00:00Z',
      updatedAt: '2026-12-10T08:00:00Z',
      remoteStatus: {
        ci: { state: 'failed' },
        delivery: { phase: 'fixing_ci' },
      } as ChatSummary['remoteStatus'],
    }
    const baseQueueItem = (chat: ChatSummary, attentionKind?: 'ci_failed') => ({
      hotkeyId: `chat:${pKey}\u0000${chat.chatId}`,
      projectKey: pKey,
      projectName: 'starhive',
      projectPath: PROJECT.path,
      duplicateProject: false,
      device: DEVICE,
      offline: false,
      chat,
      bucket: 'attention' as const,
      ...(attentionKind !== undefined ? { attentionKind } : {}),
      merged: false,
      unread: false,
      promotedSession: false,
    })

    render(
      <CommandPalette
        devices={[DEVICE]}
        sessions={{}}
        projects={[PROJECT]}
        projectChats={{ [pKey]: [planChat, fixingCiChat] }}
        unifiedAttention={[
          {
            kind: 'plan_approval',
            id: 'plan:c-plan-high',
            priority: 2,
            updatedAtMs: 2000,
            severity: 'high',
            item: baseQueueItem(planChat),
          },
          {
            kind: 'chat',
            id: 'chat:c-fixing-ci',
            priority: 4,
            updatedAtMs: 1500,
            item: baseQueueItem(fixingCiChat, 'ci_failed'),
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

    // 高危 plan_approval 进入「待处理决策」且不在「AI 任务」重复出现
    const planOptions = screen.getAllByRole('option', { name: /高危巡检修复方案/ })
    expect(planOptions).toHaveLength(1)
    expect(planOptions[0]).toHaveTextContent('方案待审·高危')
    // fixing_ci 仅保留在普通 AI 任务中，不进入「待处理决策」
    const fixingOption = screen.getByRole('option', { name: /自动修复 CI 任务/ })
    expect(fixingOption).toBeInTheDocument()
    fireEvent.click(planOptions[0]!)
    expect(onOpenProjectChat).toHaveBeenCalledWith(pKey, 'c-plan-high')
  })

  it('待处理决策按 preview.kind 区分「待回答」与「待审批」', () => {
    const pKey = keyForProject(PROJECT)
    const makeWaitChat = (chatId: string, title: string): ChatSummary => ({
      chatId,
      engine: 'agy',
      cwd: PROJECT.path,
      mode: 'default',
      kind: 'task',
      title,
      turnState: 'idle',
      pendingApprovals: 1,
      lastSeq: 1,
      createdAt: '2026-12-10T08:00:00Z',
      updatedAt: '2026-12-10T08:00:00Z',
    })
    const qChat = makeWaitChat('c-q', '需要确认方案')
    const aChat = makeWaitChat('c-a', '需要审批命令')
    const wrap = (chat: ChatSummary) => ({
      kind: 'chat' as const,
      id: `chat:${pKey}\u0000${chat.chatId}`,
      priority: 0,
      updatedAtMs: 2000,
      item: {
        hotkeyId: `chat:${pKey}\u0000${chat.chatId}`,
        projectKey: pKey,
        projectName: 'starhive',
        projectPath: PROJECT.path,
        duplicateProject: false,
        device: DEVICE,
        offline: false,
        chat,
        bucket: 'attention' as const,
        attentionKind: 'waiting' as const,
        merged: false,
        unread: false,
        promotedSession: false,
      },
    })
    render(
      <CommandPalette
        devices={[DEVICE]}
        sessions={{}}
        projects={[PROJECT]}
        unifiedAttention={[wrap(qChat), wrap(aChat)]}
        chatApprovalPreviews={{
          'dev-1\u0000c-q': { requestId: 'r-q', kind: 'question', summary: '选哪个区域？' },
          'dev-1\u0000c-a': { requestId: 'r-a', kind: 'approval', summary: '运行脚本' },
        }}
        connection="open"
        activeDeviceId="dev-1"
        onClose={vi.fn()}
        onOpenProjectChat={vi.fn()}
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
    expect(screen.getByRole('option', { name: /需要确认方案/ })).toHaveTextContent('待回答')
    expect(screen.getByRole('option', { name: /需要审批命令/ })).toHaveTextContent('待审批')
  })
})
