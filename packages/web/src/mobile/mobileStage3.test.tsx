import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentTaskConfirmation,
  type MissionGetResponse,
  type Project,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge, type DesktopNotificationTarget } from '../lib/clientBridge'
import { botDraftKey, readChatDraft, writeChatDraft } from '../state/persistence'
import { MobileChatPage } from './MobileChatPage'
import { deviceHostDraftKey } from './MobileHostAgentPage'
import { MobileShell } from './MobileShell'
import { MobileTasksView } from './MobileTasksView'

const DEV_1: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'gpu-node-1',
  os: 'linux',
  arch: 'x64',
  version: '0.150.0',
  home: '/home/dev',
  status: 'online',
  lastSeenAt: '2026-12-18T10:00:00.000Z',
}

const PROJ_1: Project = {
  deviceId: 'dev-1',
  path: '/home/dev/starhive',
  addedAt: '2026-12-18T08:00:00.000Z',
}

const BOT_ALPHA: BotDefinition = {
  id: 'bot-alpha',
  name: '产品研究助手',
  kind: 'scenario',
  hostDeviceId: 'dev-1',
  avatar: '🧪',
  description: '产品调研助手',
  personaPrompt: '',
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  scope: { mode: 'cluster' },
  createdAt: Date.parse('2026-12-18T08:00:00.000Z'),
  updatedAt: Date.parse('2026-12-18T08:00:00.000Z'),
}

const NOW_MS = Date.parse('2026-12-18T10:20:00.000Z')

const MISSION_LEDGER: MissionGetResponse = {
  chatId: 'chat-mission-1',
  ledger: {
    schemaVersion: 1,
    goal: 'Starhive 安卓 App UI 改造',
    phase: 'running',
    milestones: [],
    budget: {
      maxAutoTurns: 20,
      autoTurnsUsed: 2,
      maxChildTasks: 12,
      childTasksCreated: 2,
      autoAdvanceEnabled: true,
    },
    updatedAt: '2026-12-18T10:15:00.000Z',
    stages: [
      {
        id: 'stage-1',
        title: 'Stage 1 原生能力修复',
        description: '修复图片选择与 IME Insets',
        prompt: 'stage 1',
        dependsOn: [],
        status: 'merged',
        chatId: 'chat-stage-1',
        projectPath: '/home/dev/starhive',
        advanceOn: 'pr_merged',
        failureCount: 0,
        updatedAt: '2026-12-18T09:45:00.000Z',
        artifacts: { prNumber: 413, prState: 'MERGED' },
      },
      {
        id: 'stage-2',
        title: 'Stage 2 Bot 工作区',
        description: '落地 Bot 对话与展示区双段切换',
        prompt: 'stage 2',
        dependsOn: ['stage-1'],
        status: 'running',
        chatId: 'chat-stage-2',
        projectPath: '/home/dev/starhive',
        advanceOn: 'pr_merged',
        failureCount: 0,
        updatedAt: '2026-12-18T10:10:00.000Z',
      },
      {
        id: 'stage-3',
        title: 'Stage 3 Mission 纵向图',
        description: '补齐 Mission 纵向时间轴与 Host 入口',
        prompt: 'stage 3',
        dependsOn: ['stage-2'],
        status: 'pending',
        projectPath: '/home/dev/starhive',
        advanceOn: 'pr_merged',
        failureCount: 0,
        updatedAt: '2026-12-18T10:15:00.000Z',
      },
    ],
  },
  progress: {
    phase: 'running',
    autoAdvanceEnabled: true,
    activeChildCount: 1,
    doneStages: 1,
    totalStages: 3,
    doneMilestones: 1,
    totalMilestones: 3,
  },
}

const MISSION_CHAT: ChatSummary = {
  chatId: 'chat-mission-1',
  engine: 'claude',
  cwd: '/home/dev/starhive',
  mode: 'default',
  kind: 'task',
  taskKind: 'orchestrator',
  turnState: 'running',
  pendingApprovals: 0,
  lastSeq: 5,
  title: '安卓 UI 改造 Mission',
  missionProgress: MISSION_LEDGER.progress,
  createdAt: '2026-12-18T09:00:00.000Z',
  updatedAt: '2026-12-18T10:15:00.000Z',
}

