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

export interface VerticalBotRailVisualFrame {
  /** 连续浮点位置（已限制在 `[0, botIds.length - 1]` 范围内）。 */
  visualIndex: number
  /** 到顶/到底越界拖动时的渐进阻尼位移（px）。 */
  overscrollY: number
  /** 当前是否处于垂直拖拽态。 */
  dragging: boolean
}

export interface UseVerticalBotRailSwipeOptions {
  /** 有序 Bot ID 列表（与左侧 Rail 渲染顺序一致）。 */
  readonly botIds: readonly string[]
  /** 当前激活 Bot ID。 */
  activeBotId: string | undefined
  /** 松手提交目标 Bot 时的回调（单次手势至多触发 1 次）。 */
  onSelectBot: (botId: string) => void
  /** `.m-rail-bots` 列表容器 ref，用于判断是否发生纵向溢出滚动与测量图标物理 Pitch。 */
  listRef: RefObject<HTMLElement | null>
  /** `.m-rail-swipe-spacer` 底部空白区 ref（主热区）。 */
  spacerRef: RefObject<HTMLElement | null>
  /** 外部禁用开关。 */
  disabled?: boolean
  /** 滑动方向映射，默认 `DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN`（下滑=下一个）。 */
  nextOnDown?: boolean
  /** 步进模式：`'step'` 连续步进（默认），`'single'` 单次滑动最多切 1 个。 */
  mode?: VerticalBotRailSwipeMode
  /** 连续步进模式下每步垂直位移（px），默认动态测量真实物理 Pitch（fallback 48）。 */
  stepPx?: number
  /** 锁轴前死区位移（px），默认 6。 */
  slopPx?: number
  /** 垂直锁轴所需 `|dy| / |dx|` 最小斜率，默认 1.15。 */
  axisRatio?: number
  /** 连续步进模式快速轻拂最小位移（px），默认 18。 */
  flickMinDistancePx?: number
  /** 快速轻拂末段窗口最小瞬时速度（px/ms），默认 0.42。 */
  flickMinVelocity?: number
  /** 单次切换模式位移阈值（px），默认 36。 */
  singleDistanceThresholdPx?: number
  /** 单次切换模式快速轻拂最小位移（px），默认 18。 */
  singleFlickMinDistancePx?: number
  /** 到顶/到底越界拖动时的最大橡皮筋阻尼位移（px），默认 10。 */
  maxOverscrollPx?: number
  /** 步进预览项变化回调（如触发轻震动）。 */
  onStepPreview?: (botId: string, direction: 'next' | 'prev') => void
  /** 触及首/尾边界时触发（每次边界接触仅触发 1 次）。 */
  onBoundaryHit?: (edge: 'start' | 'end') => void
  /** rAF 连续视觉帧回调：直接驱动滑块与胶囊 DOM transform，拖拽中零 React 重渲染。 */
  onVisualFrame?: (frame: VerticalBotRailVisualFrame) => void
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
  /** 边界越界拖动时的橡皮筋阻尼位移（px）；使用 `onVisualFrame` 时保持为 0 以避免重渲染。 */
  overscrollY: number
  /** 刚完成一次垂直滑切拖拽后短时返回 `true`，用于抑制紧随其后的合成 `click`。 */
  shouldSuppressClick: () => boolean
  /** 绑定到 `.m-rail-bots` 的 React Touch 事件处理器。 */
  bind: VerticalBotRailSwipeTouchBind
}

type LockAxis = 'undecided' | 'vertical' | 'horizontal'
type BoundaryEdge = 'start' | 'end' | null

interface TouchSample {
  y: number
  t: number
}

interface GestureState {
  active: boolean
  axis: LockAxis
  startX: number
  startY: number
  lockY: number
  lastY: number
  startIndex: number
  currentIndex: number
  pitchPx: number
  boundaryHitEdge: BoundaryEdge
  lastOverscrollY: number
  samples: TouchSample[]
}

