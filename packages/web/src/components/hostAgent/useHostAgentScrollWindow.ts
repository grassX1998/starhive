import type { HostAgentTranscriptEntry } from '@starhive/protocol'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

const STICKY_BOTTOM_THRESHOLD_PX = 48
const LOAD_OLDER_TOP_THRESHOLD_PX = 140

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
 * Host Agent 消息流滚动窗口（借鉴普通 Chat `useChatScrollWindow`）：
 * - 首屏与切入时通过 `useLayoutEffect` 同步直达底部，彻底消除“从第一条 smooth 往下刷”的闪烁；
 * - 向上滚动接近顶部或哨兵入屏时自动分页加载更早历史，并按 `scrollHeight` 增量补偿实现零跳动；
 * - 距底 ≤ 48px 自动粘底跟随新内容；用户上翻历史时绝不强拉，浮现「回到底部 / N 条新消息」。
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
  const pinnedRef = useRef(true)
  const prevViewKeyRef = useRef(viewKey)
  const prevLastSeqRef = useRef<number>(0)
  const loadingOlderRef = useRef(false)
  const prependAnchorRef = useRef<{
    scrollHeight: number
    scrollTop: number
    firstSeq: number | undefined
  } | null>(null)

  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const [unreadCount, setUnreadCount] = useState(0)

  const firstSeq = entries[0]?.seq
  const lastSeq = entries[entries.length - 1]?.seq ?? 0

  useEffect(() => {
    if (prevViewKeyRef.current === viewKey) return
    prevViewKeyRef.current = viewKey
    prevLastSeqRef.current = 0
    pinnedRef.current = true
    prependAnchorRef.current = null
    loadingOlderRef.current = false
    setShowJumpBottom(false)
    setUnreadCount(0)
  }, [viewKey])

  // 当用户已上翻离开底部且有新条目追加时，累计未读计数而不强拉
  useEffect(() => {
    if (lastSeq === 0) return
    const prev = prevLastSeqRef.current
    prevLastSeqRef.current = lastSeq
    if (prev > 0 && lastSeq > prev && !pinnedRef.current) {
      setUnreadCount(count => count + 1)
    }
  }, [lastSeq])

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
    const anchor = prependAnchorRef.current
    if (anchor !== null) {
      if (firstSeq === anchor.firstSeq && loadingOlder) return
      prependAnchorRef.current = null
      loadingOlderRef.current = false
      const delta = node.scrollHeight - anchor.scrollHeight
      if (delta > 0) {
        node.scrollTop = anchor.scrollTop + delta
      }
      return
    }
    if (pinnedRef.current) {
      node.scrollTop = node.scrollHeight
    }
  }, [contentSignature, firstSeq, loadingOlder])

  // composer 高度变化（队列条出现/增删、提示行、textarea 增高）会压缩消息区高度：原本贴底时重新贴底。
  useEffect(() => {
    const node = listRef.current
    if (node === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) node.scrollTop = node.scrollHeight
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const root = listRef.current
    const sentinel = olderSentinelRef.current
    if (root === null || sentinel === null || !hasMore || typeof IntersectionObserver === 'undefined') {
      return
    }
    const observer = new IntersectionObserver(
      items => {
        if (items.some(entry => entry.isIntersecting) && !pinnedRef.current) {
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
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    const nearBottom = distance <= STICKY_BOTTOM_THRESHOLD_PX
    pinnedRef.current = nearBottom
    if (nearBottom) {
      setUnreadCount(0)
    }
    setShowJumpBottom(!nearBottom && node.scrollHeight > node.clientHeight + 80)
    if (
      !nearBottom &&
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
    setShowJumpBottom(false)
    setUnreadCount(0)
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [])

  const pinToBottom = useCallback((): void => {
    pinnedRef.current = true
    setShowJumpBottom(false)
    setUnreadCount(0)
  }, [])

  return {
    listRef,
    olderSentinelRef,
    showJumpBottom,
    unreadCount,
    triggerLoadOlder,
    handleScroll,
    jumpToBottom,
    pinToBottom,
  }
}
