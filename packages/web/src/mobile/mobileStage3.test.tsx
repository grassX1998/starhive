import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type ChatSummary,
  type DeviceSummary,
  type MissionGetResponse,
  type Project,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import type { UiConnection } from '../conn/UiConnection'
import {
  getClientBridge,
  type DesktopNotificationTarget,
  type NativeNotificationSettings,
  type RawAndroidBridge,
} from '../lib/clientBridge'
import { MobileChatPage } from './MobileChatPage'
import { MobileSettingsView } from './MobileSettingsView'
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
        artifacts: {
          prNumber: 413,
          prState: 'MERGED',
          prUrl: 'https://github.com/grassX1998/starhive/pull/413',
        },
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
  engine: 'agy',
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
  engine: 'agy',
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
  engine: 'agy',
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
      engine: 'agy',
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

describe('Stage 3: Mission 纵向图、Task 解卡管理、纯设备节点面板与 Android 本地通知桥接', () => {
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
    const stage1PrLink = screen.getByTestId('mobile-mission-stage-pr-stage-1')
    expect(stage1PrLink.tagName).toBe('A')
    expect(stage1PrLink.getAttribute('href')).toBe('https://github.com/grassX1998/starhive/pull/413')
    expect(screen.getByTestId('mobile-mission-stage-deps-stage-2').textContent).toContain('#1')
    expect(screen.getByTestId('mobile-mission-stage-deps-stage-3').textContent).toContain('#2')

    fireEvent.click(screen.getByTestId('mobile-mission-stage-open-stage-2'))
    expect(onOpenStageTask).toHaveBeenCalledWith('chat-stage-2', '/home/dev/starhive', 'dev-1')

    // 疑似卡死任务自动高亮
    const stallBadge = screen.getByTestId('mobile-task-stall-badge-chat-stage-2')
    expect(stallBadge.textContent).toContain('已静默 10m')

    // 筛选「运行中」仅保留 running 任务（STALLED_CHAT 与运行中的 MISSION_CHAT）
    fireEvent.click(screen.getByTestId('mobile-tasks-filter-running'))
    expect(screen.getByTestId('mobile-task-card-chat-stage-2')).toBeTruthy()
    expect(screen.queryByTestId('mobile-task-card-chat-stage-1')).toBeNull()

    // 切回「全部」可看到分组与已完成空闲任务
    fireEvent.click(screen.getByTestId('mobile-tasks-filter-all'))
    expect(screen.getByTestId('mobile-task-card-chat-stage-1')).toBeTruthy()
    expect(screen.getByTestId('mobile-task-card-chat-stage-2')).toBeTruthy()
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

  it('MobileDevicesView 保持纯设备管理面板定位（无 Host Agent 聊天入口），直出终端与托管项目快捷入口', async () => {
    const conn = makeMockConnection()
    const onCreateShell = vi.fn()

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
        onCreateShell={onCreateShell}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-rail-nodes-btn'))
    expect(screen.getByTestId('mobile-nodes-drawer')).toBeTruthy()
    expect(screen.getByTestId('mobile-devices-view')).toBeTruthy()
    expect(screen.queryByTestId('mobile-device-host-agent-dev-1')).toBeNull()
    expect(screen.getByTestId('mobile-device-terminal-dev-1')).toBeTruthy()
    expect(screen.getByTestId('mobile-device-new-shell-dev-1')).toBeTruthy()
    expect(screen.getByTestId('mobile-device-project-dev-1-starhive')).toBeTruthy()
  })

  it('clientBridge Android 分支打通 notifyAttention 与 onNotificationClick 并由 MobileShell 路由到对应 Bot/Task', async () => {
    const holder: { listener: ((target?: DesktopNotificationTarget) => void) | null } = {
      listener: null,
    }
    const notifySpy = vi.fn(async () => ({ notified: true }))
    const cancelSpy = vi.fn(async () => ({ cancelled: true }))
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
      cancelAttentionNotification: cancelSpy,
      onNotificationClick: listener => {
        holder.listener = listener
        return () => {
          holder.listener = null
        }
      },
    }

    const bridge = getClientBridge()
    bridge.notifyAttention({
      id: 'confirm:bot-alpha:chat-1:42',
      title: '待确认',
      body: '产品研究助手有待确认事项',
      channel: 'confirmations',
      target: { kind: 'bot', botId: 'bot-alpha', reportSeq: 42, confirmationId: 'conf-42', chatId: 'chat-1' },
    })
    bridge.cancelAttentionNotification('confirm:bot-alpha:chat-1:42')
    expect(notifySpy).toHaveBeenCalledTimes(1)
    expect(cancelSpy).toHaveBeenCalledWith('confirm:bot-alpha:chat-1:42')

    const conn = makeMockConnection()
    const scrollIntoViewSpy = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoViewSpy
    const botSummary = {
      hostId: 'bot-alpha',
      scope: { kind: 'device' as const },
      turnState: 'idle' as const,
      activeTasksCount: 0,
      pendingDecisionsCount: 0,
      unconfirmedTasksCount: 1,
      enabledCronsCount: 0,
      lastSeq: 42,
      updatedAt: '2026-12-28T01:00:00Z',
    }
    const botBoard = {
      activeTasks: [],
      pendingDecisions: [],
      pendingTaskConfirmations: [
        {
          id: 'conf-42',
          taskRef: { chatId: 'chat-1', title: '发布验收', projectPath: '/repo' },
          category: 'pr_merge' as const,
          state: 'pending' as const,
          reportSeq: 42,
          summary: '请确认是否合并 PR #42',
          createdAt: '2026-12-28T01:00:00Z',
          updatedAt: '2026-12-28T01:00:00Z',
        },
      ],
      activeTriggersCount: 0,
    }
    const botEntries = [
      {
        seq: 42,
        at: '2026-12-28T01:00:00Z',
        kind: 'assistant' as const,
        text: 'PR #42 已就绪，请确认是否合并',
      },
    ]
    ;(conn as unknown as Record<string, unknown>).bot = {
      get: vi.fn(async () => ({
        bot: BOT_ALPHA,
        summary: botSummary,
        board: botBoard,
        crons: [],
        triggers: [],
        triggerRecentRuns: [],
        queue: [],
        entries: botEntries,
        hasMore: false,
      })),
      subscribe: vi.fn(async () => ({
        hostId: 'bot-alpha',
        summary: botSummary,
        board: botBoard,
        crons: [],
        triggers: [],
        triggerRecentRuns: [],
        queue: [],
        entries: botEntries,
        hasMore: false,
      })),
      unsubscribe: vi.fn(async () => ({ ok: true })),
      history: vi.fn(async () => ({ entries: botEntries, hasMore: false })),
      listCrons: vi.fn(async () => ({ crons: [] })),
      listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [] })),
      listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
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
        canWrite
        now={NOW_MS}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    expect(holder.listener).not.toBeNull()
    // 1. 冷启动点击通知直达 MobileBotWorkspace 对话 Tab 并滚动高亮 reportSeq=42
    holder.listener?.({ kind: 'bot', botId: 'bot-alpha', reportSeq: 42, confirmationId: 'conf-42' })
    expect(await screen.findByTestId('mobile-bot-workspace')).toBeTruthy()
    await waitFor(() => {
      expect(scrollIntoViewSpy).toHaveBeenCalled()
    })

    // 2. 热恢复：切到「展示区」后再次点击通知，自动切回「对话」并再次定位高亮
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-pane-display')).toBeTruthy()
    scrollIntoViewSpy.mockClear()
    holder.listener?.({ kind: 'bot', botId: 'bot-alpha', reportSeq: 42, confirmationId: 'conf-42' })
    await waitFor(() => {
      expect(scrollIntoViewSpy).toHaveBeenCalled()
    })
  })

  it('MobileSettingsView 与 Android 原生 Bridge 双向同步后台保活与通知开关并支持系统引导', async () => {
    const resumeHolder: { listener: (() => void) | null } = { listener: null }
    let state = {
      backgroundSyncEnabled: false,
      confirmationsEnabled: true,
      decisionsEnabled: true,
      repliesEnabled: true,
      permissionGranted: true,
      notificationsEnabled: true,
      urgentChannelId: 'starhive_urgent_v3',
      urgentChannelImportance: 4,
      urgentChannelCanHeadsUp: true,
      urgentChannelMuted: false,
      urgentChannelVibrationEnabled: true,
      urgentChannelSoundEnabled: true,
      deviceRingerMode: 'normal' as const,
      dndActive: false,
      batteryOptimizationIgnored: false,
      serviceRunning: false,
      wsState: 'connected' as 'connected' | 'connecting' | 'disconnected' | 'offline',
      activeNodeLabel: 'MacBook-Pro',
      lastSyncAtMs: Date.now() - 5_000,
      lastError: undefined as string | undefined,
      wakeupChannelMode: 'local_live' as 'fcm' | 'local_live',
      bgPingIntervalSec: 50,
    }
    const getNotificationSettings = vi.fn(async () => ({ ...state }))
    const setNotificationSettings = vi.fn(async (patch: Partial<typeof state>) => {
      state = {
        ...state,
        ...patch,
        serviceRunning: patch.backgroundSyncEnabled ?? state.backgroundSyncEnabled,
      }
      return { ...state }
    })
    const sendTestNotification = vi.fn(async () => ({ sent: true }))
    let powerState = {
      mode: 'smart' as 'smart' | 'extreme' | 'realtime',
      tier: 'L2_FOREGROUND' as 'L2_FOREGROUND' | 'L1_LOW_POWER_LIVE' | 'L0_DEEP_SLEEP',
      runningTasksCount: 0,
      isCharging: false,
      lanBypassActive: true,
    }
    const getPowerMode = vi.fn(async () => ({ ...powerState }))
    const setPowerMode = vi.fn(async (mode: 'smart' | 'extreme' | 'realtime') => {
      powerState = { ...powerState, mode }
      return { ...powerState }
    })
    const openBatteryOptimizationSettings = vi.fn(async () => true)
    const openNotificationChannelSettings = vi.fn(async () => true)

    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({ version: '1.0.0', wsBaseUrl: null, mode: 'paired' }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({ checked: true, reachable: true, mode: 'embedded' }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
      getNotificationSettings,
      setNotificationSettings,
      sendTestNotification,
      getPowerMode,
      setPowerMode,
      openBatteryOptimizationSettings,
      openNotificationChannelSettings,
      onAppResume: fn => {
        resumeHolder.listener = fn
        return () => {
          resumeHolder.listener = null
        }
      },
    }

    const onToast = vi.fn()
    const fakeApi = {
      workspace: {
        getStatus: vi.fn(async () => ({
          enabled: false,
          members: [],
          joinRequests: [],
        })),
      },
    } as unknown as ApiClient

    render(
      <MobileSettingsView
        api={fakeApi}
        gatewayInfo={undefined}
        canWrite={false}
        now={NOW_MS}
        onToast={onToast}
        onLogout={vi.fn()}
      />,
    )

    expect(await screen.findByTestId('mobile-notification-settings-card')).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByTestId('mobile-notif-status').textContent).toContain('仅前台提醒')
    })

    // 开启后台实时提醒 -> 调原生 setNotificationSettings 并回显运行中
    fireEvent.click(screen.getByTestId('toggle-bg-sync'))
    await waitFor(() => {
      expect(setNotificationSettings).toHaveBeenCalledWith({ backgroundSyncEnabled: true })
      expect(screen.getByTestId('mobile-notif-status').textContent).toContain('后台保活运行中')
    })

    // 关闭待确认提醒
    fireEvent.click(screen.getByTestId('toggle-confirmations-notif'))
    await waitFor(() => {
      expect(setNotificationSettings).toHaveBeenCalledWith({ confirmationsEnabled: false })
    })

    // 关闭待审批提醒
    fireEvent.click(screen.getByTestId('toggle-decisions-notif'))
    await waitFor(() => {
      expect(setNotificationSettings).toHaveBeenCalledWith({ decisionsEnabled: false })
    })

    // 关闭 Bot 回复与任务汇报提醒
    fireEvent.click(screen.getByTestId('toggle-replies-notif'))
    await waitFor(() => {
      expect(setNotificationSettings).toHaveBeenCalledWith({ repliesEnabled: false })
    })

    // 校验通知链路诊断卡内容与一键发送测试通知（含延迟 3 秒测试）
    expect(screen.getByTestId('mobile-notif-diagnostics')).toBeTruthy()
    expect(screen.getByTestId('diag-ws-status').textContent).toContain('MacBook-Pro')
    expect(screen.getByTestId('diag-ws-status').textContent).toContain('50s 心跳')
    expect(screen.getByTestId('diag-fcm-status').textContent).toContain('云推送（FCM）')
    expect(screen.getByTestId('diag-fcm-wake').textContent).toContain('暂无云唤醒记录')
    expect(screen.getByTestId('diag-last-error').textContent).toContain('无异常')
    fireEvent.click(screen.getByTestId('btn-send-test-notif'))
    await waitFor(() => {
      expect(sendTestNotification).toHaveBeenCalledTimes(1)
      expect(onToast).toHaveBeenCalledWith('测试通知已发送，请查看系统通知栏')
    })
    fireEvent.click(screen.getByTestId('btn-send-delayed-test-notif'))
    await waitFor(() => {
      expect(sendTestNotification).toHaveBeenCalledWith({ delayMs: 3000 })
      expect(onToast).toHaveBeenCalledWith('已预约 3 秒后发送测试通知，请立即切回桌面或锁屏查看横幅与震动')
    })

    // 后台省电模式三档切换与 LAN 直连标识
    await waitFor(() => {
      expect(screen.getByTestId('mobile-power-tier-badge').textContent).toContain('LAN 直连省电')
    })
    fireEvent.click(screen.getByTestId('power-mode-extreme'))
    await waitFor(() => {
      expect(setPowerMode).toHaveBeenCalledWith('extreme')
      expect(screen.getByTestId('mobile-power-mode-hint').textContent).toContain('切后台 20 秒')
    })
    fireEvent.click(screen.getByTestId('power-mode-realtime'))
    await waitFor(() => {
      expect(setPowerMode).toHaveBeenCalledWith('realtime')
      expect(screen.getByTestId('mobile-power-mode-hint').textContent).toContain('始终维持低功耗长连')
    })

    // 系统通知渠道（高优渠道 + 应用总设置双入口） & 电池优化跳转
    fireEvent.click(screen.getByTestId('btn-open-notif-settings'))
    fireEvent.click(screen.getByTestId('btn-open-app-notif-settings'))
    fireEvent.click(screen.getByTestId('btn-open-battery-settings'))
    await waitFor(() => {
      expect(openNotificationChannelSettings).toHaveBeenCalledWith('urgent')
      expect(openNotificationChannelSettings).toHaveBeenCalledWith(undefined)
      expect(openBatteryOptimizationSettings).toHaveBeenCalledTimes(1)
    })

    // 从系统设置返回（onAppResume）时重新拉取权限与电池优化状态
    state = { ...state, batteryOptimizationIgnored: true }
    resumeHolder.listener?.()
    await waitFor(() => {
      expect(screen.getByTestId('mobile-battery-opt-status').textContent).toContain('已忽略优化')
    })
  })

  it('旧版 Android 原生壳缺少诊断与测试通知桥接时展示明确升级提示且不回退浏览器 Notification API', async () => {
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({
        version: '0.187.0',
        shellVersion: '0.183.0',
        bundleSource: 'bundle',
        wsBaseUrl: null,
        mode: 'paired',
      }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({ checked: true, reachable: true, mode: 'embedded' }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
      getNotificationSettings: async () => ({
        backgroundSyncEnabled: true,
        confirmationsEnabled: true,
        decisionsEnabled: true,
        permissionGranted: true,
        batteryOptimizationIgnored: false,
        serviceRunning: false,
      }),
      setNotificationSettings: async () => ({
        backgroundSyncEnabled: true,
        confirmationsEnabled: true,
        decisionsEnabled: true,
        permissionGranted: true,
        batteryOptimizationIgnored: false,
        serviceRunning: false,
      }),
      getPowerMode: async () => ({
        mode: 'smart',
        tier: 'L2_FOREGROUND',
        runningTasksCount: 0,
        isCharging: false,
        lanBypassActive: false,
      }),
    }

    const fakeApi = {
      workspace: {
        getStatus: vi.fn(async () => ({
          enabled: false,
          members: [],
          joinRequests: [],
        })),
      },
    } as unknown as ApiClient

    render(
      <MobileSettingsView
        api={fakeApi}
        gatewayInfo={undefined}
        canWrite={false}
        now={NOW_MS}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    expect(await screen.findByTestId('mobile-notif-shell-outdated')).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByTestId('mobile-notif-shell-outdated').textContent).toContain('v0.183.0')
    })
    expect(screen.queryByTestId('mobile-notif-diagnostics')).toBeNull()
    expect(screen.queryByTestId('btn-send-test-notif')).toBeNull()

    const { getClientBridge } = await import('../lib/clientBridge')
    const bridge = getClientBridge()
    expect(bridge.supportsNotificationDiagnostics).toBe(false)
    await expect(bridge.sendTestNotification()).resolves.toEqual({
      sent: false,
      reason: 'shell_outdated',
    })
  })

  it('小米 HyperOS 实时诊断卡准确展示无横幅/无震动/勿扰状态与专属引导', async () => {
    const sendTestNotification = vi.fn(async () => ({ sent: true, reason: 'heads_up_disabled' }))
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({ version: '0.189.3', shellVersion: '0.189.3', wsBaseUrl: null, mode: 'paired' }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({ checked: true, reachable: true, mode: 'embedded' }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
      getNotificationSettings: async () => ({
        backgroundSyncEnabled: true,
        confirmationsEnabled: true,
        decisionsEnabled: true,
        repliesEnabled: true,
        permissionGranted: true,
        notificationsEnabled: true,
        urgentChannelId: 'starhive_urgent_v3',
        urgentChannelImportance: 3,
        urgentChannelCanHeadsUp: false,
        urgentChannelMuted: false,
        urgentChannelVibrationEnabled: false,
        urgentChannelSoundEnabled: false,
        deviceRingerMode: 'silent',
        dndActive: true,
        oemRomFamily: 'hyperos',
        batteryOptimizationIgnored: true,
        serviceRunning: true,
        wsState: 'connected',
      }),
      setNotificationSettings: async () => ({
        backgroundSyncEnabled: true,
        confirmationsEnabled: true,
        decisionsEnabled: true,
        permissionGranted: true,
        batteryOptimizationIgnored: true,
        serviceRunning: true,
      }),
      sendTestNotification,
      getPowerMode: async () => ({
        mode: 'smart',
        tier: 'L2_FOREGROUND',
        runningTasksCount: 0,
        isCharging: false,
        lanBypassActive: false,
      }),
      openNotificationChannelSettings: async () => true,
      openBatteryOptimizationSettings: async () => true,
    }
    const onToast = vi.fn()
    const fakeApi = {
      workspace: { getStatus: vi.fn(async () => ({ enabled: false, members: [], joinRequests: [] })) },
    } as unknown as ApiClient

    render(
      <MobileSettingsView
        api={fakeApi}
        gatewayInfo={undefined}
        canWrite={false}
        now={NOW_MS}
        onToast={onToast}
        onLogout={vi.fn()}
      />,
    )

    await waitFor(() => {
      const text = screen.getByTestId('diag-channel-status').textContent ?? ''
      expect(text).toContain('无横幅(importance=3)')
      expect(text).toContain('震动已关')
      expect(text).toContain('提示音静音')
      expect(text).toContain('手机勿扰模式开启')
      expect(text).toContain('手机处于静音')
    })
    expect(screen.getByTestId('diag-oem-guidance').textContent).toContain('小米 HyperOS')
    expect(screen.getByTestId('diag-oem-guidance').textContent).toContain('Android 系统 API 无法检测小米独立的悬浮通知开关')
    fireEvent.click(screen.getByTestId('btn-send-test-notif'))
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        '测试通知已发出，但高优渠道重要性不足（无横幅），请在「高优渠道设置」调为紧急/允许悬浮',
      )
    })
  })

  it('旧壳虽含 sendTestNotification 但 urgentChannelId 非 starhive_urgent_v3 时准确展示覆盖安装 APK 警告', async () => {
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({
        version: '0.198.3',
        shellVersion: '0.191.0',
        bundleSource: 'bundle',
        wsBaseUrl: null,
        mode: 'paired',
      }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({ checked: true, reachable: true, mode: 'embedded' }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
      getNotificationSettings: async () => ({
        backgroundSyncEnabled: true,
        confirmationsEnabled: true,
        decisionsEnabled: true,
        permissionGranted: true,
        notificationsEnabled: true,
        urgentChannelId: 'starhive_urgent_v2',
        urgentChannelImportance: 4,
        urgentChannelMuted: false,
        batteryOptimizationIgnored: true,
        serviceRunning: true,
      }),
      setNotificationSettings: async () => ({
        backgroundSyncEnabled: true,
        confirmationsEnabled: true,
        decisionsEnabled: true,
        permissionGranted: true,
        batteryOptimizationIgnored: true,
        serviceRunning: true,
      }),
      sendTestNotification: async () => ({ sent: true }),
      getPowerMode: async () => ({
        mode: 'smart',
        tier: 'L2_FOREGROUND',
        runningTasksCount: 0,
        isCharging: false,
        lanBypassActive: false,
      }),
    }
    const fakeApi = {
      workspace: { getStatus: vi.fn(async () => ({ enabled: false, members: [], joinRequests: [] })) },
    } as unknown as ApiClient

    render(
      <MobileSettingsView
        api={fakeApi}
        gatewayInfo={undefined}
        canWrite={false}
        now={NOW_MS}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    const banner = await screen.findByTestId('mobile-notif-shell-outdated')
    expect(banner.textContent).toContain('当前 Android 客户端外壳版本过旧，需覆盖安装最新 APK')
    expect(banner.textContent).toContain('v0.191.0')
    expect(banner.textContent).toContain('starhive_urgent_v2')
    expect(screen.queryByTestId('mobile-notif-diagnostics')).toBeNull()
  })

  it('仅手机处于静音（importance=4 且无勿扰）时仍标黄提醒并正确提示 sound_disabled / ringer_silent', async () => {
    const sendTestNotification = vi
      .fn()
      .mockResolvedValueOnce({ sent: true, reason: 'ringer_silent' })
      .mockResolvedValueOnce({ sent: true, reason: 'sound_disabled' })
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({ version: '0.198.3', shellVersion: '0.198.3', wsBaseUrl: null, mode: 'paired' }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({ checked: true, reachable: true, mode: 'embedded' }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
      getNotificationSettings: async () => ({
        backgroundSyncEnabled: true,
        confirmationsEnabled: true,
        decisionsEnabled: true,
        repliesEnabled: true,
        permissionGranted: true,
        notificationsEnabled: true,
        urgentChannelId: 'starhive_urgent_v3',
        urgentChannelImportance: 4,
        urgentChannelCanHeadsUp: true,
        urgentChannelMuted: false,
        urgentChannelVibrationEnabled: true,
        urgentChannelSoundEnabled: true,
        deviceRingerMode: 'silent',
        dndActive: false,
        oemRomFamily: 'hyperos',
        batteryOptimizationIgnored: true,
        serviceRunning: true,
        wsState: 'connected',
      }),
      setNotificationSettings: async () => ({
        backgroundSyncEnabled: true,
        confirmationsEnabled: true,
        decisionsEnabled: true,
        permissionGranted: true,
        batteryOptimizationIgnored: true,
        serviceRunning: true,
      }),
      sendTestNotification,
      getPowerMode: async () => ({
        mode: 'smart',
        tier: 'L2_FOREGROUND',
        runningTasksCount: 0,
        isCharging: false,
        lanBypassActive: false,
      }),
    }
    const onToast = vi.fn()
    const fakeApi = {
      workspace: { getStatus: vi.fn(async () => ({ enabled: false, members: [], joinRequests: [] })) },
    } as unknown as ApiClient

    render(
      <MobileSettingsView
        api={fakeApi}
        gatewayInfo={undefined}
        canWrite={false}
        now={NOW_MS}
        onToast={onToast}
        onLogout={vi.fn()}
      />,
    )

    const diagEl = await screen.findByTestId('diag-channel-status')
    await waitFor(() => {
      expect(diagEl.textContent).toContain('手机处于静音')
      expect(diagEl.style.color).toContain('var(--warn')
    })

    fireEvent.click(screen.getByTestId('btn-send-test-notif'))
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith('测试通知已发出，但手机当前处于静音模式，请关闭静音或调高响铃音量')
    })
    fireEvent.click(screen.getByTestId('btn-send-test-notif'))
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith('测试通知已发出，但高优渠道提示音已静音，请在「高优渠道设置」开启提示音')
    })
  })

  it('通知链路诊断卡准确展示 GMS/FCM 细粒度注册状态、HyperOS 指引与最近云唤醒结果', async () => {
    const win = window as unknown as { __STARHIVE_ANDROID__?: RawAndroidBridge }
    let currentSettings: NativeNotificationSettings = {
      backgroundSyncEnabled: true,
      confirmationsEnabled: true,
      decisionsEnabled: true,
      repliesEnabled: true,
      permissionGranted: true,
      notificationsEnabled: true,
      urgentChannelId: 'starhive_urgent_v3',
      urgentChannelImportance: 4,
      urgentChannelCanHeadsUp: true,
      urgentChannelMuted: false,
      urgentChannelVibrationEnabled: true,
      urgentChannelSoundEnabled: true,
      oemRomFamily: 'hyperos',
      batteryOptimizationIgnored: true,
      serviceRunning: true,
      wsState: 'connected',
      wakeupChannelMode: 'local_live',
      fcmStatus: 'degraded_no_gms',
      fcmLastError: 'gms_unavailable',
      fcmLastWakeAtMs: Date.now() - 12_000,
      fcmLastWakeOutcome: 'failed_queued_compensation',
    }
    win.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({ version: '0.206.4', wsBaseUrl: null, mode: 'paired' }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({ checked: true, reachable: true }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle', currentVersion: '0.206.4' }),
      installUpdate: async () => {},
      getNotificationSettings: async () => currentSettings,
      setNotificationSettings: async () => currentSettings,
      sendTestNotification: async () => ({ sent: true }),
      getPowerMode: async () => ({
        mode: 'smart',
        tier: 'L2_FOREGROUND',
        runningTasksCount: 0,
        isCharging: false,
        lanBypassActive: false,
      }),
    }
    const fakeApi = {
      workspace: { getStatus: vi.fn(async () => ({ enabled: false, members: [], joinRequests: [] })) },
    } as unknown as ApiClient

    render(
      <MobileSettingsView
        api={fakeApi}
        gatewayInfo={undefined}
        canWrite={false}
        now={NOW_MS}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    expect((await screen.findByTestId('diag-fcm-status')).textContent).toContain('未检测到 GMS 服务')
    expect(screen.getByTestId('diag-fcm-guidance').textContent).toContain('Google 基础服务')
    expect(screen.getByTestId('diag-fcm-wake').textContent).toContain('直连失败，已派发后台补偿')

    // 切换为已注册 + 已唤醒并完成同步，点击刷新实时更新
    currentSettings = {
      ...currentSettings,
      wakeupChannelMode: 'fcm',
      fcmStatus: 'registered',
      fcmLastError: undefined,
      fcmLastRegisteredAtMs: Date.now() - 30_000,
      fcmLastWakeAtMs: Date.now() - 5_000,
      fcmLastWakeOutcome: 'reconciled',
    }
    fireEvent.click(screen.getByTestId('btn-refresh-notif-diag'))
    await waitFor(() => {
      expect(screen.getByTestId('diag-fcm-status').textContent).toContain('已注册（GMS/FCM 正常）')
      expect(screen.getByTestId('diag-fcm-wake').textContent).toContain('已唤醒并完成同步')
    })
  })
})
