import type { BotUiPageBundle, ChatSummary, HostAgentTranscriptEntry } from '@starhive/protocol'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { acquireSharedChatChannel } from '../chatCore/subscriptionHub'
import { BotPageSandbox } from '../components/bot/pages/BotPageSandbox'
import { HostAgentMessageList } from '../components/hostAgent/HostAgentMessageList'
import type { ConnectionEvent } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { useVisibleInterval } from '../hooks/useVisibleInterval'
import { MobileChatMessageList } from '../mobile/MobileChatMessageList'
import type { ChatItem } from '../state/chatStore'
import {
  disposePageLifecycle,
  initPageLifecycle,
  isPageHidden,
  notifyPageBackground,
  notifyPageForeground,
  notifyTrimMemory,
  resetPageLifecycleForTest,
  setLowPowerMode,
} from './pageLifecycle'
import { createStreamDeltaBatcher } from './rafBatcher'

function makeSummary(chatId: string): ChatSummary {
  return {
    chatId,
    engine: 'codex',
    mode: 'default',
    title: 'Phase 4 测试会话',
    cwd: '/tmp/demo',
    projectPath: '/tmp/demo',
    createdAt: '2026-12-28T00:00:00Z',
    updatedAt: '2026-12-28T00:00:00Z',
    turnState: 'idle',
    pendingApprovals: 0,
    lastSeq: 0,
  }
}

function makeBotBundle(id = 'dash'): BotUiPageBundle {
  return {
    rev: 'rev-1',
    entry: 'index.html',
    page: {
      id,
      title: '监控看板',
      entry: 'index.html',
      order: 1,
    },
    files: [
      {
        path: 'index.html',
        mimeType: 'text/html',
        encoding: 'utf8',
        content: '<!DOCTYPE html><html><head></head><body><h1>Metrics</h1></body></html>',
        sizeBytes: 70,
      },
    ],
    totalBytes: 70,
  }
}

