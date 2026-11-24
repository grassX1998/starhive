import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import styles from './ScrollPane.module.css'

export interface ScrollStickyBottomOptions {
  /** 会话或文档唯一键；变化时按 initialPinned 重置贴底状态。 */
  key: string
  /** 切换 key 时默认是否贴底跟随。 */
  initialPinned: boolean
  /** 内容变化指纹（用于决定新消息到达后是否自动滚到底部）。 */
  signature: string
  /** 距底部多少像素以内判定为“处于底部”。默认 48。 */
  thresholdPx?: number
  /** 超出首屏高度多少像素以上才展示「回到底部」按钮。默认 120。 */
  minOverflowPx?: number
  /** 「回到底部」按钮文案与无障碍标签。 */
  jumpLabel: string
  /** 按钮前置图标。 */
  jumpIcon?: ReactNode
}

export interface ScrollPaneProps {
  /** 是否允许键盘聚焦，以支持 PageUp/PageDown/方向键翻页。 */
  focusable?: boolean
  ariaLabel?: string
  className?: string
  scrollerClassName?: string
  contentClassName?: string
  stickyBottom?: ScrollStickyBottomOptions
  children: ReactNode
}

/**
 * 标准弹性滚动容器契约：
 * - 强制 `flex: 1; min-width: 0; min-height: 0; overflow: hidden` 宿主 + `overflow: auto; overscroll-behavior: contain` 滚动层；
 * - 可选支持键盘聚焦翻页与流式阅读贴底跟随/回到底部浮钮。
 */
export function ScrollPane(props: ScrollPaneProps): ReactNode {
  const {
    focusable = false,
    ariaLabel,
    className,
    scrollerClassName,
    contentClassName,
    stickyBottom,
    children,
  } = props

  const stickyEnabled = stickyBottom !== undefined
  const thresholdPx = stickyBottom?.thresholdPx ?? 48
  const minOverflowPx = stickyBottom?.minOverflowPx ?? 120
  const stickyKey = stickyBottom?.key
  const initialPinned = stickyBottom?.initialPinned ?? false
  const signature = stickyBottom?.signature ?? ''

  const scrollerRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(initialPinned)
  const prevKeyRef = useRef<string | undefined>(stickyKey)
  const [showJumpBottom, setShowJumpBottom] = useState(false)

  useEffect(() => {
    if (!stickyEnabled || stickyKey === undefined) return
    if (prevKeyRef.current !== stickyKey) {
      prevKeyRef.current = stickyKey
      pinnedRef.current = initialPinned
      setShowJumpBottom(false)
    }
  }, [initialPinned, stickyEnabled, stickyKey])

  useLayoutEffect(() => {
    if (!stickyEnabled) return
    const node = scrollerRef.current
    if (node === null) return
    if (pinnedRef.current) {
      node.scrollTop = node.scrollHeight
      setShowJumpBottom(false)
    } else {
      const distance = node.scrollHeight - node.scrollTop - node.clientHeight
      setShowJumpBottom(
        distance > thresholdPx && node.scrollHeight > node.clientHeight + minOverflowPx,
      )
    }
  }, [minOverflowPx, signature, stickyEnabled, thresholdPx])

  const handleScroll = useCallback((): void => {
    if (!stickyEnabled) return
    const node = scrollerRef.current
    if (node === null) return
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    const nearBottom = distance <= thresholdPx
    pinnedRef.current = nearBottom
    setShowJumpBottom(
      !nearBottom && node.scrollHeight > node.clientHeight + minOverflowPx,
    )
  }, [minOverflowPx, stickyEnabled, thresholdPx])

  const jumpToBottom = useCallback((): void => {
    const node = scrollerRef.current
    pinnedRef.current = true
    setShowJumpBottom(false)
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [])

  return (
    <div className={`${styles.scrollPane}${className === undefined ? '' : ` ${className}`}`}>
      <div
        ref={scrollerRef}
        className={`${styles.scrollScroller}${scrollerClassName === undefined ? '' : ` ${scrollerClassName}`}`}
        tabIndex={focusable ? 0 : undefined}
        aria-label={ariaLabel}
        onScroll={stickyBottom === undefined ? undefined : handleScroll}
      >
        {contentClassName === undefined ? (
          children
        ) : (
          <div className={contentClassName}>{children}</div>
        )}
      </div>
      {stickyBottom !== undefined && showJumpBottom ? (
        <button
          type="button"
          className={`btn sm cscroll-bottom ${styles.jumpBottom}`}
          aria-label={stickyBottom.jumpLabel}
          onClick={jumpToBottom}
        >
          {stickyBottom.jumpIcon}
          {stickyBottom.jumpLabel}
        </button>
      ) : null}
    </div>
  )
}