const STALLED_CHAT: ChatSummary = {
  chatId: 'chat-stage-2',
  engine: 'claude',
  cwd: '/home/dev/starhive',
  mode: 'default',
  kind: 'task',
  turnState: 'running',
  stallLevel: 'warn',
  lastActivityAt: '2026-12-18T10:10:00.000Z',
  activeToolSummary: 'bash: pnpm test',
  pendingApprovals: 0,
  lastSeq: 12,
  title: 'Stage 2 子任务',
  createdAt: '2026-12-18T09:30:00.000Z',
  updatedAt: '2026-12-18T10:10:00.000Z',
}

const DONE_CHAT: ChatSummary = {
  chatId: 'chat-stage-1',
  engine: 'claude',
  cwd: '/home/dev/starhive',
  mode: 'default',
  kind: 'task',
  turnState: 'idle',
  pendingApprovals: 0,
  lastSeq: 20,
  title: 'Stage 1 已完成任务',
  createdAt: '2026-12-18T09:00:00.000Z',
  updatedAt: '2026-12-18T09:45:00.000Z',
}

function makeMockConnection(): UiConnection {
  return {
    state: 'open',
    connect: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
    openChat: vi.fn(async () => ({
      chatId: STALLED_CHAT.chatId,
      engine: 'claude',
      cwd: '/home/dev/starhive',
      mode: 'default',
      turnState: 'running',
      lastSeq: 2,
      events: [
        {
          seq: 1,
          ts: '2026-12-18T10:00:00.000Z',
          type: 'assistant_msg',
          text: '> 关键设计决策：保持 4-Tab 底部导航\n\n已完成分析。',
        },
      ],
    })),
    closeChat: vi.fn(async () => undefined),
    sendChat: vi.fn(async () => ({ seq: 3 })),
    interruptChat: vi.fn(async () => undefined),
    restartChatEngine: vi.fn(async () => ({ ok: true })),
    muteChatStall: vi.fn(async () => ({ ok: true })),
    archiveTask: vi.fn(async () => ({ ok: true })),
    chatArchive: vi.fn(async () => ({ ok: true })),
    approveChat: vi.fn(async () => undefined),
    chatAnswer: vi.fn(async () => undefined),
    gitStatus: vi.fn(async () => ({ files: [] })),
    gitDiff: vi.fn(async () => ({ diff: '' })),
    scm: {
      missionGet: vi.fn(async () => MISSION_LEDGER),
    },
    hostAgent: {
      get: vi.fn(async () => ({
        summary: {
          deviceId: 'dev-1',
          scope: { kind: 'device' },
          turnState: 'idle',
          pendingDecisionsCount: 0,
          unconfirmedTasksCount: 0,
        },
        entries: [],
        hasMore: false,
      })),
      getBoard: vi.fn(async () => ({
        pendingTaskConfirmations: [],
      })),
      listCrons: vi.fn(async () => ({ crons: [] })),
      send: vi.fn(async () => ({ seq: 1 })),
      abort: vi.fn(async () => undefined),
    },
  } as unknown as UiConnection
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  delete window.__STARHIVE_ANDROID__
})

