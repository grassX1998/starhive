import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type { ChatItem } from '../../state/chat/types'
import { computeVisualBlockStarts } from './MessageList'

/** 服务端已按尾部轮次分页；本地窗口保持宽松（仅在单页极大时按批展开），向上滚到顶时自动拉取服务端更早历史页。 */
const INITIAL_VISIBLE_BLOCKS = 40
const LOAD_OLDER_BLOCKS = 20
const AUTO_FILL_STEP_BLOCKS = 4
const STICKY_BOTTOM_THRESHOLD_PX = 48
const LOAD_OLDER_TOP_THRESHOLD_PX = 140

export interface UseChatScrollWindowParams {
  viewKey: string
  displayItems: readonly ChatItem[]
  v3: boolean
  hasSubagents: boolean
  hasToolOutput: boolean
  synced: boolean
  hasRemoteOlder: boolean
  loadingOlderHistory: boolean
  onLoadOlderHistory?: () => Promise<void> | void
  externalFocusTool?: { toolId: string; seq: number }
}

/** 管理消息流窗口裁剪、置底跟随、向上滚动渐进加载历史与工具卡片定位。 */
export function useChatScrollWindow({
  viewKey,
  displayItems,
  v3,
  hasSubagents,
  hasToolOutput,
  synced,
  hasRemoteOlder,
  loadingOlderHistory,
  onLoadOlderHistory,
  externalFocusTool,
}: UseChatScrollWindowParams) {
  const listRef = useRef<HTMLDivElement>(null)
  const olderSentinelRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(true)
  const prependAnchorRef = useRef<{
    scrollHeight: number
    scrollTop: number
    firstItemId: string | undefined
    async: boolean
  } | null>(null)
  const loadingOlderRef = useRef(false)
  const prevViewKeyRef = useRef(viewKey)
  const [visibleBlocks, setVisibleBlocks] = useState(INITIAL_VISIBLE_BLOCKS)
  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const [focusTarget, setFocusTarget] = useState<{ toolId: string; seq: number } | undefined>(
    undefined,
  )

  // 切换对话或进出子会话时重置窗口与置底状态。
  useEffect(() => {
    if (prevViewKeyRef.current === viewKey) return
    prevViewKeyRef.current = viewKey
    setVisibleBlocks(INITIAL_VISIBLE_BLOCKS)
    pinnedRef.current = true
    prependAnchorRef.current = null
    loadingOlderRef.current = false
    setShowJumpBottom(false)
  }, [viewKey])

  const itemCount = displayItems.length
  const blockStarts = computeVisualBlockStarts(displayItems, v3, hasSubagents, hasToolOutput)
  const totalBlocks = blockStarts.length
  const visibleStartBlock = Math.max(0, totalBlocks - visibleBlocks)
  const startIndex = blockStarts[visibleStartBlock] ?? 0
  const hiddenCount = visibleStartBlock
  const visibleItems = startIndex === 0 ? displayItems : displayItems.slice(startIndex)
  const canLoadOlder = hiddenCount > 0 || hasRemoteOlder
  const firstVisibleId = visibleItems[0]?.id
  const lastText = displayItems[itemCount - 1]
  const signature = `${viewKey}:${itemCount}:${firstVisibleId ?? ''}:${lastText?.kind ?? ''}:${lastText !== undefined && 'text' in lastText ? lastText.text.length : 0}:${synced ? 1 : 0}`

  const loadOlder = useCallback((): void => {
    if (hiddenCount > 0) {
      if (loadingOlderRef.current) return
      const node = listRef.current
      if (node !== null) {
        prependAnchorRef.current = {
          scrollHeight: node.scrollHeight,
          scrollTop: node.scrollTop,
          firstItemId: firstVisibleId,
          async: false,
        }
      }
      loadingOlderRef.current = true
      setVisibleBlocks(count => count + LOAD_OLDER_BLOCKS)
      return
    }
    if (!hasRemoteOlder || loadingOlderHistory || loadingOlderRef.current) return
    const node = listRef.current
    if (node !== null) {
      prependAnchorRef.current = {
        scrollHeight: node.scrollHeight,
        scrollTop: node.scrollTop,
        firstItemId: firstVisibleId,
        async: true,
      }
    }
    loadingOlderRef.current = true
    setVisibleBlocks(count => Math.max(count, totalBlocks) + 120)
    void Promise.resolve(onLoadOlderHistory?.()).finally(() => {
      loadingOlderRef.current = false
    })
  }, [hiddenCount, hasRemoteOlder, loadingOlderHistory, onLoadOlderHistory, firstVisibleId, totalBlocks])

  useLayoutEffect(() => {
    const node = listRef.current
    if (node === null) return
    const anchor = prependAnchorRef.current
    if (anchor !== null) {
      if (anchor.async && firstVisibleId === anchor.firstItemId && loadingOlderHistory) {
        return
      }
      prependAnchorRef.current = null
      loadingOlderRef.current = false
      const delta = node.scrollHeight - anchor.scrollHeight
      if (delta > 0) node.scrollTop = anchor.scrollTop + delta
      return
    }
    loadingOlderRef.current = false
    if (pinnedRef.current) {
      node.scrollTop = node.scrollHeight
      if (hiddenCount > 0 && node.clientHeight > 0 && node.scrollHeight <= node.clientHeight + 16) {
        setVisibleBlocks(count => count + AUTO_FILL_STEP_BLOCKS)
      }
    }
  }, [signature, visibleBlocks, hiddenCount, firstVisibleId, loadingOlderHistory])

  // 顶部的加载哨兵进入视口（且用户已离开底部）时自动渐进加载更早历史。
  useEffect(() => {
    const root = listRef.current
    const sentinel = olderSentinelRef.current
    if (root === null || sentinel === null || !canLoadOlder || typeof IntersectionObserver === 'undefined') {
      return
    }
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting) && !pinnedRef.current) {
          loadOlder()
        }
      },
      { root, rootMargin: `${LOAD_OLDER_TOP_THRESHOLD_PX}px 0px 0px 0px` },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [canLoadOlder, loadOlder])

  const handleScroll = useCallback((): void => {
    const node = listRef.current
    if (node === null) return
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    const nearBottom = distance <= STICKY_BOTTOM_THRESHOLD_PX
    pinnedRef.current = nearBottom
    setShowJumpBottom(!nearBottom && node.scrollHeight > node.clientHeight + 120)
    if (
      !nearBottom &&
      node.scrollHeight > node.clientHeight + 40 &&
      node.scrollTop <= LOAD_OLDER_TOP_THRESHOLD_PX &&
      canLoadOlder &&
      !loadingOlderRef.current &&
      !loadingOlderHistory
    ) {
      loadOlder()
    }
  }, [canLoadOlder, loadOlder, loadingOlderHistory])

  const jumpToBottom = useCallback((): void => {
    const node = listRef.current
    pinnedRef.current = true
    setShowJumpBottom(false)
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [])

  const pinToBottom = useCallback((): void => {
    pinnedRef.current = true
    setShowJumpBottom(false)
  }, [])

  const focusTool = useCallback(
    (toolId: string): void => {
      setFocusTarget(previous => ({ toolId, seq: (previous?.seq ?? 0) + 1 }))
      const targetIndex = displayItems.findIndex(
        item => item.kind === 'tool' && item.toolId === toolId,
      )
      if (targetIndex >= 0 && targetIndex < startIndex) {
        let blockIdx = 0
        for (let i = 0; i < blockStarts.length; i += 1) {
          if (blockStarts[i]! <= targetIndex) blockIdx = i
          else break
        }
        pinnedRef.current = false
        setVisibleBlocks(Math.max(visibleBlocks, totalBlocks - blockIdx))
      }
      const scrollToNode = (): void => {
        const root = listRef.current
        if (root === null) return
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(toolId)
            : toolId.replace(/["\\]/g, '\\$&')
        const el = root.querySelector(`[data-tool-id="${escaped}"]`)
        if (el !== null && typeof el.scrollIntoView === 'function') {
          pinnedRef.current = false
          el.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(scrollToNode))
      } else {
        scrollToNode()
      }
    },
    [displayItems, startIndex, blockStarts, visibleBlocks, totalBlocks],
  )

  const focusToolRef = useRef(focusTool)
  focusToolRef.current = focusTool
  const handledExternalFocusSeqRef = useRef<number | null>(null)

  useEffect(() => {
    if (externalFocusTool === undefined) return
    if (handledExternalFocusSeqRef.current === externalFocusTool.seq) return
    handledExternalFocusSeqRef.current = externalFocusTool.seq
    focusToolRef.current(externalFocusTool.toolId)
  }, [externalFocusTool])

  return {
    listRef,
    olderSentinelRef,
    visibleItems,
    startIndex,
    hiddenCount,
    canLoadOlder,
    showJumpBottom,
    focusTarget,
    loadOlder,
    handleScroll,
    jumpToBottom,
    pinToBottom,
    focusTool,
  }
}
