import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from 'react'

import { blurFocusedInput } from './mobileShellHelpers'

/** 默认方向映射：`true` 表示下滑切换列表下一个 Bot、上滑切换上一个 Bot。 */
export const DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN = true

export type VerticalBotRailSwipeMode = 'step' | 'single'

export interface UseVerticalBotRailSwipeOptions {
  /** 有序 Bot ID 列表（与左侧 Rail 渲染顺序一致）。 */
  readonly botIds: readonly string[]
  /** 当前激活 Bot ID。 */
  activeBotId: string | undefined
  /** 松手提交目标 Bot 时的回调（单次手势至多触发 1 次）。 */
  onSelectBot: (botId: string) => void
  /** `.m-rail-bots` 列表容器 ref，用于判断是否发生纵向溢出滚动。 */
  listRef: RefObject<HTMLElement | null>
  /** `.m-rail-swipe-spacer` 底部空白区 ref（主热区）。 */
  spacerRef: RefObject<HTMLElement | null>
  /** 外部禁用开关。 */
  disabled?: boolean
  /** 滑动方向映射，默认 `DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN`（下滑=下一个）。 */
  nextOnDown?: boolean
  /** 步进模式：`'step'` 连续步进（默认），`'single'` 单次滑动最多切 1 个。 */
  mode?: VerticalBotRailSwipeMode
  /** 连续步进模式下每步垂直位移（px），默认 44。 */
  stepPx?: number
  /** 锁轴前死区位移（px），默认 10。 */
  slopPx?: number
  /** 垂直锁轴所需 `|dy| / |dx|` 最小斜率，默认 1.2。 */
  axisRatio?: number
  /** 连续步进模式快速轻拂最小位移（px），默认 28。 */
  flickMinDistancePx?: number
  /** 快速轻拂最小速度（px/ms），默认 0.35。 */
  flickMinVelocity?: number
  /** 单次切换模式位移阈值（px），默认 36。 */
  singleDistanceThresholdPx?: number
  /** 单次切换模式快速轻拂最小位移（px），默认 24。 */
  singleFlickMinDistancePx?: number
  /** 到顶/到底越界拖动时的最大橡皮筋阻尼位移（px），默认 6。 */
  maxOverscrollPx?: number
  /** 步进预览项变化回调（如触发轻震动）。 */
  onStepPreview?: (botId: string, direction: 'next' | 'prev') => void
  /** 触及首/尾边界时触发（每次边界接触仅触发 1 次）。 */
  onBoundaryHit?: (edge: 'start' | 'end') => void
}

export interface VerticalBotRailSwipeTouchBind {
  onTouchStart: (event: ReactTouchEvent<HTMLElement>) => void
  onTouchMove: (event: ReactTouchEvent<HTMLElement>) => void
  onTouchEnd: (event: ReactTouchEvent<HTMLElement>) => void
  onTouchCancel: () => void
}

export interface UseVerticalBotRailSwipeResult {
  /** 是否正处于已锁定垂直轴的拖拽中。 */
  dragging: boolean
  /** 拖拽步进期间的预览高亮 Bot ID（非拖拽态为 `null`）。 */
  previewBotId: string | null
  /** 边界越界拖动时的橡皮筋阻尼位移（px）。 */
  overscrollY: number
  /** 刚完成一次垂直滑切拖拽后短时返回 `true`，用于抑制紧随其后的合成 `click`。 */
  shouldSuppressClick: () => boolean
  /** 绑定到 `.m-rail-bots` 的 React Touch 事件处理器。 */
  bind: VerticalBotRailSwipeTouchBind
}

type LockAxis = 'undecided' | 'vertical' | 'horizontal'
type BoundaryEdge = 'start' | 'end' | null

interface GestureState {
  active: boolean
  axis: LockAxis
  startX: number
  startY: number
  lastY: number
  startTime: number
  startIndex: number
  currentIndex: number
  boundaryHitEdge: BoundaryEdge
}

const DEFAULT_STEP_PX = 44
const DEFAULT_SLOP_PX = 10
const DEFAULT_AXIS_RATIO = 1.2
const DEFAULT_FLICK_MIN_DISTANCE_PX = 28
const DEFAULT_FLICK_MIN_VELOCITY = 0.35
const DEFAULT_SINGLE_DISTANCE_THRESHOLD_PX = 36
const DEFAULT_SINGLE_FLICK_MIN_DISTANCE_PX = 24
const DEFAULT_MAX_OVERSCROLL_PX = 6
const OVERSCROLL_DAMPING = 0.18
const SUPPRESS_CLICK_MS = 400