describe('Stage 3: Mission 纵向图、Task 解卡管理、节点 Host 入口与 Android 本地通知桥接', () => {
  it('MobileTasksView 渲染 Mission 纵向推进图、阶段依赖与一键进入子任务，并支持状态筛选与疑似卡死高亮', () => {
    const onOpenChat = vi.fn()
    const onOpenStageTask = vi.fn()
    render(
      <MobileTasksView
        devices={[DEV_1]}
        projects={[PROJ_1]}
        chatsByDevice={{ 'dev-1': [MISSION_CHAT, STALLED_CHAT, DONE_CHAT] }}
        initialMissionDataByChatId={{ 'chat-mission-1': MISSION_LEDGER }}
        now={NOW_MS}
        onOpenChat={onOpenChat}
        onOpenStageTask={onOpenStageTask}
        onCreateChat={vi.fn(async () => undefined)}
      />,
    )

    expect(screen.getByTestId('mobile-mission-timeline')).toBeTruthy()
    expect(screen.getByTestId('mobile-mission-stage-stage-1')).toBeTruthy()
    expect(screen.getByTestId('mobile-mission-stage-deps-stage-2').textContent).toContain('#1')
    expect(screen.getByTestId('mobile-mission-stage-deps-stage-3').textContent).toContain('#2')

    fireEvent.click(screen.getByTestId('mobile-mission-stage-open-stage-2'))
    expect(onOpenStageTask).toHaveBeenCalledWith('chat-stage-2', '/home/dev/starhive', 'dev-1')

    // 疑似卡死任务自动高亮
    const stallBadge = screen.getByTestId('mobile-task-stall-badge-chat-stage-2')
    expect(stallBadge.textContent).toContain('已静默 10m')

    // 筛选「已完成」仅保留 DONE_CHAT
    fireEvent.click(screen.getByTestId('mobile-tasks-filter-done'))
    expect(screen.getByTestId('mobile-task-card-chat-stage-1')).toBeTruthy()
    expect(screen.queryByTestId('mobile-task-card-chat-stage-2')).toBeNull()

    // 筛选「活跃」仅保留 running 任务
    fireEvent.click(screen.getByTestId('mobile-tasks-filter-active'))
    expect(screen.getByTestId('mobile-task-card-chat-stage-2')).toBeTruthy()
    expect(screen.queryByTestId('mobile-task-card-chat-stage-1')).toBeNull()
  })

  it('MobileChatPage 展示 Stall 告警横幅、一键快捷解卡、收敛顶栏与更多菜单（复制 ID / 归档 / 终端）', async () => {
    const conn = makeMockConnection()
    const onBack = vi.fn()
    const onOpenTerminal = vi.fn()
    const onArchived = vi.fn()
    const onToast = vi.fn()

    render(
      <MobileChatPage
        connection={conn}
        deviceId="dev-1"
        deviceHostname="gpu-node-1"
        deviceHome="/home/dev"
        projectPath="/home/dev/starhive"
        summary={STALLED_CHAT}
        connectionOpen
        deviceOnline
        onBack={onBack}
        onOpenTerminal={onOpenTerminal}
        onArchived={onArchived}
        onToast={onToast}
      />,
    )

    // Stall 告警横幅与一键快捷解卡
    expect(screen.getByTestId('mobile-chat-stall-banner')).toBeTruthy()
    fireEvent.click(screen.getByTestId('mobile-chat-unstuck-btn'))
    await waitFor(() => {
      expect(conn.restartChatEngine).toHaveBeenCalledWith('dev-1', 'chat-stage-2')
    })

    // 收敛顶栏：Diff 与 ⋯ 可见，且消息区支持图片附件入口
    expect(screen.getByTestId('mobile-chat-diff-btn')).toBeTruthy()
    expect(screen.getByTestId('mobile-chat-attach-btn')).toBeTruthy()

    // 打开「⋯」Bottom Sheet：复制 Task ID、打开终端、归档任务
    fireEvent.click(screen.getByTestId('mobile-chat-more-btn'))
    expect(screen.getByTestId('mobile-chat-copy-task-id')).toBeTruthy()
    expect(screen.getByTestId('mobile-chat-more-terminal')).toBeTruthy()

    fireEvent.click(screen.getByTestId('mobile-chat-more-archive'))
    await waitFor(() => {
      expect(conn.archiveTask).toHaveBeenCalledWith('dev-1', 'chat-stage-2')
      expect(onArchived).toHaveBeenCalledTimes(1)
      expect(onBack).toHaveBeenCalledTimes(1)
    })
  })

  it('MobileDevicesView 直出 Host Agent 与终端按钮，进入全屏 Host Agent 路由保持草稿隔离与 Fail-Closed 确认条', async () => {
    const conn = makeMockConnection()
    writeChatDraft(botDraftKey('bot-alpha'), 'Bot 专属草稿')
    writeChatDraft(deviceHostDraftKey('dev-1'), 'Host 专属草稿')

    const taintedConfirm: HostAgentTaskConfirmation = {
      id: 'conf-tainted',
      taskRef: { deviceId: 'dev-1', projectPath: '/home/dev/starhive', chatId: 'c-1', title: '高危任务' },
      summary: '外部触发的高危变更',
      state: 'pending',
      category: 'plan_approval',
      severity: 'high',
      tainted: true,
      recommendedAction: { label: '批准', prompt: '批准执行' },
      createdAt: '2026-12-18T10:00:00.000Z',
      updatedAt: '2026-12-18T10:00:00.000Z',
      reportSeq: 1,
    }

    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV_1]}
        projects={[PROJ_1]}
        chatsByDevice={{ 'dev-1': [STALLED_CHAT] }}
        sessionsByDevice={{ 'dev-1': [] }}
        bots={[BOT_ALPHA]}
        initialConfirmationsByAttentionId={{ 'host:device:dev-1': [taintedConfirm] }}
        canWrite
        now={NOW_MS}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-tab-nodes'))
    expect(screen.getByTestId('mobile-device-host-agent-dev-1')).toBeTruthy()
    expect(screen.getByTestId('mobile-device-terminal-dev-1')).toBeTruthy()

    fireEvent.click(screen.getByTestId('mobile-device-host-agent-dev-1'))
    expect(await screen.findByTestId('mobile-host-agent-page')).toBeTruthy()
    expect(
      (screen.getByTestId('mobile-host-composer-input') as HTMLTextAreaElement).value,
    ).toBe('Host 专属草稿')
    // Bot 草稿未被串线覆盖
    expect(readChatDraft(botDraftKey('bot-alpha'))).toBe('Bot 专属草稿')

    // 污点高危项 Fail-Closed：不展示一键直发按钮，展示阻断提示
    expect(screen.getByTestId('mobile-host-confirm-blocked')).toBeTruthy()
    expect(screen.queryByTestId('mobile-host-confirm-all-btn')).toBeNull()
  })

  it('clientBridge Android 分支打通 notifyAttention 与 onNotificationClick 并由 MobileShell 路由到对应 Bot/Task', async () => {
    const holder: { listener: ((target?: DesktopNotificationTarget) => void) | null } = {
      listener: null,
    }
    const notifySpy = vi.fn(async () => ({ notified: true }))
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: vi.fn(async () => ({
        version: '0.150.0',
        wsBaseUrl: 'ws://127.0.0.1:18080',
        mode: 'paired' as const,
      })),
      scanQrCode: vi.fn(async () => null),
      probeTailnet: vi.fn(async () => ({ checked: true, reachable: true })),
      openExternal: vi.fn(async () => true),
      checkForUpdates: vi.fn(async () => ({ status: 'idle' as const })),
      installUpdate: vi.fn(async () => undefined),
      notifyAttention: notifySpy,
      onNotificationClick: listener => {
        holder.listener = listener
        return () => {
          holder.listener = null
        }
      },
    }

    const bridge = getClientBridge()
    bridge.notifyAttention({
      id: 'att-bot-1',
      title: '待确认',
      body: '产品研究助手有待确认事项',
      target: { kind: 'bot', botId: 'bot-alpha' },
    })
    expect(notifySpy).toHaveBeenCalledTimes(1)

    const conn = makeMockConnection()
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV_1]}
        projects={[PROJ_1]}
        chatsByDevice={{ 'dev-1': [STALLED_CHAT] }}
        sessionsByDevice={{ 'dev-1': [] }}
        bots={[BOT_ALPHA]}
        canWrite
        now={NOW_MS}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    expect(holder.listener).not.toBeNull()
    holder.listener?.({ kind: 'bot', botId: 'bot-alpha' })
    expect(await screen.findByTestId('mobile-bot-workspace')).toBeTruthy()
  })
})
