import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type BotUiPageBundle,
  type BotUiPageDefinition,
  type DeviceSummary,
  type HostAgentSummary,
  type Project,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../conn/UiConnection'
import {
  MOBILE_BOT_PAGE_HIDDEN_RECYCLE_MS,
  writeLastMobileCustomPageId,
} from './MobileBotCustomPagesPane'
import { MobileBotWorkspace } from './MobileBotWorkspace'

const DEV: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'gpu-node',
  os: 'linux',
  arch: 'x64',
  version: '0.183.0',
  home: '/home/dev',
  status: 'online',
  lastSeenAt: '2026-12-28T00:00:00Z',
}

const PROJ: Project = {
  deviceId: 'dev-1',
  path: '/home/dev/starhive',
  addedAt: '2026-12-28T00:00:00Z',
}

const BOT: BotDefinition = {
  id: 'bot-three-pane',
  kind: 'scenario',
  name: '量化研究助手',
  avatar: '📈',
  description: '',
  personaPrompt: '',
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  hostDeviceId: 'dev-1',
  createdAt: 1000,
  updatedAt: 2000,
}

function makeSummary(botId: string): HostAgentSummary {
  return {
    hostId: botId,
    scope: { kind: 'device' },
    title: botId,
    turnState: 'idle',
    modelSelection: {},
    activeTasksCount: 1,
    pendingDecisionsCount: 0,
    unconfirmedTasksCount: 0,
    enabledCronsCount: 0,
    lastSeq: 1,
    updatedAt: '2026-12-28T00:00:00Z',
  } as HostAgentSummary
}

function makePage(id: string, title: string, opts?: Partial<BotUiPageDefinition>): BotUiPageDefinition {
  return {
    id,
    title,
    icon: '📊',
    entry: 'index.html',
    order: 1,
    ...opts,
  }
}

function makeBundle(page: BotUiPageDefinition): BotUiPageBundle {
  return {
    page,
    rev: 'rev-1',
    entry: 'index.html',
    totalBytes: 64,
    files: [
      {
        path: 'index.html',
        mimeType: 'text/html',
        encoding: 'utf8',
        content: `<!doctype html><html><body><h1>${page.title}</h1></body></html>`,
        sizeBytes: 64,
      },
    ],
  }
}

function createWorkspaceConn(options: {
  pages: BotUiPageDefinition[]
  badges?: Record<string, number | string>
}) {
  let currentPages = [...options.pages]
  const eventHandlers = new Set<(ev: unknown) => void>()

  const listPages = vi.fn(async () => ({
    schemaVersion: 1 as const,
    rev: 'rev-1',
    lastKnownGoodCommit: null,
    pages: currentPages,
  }))
  const readPageBundle = vi.fn(async (_botId: string, pageId: string) => {
    const page = currentPages.find(p => p.id === pageId) ?? makePage(pageId, pageId)
    return { bundle: makeBundle(page) }
  })
  const readData = vi.fn(async (_botId: string, key: string) => {
    const val = options.badges?.[key]
    return { key, mimeType: 'application/json', content: JSON.stringify(val ?? 0), json: val ?? 0 }
  })

  const conn = {
    state: 'open',
    subscribe: vi.fn((fn: (ev: unknown) => void) => {
      eventHandlers.add(fn)
      return () => {
        eventHandlers.delete(fn)
      }
    }),
    bot: {
      get: vi.fn(async () => ({
        bot: BOT,
        summary: makeSummary(BOT.id),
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
      subscribe: vi.fn(async () => ({
        hostId: BOT.id,
        summary: makeSummary(BOT.id),
        board: {
          activeTasks: [],
          pendingDecisions: [],
          pendingTaskConfirmations: [],
          activeTriggersCount: 0,
        },
        entries: [],
        hasMore: false,
        queue: [],
        queueSupported: false,
      })),
      unsubscribe: vi.fn(async () => undefined),
      history: vi.fn(async () => ({ entries: [], hasMore: false })),
      listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
      listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [] })),
      listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
      ideas: { list: vi.fn(async () => ({ ideas: [], updatedAt: Date.now() })) },
      ui: {
        listPages,
        readPageBundle,
        readData,
        listProjectFiles: vi.fn(async () => ({ entries: [] })),
        readProjectFile: vi.fn(async () => ({ content: '' })),
      },
    },
  } as unknown as UiConnection

  const setPagesAndEmit = (nextPages: BotUiPageDefinition[]) => {
    currentPages = [...nextPages]
    for (const fn of eventHandlers) {
      fn({ type: 'bot-event', botId: BOT.id, event: { type: 'ui_pages_changed' } })
    }
  }

  return { conn, listPages, readPageBundle, setPagesAndEmit }
}

