import { useEffect, useMemo, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react'

export interface UseHorizontalTabSwipeOptions<T extends string> {
  /** 有序分栏列表（如 `['chat', 'display']`）。 */
  readonly tabs: readonly T[]
  /** 当前激活分栏。 */
  activeTab: T
  /** 触发切换后的回调。 */
  onChangeTab: (next: T) => void
  /** 外部禁用开关（如浮层打开时）。 */
  disabled?: boolean
  /** 切换成功时的附加回调（例如触发触觉反馈）。 */
  onSwitch?: (next: T, prev: T) => void
  /** 左右全面屏边缘返回保护宽度（px），默认 28。 */
  edgeGuardPx?: number
  /** 锁轴前死区位移（px），默认 10。 */
  slopPx?: number
  /** 锁定水平方向所需的 `|dx| / |dy|` 最小斜率，默认 1.35。 */
  axisRatio?: number
  /** 慢滑触发切换的距离门限（px），默认 64。 */
  distanceThresholdPx?: number
  /** 快速轻拂最小位移（px），默认 32。 */
  flickMinDistancePx?: number
  /** 快速轻拂最小速度（px/ms），默认 0.35。 */
  flickMinVelocity?: number
  /** 锁定水平后的跟手阻尼系数，默认 0.22。 */
  dampingFactor?: number
  /** 阻尼偏移绝对值上限（px），默认 36。 */
  maxOffsetPx?: number
}

export type HorizontalSwipeEnterDirection = 'from-left' | 'from-right' | null

export interface UseHorizontalTabSwipeResult {
  /** 当前跟手水平阻尼偏移（px）。 */
  offsetX: number
  /** 是否正处于水平拖拽中（用于临时关闭归位 transition）。 */
  dragging: boolean
  /** 最近一次手势切换后的入场微动效方向（约 220ms 后自动清空）。 */
  enterDirection: HorizontalSwipeEnterDirection
  /** 绑定到目标容器的 React Touch 事件处理器。 */
  bind: {
    onTouchStart: (event: ReactTouchEvent<HTMLElement>) => void
    onTouchMove: (event: ReactTouchEvent<HTMLElement>) => void
    onTouchEnd: (event: ReactTouchEvent<HTMLElement>) => void
    onTouchCancel: () => void
  }
}

type LockAxis = 'undecided' | 'horizontal' | 'vertical'

interface GestureState {
  active: boolean
  axis: LockAxis
  startX: number
  startY: number
  lastX: number
  startTime: number
}

const DEFAULT_EDGE_GUARD_PX = 28
const DEFAULT_SLOP_PX = 10
const DEFAULT_AXIS_RATIO = 1.35
const DEFAULT_DISTANCE_THRESHOLD_PX = 64
const DEFAULT_FLICK_MIN_DISTANCE_PX = 32
const DEFAULT_FLICK_MIN_VELOCITY = 0.35
const DEFAULT_DAMPING_FACTOR = 0.22
const DEFAULT_MAX_OFFSET_PX = 36
const ENTER_ANIMATION_MS = 220

const INITIAL_GESTURE: GestureState = {
  active: false,
  axis: 'undecided',
  startX: 0,
  startY: 0,
  lastX: 0,
  startTime: 0,
}

function hasActiveModalDialog(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null
}

function hasNonEmptySelection(): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false
  const text = window.getSelection()?.toString()
  return typeof text === 'string' && text.trim().length > 0
}

function isHorizontallyScrollable(el: HTMLElement): boolean {
  if (el.scrollWidth <= el.clientWidth + 1) return false
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false
  const overflowX = window.getComputedStyle(el).overflowX
  return overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay'
}

/**
 * 沿事件目标祖先链向上检查至容器根（不含容器本身）：
 * - 命中 `data-swipe-ignore="true"` 直接让步；
 * - 命中自身可横向滚动元素（`overflow-x: auto|scroll|overlay` 且 `scrollWidth > clientWidth + 1`）直接让步。
 */
export function shouldYieldHorizontalSwipe(
  target: EventTarget | null,
  boundary: HTMLElement | null,
): boolean {
  let node: HTMLElement | null =
    target instanceof HTMLElement
      ? target
      : target instanceof Node
        ? target.parentElement
        : null

  while (node !== null && node !== boundary) {
    if (node.getAttribute('data-swipe-ignore') === 'true') return true
    if (isHorizontallyScrollable(node)) return true
    node = node.parentElement
  }
  return false
}

function blurFocusedEditableElement(): void {
  if (typeof document === 'undefined') return
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return
  const tag = active.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) {
    active.blur()
  }
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

/**
 * 移动端多栏左右手势滑动切换纯 Hook（轻量跟手阻尼 + 全量防误触）：
 * - 零破坏 `display: none` 懒挂载保活结构；
 * - 支持 Android 全面屏 28px 左右边缘保护、内部可横滚祖先让步、纵向锁轴、多指/选区/浮层禁用；
 * - 切换成功时自动 `blur()` 聚焦输入元素以收起软键盘。
 */
