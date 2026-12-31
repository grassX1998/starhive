import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type TouchEvent,
} from 'react'

export const LONG_PRESS_DELAY_MS = 450
export const LONG_PRESS_FEEDBACK_DELAY_MS = 120
export const LONG_PRESS_MOVE_THRESHOLD_PX = 10
const CLICK_SUPPRESS_WINDOW_MS = 400

const INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'INPUT', 'TEXTAREA', 'SELECT', 'LABEL'])

/**
 * 判定事件目标是否落在容器内部的交互子元素上（不含容器 `boundary` 自身）：
 * 命中原生交互控件或 `data-no-long-press="true"` 时豁免长按，避免干扰内联操作按钮/链接。
 */
export function isInteractiveDescendant(
  target: EventTarget | null,
  boundary: EventTarget | null,
): boolean {
  let node: HTMLElement | null =
    target instanceof HTMLElement
      ? target
      : target instanceof Node
        ? target.parentElement
        : null

  while (node !== null && node !== boundary) {
    if (INTERACTIVE_TAGS.has(node.tagName)) return true
    if (node.getAttribute('data-no-long-press') === 'true') return true
    node = node.parentElement
  }
  return false
}

export interface UseLongPressOptions {
  /** 满阈值后触发的回调；省略或 `disabled: true` 时彻底停用。 */
  onLongPress?: () => void
  /** 是否禁用长按。 */
  disabled?: boolean
  /** 触发阈值（ms），默认 450。 */
  delayMs?: number
  /** 按压态微反馈启动延迟（ms），默认 120。 */
  feedbackDelayMs?: number
  /** 允许的最大拖动位移（px），超过即取消以让位于滚动/左右滑切，默认 10。 */
  moveThresholdPx?: number
}

export interface UseLongPressResult {
  /** 按住超过 120ms 且尚未触发/取消时为 true，用于附加 `.is-pressing`。 */
  pressing: boolean
  /** 若刚触发过长按则拦截随后一次 `click`，避免松手误触短按跳转。 */
  consumeSuppressedClick: (event: MouseEvent<HTMLElement>) => boolean
  /** 绑定到目标卡片元素的手势事件处理器。 */
  bind: {
    onPointerDown: (event: PointerEvent<HTMLElement>) => void
    onPointerMove: (event: PointerEvent<HTMLElement>) => void
    onPointerUp: (event: PointerEvent<HTMLElement>) => void
    onPointerCancel: () => void
    onTouchStart: (event: TouchEvent<HTMLElement>) => void
    onTouchMove: (event: TouchEvent<HTMLElement>) => void
    onTouchEnd: () => void
    onTouchCancel: () => void
    onContextMenu: (event: MouseEvent<HTMLElement>) => void
  }
}

interface ActivePress {
  source: 'pointer' | 'touch'
  startX: number
  startY: number
  pointerId?: number
}

/**
 * 移动端防冲突长按手势 Hook：
 * - 450ms 触发长按，120ms 后展示按压反馈态；
 * - 任意方向位移 > 10px 立即取消，不阻断纵向滚动与 `useHorizontalTabSwipe` 左右滑切；
 * - 自动豁免卡片内部 `button`/`a`/`input`/`[data-no-long-press="true"]`；
 * - 触发后抑制松手时的下一次 `click`，并在 WebView 中拦截 `contextmenu`。
 */