function renderWorkspace(
  conn: UiConnection,
  paneBackHandlerRef?: { current: (() => boolean) | null },
  devices: readonly DeviceSummary[] = [DEV],
) {
  return render(
    <MobileBotWorkspace
      bot={BOT}
      botId={BOT.id}
      allBots={[BOT]}
      botSummaries={{ [BOT.id]: makeSummary(BOT.id) }}
      offlineBotIds={new Set()}
      devices={devices}
      projects={[PROJ]}
      connection={conn}
      connectionOpen
      canWrite
      {...(paneBackHandlerRef !== undefined ? { paneBackHandlerRef } : {})}
      onOpenTask={vi.fn()}
      onOpenQuickIdea={vi.fn()}
      onToast={vi.fn()}
    />,
  )
}

beforeEach(() => {
  window.localStorage.clear()
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.localStorage.clear()
})

describe('MobileBotWorkspace 方案 D 三段固定主轨与自定义页容器', () => {
  it('0 页自动退化为 2 槽（2 点指示器、无自定义页按钮、概览页无 .m-display-chips）', async () => {
    const { conn, listPages, readPageBundle } = createWorkspaceConn({ pages: [] })
    renderWorkspace(conn)

    await waitFor(() => expect(listPages).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('mobile-bot-pane-dots')).toHaveAttribute('data-pane-count', '2')
    expect(screen.queryByTestId('mobile-bot-custom-pane-btn')).toBeNull()
    expect(screen.queryByTestId('mobile-bot-pane-custom-slot')).toBeNull()
    expect(screen.getByTestId('mobile-bot-pane-toggle')).toHaveTextContent('概览')

    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')
    expect(screen.getByTestId('mobile-bot-display-pane').querySelector('.m-display-chips')).toBeNull()
    expect(readPageBundle).not.toHaveBeenCalled()
  })

  it('1 页隐藏 Chip 条全屏沉浸，零预热懒挂载，拖拽预览骨架后再落位挂载，逐级返回栈 2→1→0', async () => {
    const page1 = makePage('live', '实时行情', { icon: '📈', badgeDataKey: 'live_alerts' })
    const { conn, readPageBundle } = createWorkspaceConn({
      pages: [page1],
      badges: { live_alerts: 3 },
    })
    const backRef: { current: (() => boolean) | null } = { current: null }
    renderWorkspace(conn, backRef)

    // 顶栏显示 3 点指示器与 28px 自定义页图标按钮（带聚合红点）
    const customBtn = await screen.findByTestId('mobile-bot-custom-pane-btn')
    expect(screen.getByTestId('mobile-bot-pane-dots')).toHaveAttribute('data-pane-count', '3')
    await waitFor(() =>
      expect(screen.getByTestId('mobile-bot-custom-pane-badge')).toBeInTheDocument(),
    )

    // 停留在槽 0 / 槽 1 时严格零预热：不拉 bundle、不挂载槽 2
    expect(readPageBundle).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')
    expect(screen.queryByTestId('mobile-bot-pane-custom')).toBeNull()
    expect(readPageBundle).not.toHaveBeenCalled()

    // 首次从概览左滑拖出槽 2（未松手）：展示带目标页图标与标题的原生骨架，依然不拉 bundle
    const stage = screen.getByTestId('mobile-bot-pane-stage')
    fireEvent.touchStart(stage, { touches: [{ clientX: 280, clientY: 300 }] })
    fireEvent.touchMove(stage, { touches: [{ clientX: 200, clientY: 300 }] })
    expect(screen.getByTestId('mobile-bot-custom-skeleton')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-bot-custom-skeleton-title')).toHaveTextContent('实时行情')
    expect(readPageBundle).not.toHaveBeenCalled()

    // 松手落位槽 2：才挂载并拉取 bundle；仅 1 页时隐藏 Chip 条实现全屏沉浸
    fireEvent.touchMove(stage, { touches: [{ clientX: 120, clientY: 300 }] })
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 120, clientY: 300 }] })

    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'custom')
    expect(screen.getByTestId('mobile-bot-swipe-track')).toHaveStyle({
      transform: 'translate3d(-200%, 0, 0)',
    })
    expect(screen.queryByTestId('mobile-bot-custom-chips')).toBeNull()
    expect(screen.queryByTestId('mobile-bot-custom-pane-btn')).toBeNull()
    expect(screen.getByTestId('mobile-bot-pane-toggle')).toHaveTextContent('← 对话')
    expect(customBtn).not.toBeInTheDocument()
    await waitFor(() => expect(readPageBundle).toHaveBeenCalledWith(BOT.id, 'live'))

    // 逐级返回栈：2 → 1 → 0
    expect(backRef.current).not.toBeNull()
    act(() => {
      expect(backRef.current!()).toBe(true)
    })
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')
    act(() => {
      expect(backRef.current!()).toBe(true)
    })
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'chat')
    act(() => {
      expect(backRef.current!()).toBe(false)
    })
  })

  it('多页支持 pinned/前2 + 更多(N) BottomSheet（聚合未展开页红点）、按 Bot 记忆页及删除安全回落', async () => {
    const pages = [
      makePage('p1', '总览大盘', { order: 1 }),
      makePage('p2', '策略回测', { order: 2 }),
      makePage('p3', '告警日志', { order: 3, badgeDataKey: 'alert_cnt' }),
      makePage('p4', '资金曲线', { order: 4 }),
    ]
    // 预先记忆一个已被删除的页面 ID，验证自动回落首个页面 p1
    writeLastMobileCustomPageId(BOT.id, 'deleted-page')

    const { conn, readPageBundle } = createWorkspaceConn({
      pages,
      badges: { alert_cnt: 5 },
    })
    renderWorkspace(conn)

    // 对话页 1 步直达槽 2
    fireEvent.click(await screen.findByTestId('mobile-bot-custom-pane-btn'))
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'custom')
    await waitFor(() => expect(readPageBundle).toHaveBeenCalledWith(BOT.id, 'p1'))

    // 无 pinned 时顶部展示前 2 个 + 「更多 (2) ▾」（且聚合未展开页 p3 的红点）
    expect(screen.getByTestId('mobile-bot-pill-page-p1')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-bot-pill-page-p2')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-bot-pill-page-p3')).toBeNull()
    const moreBtn = screen.getByTestId('mobile-bot-custom-more-btn')
    expect(moreBtn).toHaveTextContent('更多 (2) ▾')
    await waitFor(() =>
      expect(screen.getByTestId('mobile-bot-custom-more-badge')).toBeInTheDocument(),
    )

    // 打开「更多」BottomSheet 切到 p3，并验证 LRU maxMounted = 2
    fireEvent.click(moreBtn)
    expect(screen.getByTestId('mobile-bot-custom-more-sheet')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('mobile-bot-custom-sheet-item-p3'))
    await waitFor(() => expect(readPageBundle).toHaveBeenCalledWith(BOT.id, 'p3'))
    expect(screen.getByTestId('mobile-bot-custom-sandbox-slot-p1')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-bot-custom-sandbox-slot-p3')).toBeInTheDocument()

    // 再切到 p2：LRU 淘汰最早的 p1，仅保留 p3 与 p2（maxMounted = 2）
    fireEvent.click(screen.getByTestId('mobile-bot-pill-page-p2'))
    await waitFor(() => expect(readPageBundle).toHaveBeenCalledWith(BOT.id, 'p2'))
    await waitFor(() => {
      expect(screen.queryByTestId('mobile-bot-custom-sandbox-slot-p1')).toBeNull()
      expect(screen.getByTestId('mobile-bot-custom-sandbox-slot-p3')).toBeInTheDocument()
      expect(screen.getByTestId('mobile-bot-custom-sandbox-slot-p2')).toBeInTheDocument()
    })
  })

  it('2↔3 槽动态变化零闪屏（槽 1 位移恒为 -100%），清空自定义页时从槽 2 自动回落概览并卸载', async () => {
    const { conn, setPagesAndEmit } = createWorkspaceConn({ pages: [] })
    renderWorkspace(conn)

    // 先在 2 槽态切入槽 1 概览
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-pane-dots')).toHaveAttribute('data-pane-count', '2')
    expect(screen.getByTestId('mobile-bot-swipe-track')).toHaveStyle({
      transform: 'translate3d(-100%, 0, 0)',
    })

    // 异步新增自定义页触发 2 → 3 槽：槽 1 位移恒定保持 translate3d(-100%, 0, 0)
    act(() => {
      setPagesAndEmit([makePage('p1', '动态页面')])
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-bot-pane-dots')).toHaveAttribute('data-pane-count', '3'),
    )
    expect(screen.getByTestId('mobile-bot-swipe-track')).toHaveStyle({
      transform: 'translate3d(-100%, 0, 0)',
    })

    // 进入槽 2，然后清空全部自定义页：自动回落槽 1 概览并卸载槽 2（customMounted = false）
    fireEvent.click(screen.getByTestId('mobile-bot-custom-pane-btn'))
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'custom')

    act(() => {
      setPagesAndEmit([])
    })
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')
      expect(screen.queryByTestId('mobile-bot-pane-custom')).toBeNull()
      expect(screen.getByTestId('mobile-bot-pane-dots')).toHaveAttribute('data-pane-count', '2')
    })
  })

  it('切离槽 2 后透传 hidden=true，并在 30s 后自动回收 iframe（切回后无缝恢复）', async () => {
    vi.useFakeTimers()
    const { conn } = createWorkspaceConn({ pages: [makePage('p1', '行情页')] })
    renderWorkspace(conn)

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    fireEvent.click(screen.getByTestId('mobile-bot-custom-pane-btn'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const sandbox = screen.getByTestId('bot-page-sandbox-p1')
    expect(sandbox).toHaveAttribute('data-recycled', 'false')
    expect(sandbox.querySelector('iframe')).not.toBeNull()

    // 切离槽 2 回对话：29s 时仍保活，满 30s 自动回收 iframe
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'chat')

    act(() => {
      vi.advanceTimersByTime(MOBILE_BOT_PAGE_HIDDEN_RECYCLE_MS - 1000)
    })
    expect(screen.getByTestId('bot-page-sandbox-p1')).toHaveAttribute('data-recycled', 'false')

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByTestId('bot-page-sandbox-p1')).toHaveAttribute('data-recycled', 'true')
    expect(screen.getByTestId('bot-page-sandbox-p1').querySelector('iframe')).toBeNull()

    // 切回槽 2 后无缝恢复 iframe
    fireEvent.click(screen.getByTestId('mobile-bot-custom-pane-btn'))
    expect(screen.getByTestId('bot-page-sandbox-p1')).toHaveAttribute('data-recycled', 'false')
    expect(screen.getByTestId('bot-page-sandbox-p1').querySelector('iframe')).not.toBeNull()
  })

  it('iframe 桥接 starhive:swipe 右滑切回概览后紧接右滑切回对话，iframe 保活且草稿不丢失', async () => {
    const { conn } = createWorkspaceConn({ pages: [makePage('p1', '行情页')] })
    renderWorkspace(conn)

    // 先在对话页写入草稿
    const composer = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(composer, { target: { value: '保留这条未发送草稿' } })
    expect(composer.value).toBe('保留这条未发送草稿')

    // 进入槽 2 自定义页
    fireEvent.click(await screen.findByTestId('mobile-bot-custom-pane-btn'))
    const sandbox = await screen.findByTestId('bot-page-sandbox-p1')
    const iframe = sandbox.querySelector('iframe') as HTMLIFrameElement
    expect(iframe).not.toBeNull()
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals')

    // 从编译后的 srcDoc 中提取随机 channelToken，验证已注入移动端手势桥接脚本
    const srcDoc = iframe.getAttribute('srcdoc') ?? ''
    expect(srcDoc).toContain('installSwipeBackBridge')
    const tokenMatch = /const TOKEN = "([0-9a-f]+)"/.exec(srcDoc)
    expect(tokenMatch).not.toBeNull()
    const token = tokenMatch![1]!

    // 模拟 iframe 内部发送 starhive:swipe（start -> move(130) -> end(130)）切回概览
    const fakeWin = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWin })
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: fakeWin, data: { type: 'starhive:swipe', channelToken: token, phase: 'start' } }))
      window.dispatchEvent(new MessageEvent('message', { source: fakeWin, data: { type: 'starhive:swipe', channelToken: token, phase: 'move', dx: 130 } }))
      window.dispatchEvent(new MessageEvent('message', { source: fakeWin, data: { type: 'starhive:swipe', channelToken: token, phase: 'end', dx: 130 } }))
    })
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'display')
    // iframe 仍在 30s 保活期内不卸载
    expect(sandbox.querySelector('iframe')).toBe(iframe)

    // 紧接着在概览页再次右滑切回对话页，且草稿保持完整
    const stage = screen.getByTestId('mobile-bot-pane-stage')
    fireEvent.touchStart(stage, { touches: [{ clientX: 80, clientY: 300 }] })
    fireEvent.touchMove(stage, { touches: [{ clientX: 90, clientY: 300 }] })
    fireEvent.touchMove(stage, { touches: [{ clientX: 240, clientY: 300 }] })
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 240, clientY: 300 }] })
    expect(screen.getByTestId('mobile-bot-pane-stage')).toHaveAttribute('data-active-pane', 'chat')
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('保留这条未发送草稿')
  })

  it('向移动端沙箱注入与桌面端一致的 hostState.meta.devices/triggers/memorySummary，并实时增量推送设备指标更新', async () => {
    const devWithMetrics: DeviceSummary = {
      ...DEV,
      tailnet: { ip: '100.64.0.9', name: 'gpu-node.ts.net' },
      linkMode: 'direct',
      metrics: {
        cpuLoad: { load1: 0.7, load5: 0.5, load15: 0.4 },
        cpuPercent: 25.5,
        cpuCores: 8,
        sampledAt: '2026-12-28T00:00:00.000Z',
        mem: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3 },
        disk: { totalBytes: 500 * 1024 ** 3, usedBytes: 200 * 1024 ** 3 },
        uptimeSec: 3600,
      },
    }
    const { conn } = createWorkspaceConn({ pages: [makePage('monitor', '设备监控')] })
    const { rerender } = renderWorkspace(conn, undefined, [devWithMetrics])

    fireEvent.click(await screen.findByTestId('mobile-bot-custom-pane-btn'))
    const sandbox = await screen.findByTestId('bot-page-sandbox-monitor')
    const iframe = sandbox.querySelector('iframe') as HTMLIFrameElement
    expect(iframe).not.toBeNull()

    const srcDoc = iframe.getAttribute('srcdoc') ?? ''
    const token = /const TOKEN = "([0-9a-f]+)"/.exec(srcDoc)![1]!
    const postSpy = vi.fn()
    const fakeWin = { postMessage: postSpy } as unknown as Window
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWin })

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: {
            type: 'starhive:rpc',
            channelToken: token,
            reqId: 'req-mobile-host-state',
            method: 'host.getState',
            params: {},
          },
        }),
      )
    })

    await waitFor(() =>
      expect(
        postSpy.mock.calls.some(
          c => c[0]?.type === 'starhive:response' && c[0]?.reqId === 'req-mobile-host-state',
        ),
      ).toBe(true),
    )
    const reply = postSpy.mock.calls.find(
      c => c[0]?.type === 'starhive:response' && c[0]?.reqId === 'req-mobile-host-state',
    )?.[0]
    expect(reply?.result?.meta?.triggers).toEqual([])
    expect(reply?.result?.meta?.memorySummary).toBe('')
    expect(reply?.result?.meta?.devices?.[0]).toMatchObject({
      deviceId: 'dev-1',
      hostname: 'gpu-node',
      status: 'online',
      os: 'linux',
      arch: 'x64',
      version: '0.183.0',
      lastSeenAt: '2026-12-28T00:00:00Z',
      tailnet: { ip: '100.64.0.9', dnsName: 'gpu-node.ts.net', online: true },
      linkMode: 'direct',
      metrics: { cpuPercent: 25.5, cpuCores: 8 },
    })

    // 设备指标增量更新后，实时向移动端沙箱推送 starhive:hostState
    postSpy.mockClear()
    const updatedDev: DeviceSummary = {
      ...devWithMetrics,
      metrics: {
        ...devWithMetrics.metrics!,
        cpuPercent: 78.2,
      },
    }
    rerender(
      <MobileBotWorkspace
        bot={BOT}
        botId={BOT.id}
        allBots={[BOT]}
        botSummaries={{ [BOT.id]: makeSummary(BOT.id) }}
        offlineBotIds={new Set()}
        devices={[updatedDev]}
        projects={[PROJ]}
        connection={conn}
        connectionOpen
        canWrite
        onOpenTask={vi.fn()}
        onOpenQuickIdea={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    await waitFor(() =>
      expect(
        postSpy.mock.calls.some(
          c =>
            c[0]?.type === 'starhive:hostState' &&
            c[0]?.state?.meta?.devices?.[0]?.metrics?.cpuPercent === 78.2,
        ),
      ).toBe(true),
    )
  })

  it('proxy-embed 在移动浏览器渲染紧凑版 BotProxyEmbedView，在 Android 原生壳保留暂未开放提示', async () => {
    const proxyPage = makePage('services', '集群服务', {
      kind: 'proxy-embed',
      icon: '🌐',
      proxyTargets: ['svc-web'],
    })
    const fetchMock = vi.fn<typeof fetch>(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/proxy/targets') {
        return new Response(
          JSON.stringify({
            targets: [
              { id: 'svc-web', label: '内网面板', kind: 'generic', mountPath: '/proxy/svc-web/', resolved: true },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/health') {
        return new Response(
          JSON.stringify({
            checkedAt: '2026-12-31T08:00:00.000Z',
            results: [
              { id: 'svc-web', online: true, statusCode: 200, latencyMs: 8, checkedAt: '2026-12-31T08:00:00.000Z' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/svc-web/health') {
        return new Response(
          JSON.stringify({
            id: 'svc-web',
            online: true,
            statusCode: 200,
            latencyMs: 8,
            checkedAt: '2026-12-31T08:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      // 1) 移动浏览器（无 window.__STARHIVE_ANDROID__）：放开渲染紧凑版 BotProxyEmbedView
      delete window.__STARHIVE_ANDROID__
      const { conn } = createWorkspaceConn({ pages: [proxyPage] })
      const { unmount } = renderWorkspace(conn)

      fireEvent.click(await screen.findByTestId('mobile-bot-custom-pane-btn'))
      const embedView = await screen.findByTestId('bot-proxy-embed-services')
      expect(embedView).toHaveAttribute('data-compact', 'true')
      expect(screen.getByTestId('proxy-embed-toolbar')).toHaveAttribute('data-starhive-no-swipe', 'true')
      expect(screen.getByTestId('proxy-embed-same-origin-notice')).toBeInTheDocument()
      expect(await screen.findByTestId('proxy-embed-iframe')).toHaveAttribute('src', '/proxy/svc-web/')
      expect(screen.queryByTestId('mobile-bot-proxy-embed-unsupported-services')).toBeNull()
      unmount()

      // 2) Android 原生壳（存在 window.__STARHIVE_ANDROID__）：保留暂未开放提示
      window.__STARHIVE_ANDROID__ = {
        platform: 'android',
        getBackendInfo: vi.fn().mockResolvedValue({ version: '0.1.0', wsBaseUrl: null, mode: 'paired' }),
        scanQrCode: vi.fn().mockResolvedValue(null),
        probeTailnet: vi.fn().mockResolvedValue({ checked: true, reachable: true }),
        openExternal: vi.fn().mockResolvedValue(true),
        checkForUpdates: vi.fn().mockResolvedValue({ status: 'idle' }),
        installUpdate: vi.fn().mockResolvedValue(undefined),
      }
      const { conn: conn2 } = createWorkspaceConn({ pages: [proxyPage] })
      renderWorkspace(conn2)

      fireEvent.click(await screen.findByTestId('mobile-bot-custom-pane-btn'))
      expect(await screen.findByTestId('mobile-bot-proxy-embed-unsupported-services')).toBeInTheDocument()
      expect(screen.queryByTestId('bot-proxy-embed-services')).toBeNull()
    } finally {
      delete window.__STARHIVE_ANDROID__
      vi.unstubAllGlobals()
    }
  })
})
