import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from 'react'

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
  /** 开启 200% 轨道 1:1 跟手滑切模式（有效方向 1:1 跟手，越界 0.22 橡皮筋阻尼）。 */
  trackMode?: boolean
  /** 轨道视口容器 ref，用于测量每页宽度（`trackMode` 下生效，回落 338px）。 */
  viewportRef?: RefObject<HTMLElement | null>
  /** 锁定水平拖拽并开始移动时触发（用于懒挂载展示区）。 */
  onDragStart?: (direction: 'left' | 'right') => void
  /** 左右全面屏边缘返回保护宽度（px），默认 28（含左侧 Rail 场景下可设为 0 或自定义）。 */
  edgeGuardPx?: number
  /** 右侧全面屏边缘返回保护宽度（px），默认同 `edgeGuardPx`。 */
  rightEdgeGuardPx?: number
  /** 锁轴前死区位移（px），默认 10（`trackMode` 默认 8）。 */
  slopPx?: number
  /** 锁定水平方向所需的 `|dx| / |dy|` 最小斜率，默认 1.35（`trackMode` 默认 1.25）。 */
  axisRatio?: number
  /** 慢滑触发切换的距离门限（px），默认 64（`trackMode` 下按视口宽 `28%` 计算）。 */
  distanceThresholdPx?: number
  /** `trackMode` 下触发切换的视口宽度占比，默认 0.28。 */
  distanceRatio?: number
  /** 快速轻拂最小位移（px），默认 32（`trackMode` 默认 36）。 */
  flickMinDistancePx?: number
  /** 快速轻拂最小速度（px/ms），默认 0.35（`trackMode` 默认 0.45）。 */
  flickMinVelocity?: number
  /** 越界/阻尼偏移系数，默认 0.22。 */
  dampingFactor?: number
  /** 非 `trackMode` 下的阻尼偏移绝对值上限（px），默认 36。 */
  maxOffsetPx?: number
}

export type HorizontalSwipeEnterDirection = 'from-left' | 'from-right' | null

export interface HorizontalSwipeTouchBind {
  onTouchStart: (event: ReactTouchEvent<HTMLElement>) => void
  onTouchMove: (event: ReactTouchEvent<HTMLElement>) => void
  onTouchEnd: (event: ReactTouchEvent<HTMLElement>) => void
  onTouchCancel: () => void
}

export interface HorizontalSwipeEdgeBind extends HorizontalSwipeTouchBind {
  onMouseDown: (event: ReactMouseEvent<HTMLElement>) => void
}

export interface UseHorizontalTabSwipeResult {
  /** 当前跟手水平偏移（px；`trackMode` 下为相对当前页的实时像素位移）。 */
  offsetX: number
  /** 是否正处于水平拖拽中（用于临时关闭归位 transition）。 */
  dragging: boolean
  /** 最近一次手势切换后的入场微动效方向（约 220ms 后自动清空）。 */
  enterDirection: HorizontalSwipeEnterDirection
  /** `trackMode` 下 200% 轨道的 `transform` 字符串（如 `translate3d(-50%, 0, 0)` 或拖拽中的像素值）。 */
  trackTransform: string
  /** 绑定到目标视口容器的 React Touch 事件处理器。 */
  bind: HorizontalSwipeTouchBind
  /** 绑定到沙箱 iframe 左侧 18px 边缘返回把手的事件处理器（强制水平锁轴、绕过边缘保护）。 */
  edgeBackBind: HorizontalSwipeEdgeBind
}

type LockAxis = 'undecided' | 'horizontal' | 'vertical'

interface GestureState {
  active: boolean
  axis: LockAxis
  forceHorizontal: boolean
  startX: number
  startY: number
  lastX: number
  startTime: number
  notifiedDragStart: boolean
}

const DEFAULT_EDGE_GUARD_PX = 28
const DEFAULT_SLOP_PX = 10
const DEFAULT_TRACK_SLOP_PX = 8
const DEFAULT_AXIS_RATIO = 1.35
const DEFAULT_TRACK_AXIS_RATIO = 1.25
const DEFAULT_DISTANCE_THRESHOLD_PX = 64
const DEFAULT_DISTANCE_RATIO = 0.28
const DEFAULT_FLICK_MIN_DISTANCE_PX = 32
const DEFAULT_TRACK_FLICK_MIN_DISTANCE_PX = 36
const DEFAULT_FLICK_MIN_VELOCITY = 0.35
const DEFAULT_TRACK_FLICK_MIN_VELOCITY = 0.45
const DEFAULT_DAMPING_FACTOR = 0.22
const DEFAULT_MAX_OFFSET_PX = 36
const DEFAULT_VIEWPORT_WIDTH_PX = 338
const ENTER_ANIMATION_MS = 220

