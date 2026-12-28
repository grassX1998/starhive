import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from 'react'

export interface UseHorizontalTabSwipeOptions<T extends string> {
  readonly tabs: readonly T[]
  activeTab: T
  onChangeTab: (next: T) => void
  disabled?: boolean
  onSwitch?: (next: T, prev: T) => void
  /** 开启视口基准轨道 1:1 跟手滑切模式（越界非线性橡皮筋阻尼）。 */
  trackMode?: boolean
  /** 轨道视口容器 ref（绑定原生非 passive `touchmove` 与测量每页宽度，回落 338px）。 */
  viewportRef?: RefObject<HTMLElement | null>
  /** 轨道 DOM 容器 ref（`trackMode` 下经 rAF 直写 `transform`，拖拽期零 React 重渲染）。 */
  trackRef?: RefObject<HTMLElement | null>
  onDragStart?: (direction: 'left' | 'right') => void
  edgeGuardPx?: number
  rightEdgeGuardPx?: number
  slopPx?: number
  axisRatio?: number
  distanceThresholdPx?: number
  distanceRatio?: number
  flickMinDistancePx?: number
  flickMinVelocity?: number
  dampingFactor?: number
  maxOffsetPx?: number
}

export type HorizontalSwipeEnterDirection = 'from-left' | 'from-right' | null
export type HorizontalSwipeDragDirection = 'left' | 'right' | null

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
  offsetX: number
  dragging: boolean
  /** 当前拖拽方向（低频 state，单次拖拽至多变化 1 次，用于槽 2 骨架预览）。 */
  dragDirection: HorizontalSwipeDragDirection
  enterDirection: HorizontalSwipeEnterDirection
  trackTransform: string
  bind: HorizontalSwipeTouchBind
  edgeBackBind: HorizontalSwipeEdgeBind
  /** 绑定到槽 2 左侧边缘返回把手的回调 ref（注册原生非 passive `touchmove`）。 */
  edgeHandleRef: (el: HTMLElement | null) => void
}

type LockAxis = 'undecided' | 'horizontal' | 'vertical'
interface TouchSample { x: number; t: number }
interface GestureState {
  active: boolean; axis: LockAxis; forceHorizontal: boolean
  startX: number; startY: number; lockX: number; lastX: number; startTime: number
  viewportW: number; lastOffsetPx: number; notifiedDragStart: boolean; samples: TouchSample[]
}

const DEFAULT_EDGE_GUARD_PX = 28
const DEFAULT_SLOP_PX = 10
const DEFAULT_TRACK_SLOP_PX = 6
const DEFAULT_AXIS_RATIO = 1.35
const DEFAULT_TRACK_AXIS_RATIO = 1.0
const TRACK_VERTICAL_LOCK_RATIO = 1.15
const DEFAULT_DISTANCE_THRESHOLD_PX = 64
const DEFAULT_DISTANCE_RATIO = 0.3
const DEFAULT_FLICK_MIN_DISTANCE_PX = 32
const DEFAULT_TRACK_FLICK_MIN_DISTANCE_PX = 24
const DEFAULT_FLICK_MIN_VELOCITY = 0.35
const DEFAULT_TRACK_FLICK_MIN_VELOCITY = 0.32
const REVERSE_CANCEL_MIN_VELOCITY = 0.25
const DEFAULT_DAMPING_FACTOR = 0.22
const DEFAULT_MAX_OFFSET_PX = 36
const DEFAULT_VIEWPORT_WIDTH_PX = 338
const ENTER_ANIMATION_MS = 220
const RECENT_VELOCITY_WINDOW_MS = 80
const MIN_VELOCITY_SPAN_MS = 12
const SAMPLE_RETENTION_MS = 160
const STILL_PAUSE_MS = 120
const MIN_SETTLE_MS = 130
const MAX_SETTLE_MS = 280
const HIGH_VELOCITY_EASING_THRESHOLD = 0.6

