import type { HostAgentTranscriptEntry } from '@starhive/protocol'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

const STICKY_BOTTOM_THRESHOLD_PX = 48
const LOAD_OLDER_TOP_THRESHOLD_PX = 140
const MAX_SCROLL_MEMORY_ENTRIES = 32
const ANCHOR_STABILIZE_WINDOW_MS = 400
const USER_SCROLL_INERTIA_MS = 800
const SCROLL_UP_EPSILON_PX = 2

export type HostAgentScrollMemory =
  | { mode: 'bottom'; lastSeenSeq: number }
  | { mode: 'anchor'; anchorSeq: number; offsetTop: number; lastSeenSeq: number }

type ScrollWindowMode = 'pinned' | 'restoring-anchor' | 'reading-history'

const scrollMemoryMap = new Map<string, HostAgentScrollMemory>()

/** 纯读取（无副作用），可在 React render 阶段安全调用。 */
function peekScrollMemory(viewKey: string): HostAgentScrollMemory | undefined {
  return scrollMemoryMap.get(viewKey)
}

/** 读取并刷新 LRU 顺序，仅在 effect 阶段调用。 */
function touchScrollMemory(viewKey: string): HostAgentScrollMemory | undefined {
  const existing = scrollMemoryMap.get(viewKey)
  if (existing === undefined) return undefined
  scrollMemoryMap.delete(viewKey)
  scrollMemoryMap.set(viewKey, existing)
  return existing
}

function writeScrollMemory(viewKey: string, record: HostAgentScrollMemory): void {
  scrollMemoryMap.delete(viewKey)
  scrollMemoryMap.set(viewKey, record)
  if (scrollMemoryMap.size > MAX_SCROLL_MEMORY_ENTRIES) {
    const oldestKey = scrollMemoryMap.keys().next().value
    if (oldestKey !== undefined) scrollMemoryMap.delete(oldestKey)
  }
}

/** 仅供单测清理按 viewKey 缓存的滚动记忆。 */
export function clearHostAgentScrollMemoryForTest(): void {
  scrollMemoryMap.clear()
}

function countNewerEntries(
  entries: readonly HostAgentTranscriptEntry[],
  lastSeenSeq: number,
): number {
  if (lastSeenSeq <= 0 || entries.length === 0) return 0
  let count = 0
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.seq > lastSeenSeq) count += 1
    else break
  }
  return count
}

function captureTopVisibleAnchor(
  container: HTMLElement,
): { anchorSeq: number; offsetTop: number } | null {
  const nodes = container.querySelectorAll<HTMLElement>('[data-entry-seq]')
  if (nodes.length === 0) return null
  const containerTop = container.getBoundingClientRect().top
  let fallback: { anchorSeq: number; offsetTop: number } | null = null
  for (const el of nodes) {
    const seq = Number(el.dataset.entrySeq)
    if (!Number.isFinite(seq) || seq <= 0) continue
    const rect = el.getBoundingClientRect()
    const offsetTop = rect.top - containerTop
    if (fallback === null) fallback = { anchorSeq: seq, offsetTop }
    if (rect.bottom > containerTop + 1) {
      return { anchorSeq: seq, offsetTop }
    }
  }
  return fallback
}

function scrollToAnchorElement(
  container: HTMLElement,
  anchorSeq: number,
  offsetTop: number,
): boolean {
  const el = container.querySelector<HTMLElement>(`[data-entry-seq="${anchorSeq}"]`)
  if (el === null) return false
  const containerTop = container.getBoundingClientRect().top
  const elTop = el.getBoundingClientRect().top
  const delta = elTop - containerTop - offsetTop
  if (Math.abs(delta) > 0.5) {
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
    container.scrollTop = Math.min(maxScroll, Math.max(0, container.scrollTop + delta))
  }
  return true
}

