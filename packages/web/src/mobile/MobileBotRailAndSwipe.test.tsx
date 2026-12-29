import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type BotUiPageBundle,
  type BotUiPageDefinition,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentSummary,
  type Project,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import type { UiConnection } from '../conn/UiConnection'
import { MobileShell } from './MobileShell'

const DEV: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'gpu-node',
  os: 'linux',
  arch: 'x64',
  version: '0.176.0',
  home: '/home/dev',
  status: 'online',
  lastSeenAt: '2026-12-28T00:00:00Z',
}

const PROJ: Project = {
  deviceId: 'dev-1',
  path: '/home/dev/starhive',
  addedAt: '2026-12-28T00:00:00Z',
}

const BOT_STAR: BotDefinition = {
  id: 'bot:starhive',
  kind: 'starhive',
  name: 'Starhive 总控',
  avatar: '✦',
  description: '',
  personaPrompt: '',
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  hostDeviceId: 'dev-1',
  createdAt: 1000,
  updatedAt: 2000,
}

const BOT_OPS: BotDefinition = {
  id: 'bot-ops',
  kind: 'scenario',
  name: '运维巡检',
  description: '',
  personaPrompt: '',
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  hostDeviceId: 'dev-1',
  createdAt: 1000,
  updatedAt: 1500,
}

const BOT_OFFLINE: BotDefinition = {
  id: 'bot-off',
  kind: 'scenario',
  name: '离线研究',
  description: '',
  personaPrompt: '',
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  hostDeviceId: 'dev-offline',
  createdAt: 1000,
  updatedAt: 1200,
}

const CUSTOM_PAGE: BotUiPageDefinition = {
  id: 'metrics',
  title: '集群大盘',
  icon: '📈',
  entry: 'index.html',
  order: 1,
}

const CUSTOM_BUNDLE: BotUiPageBundle = {
  page: CUSTOM_PAGE,
  rev: 'rev-1',
  entry: 'index.html',
  totalBytes: 64,
  files: [
    {
      path: 'index.html',
      mimeType: 'text/html',
      encoding: 'utf8',
      content: '<!doctype html><html><body><h1>Metrics Dashboard</h1></body></html>',
      sizeBytes: 64,
    },
  ],
}

function makeSummary(hostId: string, overrides: Partial<HostAgentSummary> = {}): HostAgentSummary {
  return {
    hostId,
    scope: { kind: 'device' },
    title: hostId,
    turnState: 'idle',
    modelSelection: {},
    activeTasksCount: 0,
    pendingDecisionsCount: 0,
    unconfirmedTasksCount: 0,
    enabledCronsCount: 0,
    lastSeq: 1,
    updatedAt: '2026-12-28T00:00:00Z',
    ...overrides,
  } as HostAgentSummary
}

function makeMockConn(): UiConnection {
  return {
    subscribe: vi.fn(() => () => undefined),
    handleForegroundResume: vi.fn(),
    bot: {
      get: vi.fn(async (botId: string) => ({
        bot: botId === 'bot-ops' ? BOT_OPS : BOT_STAR,
        summary: makeSummary(botId),
        board: {
          activeTasks: [],
          pendingDecisions: [],
          pendingTaskConfirmations: [],
          activeTriggersCount: 0,
        },
        crons: [],
        triggers: [],
        triggerRecentRuns: [],
        queue: [],
        entries: [],
        hasMore: false,
      })),
      subscribe: vi.fn(async (botId: string) => ({
        hostId: botId,
        summary: makeSummary(botId),
        board: {
          activeTasks: [],
          pendingDecisions: [],
          pendingTaskConfirmations: [],
          activeTriggersCount: 0,
        },
        crons: [],
        triggers: [],
        triggerRecentRuns: [],
        queue: [],
        entries: [],
        hasMore: false,
      })),
      unsubscribe: vi.fn(async () => ({ ok: true })),
      history: vi.fn(async () => ({ entries: [], hasMore: false })),
      listCrons: vi.fn(async () => ({ crons: [] })),
      listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [] })),
      listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
      ideas: {
        list: vi.fn(async () => ({ ideas: [] })),
      },
      ui: {
        listPages: vi.fn(async () => ({
          schemaVersion: 1 as const,
          rev: 'rev-1',
          lastKnownGoodCommit: null,
          pages: [CUSTOM_PAGE],
        })),
        readPageBundle: vi.fn(async () => ({ bundle: CUSTOM_BUNDLE })),
        readData: vi.fn(async () => ({ ok: true, value: null })),
        listProjectFiles: vi.fn(async () => ({ entries: [] })),
        readProjectFile: vi.fn(async () => ({ content: '' })),
      },
    },
  } as unknown as UiConnection
}