const INITIAL_GESTURE: GestureState = {
  active: false,
  axis: 'undecided',
  startX: 0,
  startY: 0,
  lastY: 0,
  startTime: 0,
  startIndex: -1,
  currentIndex: -1,
  boundaryHitEdge: null,
}

function hasActiveModalDialog(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

function isTargetInsideSpacer(target: EventTarget | null, spacerEl: HTMLElement | null): boolean {
  if (spacerEl === null || !(target instanceof Node)) return false
  return target === spacerEl || spacerEl.contains(target)
}

function isListVerticallyOverflowed(listEl: HTMLElement | null): boolean {
  if (listEl === null) return false
  return listEl.scrollHeight > listEl.clientHeight + 1
}

/**
 * 移动端左侧 Bot Rail 纵向滑切纯 Hook：
 * - `.m-rail-swipe-spacer` 为主热区，列表未溢出时整条列表区可兜底滑切；
 * - 列表溢出滚动时图标区完全让步给原生 `overflow-y: auto`；
 * - 严格垂直锁轴（`|dy| >= |dx| * 1.2`）避开 Android 左边缘返回与右侧横向滑切；
 * - 拖拽步进期间仅更新 `previewBotId`，松手一次性提交 `onSelectBot`。
 */
export function useVerticalBotRailSwipe(
  options: UseVerticalBotRailSwipeOptions,
): UseVerticalBotRailSwipeResult {
  const [dragging, setDragging] = useState(false)
  const [previewBotId, setPreviewBotId] = useState<string | null>(null)
  const [overscrollY, setOverscrollY] = useState(0)

  const optionsRef = useRef(options)
  optionsRef.current = options
  const gestureRef = useRef<GestureState>({ ...INITIAL_GESTURE })
  const suppressClickUntilRef = useRef(0)

  const resetGesture = (): void => {
    gestureRef.current = { ...INITIAL_GESTURE }
    setDragging(false)
    setPreviewBotId(null)
    setOverscrollY(0)
  }

  useEffect(() => {
    if (options.disabled === true || options.botIds.length <= 1) {
      resetGesture()
    }
  }, [options.botIds.length, options.disabled])

  const { bind, shouldSuppressClick } = useMemo(() => {
    const cancel = (): void => {
      if (!gestureRef.current.active && gestureRef.current.axis === 'undecided') return
      resetGesture()
    }

    const onTouchStart = (event: ReactTouchEvent<HTMLElement>): void => {
      const opts = optionsRef.current
      if (opts.disabled === true || opts.botIds.length <= 1) return
      if (event.touches.length !== 1) {
        cancel()
        return
      }
      if (hasActiveModalDialog()) return

      const onSpacer = isTargetInsideSpacer(event.target, opts.spacerRef.current)
      if (!onSpacer && isListVerticallyOverflowed(opts.listRef.current)) {
        return
      }

      const startIndex = opts.activeBotId !== undefined ? opts.botIds.indexOf(opts.activeBotId) : -1
      if (startIndex < 0) return

      const touch = event.touches[0]
      if (touch === undefined) return

      gestureRef.current = {
        active: true,
        axis: 'undecided',
        startX: touch.clientX,
        startY: touch.clientY,
        lastY: touch.clientY,
        startTime: Date.now(),
        startIndex,
        currentIndex: startIndex,
        boundaryHitEdge: null,
      }
    }

    const onTouchMove = (event: ReactTouchEvent<HTMLElement>): void => {
      const state = gestureRef.current
      if (!state.active) return

      const opts = optionsRef.current
      if (opts.disabled === true || opts.botIds.length <= 1 || event.touches.length !== 1) {
        cancel()
        return
      }

      const touch = event.touches[0]
      if (touch === undefined) return

      const dx = touch.clientX - state.startX
      const dy = touch.clientY - state.startY
      state.lastY = touch.clientY

      if (state.axis === 'horizontal') return

      if (state.axis === 'undecided') {
        const slopPx = opts.slopPx ?? DEFAULT_SLOP_PX
        const absX = Math.abs(dx)
        const absY = Math.abs(dy)
        if (absX < slopPx && absY < slopPx) return

        const axisRatio = opts.axisRatio ?? DEFAULT_AXIS_RATIO
        if (absY >= slopPx && absY >= absX * axisRatio) {
          state.axis = 'vertical'
          setDragging(true)
          const initialId = opts.botIds[state.startIndex] ?? null
          setPreviewBotId(initialId)
        } else if (absX >= slopPx && absX > absY) {
          state.axis = 'horizontal'
          state.active = false
          return
        } else {
          return
        }
      }

      const dirSign = (opts.nextOnDown ?? DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN) ? 1 : -1
      const signedDy = dy * dirSign
      const mode = opts.mode ?? 'step'
      const stepPx = Math.max(1, opts.stepPx ?? DEFAULT_STEP_PX)
      const lastIndex = opts.botIds.length - 1

      let rawSteps = 0
      if (mode === 'single') {
        const singleThreshold = opts.singleDistanceThresholdPx ?? DEFAULT_SINGLE_DISTANCE_THRESHOLD_PX
        if (Math.abs(signedDy) >= singleThreshold) {
          rawSteps = signedDy > 0 ? 1 : -1
        }
      } else {
        rawSteps = Math.trunc(signedDy / stepPx)
      }

      const clampedIndex = clamp(state.startIndex + rawSteps, 0, lastIndex)
      if (clampedIndex !== state.currentIndex) {
        const direction = clampedIndex > state.currentIndex ? 'next' : 'prev'
        state.currentIndex = clampedIndex
        state.boundaryHitEdge = null
        const nextBotId = opts.botIds[clampedIndex]
        if (nextBotId !== undefined) {
          setPreviewBotId(nextBotId)
          opts.onStepPreview?.(nextBotId, direction)
        }
      }

      const maxOverscroll = opts.maxOverscrollPx ?? DEFAULT_MAX_OVERSCROLL_PX
      const startBoundarySigned = mode === 'step' ? (0 - state.startIndex) * stepPx : 0
      const endBoundarySigned = mode === 'step' ? (lastIndex - state.startIndex) * stepPx : 0

      if (clampedIndex === 0 && signedDy < startBoundarySigned) {
        const excessVisualY = (signedDy - startBoundarySigned) * dirSign
        const damped = clamp(
          Math.round(excessVisualY * OVERSCROLL_DAMPING * 10) / 10,
          -maxOverscroll,
          maxOverscroll,
        )
        setOverscrollY(damped)
        if (state.boundaryHitEdge !== 'start') {
          state.boundaryHitEdge = 'start'
          opts.onBoundaryHit?.('start')
        }
      } else if (clampedIndex === lastIndex && signedDy > endBoundarySigned) {
        const excessVisualY = (signedDy - endBoundarySigned) * dirSign
        const damped = clamp(
          Math.round(excessVisualY * OVERSCROLL_DAMPING * 10) / 10,
          -maxOverscroll,
          maxOverscroll,
        )
        setOverscrollY(damped)
        if (state.boundaryHitEdge !== 'end') {
          state.boundaryHitEdge = 'end'
          opts.onBoundaryHit?.('end')
        }
      } else {
        state.boundaryHitEdge = null
        setOverscrollY(0)
      }
    }

    const onTouchEnd = (event: ReactTouchEvent<HTMLElement>): void => {
      const state = gestureRef.current
      if (!state.active || state.axis !== 'vertical') {
        resetGesture()
        return
      }

      suppressClickUntilRef.current = Date.now() + SUPPRESS_CLICK_MS

      const opts = optionsRef.current
      const endTouch = event.changedTouches[0]
      const endY = endTouch !== undefined ? endTouch.clientY : state.lastY
      const dy = endY - state.startY
      const elapsedMs = Math.max(1, Date.now() - state.startTime)

      let finalIndex = state.currentIndex
      if (finalIndex === state.startIndex && opts.botIds.length > 1) {
        const mode = opts.mode ?? 'step'
        const absDy = Math.abs(dy)
        const velocity = absDy / elapsedMs
        const flickMinDist =
          mode === 'single'
            ? (opts.singleFlickMinDistancePx ?? DEFAULT_SINGLE_FLICK_MIN_DISTANCE_PX)
            : (opts.flickMinDistancePx ?? DEFAULT_FLICK_MIN_DISTANCE_PX)
        const flickMinVel = opts.flickMinVelocity ?? DEFAULT_FLICK_MIN_VELOCITY
        if (absDy >= flickMinDist && velocity >= flickMinVel) {
          const dirSign = (opts.nextOnDown ?? DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN) ? 1 : -1
          const step = dy * dirSign > 0 ? 1 : -1
          finalIndex = clamp(state.startIndex + step, 0, opts.botIds.length - 1)
        }
      }

      resetGesture()

      if (opts.disabled === true || hasActiveModalDialog()) return
      const targetBotId = opts.botIds[finalIndex]
      if (targetBotId === undefined || targetBotId === opts.activeBotId) return

      blurFocusedInput()
      opts.onSelectBot(targetBotId)
    }

    return {
      bind: {
        onTouchStart,
        onTouchMove,
        onTouchEnd,
        onTouchCancel: cancel,
      },
      shouldSuppressClick: () => Date.now() < suppressClickUntilRef.current,
    }
  }, [])

  return {
    dragging,
    previewBotId,
    overscrollY,
    shouldSuppressClick,
    bind,
  }
}