const DEFAULT_STEP_PX = 48
const DEFAULT_SLOP_PX = 6
const DEFAULT_AXIS_RATIO = 1.15
const HYSTERESIS_RATIO = 0.12
const DEFAULT_FLICK_MIN_DISTANCE_PX = 18
const DEFAULT_FLICK_MIN_VELOCITY = 0.42
const DEFAULT_SINGLE_DISTANCE_THRESHOLD_PX = 36
const DEFAULT_SINGLE_FLICK_MIN_DISTANCE_PX = 18
const DEFAULT_MAX_OVERSCROLL_PX = 10
const OVERSCROLL_DECAY_PX = 60
const RECENT_VELOCITY_WINDOW_MS = 60
const SAMPLE_RETENTION_MS = 120
const SUPPRESS_CLICK_MS = 400

function createInitialGesture(): GestureState {
  return {
    active: false,
    axis: 'undecided',
    startX: 0,
    startY: 0,
    lockY: 0,
    lastY: 0,
    startIndex: -1,
    currentIndex: -1,
    pitchPx: DEFAULT_STEP_PX,
    boundaryHitEdge: null,
    lastOverscrollY: 0,
    samples: [],
  }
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

function measureRailPitchPx(listEl: HTMLElement | null): number {
  if (listEl === null) return DEFAULT_STEP_PX
  const items = listEl.querySelectorAll<HTMLElement>('.m-rail-item')
  if (items.length < 2) return DEFAULT_STEP_PX
  const first = items[0]
  const second = items[1]
  if (first === undefined || second === undefined) return DEFAULT_STEP_PX
  const delta = second.offsetTop - first.offsetTop
  if (delta >= 24 && delta <= 96) return delta
  return DEFAULT_STEP_PX
}

function dampedOverscroll(excessPx: number, maxPx: number): number {
  if (excessPx === 0 || maxPx <= 0) return 0
  const sign = excessPx > 0 ? 1 : -1
  const mag = maxPx * (1 - Math.exp(-Math.abs(excessPx) / OVERSCROLL_DECAY_PX))
  return Math.round(sign * mag * 10) / 10
}

function pushSample(samples: TouchSample[], y: number, now: number): void {
  samples.push({ y, t: now })
  const cutoff = now - SAMPLE_RETENTION_MS
  while (samples.length > 2 && samples[0]!.t < cutoff) {
    samples.shift()
  }
}

function computeRecentDelta(samples: readonly TouchSample[], endY: number, now: number): { dy: number; dt: number } {
  if (samples.length === 0) return { dy: 0, dt: 1 }
  const windowStart = now - RECENT_VELOCITY_WINDOW_MS
  let ref = samples[0]!
  for (let i = samples.length - 1; i >= 0; i -= 1) {
    const s = samples[i]!
    ref = s
    if (s.t <= windowStart) break
  }
  return {
    dy: endY - ref.y,
    dt: Math.max(1, now - ref.t),
  }
}

/**
 * 移动端左侧 Bot Rail 纵向滑切纯 Hook：
 * - `.m-rail-swipe-spacer` 为主热区，列表未溢出时整条列表区可兜底滑切；
 * - 列表溢出滚动时图标区完全让步给原生 `overflow-y: auto`；
 * - 物理 Pitch（默认动态测量 / 48px）+ 中线过半与 ±0.12 Pitch 双向滞回；
 * - 已步进 100% WYSIWYG 提交，未步进时以末段 60ms 瞬时速度兜底轻拂；
 * - 通过 `onVisualFrame` 在 rAF 内零重渲染推送连续 `visualIndex` 与渐进阻尼 `overscrollY`。
 */
export function useVerticalBotRailSwipe(
  options: UseVerticalBotRailSwipeOptions,
): UseVerticalBotRailSwipeResult {
  const [dragging, setDragging] = useState(false)
  const [previewBotId, setPreviewBotId] = useState<string | null>(null)
  const [overscrollY, setOverscrollY] = useState(0)

  const optionsRef = useRef(options)
  optionsRef.current = options
  const gestureRef = useRef<GestureState>(createInitialGesture())
  const suppressClickUntilRef = useRef(0)
  const rafIdRef = useRef<number | null>(null)
  const pendingFrameRef = useRef<VerticalBotRailVisualFrame | null>(null)

  const cancelPendingRaf = (): void => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current)
    }
    rafIdRef.current = null
    pendingFrameRef.current = null
  }

  const scheduleVisualFrame = (frame: VerticalBotRailVisualFrame): void => {
    const cb = optionsRef.current.onVisualFrame
    if (cb === undefined) return
    pendingFrameRef.current = frame
    if (rafIdRef.current !== null) return
    if (typeof requestAnimationFrame !== 'function') {
      pendingFrameRef.current = null
      cb(frame)
      return
    }
    let firedSync = false
    const id = requestAnimationFrame(() => {
      firedSync = true
      rafIdRef.current = null
      const latest = pendingFrameRef.current
      pendingFrameRef.current = null
      if (latest !== null) {
        optionsRef.current.onVisualFrame?.(latest)
      }
    })
    if (!firedSync) rafIdRef.current = id
  }

  const resetGesture = (settleIndex?: number): void => {
    const prevAxis = gestureRef.current.axis
    const prevOverscroll = gestureRef.current.lastOverscrollY
    const fallbackIndex = settleIndex ?? gestureRef.current.currentIndex
    cancelPendingRaf()
    gestureRef.current = createInitialGesture()
    if (prevAxis === 'vertical') {
      setDragging(false)
      setPreviewBotId(null)
      if (prevOverscroll !== 0) setOverscrollY(0)
      if (fallbackIndex >= 0) {
        optionsRef.current.onVisualFrame?.({
          visualIndex: fallbackIndex,
          overscrollY: 0,
          dragging: false,
        })
      }
    }
  }

  useEffect(() => {
    if (options.disabled === true || options.botIds.length <= 1) {
      resetGesture()
    }
  }, [options.botIds.length, options.disabled])

  useEffect(() => () => cancelPendingRaf(), [])

  const { bind, shouldSuppressClick } = useMemo(() => {
    const cancel = (): void => {
      if (!gestureRef.current.active && gestureRef.current.axis === 'undecided') return
      resetGesture(gestureRef.current.startIndex)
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

      const now = Date.now()
      const pitchPx = Math.max(
        1,
        opts.stepPx !== undefined ? opts.stepPx : measureRailPitchPx(opts.listRef.current),
      )

      gestureRef.current = {
        active: true,
        axis: 'undecided',
        startX: touch.clientX,
        startY: touch.clientY,
        lockY: touch.clientY,
        lastY: touch.clientY,
        startIndex,
        currentIndex: startIndex,
        pitchPx,
        boundaryHitEdge: null,
        lastOverscrollY: 0,
        samples: [{ y: touch.clientY, t: now }],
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

      const now = Date.now()
      const dx = touch.clientX - state.startX
      const dy = touch.clientY - state.startY
      state.lastY = touch.clientY
      pushSample(state.samples, touch.clientY, now)

      if (state.axis === 'horizontal') return

      if (state.axis === 'undecided') {
        const slopPx = opts.slopPx ?? DEFAULT_SLOP_PX
        const absX = Math.abs(dx)
        const absY = Math.abs(dy)
        if (absX < slopPx && absY < slopPx) return

        const axisRatio = opts.axisRatio ?? DEFAULT_AXIS_RATIO
        if (absY >= slopPx && absY >= absX * axisRatio) {
          state.axis = 'vertical'
          state.lockY = state.startY + Math.sign(dy) * slopPx
          setDragging(true)
          const initialId = opts.botIds[state.startIndex] ?? null
          setPreviewBotId(initialId)
        } else if (absX >= slopPx) {
          state.axis = 'horizontal'
          state.active = false
          return
        } else {
          return
        }
      }

      const dirSign = (opts.nextOnDown ?? DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN) ? 1 : -1
      const effectiveDy = touch.clientY - state.lockY
      const signedEffectiveDy = effectiveDy * dirSign
      const mode = opts.mode ?? 'step'
      const pitchPx = state.pitchPx
      const lastIndex = opts.botIds.length - 1

      const rawVisualIndex = state.startIndex + signedEffectiveDy / pitchPx
      let nextIndex = state.currentIndex

      if (mode === 'single') {
        const singleThreshold = opts.singleDistanceThresholdPx ?? DEFAULT_SINGLE_DISTANCE_THRESHOLD_PX
        const releaseThreshold = Math.max(0, singleThreshold - 8)
        if (state.currentIndex === state.startIndex) {
          if (Math.abs(signedEffectiveDy) >= singleThreshold) {
            nextIndex = clamp(state.startIndex + (signedEffectiveDy > 0 ? 1 : -1), 0, lastIndex)
          }
        } else if (Math.abs(signedEffectiveDy) < releaseThreshold) {
          nextIndex = state.startIndex
        }
      } else {
        while (nextIndex < lastIndex && rawVisualIndex >= nextIndex + 0.5 + HYSTERESIS_RATIO) {
          nextIndex += 1
        }
        while (nextIndex > 0 && rawVisualIndex <= nextIndex - 0.5 - HYSTERESIS_RATIO) {
          nextIndex -= 1
        }
      }

      if (nextIndex !== state.currentIndex) {
        const direction = nextIndex > state.currentIndex ? 'next' : 'prev'
        state.currentIndex = nextIndex
        state.boundaryHitEdge = null
        const nextBotId = opts.botIds[nextIndex]
        if (nextBotId !== undefined) {
          setPreviewBotId(nextBotId)
          opts.onStepPreview?.(nextBotId, direction)
        }
      }

      const maxOverscroll = opts.maxOverscrollPx ?? DEFAULT_MAX_OVERSCROLL_PX
      let visualIndex = clamp(rawVisualIndex, 0, lastIndex)
      let damped = 0

      if (mode === 'single') {
        visualIndex = clamp(
          rawVisualIndex,
          Math.max(0, state.startIndex - 1),
          Math.min(lastIndex, state.startIndex + 1),
        )
      }

      if (rawVisualIndex < 0) {
        const excessVisualY = rawVisualIndex * pitchPx * dirSign
        damped = dampedOverscroll(excessVisualY, maxOverscroll)
        if (state.boundaryHitEdge !== 'start') {
          state.boundaryHitEdge = 'start'
          opts.onBoundaryHit?.('start')
        }
      } else if (rawVisualIndex > lastIndex) {
        const excessVisualY = (rawVisualIndex - lastIndex) * pitchPx * dirSign
        damped = dampedOverscroll(excessVisualY, maxOverscroll)
        if (state.boundaryHitEdge !== 'end') {
          state.boundaryHitEdge = 'end'
          opts.onBoundaryHit?.('end')
        }
      } else {
        state.boundaryHitEdge = null
      }

      if (opts.onVisualFrame !== undefined) {
        scheduleVisualFrame({ visualIndex, overscrollY: damped, dragging: true })
      } else if (damped !== state.lastOverscrollY) {
        state.lastOverscrollY = damped
        setOverscrollY(damped)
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
      const now = Date.now()

      let finalIndex = state.currentIndex
      // 严格 WYSIWYG：已步进则 100% 提交当前预览项；仅未步进时启用末段 60ms 瞬时速度轻拂兜底
      if (finalIndex === state.startIndex && opts.botIds.length > 1) {
        const mode = opts.mode ?? 'step'
        const totalDy = endY - state.startY
        const { dy: recentDy, dt: recentDt } = computeRecentDelta(state.samples, endY, now)
        const recentVelocity = Math.abs(recentDy) / recentDt
        const flickMinDist =
          mode === 'single'
            ? (opts.singleFlickMinDistancePx ?? DEFAULT_SINGLE_FLICK_MIN_DISTANCE_PX)
            : (opts.flickMinDistancePx ?? DEFAULT_FLICK_MIN_DISTANCE_PX)
        const flickMinVel = opts.flickMinVelocity ?? DEFAULT_FLICK_MIN_VELOCITY

        if (
          Math.abs(totalDy) >= flickMinDist &&
          recentVelocity >= flickMinVel &&
          recentDy * totalDy > 0
        ) {
          const dirSign = (opts.nextOnDown ?? DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN) ? 1 : -1
          const step = recentDy * dirSign > 0 ? 1 : -1
          finalIndex = clamp(state.startIndex + step, 0, opts.botIds.length - 1)
        }
      }

      resetGesture(finalIndex)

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
