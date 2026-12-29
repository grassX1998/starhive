import type { HostAgentTranscriptEntry } from '@starhive/protocol'
import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearHostAgentScrollMemoryForTest,
  useHostAgentScrollWindow,
} from './useHostAgentScrollWindow'

function makeEntries(count: number, startSeq = 1): HostAgentTranscriptEntry[] {
  return Array.from({ length: count }, (_, idx) =>
    idx % 2 === 0
      ? {
          seq: startSeq + idx,
          kind: 'user' as const,
          text: `msg-${startSeq + idx}`,
          at: '2026-12-29T00:00:00Z',
        }
      : {
          seq: startSeq + idx,
          kind: 'assistant' as const,
          origin: 'user' as const,
          text: `msg-${startSeq + idx}`,
          at: '2026-12-29T00:00:00Z',
        },
  )
}

interface HarnessProps {
  viewKey: string
  entries: readonly HostAgentTranscriptEntry[]
  hasMore?: boolean
  loadingOlder?: boolean
  onLoadOlder?: () => Promise<void> | void
}

function ScrollHarness({
  viewKey,
  entries,
  hasMore = false,
  loadingOlder = false,
  onLoadOlder = vi.fn(),
}: HarnessProps) {
  const scroll = useHostAgentScrollWindow({
    viewKey,
    entries,
    streamingText: '',
    liveToolsCount: 0,
    hasMore,
    loadingOlder,
    onLoadOlder,
  })
  return (
    <div>
      <div
        ref={scroll.listRef}
        data-testid="scroll-box"
        onScroll={scroll.handleScroll}
      >
        <div className="cmessages" data-testid="messages-inner">
          {hasMore ? <div ref={scroll.olderSentinelRef} data-testid="sentinel" /> : null}
          {entries.map(entry => (
            <div key={entry.seq} data-entry-seq={entry.seq}>
              {entry.kind === 'user' || entry.kind === 'assistant' ? entry.text : ''}
            </div>
          ))}
        </div>
      </div>
      <div data-testid="jump-bottom">{scroll.showJumpBottom ? 'yes' : 'no'}</div>
      <div data-testid="unread-count">{scroll.unreadCount}</div>
      <div data-testid="restore-anchor">{scroll.restoreAnchorSeq ?? 'none'}</div>
      <button type="button" data-testid="jump-btn" onClick={scroll.jumpToBottom}>
        bottom
      </button>
    </div>
  )
}