const createInitialGesture = (): GestureState => ({
  active: false, axis: 'undecided', forceHorizontal: false,
  startX: 0, startY: 0, lockX: 0, lastX: 0, startTime: 0,
  viewportW: DEFAULT_VIEWPORT_WIDTH_PX, lastOffsetPx: 0, notifiedDragStart: false, samples: [],
})

const hasActiveModalDialog = (): boolean =>
  typeof document !== 'undefined' && document.querySelector('[role="dialog"][aria-modal="true"]') !== null

const hasNonEmptySelection = (): boolean => {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false
  const text = window.getSelection()?.toString()
  return typeof text === 'string' && text.trim().length > 0
}

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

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
export function shouldYieldHorizontalSwipe(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let node: HTMLElement | null =
    target instanceof HTMLElement ? target : target instanceof Node ? target.parentElement : null
  while (node !== null && node !== boundary) {
    if (node.getAttribute('data-swipe-ignore') === 'true' || isHorizontallyScrollable(node)) return true
    node = node.parentElement
  }
  return false
}

function blurFocusedEditableElement(): void {
  if (typeof document === 'undefined') return
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return
  if (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable) {
    active.blur()
  }
}

const clamp = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value

/** 非线性橡皮筋越界阻尼：初段跟手柔和，越拉阻力越大且有自然上限（`0.28 * viewportW`）。 */
function applyRubberBand(dx: number, viewportW: number): number {
  if (dx === 0) return 0
  const abs = Math.abs(dx)
  const maxPull = viewportW * 0.28
  return Math.round((dx < 0 ? -1 : 1) * ((abs * maxPull) / (abs + maxPull * 1.8)) * 10) / 10
}

function pushSample(samples: TouchSample[], x: number, t: number): void {
  samples.push({ x, t })
  const cutoff = t - SAMPLE_RETENTION_MS
  while (samples.length > 2 && samples[0]!.t < cutoff) samples.shift()
}

/** 计算松手前最近 80ms 滑动窗口内的有符号瞬时速度（px/ms）；停顿超过 120ms 返回 0。 */
function computeEndVelocity(samples: readonly TouchSample[], endX: number, endTime: number): number {
  if (samples.length === 0 || endTime - samples[samples.length - 1]!.t > STILL_PAUSE_MS) return 0
  const windowStart = endTime - RECENT_VELOCITY_WINDOW_MS
  let ref: TouchSample | null = null
  for (let i = samples.length - 1; i >= 0; i -= 1) {
    const s = samples[i]!
    if (s.t < windowStart) {
      if (ref === null || endTime - ref.t < MIN_VELOCITY_SPAN_MS) ref = s
      break
    }
    ref = s
  }
  const dt = ref ? endTime - ref.t : 0
  return ref && dt >= 1 ? (endX - ref.x) / dt : 0
}

function computeSettleTransition(remainingPx: number, absVelocity: number, viewportW: number) {
  const distMs = (remainingPx / Math.max(1, viewportW)) * 260
  const velMs = absVelocity > 0.25 ? remainingPx / Math.max(0.35, absVelocity * 1.15) : MAX_SETTLE_MS
  return {
    durationMs: Math.round(clamp(Math.min(distMs, velMs), MIN_SETTLE_MS, MAX_SETTLE_MS)),
    easing: absVelocity > HIGH_VELOCITY_EASING_THRESHOLD
      ? 'cubic-bezier(0.16, 1, 0.3, 1)'
      : 'cubic-bezier(0.22, 1, 0.36, 1)',
  }
}

/**
 * 移动端多栏左右手势滑动切换纯 Hook：
 * - 原生 `{ passive: false }` `touchmove` 锁轴后阻断 Android WebView 纵滚抢占；
 * - 传入 `trackRef` 时经 rAF 直写 DOM `transform`，拖拽期零 React 重渲染与零同步重排；
 * - 45° 斜滑容错 + 锁轴重锚 `lockX` + 80ms 末段瞬时速度窗口（含反向拉回取消）+ 自适应归位时长；
 * - 暴露 `edgeBackBind` / `edgeHandleRef` 专供槽 2 左侧边缘返回把手使用。
 */
