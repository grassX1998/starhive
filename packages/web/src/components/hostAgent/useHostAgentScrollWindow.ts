import type { HostAgentTranscriptEntry } from '@starhive/protocol'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

const STICKY_BOTTOM_THRESHOLD_PX = 48
const LOAD_OLDER_TOP_THRESHOLD_PX = 140
const MAX_SCROLL_MEMORY_ENTRIES = 32
const ANCHOR_STABILIZE_WINDOW_MS = 400

export type HostAgentScrollMemory =
  | { mode: 'bottom'; lastSeenSeq: number }
  | { mode: 'anchor'; anchorSeq: number; offsetTop: number; lastSeenSeq: number }

const scrollMemoryMap = new Map<string, HostAgentScrollMemory>()

function readScrollMemory(viewKey: string): HostAgentScrollMemory | undefined {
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
 * Host Agent 消息流滚动窗口（方案 A 混合智能模式）：
 * - 按 `viewKey` 内存 LRU 记忆阅读位置（底部粘底 vs 历史 `entry.seq` 逻辑锚点），无 `key` 复用切换零串态；
 * - 切入或冷启动首包到达时在 `useLayoutEffect` 同步完成定位，消除首帧旧像素残留；
 * - 监听外层视口与内层 `.cmessages` 内容高度变化，覆盖 `.m-cv-item` 展开与异步图片/卡片撑高；
 * - 程序化滚动回声过滤与用户手势即时接管，绝不与用户抢滚动条。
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

  const initialMemory = readScrollMemory(viewKey)
  const pinnedRef = useRef(initialMemory?.mode !== 'anchor')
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

  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const [unreadCount, setUnreadCount] = useState(0)

  const restoreAnchorSeq = initialMemory?.mode === 'anchor' ? initialMemory.anchorSeq : null

  const markProgrammaticScroll = useCallback((node: HTMLElement): void => {
    programmaticGuardRef.current = true
    programmaticTargetTopRef.current = node.scrollTop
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
  }, [])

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
          !pinnedRef.current ||
          pendingRestoreRef.current !== null ||
          prependAnchorRef.current !== null
        ) {
          return
        }
        if (node.scrollHeight - node.scrollTop - node.clientHeight > 2) {
          applyProgrammaticScroll(node, node.scrollHeight)
        }
        if (framesLeft > 1) {
          scheduleBottomSettle(node, framesLeft - 1)
        }
      })
    },
    [applyProgrammaticScroll],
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
          markProgrammaticScroll(node)
          pinnedRef.current = false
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
      pinnedRef.current = true
      activeAnchorRef.current = null
      anchorStabilizeUntilRef.current = 0
      lastSeenSeqRef.current = curLastSeq
      writeScrollMemory(key, { mode: 'bottom', lastSeenSeq: curLastSeq })
      applyProgrammaticScroll(node, node.scrollHeight)
      scheduleBottomSettle(node)
      setShowJumpBottom(false)
      setUnreadCount(0)
    },
    [applyProgrammaticScroll, markProgrammaticScroll, scheduleBottomSettle],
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

      const target = readScrollMemory(viewKey)
      if (entries.length === 0) {
        pendingRestoreRef.current = target ?? { mode: 'bottom', lastSeenSeq: 0 }
        pinnedRef.current = target?.mode !== 'anchor'
        lastSeenSeqRef.current = target?.lastSeenSeq ?? 0
        setShowJumpBottom(false)
        setUnreadCount(0)
        if (node.scrollTop !== 0) applyProgrammaticScroll(node, 0)
        return
      }

      pendingRestoreRef.current = null
      restoreForTarget(node, viewKey, target, entries)
      return
    }

    if (entries.length === 0) {
      if (pendingRestoreRef.current === null) {
        pinnedRef.current = true
        activeAnchorRef.current = null
        anchorStabilizeUntilRef.current = 0
        lastSeenSeqRef.current = 0
        writeScrollMemory(viewKey, { mode: 'bottom', lastSeenSeq: 0 })
        setShowJumpBottom(false)
        setUnreadCount(0)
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
      }
      return
    }

    if (pinnedRef.current) {
      lastSeenSeqRef.current = lastSeq
      writeScrollMemory(viewKey, { mode: 'bottom', lastSeenSeq: lastSeq })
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
    restoreForTarget,
    scheduleBottomSettle,
  ])

  // 监听外层视口与内层 `.cmessages` 高度变化（软键盘、composer 增高、.m-cv-item 展开、图片/卡片回填）
  useEffect(() => {
    const node = listRef.current
    if (node === null || typeof ResizeObserver === 'undefined') return

    const onResize = (): void => {
      if (pendingRestoreRef.current !== null || prependAnchorRef.current !== null) return
      if (pinnedRef.current) {
        applyProgrammaticScroll(node, node.scrollHeight)
        scheduleBottomSettle(node)
        return
      }
      const activeAnchor = activeAnchorRef.current
      if (activeAnchor !== null && Date.now() <= anchorStabilizeUntilRef.current) {
        if (scrollToAnchorElement(node, activeAnchor.anchorSeq, activeAnchor.offsetTop)) {
          markProgrammaticScroll(node)
        }
        return
      }
      // 非恢复稳定期内（如用户上翻历史后 .m-cv-item 展开撑高内容），刷新视口实际可见锚点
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
    }

    const resizeObserver = new ResizeObserver(onResize)
    resizeObserver.observe(node)
    let observedChild = node.firstElementChild
    if (observedChild !== null) resizeObserver.observe(observedChild)

    const mutationObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            const nextChild = node.firstElementChild
            if (nextChild === observedChild) return
            if (observedChild !== null) resizeObserver.unobserve(observedChild)
            observedChild = nextChild
            if (observedChild !== null) resizeObserver.observe(observedChild)
          })
        : null
    mutationObserver?.observe(node, { childList: true })

    const onUserIntent = (): void => {
      programmaticGuardRef.current = false
      anchorStabilizeUntilRef.current = 0
    }
    node.addEventListener('touchstart', onUserIntent, { passive: true })
    node.addEventListener('wheel', onUserIntent, { passive: true })
    node.addEventListener('pointerdown', onUserIntent, { passive: true })

    return () => {
      resizeObserver.disconnect()
      mutationObserver?.disconnect()
      node.removeEventListener('touchstart', onUserIntent)
      node.removeEventListener('wheel', onUserIntent)
      node.removeEventListener('pointerdown', onUserIntent)
    }
  }, [applyProgrammaticScroll, markProgrammaticScroll, scheduleBottomSettle])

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
          !pinnedRef.current &&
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
      if (Math.abs(node.scrollTop - programmaticTargetTopRef.current) <= 2) return
      programmaticGuardRef.current = false
    }

    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    const nearBottom = distance <= STICKY_BOTTOM_THRESHOLD_PX
    pinnedRef.current = nearBottom

    if (nearBottom) {
      activeAnchorRef.current = null
      anchorStabilizeUntilRef.current = 0
      lastSeenSeqRef.current = lastSeqRef.current
      writeScrollMemory(viewKeyRef.current, {
        mode: 'bottom',
        lastSeenSeq: lastSeqRef.current,
      })
      setUnreadCount(0)
      setShowJumpBottom(false)
      return
    }

    anchorStabilizeUntilRef.current = 0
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
  }, [hasMore, loadingOlder, triggerLoadOlder])

  const jumpToBottom = useCallback((): void => {
    const node = listRef.current
    pinnedRef.current = true
    activeAnchorRef.current = null
    anchorStabilizeUntilRef.current = 0
    lastSeenSeqRef.current = lastSeqRef.current
    writeScrollMemory(viewKeyRef.current, {
      mode: 'bottom',
      lastSeenSeq: lastSeqRef.current,
    })
    setShowJumpBottom(false)
    setUnreadCount(0)
    if (node !== null) applyProgrammaticScroll(node, node.scrollHeight)
  }, [applyProgrammaticScroll])

  const pinToBottom = useCallback((): void => {
    pinnedRef.current = true
    activeAnchorRef.current = null
    anchorStabilizeUntilRef.current = 0
    lastSeenSeqRef.current = lastSeqRef.current
    writeScrollMemory(viewKeyRef.current, {
      mode: 'bottom',
      lastSeenSeq: lastSeqRef.current,
    })
    setShowJumpBottom(false)
    setUnreadCount(0)
  }, [])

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
