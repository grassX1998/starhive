import { useEffect, type RefObject } from 'react'

export interface AutoResizeTextareaOptions {
  minHeight?: number
  maxHeight?: number
}

/**
 * 自适应高度的多行输入框 hook：
 * - 测量前隐藏横向与纵向滚动条，防止滚动条宽度或亚像素舍入触发异常滚动条；
 * - 内容未超限时保持 overflow-y: hidden，超限后切回 overflow-y: auto；
 * - 监听输入框宽度变化（分栏拖拽 / 视口缩放），及时同步长 placeholder 或文本折行高度。
 */
export function useAutoResizeTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  options: AutoResizeTextareaOptions = {},
): void {
  const minHeight = options.minHeight ?? 22
  const maxHeight = options.maxHeight ?? 132

  useEffect(() => {
    const node = ref.current
    if (node === null) return

    const syncHeight = (): void => {
      node.style.overflowX = 'hidden'
      node.style.overflowY = 'hidden'
      node.style.height = 'auto'
      const rawScrollHeight = node.scrollHeight
      const clamped = Math.min(Math.max(rawScrollHeight, minHeight), maxHeight)
      node.style.height = `${clamped}px`
      const needsScroll =
        rawScrollHeight > maxHeight ||
        (node.clientHeight > 0 && node.scrollHeight > node.clientHeight + 1)
      node.style.overflowY = needsScroll ? 'auto' : 'hidden'
    }

    syncHeight()

    if (typeof ResizeObserver === 'undefined') return
    let lastWidth = node.clientWidth
    let lastHeight = node.clientHeight
    const observer = new ResizeObserver(() => {
      const nextWidth = node.clientWidth
      const nextHeight = node.clientHeight
      if (nextWidth !== lastWidth) {
        lastWidth = nextWidth
        lastHeight = nextHeight
        syncHeight()
        return
      }
      if (nextHeight !== lastHeight) {
        lastHeight = nextHeight
        if (nextHeight > 0) {
          node.style.overflowY = node.scrollHeight > nextHeight + 1 ? 'auto' : 'hidden'
        }
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [ref, value, minHeight, maxHeight])
}