export function useHorizontalTabSwipe<T extends string>(
  options: UseHorizontalTabSwipeOptions<T>,
): UseHorizontalTabSwipeResult {
  const [offsetX, setOffsetX] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [dragDirection, setDragDirection] = useState<HorizontalSwipeDragDirection>(null)
  const [enterDirection, setEnterDirection] = useState<HorizontalSwipeEnterDirection>(null)

  const optionsRef = useRef(options)
  optionsRef.current = options
  const gestureRef = useRef<GestureState>(createInitialGesture())
  const enterTimerRef = useRef<number | null>(null)
  const settleCleanupRef = useRef<(() => void) | null>(null)
  const edgeMouseCleanupRef = useRef<(() => void) | null>(null)
  const rafIdRef = useRef<number | null>(null)
  const pendingTrackPxRef = useRef<number | null>(null)
  const dragDirRef = useRef<HorizontalSwipeDragDirection>(null)
  const viewportNativeAttachedRef = useRef(false)
  const edgeNativeAttachedRef = useRef(false)
  const edgeElCleanupRef = useRef<(() => void) | null>(null)

  const cancelPendingRaf = (): void => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current)
    }
    rafIdRef.current = null
    pendingTrackPxRef.current = null
  }

  const clearSettleTransition = (): void => {
    settleCleanupRef.current?.()
    settleCleanupRef.current = null
  }

  const scheduleTrackTransform = (nextTrackPx: number): void => {
    if (!optionsRef.current.trackRef?.current) return
    pendingTrackPxRef.current = nextTrackPx
    if (rafIdRef.current !== null) return
    const flush = (): void => {
      rafIdRef.current = null
      const latest = pendingTrackPxRef.current
      pendingTrackPxRef.current = null
      const el = optionsRef.current.trackRef?.current
      if (latest !== null && el) el.style.transform = `translate3d(${Math.round(latest * 10) / 10}px, 0, 0)`
    }
    if (typeof requestAnimationFrame !== 'function') { flush(); return }
    let firedSync = false
    const id = requestAnimationFrame(() => { firedSync = true; flush() })
    if (!firedSync) rafIdRef.current = id
  }

  const updateDragDirection = (next: HorizontalSwipeDragDirection): void => {
    if (dragDirRef.current === next) return
    dragDirRef.current = next
    setDragDirection(next)
  }

  const resetGesture = (restoreBaseTransform = true): void => {
    cancelPendingRaf()
    edgeMouseCleanupRef.current?.()
    edgeMouseCleanupRef.current = null
    const wasHorizontal = gestureRef.current.axis === 'horizontal'
    gestureRef.current = createInitialGesture()

    const opts = optionsRef.current
    const trackEl = opts.trackRef?.current
    if (trackEl) {
      trackEl.classList.remove('dragging')
      if (restoreBaseTransform && wasHorizontal) {
        const idx = Math.max(0, opts.tabs.indexOf(opts.activeTab))
        trackEl.style.transform = `translate3d(${idx === 0 ? 0 : -(idx * 100)}%, 0, 0)`
      }
    }
    opts.viewportRef?.current?.removeAttribute('data-swipe-dragging')
    if (!(opts.trackMode === true && trackEl)) setOffsetX(0)
    setDragging(false)
    updateDragDirection(null)
  }

  useEffect(() => {
    if (options.disabled) resetGesture()
  }, [options.disabled])

  useEffect(() => {
    return () => {
      cancelPendingRaf()
      clearSettleTransition()
      edgeMouseCleanupRef.current?.()
      edgeMouseCleanupRef.current = null
      edgeElCleanupRef.current?.()
      edgeElCleanupRef.current = null
      if (enterTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(enterTimerRef.current)
      }
    }
  }, [])

  const handlers = useMemo(() => {
    const cancel = (): void => {
      if (!gestureRef.current.active && gestureRef.current.axis === 'undecided') return
      resetGesture(true)
    }

    const measureViewportWidth = (): number => {
      const w = optionsRef.current.viewportRef?.current?.clientWidth
      return typeof w === 'number' && w > 0 ? w : DEFAULT_VIEWPORT_WIDTH_PX
    }

    const enterHorizontalDrag = (): void => {
      clearSettleTransition()
      const trackEl = optionsRef.current.trackRef?.current
      if (trackEl) {
        trackEl.classList.add('dragging')
        trackEl.style.transitionDuration = ''
        trackEl.style.transitionTimingFunction = ''
      }
      optionsRef.current.viewportRef?.current?.setAttribute('data-swipe-dragging', 'true')
      setDragging(true)
    }

    const beginPointer = (x: number, y: number, forceHorizontal: boolean): void => {
      const t = Date.now()
      gestureRef.current = {
        active: true,
        axis: forceHorizontal ? 'horizontal' : 'undecided',
        forceHorizontal,
        startX: x,
        startY: y,
        lockX: x,
        lastX: x,
        startTime: t,
        viewportW: measureViewportWidth(),
        lastOffsetPx: 0,
        notifiedDragStart: false,
        samples: [{ x, t }],
      }
      if (forceHorizontal) enterHorizontalDrag()
    }

    const movePointer = (x: number, y: number): boolean => {
      const state = gestureRef.current
      if (!state.active) return false
      const opts = optionsRef.current
      if (opts.disabled === true) { cancel(); return false }

      const rawDx = x - state.startX
      const rawDy = y - state.startY
      state.lastX = x
      pushSample(state.samples, x, Date.now())
      if (state.axis === 'vertical') return false

      const isTrack = opts.trackMode === true
      if (state.axis === 'undecided') {
        const slopPx = opts.slopPx ?? (isTrack ? DEFAULT_TRACK_SLOP_PX : DEFAULT_SLOP_PX)
        const absX = Math.abs(rawDx)
        const absY = Math.abs(rawDy)
        if (absX < slopPx && absY < slopPx) return false
        const axisRatio = opts.axisRatio ?? (isTrack ? DEFAULT_TRACK_AXIS_RATIO : DEFAULT_AXIS_RATIO)
        if (isTrack) {
          if (absX >= slopPx && absX >= absY * axisRatio) {
            state.axis = 'horizontal'
            // 锁轴重锚：真实触控下（含 Chromium/Android WebView 合成层 slop）lockX = x 消除起手突跳；兼容单步大幅跳跃的合成测试
            state.lockX = state.startX + Math.sign(rawDx) * Math.min(absX, slopPx * 5)
            enterHorizontalDrag()
          } else if (absY >= slopPx && absY > absX * TRACK_VERTICAL_LOCK_RATIO) {
            state.axis = 'vertical'
            state.active = false
            return false
          } else {
            return false
          }
        } else if (absX > absY * axisRatio) {
          state.axis = 'horizontal'
          enterHorizontalDrag()
        } else {
          state.axis = 'vertical'
          state.active = false
          return false
        }
      }

      const visualDx = isTrack ? x - state.lockX : rawDx
      const dirSource = visualDx !== 0 ? visualDx : rawDx
      if (dirSource !== 0) {
        const dir: 'left' | 'right' = dirSource < 0 ? 'left' : 'right'
        if (!state.notifiedDragStart) { state.notifiedDragStart = true; opts.onDragStart?.(dir) }
        updateDragDirection(dir)
      }

      const activeIndex = opts.tabs.indexOf(opts.activeTab)
      const canLeft = activeIndex >= 0 && activeIndex < opts.tabs.length - 1
      const canRight = activeIndex > 0

      if (isTrack) {
        const nextOffsetPx =
          (visualDx < 0 && !canLeft) || (visualDx > 0 && !canRight)
            ? applyRubberBand(visualDx, state.viewportW)
            : Math.round(clamp(visualDx, -state.viewportW, state.viewportW) * 10) / 10
        state.lastOffsetPx = nextOffsetPx
        if (opts.trackRef?.current) {
          scheduleTrackTransform(-Math.max(0, activeIndex) * state.viewportW + nextOffsetPx)
        } else {
          setOffsetX(nextOffsetPx)
        }
        return true
      }

      if ((visualDx < 0 && !canLeft) || (visualDx > 0 && !canRight)) { setOffsetX(0); return true }
      const damped = clamp(
        Math.round(visualDx * (opts.dampingFactor ?? DEFAULT_DAMPING_FACTOR) * 10) / 10,
        -(opts.maxOffsetPx ?? DEFAULT_MAX_OFFSET_PX),
        opts.maxOffsetPx ?? DEFAULT_MAX_OFFSET_PX,
      )
      setOffsetX(damped)
      return true
    }

    const applySettleAnimation = (targetIdx: number, remainingPx: number, absVel: number, viewportW: number): void => {
      const trackEl = optionsRef.current.trackRef?.current
      if (!trackEl) return
      clearSettleTransition()
      if (!prefersReducedMotion() && remainingPx > 0.5) {
        const { durationMs, easing } = computeSettleTransition(remainingPx, absVel, viewportW)
        trackEl.style.transitionDuration = `${durationMs}ms`
        trackEl.style.transitionTimingFunction = easing
        let cleaned = false
        const cleanup = (): void => {
          if (cleaned) return
          cleaned = true
          trackEl.removeEventListener('transitionend', onEnd)
          if (timerId !== null && typeof window !== 'undefined') window.clearTimeout(timerId)
          trackEl.style.transitionDuration = ''
          trackEl.style.transitionTimingFunction = ''
          if (settleCleanupRef.current === cleanup) settleCleanupRef.current = null
        }
        const onEnd = (ev: TransitionEvent): void => {
          if (ev.target === trackEl && ev.propertyName === 'transform') cleanup()
        }
        const timerId = typeof window !== 'undefined' ? window.setTimeout(cleanup, durationMs + 60) : null
        trackEl.addEventListener('transitionend', onEnd)
        settleCleanupRef.current = cleanup
      }
      trackEl.classList.remove('dragging')
      trackEl.style.transform = `translate3d(${targetIdx === 0 ? 0 : -(targetIdx * 100)}%, 0, 0)`
    }

    const endPointer = (endX: number): void => {
      const state = gestureRef.current
      if (!state.active || state.axis !== 'horizontal') { resetGesture(true); return }
      const opts = optionsRef.current
      const isTrack = opts.trackMode === true
      const endTime = Date.now()
      const dx = isTrack ? endX - state.lockX : endX - state.startX
      const absDx = Math.abs(dx)
      const viewportW = state.viewportW
      const distThreshold = isTrack
        ? (opts.distanceThresholdPx ?? viewportW * (opts.distanceRatio ?? DEFAULT_DISTANCE_RATIO))
        : (opts.distanceThresholdPx ?? DEFAULT_DISTANCE_THRESHOLD_PX)
      const flickMinDist = opts.flickMinDistancePx ?? (isTrack ? DEFAULT_TRACK_FLICK_MIN_DISTANCE_PX : DEFAULT_FLICK_MIN_DISTANCE_PX)
      const flickMinVel = opts.flickMinVelocity ?? (isTrack ? DEFAULT_TRACK_FLICK_MIN_VELOCITY : DEFAULT_FLICK_MIN_VELOCITY)

      let triggered = false
      let absEndVel = 0
      if (isTrack) {
        const vEnd = computeEndVelocity(state.samples, endX, endTime)
        absEndVel = Math.abs(vEnd)
        const reversed = dx !== 0 && vEnd !== 0 && Math.sign(vEnd) !== Math.sign(dx)
        if (!(reversed && absEndVel >= REVERSE_CANCEL_MIN_VELOCITY)) {
          const sameDirFlick = dx !== 0 && Math.sign(vEnd) === Math.sign(dx) && absDx >= flickMinDist && absEndVel >= flickMinVel
          triggered = absDx >= distThreshold || sameDirFlick
        }
      } else {
        absEndVel = absDx / Math.max(1, endTime - state.startTime)
        triggered = absDx >= distThreshold || (absDx >= flickMinDist && absEndVel >= flickMinVel)
      }

      const activeIdx = opts.tabs.indexOf(opts.activeTab)
      const canCommit = triggered && opts.disabled !== true && !hasActiveModalDialog() && activeIdx >= 0
      const candidateIdx = dx < 0 ? activeIdx + 1 : activeIdx - 1
      const validTarget = canCommit && candidateIdx >= 0 && candidateIdx < opts.tabs.length ? candidateIdx : activeIdx
      const willSwitch = validTarget !== activeIdx
      const lastOffsetPx = state.lastOffsetPx

      resetGesture(false)
      if (isTrack && opts.trackRef?.current) {
        const remainingPx = willSwitch ? Math.max(0, viewportW - Math.abs(lastOffsetPx)) : Math.abs(lastOffsetPx)
        applySettleAnimation(Math.max(0, validTarget), remainingPx, absEndVel, viewportW)
      }
      if (!willSwitch) return

      const nextTab = opts.tabs[validTarget]
      if (nextTab === undefined || nextTab === opts.activeTab) return
      blurFocusedEditableElement()
      if (!isTrack) {
        setEnterDirection(dx < 0 ? 'from-right' : 'from-left')
        if (typeof window !== 'undefined') {
          if (enterTimerRef.current !== null) window.clearTimeout(enterTimerRef.current)
          enterTimerRef.current = window.setTimeout(() => {
            enterTimerRef.current = null
            setEnterDirection(null)
          }, ENTER_ANIMATION_MS)
        }
      }
      opts.onChangeTab(nextTab)
      opts.onSwitch?.(nextTab, opts.activeTab)
    }

    const createNativeMove = (stopProp: boolean) => (event: TouchEvent): void => {
      if (!gestureRef.current.active) return
      if (event.touches.length !== 1) { cancel(); return }
      const touch = event.touches[0]
      if (!touch) return
      if (stopProp) event.stopPropagation()
      if (movePointer(touch.clientX, touch.clientY) && event.cancelable) event.preventDefault()
    }

    const onTouchStart = (event: ReactTouchEvent<HTMLElement>): void => {
      const opts = optionsRef.current
      if (opts.disabled === true || opts.tabs.length <= 1) return
      if (event.touches.length !== 1) { cancel(); return }
      if (hasActiveModalDialog() || hasNonEmptySelection()) return
      const touch = event.touches[0]
      if (!touch) return
      const leftGuard = opts.edgeGuardPx ?? DEFAULT_EDGE_GUARD_PX
      const rightGuard = opts.rightEdgeGuardPx ?? leftGuard
      const winW = typeof window !== 'undefined' ? window.innerWidth : 0
      if (winW > 0 && ((leftGuard > 0 && touch.clientX < leftGuard) || (rightGuard > 0 && touch.clientX > winW - rightGuard))) return
      if (shouldYieldHorizontalSwipe(event.target, event.currentTarget)) return
      beginPointer(touch.clientX, touch.clientY, false)
    }

    const createReactMove = (nativeRef: RefObject<boolean>, stopProp: boolean) =>
      (event: ReactTouchEvent<HTMLElement>): void => {
        if (nativeRef.current || !gestureRef.current.active) return
        if (event.touches.length !== 1) { cancel(); return }
        const touch = event.touches[0]
        if (!touch) return
        if (stopProp) event.stopPropagation()
        movePointer(touch.clientX, touch.clientY)
      }

    const onEdgeTouchStart = (event: ReactTouchEvent<HTMLElement>): void => {
      const opts = optionsRef.current
      if (opts.disabled === true || opts.tabs.length <= 1) return
      if (event.touches.length !== 1) { cancel(); return }
      if (hasActiveModalDialog()) return
      const touch = event.touches[0]
      if (!touch) return
      event.stopPropagation()
      beginPointer(touch.clientX, touch.clientY, true)
    }

    const onEdgeMouseDown = (event: ReactMouseEvent<HTMLElement>): void => {
      if (event.button !== 0) return
      const opts = optionsRef.current
      if (opts.disabled === true || opts.tabs.length <= 1 || hasActiveModalDialog()) return
      event.stopPropagation()
      event.preventDefault()
      beginPointer(event.clientX, event.clientY, true)
      edgeMouseCleanupRef.current?.()
      const handleMove = (e: MouseEvent): void => { movePointer(e.clientX, e.clientY) }
      const cleanupMouse = (): void => {
        window.removeEventListener('mousemove', handleMove)
        window.removeEventListener('mouseup', handleUp)
        if (edgeMouseCleanupRef.current === cleanupMouse) edgeMouseCleanupRef.current = null
      }
      const handleUp = (e: MouseEvent): void => { cleanupMouse(); endPointer(e.clientX) }
      edgeMouseCleanupRef.current = cleanupMouse
      window.addEventListener('mousemove', handleMove)
      window.addEventListener('mouseup', handleUp)
    }

    return {
      handleNativeTouchMove: createNativeMove(false),
      handleNativeEdgeTouchMove: createNativeMove(true),
      bind: {
        onTouchStart,
        onTouchMove: createReactMove(viewportNativeAttachedRef, false),
        onTouchEnd: (e: ReactTouchEvent<HTMLElement>) => endPointer(e.changedTouches[0]?.clientX ?? gestureRef.current.lastX),
        onTouchCancel: cancel,
      },
      edgeBackBind: {
        onTouchStart: onEdgeTouchStart,
        onTouchMove: createReactMove(edgeNativeAttachedRef, true),
        onTouchEnd: (e: ReactTouchEvent<HTMLElement>) => {
          e.stopPropagation()
          endPointer(e.changedTouches[0]?.clientX ?? gestureRef.current.lastX)
        },
        onTouchCancel: cancel,
        onMouseDown: onEdgeMouseDown,
      },
    }
  }, [])

  // 在 viewportRef 上绑定原生非 passive touchmove，锁水平轴后可调用 preventDefault() 阻断 WebView 纵滚抢占
  useEffect(() => {
    const el = options.viewportRef?.current
    if (!el) { viewportNativeAttachedRef.current = false; return }
    viewportNativeAttachedRef.current = true
    el.addEventListener('touchmove', handlers.handleNativeTouchMove, { passive: false })
    return () => {
      el.removeEventListener('touchmove', handlers.handleNativeTouchMove)
      viewportNativeAttachedRef.current = false
    }
  }, [handlers.handleNativeTouchMove, options.viewportRef])

  // 槽 2 左侧边缘返回把手动态挂载：通过回调 ref 绑定/解绑原生非 passive touchmove
  const edgeHandleRef = useCallback((el: HTMLElement | null): void => {
    edgeElCleanupRef.current?.()
    edgeElCleanupRef.current = null
    edgeNativeAttachedRef.current = false
    if (!el) return
    edgeNativeAttachedRef.current = true
    el.addEventListener('touchmove', handlers.handleNativeEdgeTouchMove, { passive: false })
    edgeElCleanupRef.current = () => {
      el.removeEventListener('touchmove', handlers.handleNativeEdgeTouchMove)
      edgeNativeAttachedRef.current = false
    }
  }, [handlers.handleNativeEdgeTouchMove])

  const activeIndex = Math.max(0, options.tabs.indexOf(options.activeTab))
  const trackTransform = useMemo(() => {
    const basePercent = activeIndex === 0 ? 0 : -(activeIndex * 100)
    if (options.trackMode === true && options.trackRef === undefined && (dragging || offsetX !== 0)) {
      const viewportW = options.viewportRef?.current?.clientWidth || DEFAULT_VIEWPORT_WIDTH_PX
      return `translate3d(${Math.round((-activeIndex * viewportW + offsetX) * 10) / 10}px, 0, 0)`
    }
    return `translate3d(${basePercent}%, 0, 0)`
  }, [activeIndex, dragging, offsetX, options.trackMode, options.trackRef, options.viewportRef])

  return {
    offsetX,
    dragging,
    dragDirection,
    enterDirection,
    trackTransform,
    bind: handlers.bind,
    edgeBackBind: handlers.edgeBackBind,
    edgeHandleRef,
  }
}