export function useHorizontalTabSwipe<T extends string>(
  options: UseHorizontalTabSwipeOptions<T>,
): UseHorizontalTabSwipeResult {
  const [offsetX, setOffsetX] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [enterDirection, setEnterDirection] = useState<HorizontalSwipeEnterDirection>(null)

  const optionsRef = useRef(options)
  optionsRef.current = options
  const gestureRef = useRef<GestureState>({ ...INITIAL_GESTURE })
  const enterTimerRef = useRef<number | null>(null)

  const resetGesture = (): void => {
    gestureRef.current = { ...INITIAL_GESTURE }
    setOffsetX(0)
    setDragging(false)
  }

  useEffect(() => {
    if (options.disabled) {
      resetGesture()
    }
  }, [options.disabled])

  useEffect(() => {
    return () => {
      if (enterTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(enterTimerRef.current)
      }
    }
  }, [])

  const bind = useMemo(() => {
    const cancel = (): void => {
      if (!gestureRef.current.active && gestureRef.current.axis === 'undecided') return
      resetGesture()
    }

    const onTouchStart = (event: ReactTouchEvent<HTMLElement>): void => {
      const opts = optionsRef.current
      if (opts.disabled === true) return
      if (opts.tabs.length <= 1) return
      if (event.touches.length !== 1) {
        cancel()
        return
      }
      if (hasActiveModalDialog() || hasNonEmptySelection()) return

      const touch = event.touches[0]
      if (touch === undefined) return

      const edgeGuardPx = opts.edgeGuardPx ?? DEFAULT_EDGE_GUARD_PX
      const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 0
      if (
        edgeGuardPx > 0 &&
        viewportWidth > 0 &&
        (touch.clientX < edgeGuardPx || touch.clientX > viewportWidth - edgeGuardPx)
      ) {
        return
      }

      if (shouldYieldHorizontalSwipe(event.target, event.currentTarget)) return

      gestureRef.current = {
        active: true,
        axis: 'undecided',
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        startTime: Date.now(),
      }
    }

    const onTouchMove = (event: ReactTouchEvent<HTMLElement>): void => {
      const state = gestureRef.current
      if (!state.active) return

      const opts = optionsRef.current
      if (opts.disabled === true || event.touches.length !== 1) {
        cancel()
        return
      }

      const touch = event.touches[0]
      if (touch === undefined) return

      const dx = touch.clientX - state.startX
      const dy = touch.clientY - state.startY
      state.lastX = touch.clientX

      if (state.axis === 'vertical') return

      if (state.axis === 'undecided') {
        const slopPx = opts.slopPx ?? DEFAULT_SLOP_PX
        const absX = Math.abs(dx)
        const absY = Math.abs(dy)
        if (absX < slopPx && absY < slopPx) return

        const axisRatio = opts.axisRatio ?? DEFAULT_AXIS_RATIO
        if (absX > absY * axisRatio) {
          state.axis = 'horizontal'
          setDragging(true)
        } else {
          state.axis = 'vertical'
          state.active = false
          return
        }
      }

      const activeIndex = opts.tabs.indexOf(opts.activeTab)
      const canSwipeLeft = activeIndex >= 0 && activeIndex < opts.tabs.length - 1
      const canSwipeRight = activeIndex > 0

      if ((dx < 0 && !canSwipeLeft) || (dx > 0 && !canSwipeRight)) {
        setOffsetX(0)
        return
      }

      const damping = opts.dampingFactor ?? DEFAULT_DAMPING_FACTOR
      const maxOffset = opts.maxOffsetPx ?? DEFAULT_MAX_OFFSET_PX
      const damped = clamp(Math.round(dx * damping * 10) / 10, -maxOffset, maxOffset)
      setOffsetX(damped)
    }

    const onTouchEnd = (event: ReactTouchEvent<HTMLElement>): void => {
      const state = gestureRef.current
      if (!state.active || state.axis !== 'horizontal') {
        resetGesture()
        return
      }

      const opts = optionsRef.current
      const endTouch = event.changedTouches[0]
      const endX = endTouch !== undefined ? endTouch.clientX : state.lastX
      const dx = endX - state.startX
      const elapsedMs = Math.max(1, Date.now() - state.startTime)
      const absDx = Math.abs(dx)
      const velocity = absDx / elapsedMs

      const distanceThreshold = opts.distanceThresholdPx ?? DEFAULT_DISTANCE_THRESHOLD_PX
      const flickMinDistance = opts.flickMinDistancePx ?? DEFAULT_FLICK_MIN_DISTANCE_PX
      const flickMinVelocity = opts.flickMinVelocity ?? DEFAULT_FLICK_MIN_VELOCITY

      const triggered =
        absDx >= distanceThreshold || (absDx >= flickMinDistance && velocity >= flickMinVelocity)

      resetGesture()

      if (!triggered || opts.disabled === true || hasActiveModalDialog()) return

      const activeIndex = opts.tabs.indexOf(opts.activeTab)
      if (activeIndex < 0) return

      const targetIndex = dx < 0 ? activeIndex + 1 : activeIndex - 1
      if (targetIndex < 0 || targetIndex >= opts.tabs.length) return

      const nextTab = opts.tabs[targetIndex]
      if (nextTab === undefined || nextTab === opts.activeTab) return

      blurFocusedEditableElement()
      const direction: HorizontalSwipeEnterDirection = dx < 0 ? 'from-right' : 'from-left'
      setEnterDirection(direction)
      if (typeof window !== 'undefined') {
        if (enterTimerRef.current !== null) window.clearTimeout(enterTimerRef.current)
        enterTimerRef.current = window.setTimeout(() => {
          enterTimerRef.current = null
          setEnterDirection(null)
        }, ENTER_ANIMATION_MS)
      }

      opts.onChangeTab(nextTab)
      opts.onSwitch?.(nextTab, opts.activeTab)
    }

    return {
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel: cancel,
    }
  }, [])

  return { offsetX, dragging, enterDirection, bind }
}