export function useLongPress(options: UseLongPressOptions): UseLongPressResult {
  const [pressing, setPressing] = useState(false)
  const optionsRef = useRef(options)
  optionsRef.current = options

  const activeRef = useRef<ActivePress | null>(null)
  const feedbackTimerRef = useRef<number | null>(null)
  const triggerTimerRef = useRef<number | null>(null)
  const suppressClickRef = useRef(false)
  const suppressResetTimerRef = useRef<number | null>(null)

  const scheduleSuppressReset = (ms: number): void => {
    if (typeof window === 'undefined') return
    if (suppressResetTimerRef.current !== null) {
      window.clearTimeout(suppressResetTimerRef.current)
    }
    suppressResetTimerRef.current = window.setTimeout(() => {
      suppressResetTimerRef.current = null
      suppressClickRef.current = false
    }, ms)
  }

  const clearPressTimers = (): void => {
    if (typeof window === 'undefined') return
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current)
      feedbackTimerRef.current = null
    }
    if (triggerTimerRef.current !== null) {
      window.clearTimeout(triggerTimerRef.current)
      triggerTimerRef.current = null
    }
  }

  const cancelPress = (): void => {
    clearPressTimers()
    activeRef.current = null
    setPressing(false)
  }

  useEffect(() => {
    if (options.disabled === true || options.onLongPress === undefined) {
      cancelPress()
    }
  }, [options.disabled, options.onLongPress])

  useEffect(() => {
    return () => {
      clearPressTimers()
      if (typeof window !== 'undefined' && suppressResetTimerRef.current !== null) {
        window.clearTimeout(suppressResetTimerRef.current)
        suppressResetTimerRef.current = null
      }
    }
  }, [])

  const { bind, consumeSuppressedClick } = useMemo(() => {
    const start = (
      source: 'pointer' | 'touch',
      x: number,
      y: number,
      target: EventTarget | null,
      currentTarget: EventTarget | null,
      pointerId?: number,
    ): void => {
      const opts = optionsRef.current
      if (opts.disabled === true || opts.onLongPress === undefined) return
      if (activeRef.current !== null) {
        if (activeRef.current.source !== source) return
        // 多指/重复按下直接取消长按
        cancelPress()
        return
      }
      if (isInteractiveDescendant(target, currentTarget)) return

      clearPressTimers()
      activeRef.current = {
        source,
        startX: x,
        startY: y,
        ...(pointerId !== undefined ? { pointerId } : {}),
      }

      const delayMs = opts.delayMs ?? LONG_PRESS_DELAY_MS
      const feedbackDelayMs = Math.min(
        opts.feedbackDelayMs ?? LONG_PRESS_FEEDBACK_DELAY_MS,
        delayMs,
      )

      if (typeof window === 'undefined') return
      feedbackTimerRef.current = window.setTimeout(() => {
        feedbackTimerRef.current = null
        if (activeRef.current !== null) setPressing(true)
      }, feedbackDelayMs)

      triggerTimerRef.current = window.setTimeout(() => {
        triggerTimerRef.current = null
        if (activeRef.current === null) return
        activeRef.current = null
        setPressing(false)
        suppressClickRef.current = true
        scheduleSuppressReset(2000)
        optionsRef.current.onLongPress?.()
      }, delayMs)
    }

    const move = (
      source: 'pointer' | 'touch',
      x: number,
      y: number,
      pointerId?: number,
    ): void => {
      const active = activeRef.current
      if (active === null || active.source !== source) return
      if (pointerId !== undefined && active.pointerId !== undefined && active.pointerId !== pointerId) {
        return
      }
      const threshold = optionsRef.current.moveThresholdPx ?? LONG_PRESS_MOVE_THRESHOLD_PX
      const dx = x - active.startX
      const dy = y - active.startY
      if (dx * dx + dy * dy > threshold * threshold) {
        cancelPress()
        // 拖动超过阈值后同样抑制本次松手可能合成的 click，避免鼠标/WebView 拖拽误进详情页
        suppressClickRef.current = true
        scheduleSuppressReset(2000)
      }
    }

    const end = (source: 'pointer' | 'touch', pointerId?: number): void => {
      if (suppressClickRef.current) {
        scheduleSuppressReset(CLICK_SUPPRESS_WINDOW_MS)
      }
      const active = activeRef.current
      if (active === null || active.source !== source) return
      if (pointerId !== undefined && active.pointerId !== undefined && active.pointerId !== pointerId) {
        return
      }
      cancelPress()
    }

    const consume = (event: MouseEvent<HTMLElement>): boolean => {
      if (!suppressClickRef.current) return false
      suppressClickRef.current = false
      if (typeof window !== 'undefined' && suppressResetTimerRef.current !== null) {
        window.clearTimeout(suppressResetTimerRef.current)
        suppressResetTimerRef.current = null
      }
      event.preventDefault()
      event.stopPropagation()
      return true
    }

    return {
      consumeSuppressedClick: consume,
      bind: {
        onPointerDown: (event: PointerEvent<HTMLElement>) => {
          if (event.pointerType === 'mouse' && event.button !== 0) return
          if (!event.isPrimary) {
            cancelPress()
            return
          }
          start('pointer', event.clientX, event.clientY, event.target, event.currentTarget, event.pointerId)
        },
        onPointerMove: (event: PointerEvent<HTMLElement>) => {
          move('pointer', event.clientX, event.clientY, event.pointerId)
        },
        onPointerUp: (event: PointerEvent<HTMLElement>) => {
          end('pointer', event.pointerId)
        },
        onPointerCancel: () => {
          cancelPress()
        },
        onTouchStart: (event: TouchEvent<HTMLElement>) => {
          if (event.touches.length !== 1) {
            cancelPress()
            return
          }
          const touch = event.touches[0]
          if (touch === undefined) return
          start('touch', touch.clientX, touch.clientY, event.target, event.currentTarget)
        },
        onTouchMove: (event: TouchEvent<HTMLElement>) => {
          if (event.touches.length !== 1) {
            cancelPress()
            return
          }
          const touch = event.touches[0]
          if (touch === undefined) return
          move('touch', touch.clientX, touch.clientY)
        },
        onTouchEnd: () => {
          end('touch')
        },
        onTouchCancel: () => {
          cancelPress()
        },
        onContextMenu: (event: MouseEvent<HTMLElement>) => {
          const opts = optionsRef.current
          if (opts.disabled === true || opts.onLongPress === undefined) return
          if (isInteractiveDescendant(event.target, event.currentTarget)) return
          event.preventDefault()
        },
      },
    }
  }, [])

  return { pressing, consumeSuppressedClick, bind }
}

