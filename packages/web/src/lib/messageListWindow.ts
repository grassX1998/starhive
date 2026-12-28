import { useCallback, useEffect, useRef, useState } from 'react'

/** 超过该阈值后启用首尾安全窗口化切片，避免长对话一次性挂载过多 DOM 节点。 */
export const MESSAGE_LIST_WINDOW_THRESHOLD = 80
export const MESSAGE_LIST_WINDOW_STEP = 80
const JUMP_CONTEXT_PADDING = 4

export interface MessageListWindow {
  readonly startIndex: number
  readonly hiddenCount: number
}

/**
 * 计算超长消息列表的可见窗口起点：
 * - 总数 `<= 80` 时全量展示（零额外开销）；
 * - 总数 `> 80` 时默认展示尾部最近 `visibleCount` 条；
 * - 若存在需要定位的 `requiredIndex`（如 `jumpToSeq`），自动向左扩窗覆盖该索引并保留少量上下文。
 */
export function computeMessageListWindow(
  totalCount: number,
  visibleCount: number,
  requiredIndex?: number,
): MessageListWindow {
  if (totalCount <= MESSAGE_LIST_WINDOW_THRESHOLD) {
    return { startIndex: 0, hiddenCount: 0 }
  }
  const effectiveVisible = Math.max(MESSAGE_LIST_WINDOW_THRESHOLD, visibleCount)
  let startIndex = Math.max(0, totalCount - effectiveVisible)
  if (requiredIndex !== undefined && requiredIndex >= 0 && requiredIndex < startIndex) {
    startIndex = Math.max(0, requiredIndex - JUMP_CONTEXT_PADDING)
  }
  return { startIndex, hiddenCount: startIndex }
}

/** 计算为了覆盖 `requiredIndex`（含上下文留白）所需的最小持久化窗口长度。 */
export function computeRequiredVisibleCount(
  totalCount: number,
  visibleCount: number,
  requiredIndex?: number,
): number {
  const effectiveVisible = Math.max(MESSAGE_LIST_WINDOW_THRESHOLD, visibleCount)
  if (requiredIndex === undefined || requiredIndex < 0 || totalCount <= MESSAGE_LIST_WINDOW_THRESHOLD) {
    return effectiveVisible
  }
  const targetStart = Math.max(0, requiredIndex - JUMP_CONTEXT_PADDING)
  const needed = totalCount - targetStart
  return Math.max(effectiveVisible, needed)
}

/**
 * 计算头部 prepend 的新增块数量：
 * 若上一帧首元素 `prevFirstKey` 在新列表中的位置右移到 `idx > 0`，返回 `idx`，否则返回 `0`。
 */
export function detectPrependedCount(
  prevFirstKey: string | undefined,
  currentKeys: readonly string[],
): number {
  if (prevFirstKey === undefined || currentKeys.length === 0) return 0
  if (currentKeys[0] === prevFirstKey) return 0
  const idx = currentKeys.indexOf(prevFirstKey)
  return idx > 0 ? idx : 0
}

export interface UseMessageListWindowOptions {
  sessionKey: string
  blockKeys: readonly string[]
  requiredIndex?: number | undefined
}

export interface UseMessageListWindowResult {
  readonly visibleCount: number
  readonly windowSlice: MessageListWindow
  readonly expandMore: () => void
}

/**
 * 统一管理超长消息列表的窗口状态：
 * - 切会话（`sessionKey` 变更）时重置 `visibleCount`；
 * - 同会话头部 prepend 远端更早历史时同步增加 `visibleCount`，使新拉回消息立即可见；
 * - `requiredIndex` 触发跨窗口定位时将扩大后的窗口持久化写入 `visibleCount`，高亮结束后不坍缩。
 */
export function useMessageListWindow({
  sessionKey,
  blockKeys,
  requiredIndex,
}: UseMessageListWindowOptions): UseMessageListWindowResult {
  const [visibleCount, setVisibleCount] = useState(MESSAGE_LIST_WINDOW_THRESHOLD)
  const prevRef = useRef<{ sessionKey: string; firstKey: string | undefined }>({
    sessionKey,
    firstKey: blockKeys[0],
  })

  const sessionChanged = prevRef.current.sessionKey !== sessionKey
  const prependedCount = sessionChanged
    ? 0
    : detectPrependedCount(prevRef.current.firstKey, blockKeys)

  const baseVisible = sessionChanged
    ? MESSAGE_LIST_WINDOW_THRESHOLD
    : visibleCount + prependedCount
  const effectiveVisible = computeRequiredVisibleCount(
    blockKeys.length,
    baseVisible,
    requiredIndex,
  )

  useEffect(() => {
    const prev = prevRef.current
    const switched = prev.sessionKey !== sessionKey
    const prepended = switched ? 0 : detectPrependedCount(prev.firstKey, blockKeys)
    prevRef.current = { sessionKey, firstKey: blockKeys[0] }

    setVisibleCount(cur => {
      const base = switched ? MESSAGE_LIST_WINDOW_THRESHOLD : cur + prepended
      return computeRequiredVisibleCount(blockKeys.length, base, requiredIndex)
    })
  }, [sessionKey, blockKeys, requiredIndex])

  const windowSlice = computeMessageListWindow(blockKeys.length, effectiveVisible, requiredIndex)
  const expandMore = useCallback(() => {
    setVisibleCount(count => count + MESSAGE_LIST_WINDOW_STEP)
  }, [])

  return { visibleCount: effectiveVisible, windowSlice, expandMore }
}