const INITIAL_GESTURE: GestureState = {
  active: false,
  axis: 'undecided',
  forceHorizontal: false,
  startX: 0,
  startY: 0,
  lastX: 0,
  startTime: 0,
  notifiedDragStart: false,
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
 * 移动端多栏左右手势滑动切换纯 Hook：
 * - 支持传统轻量阻尼模式与 `trackMode` 下的 200% `translate3d` 1:1 跟手滑切轨道模式；
 * - 暴露 `edgeBackBind` 专供 `BotPageSandbox` 左侧 18px 边缘返回把手使用（不破坏 iframe 安全沙箱）；
 * - 支持全面屏边缘保护、内部可横滚祖先让步、纵向锁轴、多指/选区/浮层禁用，并在切换时自动收起软键盘。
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
  const edgeMouseCleanupRef = useRef<(() => void) | null>(null)

  const resetGesture = (): void => {
    edgeMouseCleanupRef.current?.()
    edgeMouseCleanupRef.current = null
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
      edgeMouseCleanupRef.current?.()
      edgeMouseCleanupRef.current = null
      if (enterTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(enterTimerRef.current)
      }
    }
  }, [])

  const { bind, edgeBackBind } = useMemo(() => {
    const cancel = (): void => {
      if (!gestureRef.current.active && gestureRef.current.axis === 'undecided') return
      resetGesture()
    }

    const measureViewportWidth = (): number => {
      const w = optionsRef.current.viewportRef?.current?.clientWidth
      if (typeof w === 'number' && w > 0) return w
      return DEFAULT_VIEWPORT_WIDTH_PX
    }

    const beginPointer = (x: number, y: number, forceHorizontal: boolean): void => {
      gestureRef.current = {
        active: true,
        axis: forceHorizontal ? 'horizontal' : 'undecided',
        forceHorizontal,
        startX: x,
        startY: y,
        lastX: x,
        startTime: Date.now(),
        notifiedDragStart: false,
      }
      if (forceHorizontal) {
        setDragging(true)
      }
    }

    const movePointer = (x: number, y: number): void => {
      const state = gestureRef.current
      if (!state.active) return

      const opts = optionsRef.current
      if (opts.disabled === true) {
        cancel()
        return
      }

      const dx = x - state.startX
      const dy = y - state.startY
      state.lastX = x

      if (state.axis === 'vertical') return

      const isTrack = opts.trackMode === true
      if (state.axis === 'undecided') {
        const slopPx = opts.slopPx ?? (isTrack ? DEFAULT_TRACK_SLOP_PX : DEFAULT_SLOP_PX)
        const absX = Math.abs(dx)
        const absY = Math.abs(dy)
        if (absX < slopPx && absY < slopPx) return

        const axisRatio = opts.axisRatio ?? (isTrack ? DEFAULT_TRACK_AXIS_RATIO : DEFAULT_AXIS_RATIO)
        if (absX > absY * axisRatio) {
          state.axis = 'horizontal'
          setDragging(true)
        } else {
          state.axis = 'vertical'
          state.active = false
          return
        }
      }

      if (!state.notifiedDragStart && dx !== 0) {
        state.notifiedDragStart = true
        opts.onDragStart?.(dx < 0 ? 'left' : 'right')
      }

      const activeIndex = opts.tabs.indexOf(opts.activeTab)
      const canSwipeLeft = activeIndex >= 0 && activeIndex < opts.tabs.length - 1
      const canSwipeRight = activeIndex > 0
      const damping = opts.dampingFactor ?? DEFAULT_DAMPING_FACTOR

      if (isTrack) {
        const viewportW = measureViewportWidth()
        if ((dx < 0 && !canSwipeLeft) || (dx > 0 && !canSwipeRight)) {
          const damped = Math.round(dx * damping * 10) / 10
          setOffsetX(damped)
          return
        }
        const clampedDx = clamp(dx, -viewportW, viewportW)
        setOffsetX(Math.round(clampedDx * 10) / 10)
        return
      }

      if ((dx < 0 && !canSwipeLeft) || (dx > 0 && !canSwipeRight)) {
        setOffsetX(0)
        return
      }

      const maxOffset = opts.maxOffsetPx ?? DEFAULT_MAX_OFFSET_PX
      const damped = clamp(Math.round(dx * damping * 10) / 10, -maxOffset, maxOffset)
      setOffsetX(damped)
    }

    const endPointer = (endX: number): void => {
      const state = gestureRef.current
      if (!state.active || state.axis !== 'horizontal') {
        resetGesture()
        return
      }

      const opts = optionsRef.current
      const isTrack = opts.trackMode === true
      const dx = endX - state.startX
      const elapsedMs = Math.max(1, Date.now() - state.startTime)
      const absDx = Math.abs(dx)
      const velocity = absDx / elapsedMs

      const viewportW = measureViewportWidth()
      const distanceThreshold = isTrack
        ? (opts.distanceThresholdPx ?? viewportW * (opts.distanceRatio ?? DEFAULT_DISTANCE_RATIO))
        : (opts.distanceThresholdPx ?? DEFAULT_DISTANCE_THRESHOLD_PX)
      const flickMinDistance =
        opts.flickMinDistancePx ??
        (isTrack ? DEFAULT_TRACK_FLICK_MIN_DISTANCE_PX : DEFAULT_FLICK_MIN_DISTANCE_PX)
      const flickMinVelocity =
        opts.flickMinVelocity ??
        (isTrack ? DEFAULT_TRACK_FLICK_MIN_VELOCITY : DEFAULT_FLICK_MIN_VELOCITY)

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

      const leftEdgeGuard = opts.edgeGuardPx ?? DEFAULT_EDGE_GUARD_PX
      const rightEdgeGuard = opts.rightEdgeGuardPx ?? leftEdgeGuard
      const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 0
      if (
        viewportWidth > 0 &&
        ((leftEdgeGuard > 0 && touch.clientX < leftEdgeGuard) ||
          (rightEdgeGuard > 0 && touch.clientX > viewportWidth - rightEdgeGuard))
      ) {
        return
      }

      if (shouldYieldHorizontalSwipe(event.target, event.currentTarget)) return
      beginPointer(touch.clientX, touch.clientY, false)
    }

    const onTouchMove = (event: ReactTouchEvent<HTMLElement>): void => {
      if (!gestureRef.current.active) return
      if (event.touches.length !== 1) {
        cancel()
        return
      }
      const touch = event.touches[0]
      if (touch === undefined) return
      movePointer(touch.clientX, touch.clientY)
    }

    const onTouchEnd = (event: ReactTouchEvent<HTMLElement>): void => {
      const endTouch = event.changedTouches[0]
      endPointer(endTouch !== undefined ? endTouch.clientX : gestureRef.current.lastX)
    }

    const onEdgeTouchStart = (event: ReactTouchEvent<HTMLElement>): void => {
      const opts = optionsRef.current
      if (opts.disabled === true || opts.tabs.length <= 1) return
      if (event.touches.length !== 1) {
        cancel()
        return
      }
      if (hasActiveModalDialog()) return
      const touch = event.touches[0]
      if (touch === undefined) return
      event.stopPropagation()
      beginPointer(touch.clientX, touch.clientY, true)
    }

    const onEdgeTouchMove = (event: ReactTouchEvent<HTMLElement>): void => {
      if (!gestureRef.current.active) return
      if (event.touches.length !== 1) {
        cancel()
        return
      }
      const touch = event.touches[0]
      if (touch === undefined) return
      event.stopPropagation()
      movePointer(touch.clientX, touch.clientY)
    }

    const onEdgeTouchEnd = (event: ReactTouchEvent<HTMLElement>): void => {
      event.stopPropagation()
      const endTouch = event.changedTouches[0]
      endPointer(endTouch !== undefined ? endTouch.clientX : gestureRef.current.lastX)
    }

    const onEdgeMouseDown = (event: ReactMouseEvent<HTMLElement>): void => {
      if (event.button !== 0) return
      const opts = optionsRef.current
      if (opts.disabled === true || opts.tabs.length <= 1 || hasActiveModalDialog()) return
      event.stopPropagation()
      event.preventDefault()
      beginPointer(event.clientX, event.clientY, true)

      edgeMouseCleanupRef.current?.()
      const handleMove = (e: MouseEvent): void => movePointer(e.clientX, e.clientY)
      const cleanupMouse = (): void => {
        window.removeEventListener('mousemove', handleMove)
        window.removeEventListener('mouseup', handleUp)
        if (edgeMouseCleanupRef.current === cleanupMouse) {
          edgeMouseCleanupRef.current = null
        }
      }
      const handleUp = (e: MouseEvent): void => {
        cleanupMouse()
        endPointer(e.clientX)
      }
      edgeMouseCleanupRef.current = cleanupMouse
      window.addEventListener('mousemove', handleMove)
      window.addEventListener('mouseup', handleUp)
    }

    return {
      bind: {
        onTouchStart,
        onTouchMove,
        onTouchEnd,
        onTouchCancel: cancel,
      },
      edgeBackBind: {
        onTouchStart: onEdgeTouchStart,
        onTouchMove: onEdgeTouchMove,
        onTouchEnd: onEdgeTouchEnd,
        onTouchCancel: cancel,
        onMouseDown: onEdgeMouseDown,
      },
    }
  }, [])

  const activeIndex = Math.max(0, options.tabs.indexOf(options.activeTab))
  const trackTransform = useMemo(() => {
    const paneCount = Math.max(1, options.tabs.length)
    const basePercent = -(activeIndex * (100 / paneCount))
    if (options.trackMode === true && (dragging || offsetX !== 0)) {
      const viewportW = options.viewportRef?.current?.clientWidth || DEFAULT_VIEWPORT_WIDTH_PX
      const nextPx = -activeIndex * viewportW + offsetX
      return `translate3d(${Math.round(nextPx * 10) / 10}px, 0, 0)`
    }
    return `translate3d(${basePercent}%, 0, 0)`
  }, [activeIndex, dragging, offsetX, options.tabs.length, options.trackMode, options.viewportRef])

  return { offsetX, dragging, enterDirection, trackTransform, bind, edgeBackBind }
}