describe('Stage 3: MobileBotRail、200% 跟手滑切、沙箱边缘把手与 LIFO 返回栈', () => {
  beforeEach(() => {
    window.localStorage.clear()
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
  })

  afterEach(() => {
    cleanup()
    delete window.__STARHIVE_ANDROID__
  })

  it('AC-7: 渲染常驻左侧 Bot Icon Rail（运行态脉冲、待办红/橙角标、离线态、底部急件/节点/设置），取消底栏与二级 Tab 条', () => {
    const conn = makeMockConn()
    const pendingTask: ChatSummary = {
      chatId: 't-ops-1',
      engine: 'agy',
      cwd: '/home/dev/starhive',
      mode: 'default',
      kind: 'task',
      turnState: 'idle',
      pendingApprovals: 1,
      lastSeq: 2,
      title: '运维待审批任务',
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'bot-ops',
        botId: 'bot-ops',
        boundAt: '2026-12-28T00:00:00Z',
      },
      createdAt: '2026-12-28T00:00:00Z',
      updatedAt: '2026-12-28T00:01:00Z',
    }

    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': [pendingTask] }}
        sessionsByDevice={{ 'dev-1': [] }}
        bots={[BOT_STAR, BOT_OPS, BOT_OFFLINE]}
        botSummaries={{
          'bot:starhive': makeSummary('bot:starhive', {
            turnState: 'running',
            pendingDecisionsCount: 2,
            resolvedModel: 'claude-sonnet-4',
          }),
          'bot-ops': makeSummary('bot-ops'),
          'bot-off': makeSummary('bot-off'),
        }}
        offlineBotIds={new Set(['bot-off'])}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    // 取消底部 2-Tab 与二级 Tab 条
    expect(screen.queryByTestId('mobile-tab-bots')).toBeNull()
    expect(screen.queryByTestId('mobile-tab-nodes')).toBeNull()
    expect(screen.queryByTestId('mobile-bot-seg-chat')).toBeNull()
    expect(screen.queryByTestId('mobile-bot-seg-display')).toBeNull()

    // 左侧 Rail 状态指示：运行态脉冲、红色待办角标、橙色任务审批角标、离线降透明
    expect(screen.getByTestId('mobile-rail-pulse-bot:starhive')).toBeInTheDocument()
    const starBadge = screen.getByTestId('mobile-rail-badge-bot:starhive')
    expect(starBadge).toHaveTextContent('2')
    expect(starBadge.classList.contains('warn')).toBe(false)

    const opsBadge = screen.getByTestId('mobile-rail-badge-bot-ops')
    expect(opsBadge).toHaveTextContent('1')
    expect(opsBadge.classList.contains('warn')).toBe(true)

    expect(screen.getByTestId('mobile-rail-bot-bot-off')).toHaveAttribute('data-offline', 'true')

    // 底部急件/节点/设置入口齐备
    expect(screen.getByTestId('mobile-open-urgent-inbox-btn')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-rail-nodes-btn')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-open-settings-btn')).toBeInTheDocument()

    // 一键 0 延迟切换 Bot
    fireEvent.click(screen.getByTestId('mobile-rail-bot-bot-ops'))
    expect(screen.getByTestId('mobile-bot-title')).toHaveTextContent('运维巡检')
  })

  it('左侧 Bot Rail 始终保持固定默认顺序，不因 running/待审批/未读/活跃时间/离线变化或切换选中而重排，同时保留动态视觉提示', () => {
    const conn = makeMockConn()
    const botAlpha: BotDefinition = {
      ...BOT_OPS,
      id: 'bot-alpha',
      name: 'Alpha 巡检',
      createdAt: 1000,
      updatedAt: 1100,
    }
    const botBeta: BotDefinition = {
      ...BOT_OPS,
      id: 'bot-beta',
      name: 'Beta 发布',
      createdAt: 2000,
      updatedAt: 1200,
    }
    const botGamma: BotDefinition = {
      ...BOT_OPS,
      id: 'bot-gamma',
      name: 'Gamma 审计',
      createdAt: 3000,
      updatedAt: 1300,
    }
    const allBots = [botGamma, botBeta, botAlpha, BOT_STAR]
    const expectedOrder = ['bot:starhive', 'bot-alpha', 'bot-beta', 'bot-gamma']

    const getRailBotIds = (): string[] =>
      Array.from(screen.getByTestId('mobile-bot-rail').querySelectorAll('[data-testid^="mobile-rail-bot-"]')).map(
        el => el.getAttribute('data-testid')!.replace('mobile-rail-bot-', ''),
      )

    const { rerender } = render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': [] }}
        sessionsByDevice={{ 'dev-1': [] }}
        bots={allBots}
        botSummaries={{
          'bot:starhive': makeSummary('bot:starhive', { updatedAt: '2026-12-28T01:00:00Z' }),
          'bot-alpha': makeSummary('bot-alpha', { updatedAt: '2026-12-28T01:00:00Z' }),
          'bot-beta': makeSummary('bot-beta', { updatedAt: '2026-12-28T01:00:00Z' }),
          'bot-gamma': makeSummary('bot-gamma', { updatedAt: '2026-12-28T01:00:00Z' }),
        }}
        offlineBotIds={new Set()}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    expect(getRailBotIds()).toEqual(expectedOrder)

    // 变更 1：bot-gamma 变为 running + 3 项待确认 + 最新活跃时间 + 高 lastSeq；bot-alpha 离线；bot-beta 有待审批任务
    const betaPendingTask: ChatSummary = {
      chatId: 't-beta-1',
      engine: 'agy',
      cwd: '/home/dev/starhive',
      mode: 'default',
      kind: 'task',
      turnState: 'running',
      pendingApprovals: 2,
      lastSeq: 5,
      title: 'Beta 待审批任务',
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'bot-beta',
        botId: 'bot-beta',
        boundAt: '2026-12-28T00:00:00Z',
      },
      createdAt: '2026-12-28T00:00:00Z',
      updatedAt: '2026-12-28T05:00:00Z',
    }
    rerender(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': [betaPendingTask] }}
        sessionsByDevice={{ 'dev-1': [] }}
        bots={allBots}
        botSummaries={{
          'bot:starhive': makeSummary('bot:starhive', { updatedAt: '2026-12-28T01:00:00Z' }),
          'bot-alpha': makeSummary('bot-alpha', { updatedAt: '2026-12-28T02:00:00Z' }),
          'bot-beta': makeSummary('bot-beta', { updatedAt: '2026-12-28T05:00:00Z', lastSeq: 12 }),
          'bot-gamma': makeSummary('bot-gamma', {
            turnState: 'running',
            pendingDecisionsCount: 2,
            unconfirmedTasksCount: 1,
            lastSeq: 88,
            updatedAt: '2026-12-28T09:59:59Z',
          }),
        }}
        offlineBotIds={new Set(['bot-alpha'])}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    // 顺序严格不变
    expect(getRailBotIds()).toEqual(expectedOrder)
    // 动态视觉提示全部保留
    expect(screen.getByTestId('mobile-rail-pulse-bot-gamma')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-rail-badge-bot-gamma')).toHaveTextContent('3')
    expect(screen.getByTestId('mobile-rail-pulse-bot-beta')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-rail-badge-bot-beta')).toHaveTextContent('1')
    expect(screen.getByTestId('mobile-rail-bot-bot-alpha')).toHaveAttribute('data-offline', 'true')

    // 变更 2：点击切换选中 bot-gamma，再切到 bot-beta，顺序始终严格不变且选中高亮正确
    fireEvent.click(screen.getByTestId('mobile-rail-bot-bot-gamma'))
    expect(getRailBotIds()).toEqual(expectedOrder)
    expect(screen.getByTestId('mobile-rail-bot-bot-gamma')).toHaveAttribute('data-active', 'true')

    fireEvent.click(screen.getByTestId('mobile-rail-bot-bot-beta'))
    expect(getRailBotIds()).toEqual(expectedOrder)
    expect(screen.getByTestId('mobile-rail-bot-bot-beta')).toHaveAttribute('data-active', 'true')
  })

  it('AC-8: 200% 轨道滑切与 BotPageSandbox 左侧 18px 边缘把手右滑返回对话，且保活不重载 iframe、不丢草稿', async () => {
    const conn = makeMockConn()
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[BOT_STAR]}
        botSummaries={{ 'bot:starhive': makeSummary('bot:starhive') }}
        offlineBotIds={new Set()}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    // 先写草稿
    const input = screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '沙箱滑回保活草稿' } })

    // 切入概览（槽 1）并直达自定义页（槽 2，渲染 BotPageSandbox iframe + 20px 边缘把手）
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-swipe-track')).toHaveStyle({
      transform: 'translate3d(-100%, 0, 0)',
    })
    const customBtn = await screen.findByTestId('mobile-bot-custom-pane-btn')
    fireEvent.click(customBtn)
    expect(screen.getByTestId('mobile-bot-swipe-track')).toHaveStyle({
      transform: 'translate3d(-200%, 0, 0)',
    })

    const edgeHandle = await screen.findByTestId('mobile-sandbox-edge-handle')
    expect(edgeHandle).toHaveAttribute('aria-label', '向右滑动返回概览')
    const sandboxWrap = screen.getByTestId('mobile-bot-custom-page-metrics')
    const iframeBefore = await waitFor(() => {
      const el = sandboxWrap.querySelector('iframe')
      expect(el).not.toBeNull()
      return el!
    })
    // 验证严格沙箱属性未被破坏
    expect(iframeBefore.getAttribute('sandbox')).toContain('allow-scripts')
    expect(iframeBefore.getAttribute('sandbox')).not.toContain('allow-same-origin')

    // 拖动左侧 20px 边缘把手向右滑动 >28% 视口宽（338 * 0.28 ≈ 95px），返回概览（槽 1）
    fireEvent.touchStart(edgeHandle, { touches: [{ clientX: 60, clientY: 300 }] })
    fireEvent.touchMove(edgeHandle, { touches: [{ clientX: 130, clientY: 300 }] })
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-swipe-dragging', 'true')
    fireEvent.touchMove(edgeHandle, { touches: [{ clientX: 200, clientY: 300 }] })
    fireEvent.touchEnd(edgeHandle, { changedTouches: [{ clientX: 200, clientY: 300 }] })

    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')
    expect(screen.getByTestId('mobile-bot-swipe-track')).toHaveStyle({
      transform: 'translate3d(-100%, 0, 0)',
    })

    // 再点顶栏「← 对话」返回槽 0，草稿完好保活
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'chat')
    expect(screen.getByTestId('mobile-bot-swipe-track')).toHaveStyle({
      transform: 'translate3d(0%, 0, 0)',
    })
    expect((screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement).value).toBe(
      '沙箱滑回保活草稿',
    )

    // 再次从对话 1 步直达槽 2 自定义页：同一 iframe DOM 节点仍在（未卸载重载）
    fireEvent.click(screen.getByTestId('mobile-bot-custom-pane-btn'))
    const iframeAfter = screen.getByTestId('mobile-bot-custom-page-metrics').querySelector('iframe')
    expect(iframeAfter).toBe(iframeBefore)
  })

  it('AC-8: Android 返回键严格按 LIFO 退栈：抽屉 → 软键盘 → 二级页 → 展示区(pane 1→0) → 2 秒双击退出', async () => {
    let backCb: (() => boolean) | null = null
    const exitApp = vi.fn()
    const onToast = vi.fn()
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      onBackButton: (cb: () => boolean) => {
        backCb = cb
        return () => {
          backCb = null
        }
      },
      exitApp,
    } as never

    const conn = makeMockConn()
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[BOT_STAR]}
        botSummaries={{ 'bot:starhive': makeSummary('bot:starhive') }}
        offlineBotIds={new Set()}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={onToast}
        onLogout={vi.fn()}
      />,
    )

    expect(backCb).not.toBeNull()

    // 1. 切入展示区，再推入全屏设置页，再在节点抽屉打开前先验证顺序：
    // 先打开展示区（pane = 1）
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')

    // 打开节点抽屉（最高优先级 BottomSheet）
    fireEvent.click(screen.getByTestId('mobile-rail-nodes-btn'))
    expect(screen.getByTestId('mobile-nodes-drawer')).toBeInTheDocument()
    act(() => {
      backCb!()
    })
    await waitFor(() => expect(screen.queryByTestId('mobile-nodes-drawer')).toBeNull())
    // 仍在展示区
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')

    // 打开全屏设置页（二级路由），按返回键退回主工作区且保留展示区
    fireEvent.click(screen.getByTestId('mobile-open-settings-btn'))
    expect(screen.getByTestId('mobile-settings-view')).toBeInTheDocument()
    act(() => {
      backCb!()
    })
    await waitFor(() => expect(screen.queryByTestId('mobile-settings-view')).toBeNull())

    // 若此时有输入框聚焦，先收起软键盘（blur）
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')
    const composer = screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement
    composer.focus()
    expect(document.activeElement).toBe(composer)
    act(() => {
      backCb!()
    })
    expect(document.activeElement).not.toBe(composer)
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')

    // 再按返回键：展示区退回对话（pane 1 → 0）
    act(() => {
      backCb!()
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'chat'),
    )

    // 已在对话根页：第一次提示再按一次退出，2 秒内第二次调用 exitApp
    act(() => {
      backCb!()
    })
    expect(onToast).toHaveBeenCalledWith('再按一次返回退出 Starhive')
    expect(exitApp).not.toHaveBeenCalled()

    act(() => {
      backCb!()
    })
    expect(exitApp).toHaveBeenCalledTimes(1)
  })

  it('左侧 Bot Rail 空白区上下滑连续步进预览并松手一次性切换 Bot，底部工具区与溢出滚动隔离', () => {
    const conn = makeMockConn()
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[BOT_STAR, BOT_OPS, BOT_OFFLINE]}
        botSummaries={{
          'bot:starhive': makeSummary('bot:starhive'),
          'bot-ops': makeSummary('bot-ops'),
          'bot-off': makeSummary('bot-off'),
        }}
        offlineBotIds={new Set(['bot-off'])}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    const spacer = screen.getByTestId('mobile-rail-swipe-spacer')
    const subscribeMock = conn.bot.subscribe as ReturnType<typeof vi.fn>
    subscribeMock.mockClear()

    // 固定默认顺序为 ['bot:starhive', 'bot-off', 'bot-ops']（同 createdAt 按 id 升序）
    // 向下拖动 2 步（~96px）：途中出现浮层胶囊并跳过 bot-off，不触发中间 subscribe
    fireEvent.touchStart(spacer, { touches: [{ clientX: 26, clientY: 320 }] })
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 368 }] })
    expect(screen.getByTestId('mobile-rail-swipe-pill')).toHaveTextContent('离线研究')
    expect(screen.getByTestId('mobile-rail-bot-bot-off')).toHaveAttribute('data-active', 'true')
    expect(screen.getByTestId('mobile-bot-title')).toHaveTextContent('Starhive 总控')

    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 416 }] })
    expect(screen.getByTestId('mobile-rail-swipe-pill')).toHaveTextContent('运维巡检')
    expect(subscribeMock).not.toHaveBeenCalled()

    // 松手后一次性切换到第 3 个 Bot
    fireEvent.touchEnd(spacer, { changedTouches: [{ clientX: 26, clientY: 416 }] })
    expect(screen.queryByTestId('mobile-rail-swipe-pill')).toBeNull()
    expect(screen.getByTestId('mobile-bot-title')).toHaveTextContent('运维巡检')

    // 底部工具区纵向滑动不触发切 Bot
    const settingsBtn = screen.getByTestId('mobile-open-settings-btn')
    fireEvent.touchStart(settingsBtn, { touches: [{ clientX: 26, clientY: 780 }] })
    fireEvent.touchMove(settingsBtn, { touches: [{ clientX: 26, clientY: 700 }] })
    fireEvent.touchEnd(settingsBtn, { changedTouches: [{ clientX: 26, clientY: 700 }] })
    expect(screen.getByTestId('mobile-bot-title')).toHaveTextContent('运维巡检')

    // 空白区向上滑 2 步回到首位
    fireEvent.touchStart(spacer, { touches: [{ clientX: 26, clientY: 420 }] })
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 324 }] })
    fireEvent.touchEnd(spacer, { changedTouches: [{ clientX: 26, clientY: 324 }] })
    expect(screen.getByTestId('mobile-bot-title')).toHaveTextContent('Starhive 总控')
  })

  it('单轨滑块与无 key 连续切 Bot：局部状态严格隔离、命中 SWR 缓存首帧零白屏并记录切换方向', async () => {
    const conn = makeMockConn()
    ;(conn.bot.subscribe as ReturnType<typeof vi.fn>).mockImplementation(async (botId: string) => ({
      hostId: botId,
      summary: makeSummary(botId),
      board: {
        activeTasks: [],
        pendingDecisions: [],
        pendingTaskConfirmations: [],
        activeTriggersCount: 0,
      },
      crons: [],
      triggers: [],
      triggerRecentRuns: [],
      queue: [],
      entries: [
        {
          seq: 1,
          kind: 'assistant',
          createdAt: '2026-12-28T00:00:00Z',
          text: `来自 ${botId} 的历史消息`,
        },
      ],
      hasMore: false,
    }))

    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[BOT_STAR, BOT_OPS, BOT_OFFLINE]}
        botSummaries={{
          'bot:starhive': makeSummary('bot:starhive'),
          'bot-ops': makeSummary('bot-ops'),
          'bot-off': makeSummary('bot-off'),
        }}
        offlineBotIds={new Set(['bot-off'])}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    // 单轨滑块与未溢出 data-overflowed="false" 存在
    expect(screen.getByTestId('mobile-rail-active-indicator')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-rail-bots')).toHaveAttribute('data-overflowed', 'false')

    // 等待首位 Bot 历史消息落入 SWR 缓存，并填写草稿
    await waitFor(() => expect(screen.getByText('来自 bot:starhive 的历史消息')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('mobile-bot-composer-input'), {
      target: { value: '总控专属草稿' },
    })

    // 向下切到 bot-ops：草稿隔离为空、方向为 down、加载 bot-ops 历史消息
    fireEvent.click(screen.getByTestId('mobile-rail-bot-bot-ops'))
    expect(screen.getByTestId('mobile-bot-workspace')).toHaveAttribute('data-switch-dir', 'down')
    expect((screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement).value).toBe('')
    await waitFor(() => expect(screen.getByText('来自 bot-ops 的历史消息')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('mobile-bot-composer-input'), {
      target: { value: '运维专属草稿' },
    })

    // 向上切回 bot:starhive：命中内存 SWR 缓存，无需等待异步即刻渲染历史消息，且草稿精准恢复
    fireEvent.click(screen.getByTestId('mobile-rail-bot-bot:starhive'))
    expect(screen.getByTestId('mobile-bot-workspace')).toHaveAttribute('data-switch-dir', 'up')
    expect(screen.getByText('来自 bot:starhive 的历史消息')).toBeInTheDocument()
    expect((screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement).value).toBe(
      '总控专属草稿',
    )
  })
})