export interface UseHostAgentScrollWindowParams {
  viewKey: string
  entries: readonly HostAgentTranscriptEntry[]
  streamingText: string
  liveToolsCount: number
  queueCount?: number
  hasMore: boolean
  loadingOlder: boolean
  onLoadOlder: () => Promise<void> | void
}

/**
 * Host Agent 消息流滚动窗口（显式 3 态状态机 + 用户滚动意图门禁）：
 * - 单一真相源状态机：`pinned` / `restoring-anchor` / `reading-history`；
 * - 核心不变量：`pinned` 只能由真实向上滚动打破，任何 `.m-cv-item` 排版、卡片/图片异步撑高、
 *   软键盘重排或 SWR → WS 分阶段回填绝不解除 `pinned`、绝不写入脏历史锚点；
 * - 按 `viewKey` 内存 LRU 记忆阅读位置（底部粘底 vs 历史 `entry.seq` 逻辑锚点），
 *   同时兼容移动端 `key={activeBotId}` 重挂载与桌面端复用切换。
 */
export function useHostAgentScrollWindow({
  viewKey,
  entries,
  streamingText,
  liveToolsCount,
  queueCount = 0,
  hasMore,
  loadingOlder,
  onLoadOlder,
}: UseHostAgentScrollWindowParams) {
  const listRef = useRef<HTMLDivElement>(null)
  const olderSentinelRef = useRef<HTMLDivElement>(null)

  const initialMemory = peekScrollMemory(viewKey)
  const modeRef = useRef<ScrollWindowMode>(
    initialMemory?.mode === 'anchor' ? 'restoring-anchor' : 'pinned',
  )
  const prevViewKeyRef = useRef<string | null>(null)
  const viewKeyRef = useRef(viewKey)
  viewKeyRef.current = viewKey

  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const firstSeq = entries[0]?.seq
  const lastSeq = entries[entries.length - 1]?.seq ?? 0
  const lastSeqRef = useRef(lastSeq)
  lastSeqRef.current = lastSeq

  const lastSeenSeqRef = useRef<number>(initialMemory?.lastSeenSeq ?? lastSeq)
  const pendingRestoreRef = useRef<HostAgentScrollMemory | null>(null)
  const activeAnchorRef = useRef<{ anchorSeq: number; offsetTop: number } | null>(
    initialMemory?.mode === 'anchor'
      ? { anchorSeq: initialMemory.anchorSeq, offsetTop: initialMemory.offsetTop }
      : null,
  )
  const anchorStabilizeUntilRef = useRef(0)
  const loadingOlderRef = useRef(false)
  const prependAnchorRef = useRef<{
    scrollHeight: number
    scrollTop: number
    firstSeq: number | undefined
  } | null>(null)

  const programmaticGuardRef = useRef(false)
  const programmaticTargetTopRef = useRef(0)
  const programmaticGenRef = useRef(0)

  const touchActiveRef = useRef(false)
  const pointerActiveRef = useRef(false)
  const userIntentUntilRef = useRef(0)
  const observedMetricsRef = useRef<{ scrollTop: number; scrollHeight: number; clientHeight: number } | null>(null)

  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const [unreadCount, setUnreadCount] = useState(0)

  const restoreAnchorSeq = initialMemory?.mode === 'anchor' ? initialMemory.anchorSeq : null

  const hasActiveUserIntent = useCallback((): boolean => {
    return (
      touchActiveRef.current ||
      pointerActiveRef.current ||
      Date.now() <= userIntentUntilRef.current
    )
  }, [])

  const recordObservedMetrics = useCallback((node: HTMLElement): void => {
    observedMetricsRef.current = {
      scrollTop: node.scrollTop,
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
    }
  }, [])

  const markProgrammaticScroll = useCallback(
    (node: HTMLElement): void => {
      programmaticGuardRef.current = true
      programmaticTargetTopRef.current = node.scrollTop
      recordObservedMetrics(node)
      const gen = ++programmaticGenRef.current
      const release = (): void => {
        if (programmaticGenRef.current === gen) {
          programmaticGuardRef.current = false
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(release)
      } else {
        queueMicrotask(release)
      }
    },
    [recordObservedMetrics],
  )

  const applyProgrammaticScroll = useCallback(
    (node: HTMLElement, targetTop: number): void => {
      node.scrollTop = targetTop
      markProgrammaticScroll(node)
    },
    [markProgrammaticScroll],
  )

  const scheduleBottomSettle = useCallback(
    (node: HTMLElement, framesLeft = 2): void => {
      if (typeof requestAnimationFrame !== 'function' || framesLeft <= 0) return
      requestAnimationFrame(() => {
        if (
          listRef.current !== node ||
          modeRef.current !== 'pinned' ||
          pendingRestoreRef.current !== null ||
          prependAnchorRef.current !== null
        ) {
          return
        }
        if (node.scrollHeight - node.scrollTop - node.clientHeight > 2) {
          applyProgrammaticScroll(node, node.scrollHeight)
        } else {
          recordObservedMetrics(node)
        }
        if (framesLeft > 1) {
          scheduleBottomSettle(node, framesLeft - 1)
        }
      })
    },
    [applyProgrammaticScroll, recordObservedMetrics],
  )

  const enterPinnedMode = useCallback(
    (key: string, seenSeq: number): void => {
      modeRef.current = 'pinned'
      activeAnchorRef.current = null
      anchorStabilizeUntilRef.current = 0
      lastSeenSeqRef.current = seenSeq
      writeScrollMemory(key, { mode: 'bottom', lastSeenSeq: seenSeq })
      setShowJumpBottom(false)
      setUnreadCount(0)
    },
    [],
  )

  const restoreForTarget = useCallback(
    (
      node: HTMLElement,
      key: string,
      target: HostAgentScrollMemory | undefined,
      curEntries: readonly HostAgentTranscriptEntry[],
    ): void => {
      const curLastSeq = curEntries[curEntries.length - 1]?.seq ?? 0
      if (target?.mode === 'anchor') {
        const located = scrollToAnchorElement(node, target.anchorSeq, target.offsetTop)
        if (located) {
          modeRef.current = 'restoring-anchor'
          markProgrammaticScroll(node)
          activeAnchorRef.current = {
            anchorSeq: target.anchorSeq,
            offsetTop: target.offsetTop,
          }
          anchorStabilizeUntilRef.current = Date.now() + ANCHOR_STABILIZE_WINDOW_MS
          const seen = target.lastSeenSeq > 0 ? target.lastSeenSeq : curLastSeq
          lastSeenSeqRef.current = seen
          const unread = countNewerEntries(curEntries, seen)
          setUnreadCount(unread)
          setShowJumpBottom(node.scrollHeight > node.clientHeight + 80 || unread > 0)
          return
        }
      }
      enterPinnedMode(key, curLastSeq)
      applyProgrammaticScroll(node, node.scrollHeight)
      scheduleBottomSettle(node)
    },
    [applyProgrammaticScroll, enterPinnedMode, markProgrammaticScroll, scheduleBottomSettle],
  )

  const triggerLoadOlder = useCallback((): void => {
    if (!hasMore || loadingOlder || loadingOlderRef.current) return
    const node = listRef.current
    if (node !== null) {
      prependAnchorRef.current = {
        scrollHeight: node.scrollHeight,
        scrollTop: node.scrollTop,
        firstSeq,
      }
    }
    loadingOlderRef.current = true
    void Promise.resolve(onLoadOlder()).finally(() => {
      loadingOlderRef.current = false
    })
  }, [hasMore, loadingOlder, onLoadOlder, firstSeq])

  const contentSignature = `${viewKey}:${entries.length}:${firstSeq ?? 0}:${lastSeq}:${streamingText.length}:${liveToolsCount}:${queueCount}`

  useLayoutEffect(() => {
    const node = listRef.current
    if (node === null) return

    const viewKeyChanged = prevViewKeyRef.current !== viewKey
    if (viewKeyChanged) {
      prevViewKeyRef.current = viewKey
      prependAnchorRef.current = null
      loadingOlderRef.current = false
      activeAnchorRef.current = null
      anchorStabilizeUntilRef.current = 0
      touchActiveRef.current = false
      pointerActiveRef.current = false
      userIntentUntilRef.current = 0
      observedMetricsRef.current = null

      const target = touchScrollMemory(viewKey)
      if (entries.length === 0) {
        pendingRestoreRef.current = target ?? { mode: 'bottom', lastSeenSeq: 0 }
        modeRef.current = target?.mode === 'anchor' ? 'restoring-anchor' : 'pinned'
        lastSeenSeqRef.current = target?.lastSeenSeq ?? 0
        setShowJumpBottom(false)
        setUnreadCount(0)
        if (node.scrollTop !== 0) applyProgrammaticScroll(node, 0)
        else recordObservedMetrics(node)
        return
      }

      pendingRestoreRef.current = null
      restoreForTarget(node, viewKey, target, entries)
      return
    }

    if (entries.length === 0) {
      if (pendingRestoreRef.current === null) {
        enterPinnedMode(viewKey, 0)
        recordObservedMetrics(node)
      }
      return
    }

    if (pendingRestoreRef.current !== null) {
      const target = pendingRestoreRef.current
      pendingRestoreRef.current = null
      restoreForTarget(node, viewKey, target, entries)
      return
    }

    const anchor = prependAnchorRef.current
    if (anchor !== null) {
      if (firstSeq === anchor.firstSeq && loadingOlder) return
      prependAnchorRef.current = null
      loadingOlderRef.current = false
      const delta = node.scrollHeight - anchor.scrollHeight
      if (delta > 0) {
        applyProgrammaticScroll(node, anchor.scrollTop + delta)
      } else {
        recordObservedMetrics(node)
      }
      return
    }

    if (modeRef.current === 'pinned') {
      enterPinnedMode(viewKey, lastSeq)
      applyProgrammaticScroll(node, node.scrollHeight)
      scheduleBottomSettle(node)
      return
    }

    const unread = countNewerEntries(entries, lastSeenSeqRef.current)
    setUnreadCount(unread)
    if (unread > 0 || node.scrollHeight > node.clientHeight + 80) {
      setShowJumpBottom(true)
    }
  }, [
    viewKey,
    contentSignature,
    entries,
    firstSeq,
    lastSeq,
    loadingOlder,
    applyProgrammaticScroll,
    enterPinnedMode,
    recordObservedMetrics,
    restoreForTarget,
    scheduleBottomSettle,
  ])

  // 监听外层视口与内层 `.cmessages` 高度变化 + 用户滚动意图门禁
  useEffect(() => {
    const node = listRef.current
    if (node === null) return

    const onResize = (): void => {
      if (pendingRestoreRef.current !== null || prependAnchorRef.current !== null) return
      if (modeRef.current === 'pinned') {
        applyProgrammaticScroll(node, node.scrollHeight)
        scheduleBottomSettle(node)
        return
      }
      const activeAnchor = activeAnchorRef.current
      if (
        modeRef.current === 'restoring-anchor' &&
        activeAnchor !== null &&
        Date.now() <= anchorStabilizeUntilRef.current
      ) {
        if (scrollToAnchorElement(node, activeAnchor.anchorSeq, activeAnchor.offsetTop)) {
          markProgrammaticScroll(node)
        }
        return
      }
      if (modeRef.current === 'restoring-anchor') {
        modeRef.current = 'reading-history'
        anchorStabilizeUntilRef.current = 0
      }
      // 非恢复稳定期内（用户阅读历史时 .m-cv-item 展开撑高内容），刷新视口实际可见锚点
      const refreshed = captureTopVisibleAnchor(node)
      if (refreshed !== null) {
        activeAnchorRef.current = refreshed
        writeScrollMemory(viewKeyRef.current, {
          mode: 'anchor',
          anchorSeq: refreshed.anchorSeq,
          offsetTop: refreshed.offsetTop,
          lastSeenSeq: lastSeenSeqRef.current,
        })
      }
      recordObservedMetrics(node)
    }

    let resizeObserver: ResizeObserver | null = null
    let mutationObserver: MutationObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(onResize)
      resizeObserver.observe(node)
      let observedChild = node.firstElementChild
      if (observedChild !== null) resizeObserver.observe(observedChild)

      if (typeof MutationObserver !== 'undefined') {
        mutationObserver = new MutationObserver(() => {
          const nextChild = node.firstElementChild
          if (nextChild === observedChild) return
          if (observedChild !== null) resizeObserver?.unobserve(observedChild)
          observedChild = nextChild
          if (observedChild !== null) resizeObserver?.observe(observedChild)
        })
        mutationObserver.observe(node, { childList: true })
      }
    }

    const releaseAnchorStabilize = (): void => {
      programmaticGuardRef.current = false
      if (modeRef.current === 'restoring-anchor') {
        modeRef.current = 'reading-history'
      }
      anchorStabilizeUntilRef.current = 0
    }
    const onTouchStart = (): void => { touchActiveRef.current = true; userIntentUntilRef.current = Date.now() + USER_SCROLL_INERTIA_MS; releaseAnchorStabilize() }
    const onTouchEnd = (): void => { touchActiveRef.current = false; userIntentUntilRef.current = Date.now() + USER_SCROLL_INERTIA_MS }
    const onPointerDown = (): void => { pointerActiveRef.current = true; userIntentUntilRef.current = Date.now() + USER_SCROLL_INERTIA_MS; releaseAnchorStabilize() }
    const onPointerUp = (): void => { pointerActiveRef.current = false; userIntentUntilRef.current = Date.now() + USER_SCROLL_INERTIA_MS }
    const onWheel = (): void => { userIntentUntilRef.current = Date.now() + USER_SCROLL_INERTIA_MS; releaseAnchorStabilize() }
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'PageUp' || ev.key === 'ArrowUp' || ev.key === 'Home') {
        userIntentUntilRef.current = Date.now() + USER_SCROLL_INERTIA_MS
        releaseAnchorStabilize()
      }
    }
    const listeners: ReadonlyArray<readonly [string, EventListener]> = [
      ['touchstart', onTouchStart], ['touchend', onTouchEnd], ['touchcancel', onTouchEnd],
      ['pointerdown', onPointerDown], ['pointerup', onPointerUp], ['pointercancel', onPointerUp],
      ['wheel', onWheel], ['keydown', onKeyDown as EventListener],
    ]
    for (const [evName, handler] of listeners) node.addEventListener(evName, handler, { passive: true })

    return () => {
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      for (const [evName, handler] of listeners) node.removeEventListener(evName, handler)
    }
  }, [applyProgrammaticScroll, markProgrammaticScroll, recordObservedMetrics, scheduleBottomSettle])

  useEffect(() => {
    const root = listRef.current
    const sentinel = olderSentinelRef.current
    if (root === null || sentinel === null || !hasMore || typeof IntersectionObserver === 'undefined') {
      return
    }
    const observer = new IntersectionObserver(
      items => {
        if (
          items.some(entry => entry.isIntersecting) &&
          modeRef.current === 'reading-history' &&
          pendingRestoreRef.current === null
        ) {
          triggerLoadOlder()
        }
      },
      { root, rootMargin: `${LOAD_OLDER_TOP_THRESHOLD_PX}px 0px 0px 0px` },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasMore, triggerLoadOlder])

  const handleScroll = useCallback((): void => {
    const node = listRef.current
    if (node === null) return
    if (pendingRestoreRef.current !== null) return
    if (programmaticGuardRef.current) {
      if (Math.abs(node.scrollTop - programmaticTargetTopRef.current) <= SCROLL_UP_EPSILON_PX) {
        recordObservedMetrics(node)
        return
      }
      programmaticGuardRef.current = false
    }

    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    const nearBottom = distance <= STICKY_BOTTOM_THRESHOLD_PX

    if (nearBottom) {
      enterPinnedMode(viewKeyRef.current, lastSeqRef.current)
      recordObservedMetrics(node)
      return
    }

    const prev = observedMetricsRef.current
    const userIntent = hasActiveUserIntent()

    // 核心不变量：pinned 状态下，已有真实可滚动布局时，非用户手势导致的布局/卡片撑高绝不解除 pinned
    if (modeRef.current === 'pinned' && prev !== null && prev.scrollHeight > prev.clientHeight) {
      const grew =
        node.scrollHeight > prev.scrollHeight + 1 || node.clientHeight < prev.clientHeight - 1
      const didNotMoveUp = node.scrollTop >= prev.scrollTop - SCROLL_UP_EPSILON_PX
      const minorDriftWithGrowth = grew && Math.abs(node.scrollTop - prev.scrollTop) <= 4
      if ((grew && didNotMoveUp) || (!userIntent && (didNotMoveUp || minorDriftWithGrowth))) {
        applyProgrammaticScroll(node, node.scrollHeight)
        scheduleBottomSettle(node)
        return
      }
    }

    // 锚点恢复稳定期内若无用户意图，继续维持锚点而不被中间重排写脏
    if (
      modeRef.current === 'restoring-anchor' &&
      !userIntent &&
      Date.now() <= anchorStabilizeUntilRef.current &&
      activeAnchorRef.current !== null
    ) {
      if (scrollToAnchorElement(node, activeAnchorRef.current.anchorSeq, activeAnchorRef.current.offsetTop)) {
        markProgrammaticScroll(node)
      }
      return
    }

    modeRef.current = 'reading-history'
    anchorStabilizeUntilRef.current = 0
    recordObservedMetrics(node)

    const captured = captureTopVisibleAnchor(node)
    if (captured !== null) {
      activeAnchorRef.current = captured
      writeScrollMemory(viewKeyRef.current, {
        mode: 'anchor',
        anchorSeq: captured.anchorSeq,
        offsetTop: captured.offsetTop,
        lastSeenSeq: lastSeenSeqRef.current,
      })
    }

    const unread = countNewerEntries(entriesRef.current, lastSeenSeqRef.current)
    setShowJumpBottom(node.scrollHeight > node.clientHeight + 80 || unread > 0)

    if (
      olderSentinelRef.current !== null &&
      node.scrollHeight > node.clientHeight + 40 &&
      node.scrollTop <= LOAD_OLDER_TOP_THRESHOLD_PX &&
      hasMore &&
      !loadingOlderRef.current &&
      !loadingOlder
    ) {
      triggerLoadOlder()
    }
  }, [
    applyProgrammaticScroll,
    enterPinnedMode,
    hasActiveUserIntent,
    hasMore,
    loadingOlder,
    markProgrammaticScroll,
    recordObservedMetrics,
    scheduleBottomSettle,
    triggerLoadOlder,
  ])

  const jumpToBottom = useCallback((): void => {
    const node = listRef.current
    enterPinnedMode(viewKeyRef.current, lastSeqRef.current)
    if (node !== null) applyProgrammaticScroll(node, node.scrollHeight)
  }, [applyProgrammaticScroll, enterPinnedMode])

  const pinToBottom = useCallback((): void => {
    enterPinnedMode(viewKeyRef.current, lastSeqRef.current)
  }, [enterPinnedMode])

  return {
    listRef,
    olderSentinelRef,
    showJumpBottom,
    unreadCount,
    restoreAnchorSeq,
    triggerLoadOlder,
    handleScroll,
    jumpToBottom,
    pinToBottom,
  }
}