describe('Phase 4: 流式 rAF 合帧、可见性定时器、列表窗口化与 BotPageSandbox 回收', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    initPageLifecycle()
    resetPageLifecycleForTest()
  })

  afterEach(() => {
    resetPageLifecycleForTest()
    vi.useRealTimers()
  })

  it('createStreamDeltaBatcher 将同一帧内的连续 token 合并为一次提交，并在边界同步 flush 零丢字', () => {
    const commits: Array<{ text: string; reasoning: string }> = []
    const batcher = createStreamDeltaBatcher(batch => {
      commits.push({ text: batch.text, reasoning: batch.reasoning })
    }, 32)

    for (const ch of ['你', '好', '，', '世', '界']) {
      batcher.appendText(ch)
    }
    batcher.appendReasoning('先思考')
    batcher.appendReasoning('再作答')
    expect(commits).toHaveLength(0)

    vi.advanceTimersByTime(32)
    expect(commits).toEqual([{ text: '你好，世界', reasoning: '先思考再作答' }])

    // 边界事件同步 flush（如 turn_end / entry_appended）
    batcher.appendText('尾字')
    batcher.flush()
    expect(commits).toHaveLength(2)
    expect(commits[1]).toEqual({ text: '尾字', reasoning: '' })
  })

  it('SharedChatChannel 对实时 text_delta 执行 1 帧批量合帧（batch-events），控制事件立即刷出', () => {
    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const connection = {
      subscribe: (fn: (ev: ConnectionEvent) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      subscribeChat: vi.fn(async () => ({ subscriptionId: 's1', replayTo: 0 })),
      unsubscribeChat: vi.fn(async () => undefined),
    } as unknown as UiConnection
    const emit = (ev: ConnectionEvent) => {
      for (const fn of [...listeners]) fn(ev)
    }

    const channel = acquireSharedChatChannel(connection, 'dev-1', 'chat-raf-1', 'codex', makeSummary('chat-raf-1'))
    const updates: number[] = []
    const detach = channel.attach(
      { onUpdate: snap => updates.push(snap.state.lastSeq) },
      { connectionOpen: true, deviceOnline: true, summary: makeSummary('chat-raf-1') },
    )

    emit({ type: 'chat-subscribed', deviceId: 'dev-1', chatId: 'chat-raf-1', subscriptionId: 's1', summary: makeSummary('chat-raf-1'), replayTo: 0 })
    emit({ type: 'chat-live', deviceId: 'dev-1', chatId: 'chat-raf-1' })
    updates.length = 0

    // 同一帧连续到达 5 个 text_delta
    for (let i = 1; i <= 5; i += 1) {
      emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'chat-raf-1',
        seq: i,
        event: { type: 'text_delta', text: `t${i}` },
      })
    }
    expect(updates).toHaveLength(0)
    expect(channel.getLastSeq()).toBe(5)

    vi.advanceTimersByTime(32)
    expect(updates).toEqual([5])
    const assistant = channel.getSnapshot().state.items.find(it => it.kind === 'assistant')
    expect(assistant && 'text' in assistant ? assistant.text : '').toBe('t1t2t3t4t5')

    // 紧接着来一条 text_delta + 控制事件 message：控制事件立即同步 flush 全部缓冲
    emit({
      type: 'chat-event',
      deviceId: 'dev-1',
      chatId: 'chat-raf-1',
      seq: 6,
      event: { type: 'text_delta', text: '-end' },
    })
    emit({
      type: 'chat-event',
      deviceId: 'dev-1',
      chatId: 'chat-raf-1',
      seq: 7,
      event: {
        type: 'message',
        message: { id: 'm7', role: 'user', text: '收到', at: '2026-12-28T00:01:00Z' },
      },
    })
    expect(updates).toEqual([5, 7])
    detach()
  })

  it('useVisibleInterval 与 pageLifecycle 在隐藏/Android 后台时停转并同步 DOM 属性，切回前台立刻补刷', () => {
    const tick = vi.fn()
    function Probe() {
      useVisibleInterval(tick, 1_000)
      return <div data-testid="probe" />
    }
    render(<Probe />)

    vi.advanceTimersByTime(2_000)
    expect(tick).toHaveBeenCalledTimes(2)
    expect(document.documentElement.hasAttribute('data-page-hidden')).toBe(false)

    // Android 后台回调冻结定时器并挂载 data-page-hidden
    act(() => notifyPageBackground())
    expect(document.documentElement.getAttribute('data-page-hidden')).toBe('true')
    vi.advanceTimersByTime(10_000)
    expect(tick).toHaveBeenCalledTimes(2)

    // 低电量模式同步 data-low-power
    act(() => setLowPowerMode(true))
    expect(document.documentElement.getAttribute('data-low-power')).toBe('true')

    // 切回前台立刻补刷一次并恢复周期
    act(() => notifyPageForeground())
    expect(document.documentElement.hasAttribute('data-page-hidden')).toBe(false)
    expect(tick).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(1_000)
    expect(tick).toHaveBeenCalledTimes(4)
  })

  it('P1-07: window.__starhiveAndroidOnForeground 与 onAppResume 清除 androidBackgroundForced 并支持 cleanup 解绑', () => {
    disposePageLifecycle()
    const resumeListeners = new Set<() => void>()
    const prevAndroid = window.__STARHIVE_ANDROID__
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      onAppResume: (cb: () => void) => {
        resumeListeners.add(cb)
        return () => resumeListeners.delete(cb)
      },
    } as unknown as Window['__STARHIVE_ANDROID__']

    const win = window as Window & {
      __starhiveAndroidOnBackground?: () => void
      __starhiveAndroidOnForeground?: () => void
    }
    try {
      const cleanup = initPageLifecycle()
      expect(typeof win.__starhiveAndroidOnForeground).toBe('function')
      expect(resumeListeners.size).toBe(1)

      // 1) 原生 __starhiveAndroidOnBackground -> __starhiveAndroidOnForeground 重置
      act(() => win.__starhiveAndroidOnBackground?.())
      expect(isPageHidden()).toBe(true)
      act(() => win.__starhiveAndroidOnForeground?.())
      expect(isPageHidden()).toBe(false)

      // 2) 原生 __starhiveAndroidOnBackground -> bridge onAppResume 重置
      act(() => win.__starhiveAndroidOnBackground?.())
      expect(isPageHidden()).toBe(true)
      act(() => {
        for (const cb of [...resumeListeners]) cb()
      })
      expect(isPageHidden()).toBe(false)

      // 3) cleanup 正确解绑 onAppResume
      cleanup()
      expect(resumeListeners.size).toBe(0)
    } finally {
      window.__STARHIVE_ANDROID__ = prevAndroid
      initPageLifecycle()
    }
  })

  it('P1-09 & P2-09: 窗口化仅在 hiddenCount===0 渲染远端哨兵，prepend 扩窗、切会话重置且跨窗 jumpToSeq 不坍缩', () => {
    const mobileSentinelRef = createRef<HTMLDivElement>()
    const mobileItems: ChatItem[] = Array.from({ length: 105 }, (_, i) => ({
      kind: 'user' as const,
      id: `u-${i + 21}`,
      text: `移动端消息-${i + 21}`,
      at: '2026-12-28T00:00:00Z',
    }))
    const { rerender: rerenderMobile, unmount: unmountMobile } = render(
      <MobileChatMessageList
        items={mobileItems}
        deviceId="dev-1"
        chatId="chat-a"
        hasMore
        olderSentinelRef={mobileSentinelRef}
        onTriggerLoadOlder={vi.fn()}
      />,
    )

    // hiddenCount > 0 时不渲染远端历史哨兵
    expect(screen.getByTestId('mobile-chat-window-expand')).toHaveTextContent('展开更早 25 条消息')
    expect(mobileSentinelRef.current).toBeNull()
    expect(screen.queryByText('移动端消息-21')).toBeNull()
    expect(screen.getByText('移动端消息-125')).toBeInTheDocument()

    // 展开本地窗口后 hiddenCount === 0，远端历史哨兵出现
    fireEvent.click(screen.getByTestId('mobile-chat-window-expand'))
    expect(screen.getByText('移动端消息-21')).toBeInTheDocument()
    expect(mobileSentinelRef.current).not.toBeNull()

    // 头部 prepend 20 条更早历史消息 -> 立即可见，不隐藏
    const prependedMobile: ChatItem[] = [
      ...Array.from({ length: 20 }, (_, i) => ({
        kind: 'user' as const,
        id: `u-${i + 1}`,
        text: `移动端消息-${i + 1}`,
        at: '2026-12-28T00:00:00Z',
      })),
      ...mobileItems,
    ]
    rerenderMobile(
      <MobileChatMessageList
        items={prependedMobile}
        deviceId="dev-1"
        chatId="chat-a"
        hasMore
        olderSentinelRef={mobileSentinelRef}
        onTriggerLoadOlder={vi.fn()}
      />,
    )
    expect(screen.getByText('移动端消息-1')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-chat-window-expand')).toBeNull()

    // 切换会话 chatId -> 重置 visibleCount 为 80
    rerenderMobile(
      <MobileChatMessageList
        items={prependedMobile}
        deviceId="dev-1"
        chatId="chat-b"
        hasMore
        olderSentinelRef={mobileSentinelRef}
        onTriggerLoadOlder={vi.fn()}
      />,
    )
    expect(screen.getByTestId('mobile-chat-window-expand')).toHaveTextContent('展开更早 45 条消息')
    expect(mobileSentinelRef.current).toBeNull()
    unmountMobile()

    // HostAgentMessageList: hiddenCount > 0 隐藏远端哨兵 + jumpToSeq 持久化扩窗 + prepend 立即可见 + 切设备重置
    const hostSentinelRef = createRef<HTMLDivElement>()
    const entries: HostAgentTranscriptEntry[] = Array.from({ length: 105 }, (_, i) => ({
      seq: i + 21,
      kind: 'user',
      text: `Host消息-${i + 21}`,
      at: '2026-12-28T00:00:00Z',
    }))
    const baseProps = {
      title: '测试 Bot',
      scopeKind: 'device' as const,
      online: true,
      deviceId: 'dev-1',
      unsupported: false,
      loading: false,
      errorMsg: null,
      hasMore: true,
      loadingOlder: false,
      entries,
      isRunning: false,
      streamingText: '',
      streamingReasoning: '',
      liveTools: [],
      olderSentinelRef: hostSentinelRef,
      onTriggerLoadOlder: vi.fn(),
    }
    const { rerender } = render(<HostAgentMessageList {...baseProps} />)
    expect(screen.getByTestId('host-agent-window-expand')).toHaveTextContent('显示更早 25 条消息')
    expect(hostSentinelRef.current).toBeNull()
    expect(document.querySelector('[data-entry-seq="25"]')).toBeNull()

    // P2-09: jumpToSeq 高亮 seq=25 自动扩窗，2s 后 highlightedSeq 归 null 仍持久化不坍缩
    rerender(<HostAgentMessageList {...baseProps} highlightedSeq={25} />)
    expect(document.querySelector('[data-entry-seq="25"]')).not.toBeNull()
    rerender(<HostAgentMessageList {...baseProps} highlightedSeq={null} />)
    expect(document.querySelector('[data-entry-seq="25"]')).not.toBeNull()
    expect(hostSentinelRef.current).not.toBeNull()

    // P1-09: 头部 prepend 20 条远端历史 -> 立即可见
    const prependedEntries: HostAgentTranscriptEntry[] = [
      ...Array.from({ length: 20 }, (_, i) => ({
        seq: i + 1,
        kind: 'user' as const,
        text: `Host消息-${i + 1}`,
        at: '2026-12-28T00:00:00Z',
      })),
      ...entries,
    ]
    rerender(<HostAgentMessageList {...baseProps} entries={prependedEntries} highlightedSeq={null} />)
    expect(document.querySelector('[data-entry-seq="1"]')).not.toBeNull()
    expect(screen.queryByTestId('host-agent-window-expand')).toBeNull()

    // 切换 deviceId -> 重置窗口
    rerender(<HostAgentMessageList {...baseProps} deviceId="dev-2" entries={prependedEntries} highlightedSeq={null} />)
    expect(screen.getByTestId('host-agent-window-expand')).toHaveTextContent('显示更早 45 条消息')
    expect(hostSentinelRef.current).toBeNull()
  })

  it('BotPageSandbox 在 hidden 超时、onTrimMemory 或切后台时安全回收 iframe，重新可见时平滑重载', () => {
    const bundle = makeBotBundle('metrics')
    const baseProps = {
      bundle,
      hostState: {
        botId: 'bot-1',
        botKind: 'scenario' as const,
        botName: '监控 Bot',
        pageId: 'metrics',
        pageTitle: '监控看板',
        scheme: 'light' as const,
        themeId: 'starhive-paper',
        online: true,
        hostDeviceId: 'dev-1',
        activeTabId: 'metrics',
        updatedAt: Date.now(),
        meta: { tasks: [], decisions: [], confirmations: [], flows: [], scopedProjects: [] },
      },
      readData: vi.fn(),
      listProjectFiles: vi.fn(),
      readProjectFile: vi.fn(),
      onPrefillChat: vi.fn(),
      onOpenTab: vi.fn(),
      onOpenTask: vi.fn(),
      onRunFlow: vi.fn(async () => undefined),
      hiddenRecycleMs: 5_000,
    }

    const { container, rerender } = render(<BotPageSandbox {...baseProps} hidden={false} />)
    const root = screen.getByTestId('bot-page-sandbox-metrics')
    expect(root.getAttribute('data-recycled')).toBe('false')
    expect(container.querySelector('iframe')).not.toBeNull()

    // 1) hidden 超过宽限期 -> 卸载 iframe
    rerender(<BotPageSandbox {...baseProps} hidden={true} />)
    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(root.getAttribute('data-recycled')).toBe('true')
    expect(container.querySelector('iframe')).toBeNull()

    // 2) 重新可见 -> 平滑重载 iframe
    rerender(<BotPageSandbox {...baseProps} hidden={false} />)
    expect(root.getAttribute('data-recycled')).toBe('false')
    expect(container.querySelector('iframe')).not.toBeNull()

    // 3) hidden 态收到原生 onTrimMemory -> 立即回收，无需等待 60s
    rerender(<BotPageSandbox {...baseProps} hidden={true} />)
    act(() => notifyTrimMemory(20))
    expect(root.getAttribute('data-recycled')).toBe('true')
    expect(container.querySelector('iframe')).toBeNull()

    // 4) 切回可见后，收到 App 切后台 -> 立即回收，回前台再恢复
    rerender(<BotPageSandbox {...baseProps} hidden={false} />)
    expect(container.querySelector('iframe')).not.toBeNull()
    act(() => notifyPageBackground())
    expect(root.getAttribute('data-recycled')).toBe('true')
    expect(container.querySelector('iframe')).toBeNull()
    act(() => notifyPageForeground())
    expect(root.getAttribute('data-recycled')).toBe('false')
    expect(container.querySelector('iframe')).not.toBeNull()
  })
})
