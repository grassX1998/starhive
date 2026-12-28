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