function setupScrollMetrics(
  box: HTMLElement,
  opts: { clientHeight: number; itemHeight: number; initialScrollTop?: number },
): { setScrollHeight: (h: number) => void } {
  let scrollHeight = opts.itemHeight * Math.max(1, box.querySelectorAll('[data-entry-seq]').length)
  let scrollTop = opts.initialScrollTop ?? 0

  Object.defineProperty(box, 'clientHeight', {
    configurable: true,
    get: () => opts.clientHeight,
  })
  Object.defineProperty(box, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  })
  Object.defineProperty(box, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      const max = Math.max(0, scrollHeight - opts.clientHeight)
      scrollTop = Math.min(max, Math.max(0, v))
    },
  })

  box.getBoundingClientRect = () =>
    ({
      top: 0,
      bottom: opts.clientHeight,
      left: 0,
      right: 390,
      width: 390,
      height: opts.clientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect

  const bindEntryRects = (): void => {
    const items = box.querySelectorAll<HTMLElement>('[data-entry-seq]')
    items.forEach((el, idx) => {
      el.getBoundingClientRect = () => {
        const top = idx * opts.itemHeight - scrollTop
        return {
          top,
          bottom: top + opts.itemHeight,
          left: 0,
          right: 390,
          width: 390,
          height: opts.itemHeight,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
    })
  }
  bindEntryRects()

  return {
    setScrollHeight: (h: number) => {
      scrollHeight = h
      bindEntryRects()
    },
  }
}

describe('useHostAgentScrollWindow', () => {
  let resizeCallbacks: ResizeObserverCallback[] = []
  let observedElements: Element[] = []
  const origResizeObserver = globalThis.ResizeObserver

  beforeEach(() => {
    clearHostAgentScrollMemoryForTest()
    resizeCallbacks = []
    observedElements = []
    globalThis.ResizeObserver = class MockResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb)
      }
      observe(target: Element): void {
        observedElements.push(target)
      }
      unobserve(): void {}
      disconnect(): void {}
    }
  })

  afterEach(() => {
    globalThis.ResizeObserver = origResizeObserver
    clearHostAgentScrollMemoryForTest()
  })

  it('无 key 复用切 Bot 时同步置底，不受旧 Bot 上翻状态与 loadingOlder 残留污染', () => {
    const entriesA = makeEntries(30, 1)
    const entriesB = makeEntries(25, 1)
    const onLoadOlder = vi.fn(() => new Promise<void>(() => {}))

    const { getByTestId, rerender } = render(
      <ScrollHarness
        viewKey="bot:A"
        entries={entriesA}
        hasMore
        loadingOlder={false}
        onLoadOlder={onLoadOlder}
      />,
    )
    const box = getByTestId('scroll-box')
    const metrics = setupScrollMetrics(box, { clientHeight: 600, itemHeight: 100 })

    // Bot A 向上翻到接近顶部，触发 loadingOlder 并留下 prependAnchor
    box.scrollTop = 100
    fireEvent.scroll(box)
    expect(getByTestId('jump-bottom').textContent).toBe('yes')
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    // 直接无 key 切换到命中 SWR 缓存的 Bot B（且远端无增量）
    metrics.setScrollHeight(2500)
    rerender(
      <ScrollHarness
        viewKey="bot:B"
        entries={entriesB}
        hasMore={false}
        loadingOlder={false}
        onLoadOlder={onLoadOlder}
      />,
    )

    // 首帧同步置底，showJumpBottom 复位
    expect(box.scrollTop).toBe(2500 - 600)
    expect(getByTestId('jump-bottom').textContent).toBe('no')
  })

  it('监听内层 .cmessages 高度增长：贴底时自动跟随，用户主动上翻后不再强拉', () => {
    const entries = makeEntries(20, 1)
    const { getByTestId } = render(<ScrollHarness viewKey="bot:C" entries={entries} />)
    const box = getByTestId('scroll-box')
    const inner = getByTestId('messages-inner')
    const metrics = setupScrollMetrics(box, { clientHeight: 600, itemHeight: 100 })

    expect(observedElements).toContain(box)
    expect(observedElements).toContain(inner)

    // 模拟 .m-cv-item 展开 / 图片加载导致 scrollHeight 从 2000 暴涨至 2800
    metrics.setScrollHeight(2800)
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver)
    })
    expect(box.scrollTop).toBe(2800 - 600)

    // 用户主动上翻到 900px，再次内容增高时绝不强拉到底部
    box.scrollTop = 900
    fireEvent.scroll(box)
    metrics.setScrollHeight(3200)
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver)
    })
    expect(box.scrollTop).toBe(900)
  })

  it('冷启动首帧空数组期间忽略过渡期 scroll 且不误触 loadOlder，首包回填后立即置底', () => {
    const onLoadOlder = vi.fn()
    const { getByTestId, rerender } = render(
      <ScrollHarness viewKey="bot:cold" entries={[]} hasMore onLoadOlder={onLoadOlder} />,
    )
    const box = getByTestId('scroll-box')
    const metrics = setupScrollMetrics(box, { clientHeight: 600, itemHeight: 100 })

    // 空白期收到合成 scroll 事件
    box.scrollTop = 0
    fireEvent.scroll(box)
    expect(onLoadOlder).not.toHaveBeenCalled()

    // 远端/IDB 首包回填 20 条消息
    const loaded = makeEntries(20, 1)
    metrics.setScrollHeight(2000)
    rerender(
      <ScrollHarness viewKey="bot:cold" entries={loaded} hasMore onLoadOlder={onLoadOlder} />,
    )
    expect(box.scrollTop).toBe(2000 - 600)
    expect(getByTestId('jump-bottom').textContent).toBe('no')
  })

  it('方案 A：切回曾停留在历史位置的 Bot 时按 entry.seq 恢复位置并累计离开期间的新消息', () => {
    const entriesA = makeEntries(30, 1)
    const entriesB = makeEntries(20, 1)

    const { getByTestId, rerender } = render(
      <ScrollHarness viewKey="bot:A" entries={entriesA} />,
    )
    const box = getByTestId('scroll-box')
    const metrics = setupScrollMetrics(box, { clientHeight: 600, itemHeight: 100 })

    // Bot A 滚动到 seq=15 顶部偏移 -20px 的位置（idx=14 -> 1400 + 20 = 1420）
    box.scrollTop = 1420
    fireEvent.scroll(box)
    expect(getByTestId('jump-bottom').textContent).toBe('yes')

    // 切到 Bot B -> 自动置底
    metrics.setScrollHeight(2000)
    rerender(<ScrollHarness viewKey="bot:B" entries={entriesB} />)
    expect(box.scrollTop).toBe(2000 - 600)
    expect(getByTestId('jump-bottom').textContent).toBe('no')

    // 离开期间 Bot A 新增 2 条消息（seq 31, 32），切回 Bot A
    const entriesAWithNew = makeEntries(32, 1)
    metrics.setScrollHeight(3200)
    rerender(<ScrollHarness viewKey="bot:A" entries={entriesAWithNew} />)
    // 重新绑定新 DOM 的 getBoundingClientRect 后校验恢复位置与未读数
    expect(getByTestId('restore-anchor').textContent).toBe('15')
    expect(getByTestId('unread-count').textContent).toBe('2')
    expect(getByTestId('jump-bottom').textContent).toBe('yes')

    // 点击回到底部后清除未读并切回粘底模式
    fireEvent.click(getByTestId('jump-btn'))
    expect(box.scrollTop).toBe(3200 - 600)
    expect(getByTestId('unread-count').textContent).toBe('0')
    expect(getByTestId('jump-bottom').textContent).toBe('no')
  })

  it('切回 Bot 时若原锚点 seq 已不存在，安全降级直达底部', () => {
    const entriesA = makeEntries(20, 1)
    const { getByTestId, rerender } = render(
      <ScrollHarness viewKey="bot:prune" entries={entriesA} />,
    )
    const box = getByTestId('scroll-box')
    const metrics = setupScrollMetrics(box, { clientHeight: 600, itemHeight: 100 })

    // 停留在 seq=5
    box.scrollTop = 400
    fireEvent.scroll(box)

    // 切去 Bot B 再切回被清空/裁剪后仅剩 seq 50..69 的 Bot A
    rerender(<ScrollHarness viewKey="bot:other" entries={makeEntries(10, 1)} />)
    const prunedA = makeEntries(20, 50)
    metrics.setScrollHeight(2000)
    rerender(<ScrollHarness viewKey="bot:prune" entries={prunedA} />)

    expect(box.scrollTop).toBe(2000 - 600)
    expect(getByTestId('jump-bottom').textContent).toBe('no')
  })

  it('切回 Bot 后 .m-cv-item/卡片异步撑高触发非用户 scroll 时保持 pinned 贴底，绝不写入脏锚点', async () => {
    const entriesOld = makeEntries(20, 1)
    const { getByTestId, rerender } = render(
      <ScrollHarness viewKey="bot:cards" entries={entriesOld} />,
    )
    const box = getByTestId('scroll-box')
    const metrics = setupScrollMetrics(box, { clientHeight: 600, itemHeight: 100 })

    // 切离再切回（模拟 key={activeBotId} 或无 key 切换），先以旧快照贴底
    rerender(<ScrollHarness viewKey="bot:other" entries={makeEntries(5, 1)} />)
    metrics.setScrollHeight(2000)
    rerender(<ScrollHarness viewKey="bot:cards" entries={entriesOld} />)
    expect(box.scrollTop).toBe(1400)

    // 等超过 2 帧 rAF（确保单帧 programmaticGuard 已释放）
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 40))
    })

    // 模拟 .m-cv-item 与派发任务/触发器卡片异步排版撑高 scrollHeight（2000 -> 3400）并派发异步 scroll 事件
    // 此时 scrollTop 仍停留在 1400（distance = 1400 > 48px），但无用户上滑意图
    metrics.setScrollHeight(3400)
    fireEvent.scroll(box)

    // 断言：绝不翻为非 pinned、自动重新贴底、不弹出「回到底部」
    expect(box.scrollTop).toBe(3400 - 600)
    expect(getByTestId('jump-bottom').textContent).toBe('no')

    // 阶段 2：subscribe 补回最新 14 分钟消息，应继续保持贴底
    const entriesLatest = makeEntries(30, 1)
    metrics.setScrollHeight(4600)
    rerender(<ScrollHarness viewKey="bot:cards" entries={entriesLatest} />)
    expect(box.scrollTop).toBe(4600 - 600)
    expect(getByTestId('jump-bottom').textContent).toBe('no')

    // 再次切离并切回，确认没有被写入脏历史锚点
    rerender(<ScrollHarness viewKey="bot:other" entries={makeEntries(5, 1)} />)
    rerender(<ScrollHarness viewKey="bot:cards" entries={entriesLatest} />)
    expect(getByTestId('restore-anchor').textContent).toBe('none')
    expect(box.scrollTop).toBe(4600 - 600)
  })

  it('用户真实手势上滑（touchstart + scrollTop 减小）切入 reading-history 并精确记忆锚点', () => {
    const entries = makeEntries(25, 1)
    const { getByTestId, rerender } = render(
      <ScrollHarness viewKey="bot:touch" entries={entries} />,
    )
    const box = getByTestId('scroll-box')
    const metrics = setupScrollMetrics(box, { clientHeight: 600, itemHeight: 100 })

    // 先在真实高度下贴底
    metrics.setScrollHeight(2500)
    rerender(<ScrollHarness viewKey="bot:touch" entries={[...entries]} />)
    expect(box.scrollTop).toBe(1900)

    // 用户触摸并向上滑动到 seq=10（offset=0）
    fireEvent.touchStart(box)
    box.scrollTop = 900
    fireEvent.scroll(box)
    fireEvent.touchEnd(box)
    expect(getByTestId('jump-bottom').textContent).toBe('yes')

    // 切走再切回，应恢复到 seq=10
    rerender(<ScrollHarness viewKey="bot:other" entries={makeEntries(5, 1)} />)
    metrics.setScrollHeight(2500)
    rerender(<ScrollHarness viewKey="bot:touch" entries={entries} />)
    expect(getByTestId('restore-anchor').textContent).toBe('10')
  })
})