export interface LongPressSurfaceProps {
  as?: 'div' | 'button' | 'li'
  className?: string
  role?: string
  tabIndex?: number
  type?: 'button' | 'submit' | 'reset'
  dataTestId?: string
  onLongPress?: () => void
  onClick?: (event: MouseEvent<HTMLElement>) => void
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void
  children: ReactNode
}

/**
 * 列表内可直接使用的轻量长按容器：
 * - 未传 `onLongPress` 时保持原始语义与零额外样式；
 * - 传入 `onLongPress` 时自动附加 `.m-long-pressable` / `.is-pressing` 并隔离长按后的误触 `click`。
 */
export function LongPressSurface(props: LongPressSurfaceProps): ReactNode {
  const { as = 'div', className = '', onLongPress, onClick, onKeyDown, dataTestId, children } = props
  const enabled = onLongPress !== undefined
  const lp = useLongPress({
    ...(onLongPress !== undefined ? { onLongPress } : {}),
    disabled: !enabled,
  })
  const fullClass = `${className}${enabled ? ' m-long-pressable' : ''}${lp.pressing ? ' is-pressing' : ''}`.trim()

  const handleClick =
    onClick !== undefined || enabled
      ? (event: MouseEvent<HTMLElement>) => {
          if (lp.consumeSuppressedClick(event)) return
          onClick?.(event)
        }
      : undefined

  const shared = {
    className: fullClass || undefined,
    ...(props.role !== undefined ? { role: props.role } : {}),
    ...(props.tabIndex !== undefined ? { tabIndex: props.tabIndex } : {}),
    ...(dataTestId !== undefined ? { 'data-testid': dataTestId } : {}),
    ...(lp.pressing ? { 'data-long-pressing': 'true' } : {}),
    ...(handleClick !== undefined ? { onClick: handleClick } : {}),
    ...(onKeyDown !== undefined ? { onKeyDown } : {}),
    ...(enabled ? lp.bind : {}),
  }

  if (as === 'button') {
    return (
      <button type={props.type ?? 'button'} {...shared}>
        {children}
      </button>
    )
  }
  if (as === 'li') {
    return <li {...shared}>{children}</li>
  }
  return <div {...shared}>{children}</div>
}
