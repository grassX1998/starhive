export interface TouchSample {
  x: number
  t: number
}

export const DEFAULT_EDGE_GUARD_PX = 28
export const DEFAULT_SLOP_PX = 10
export const DEFAULT_TRACK_SLOP_PX = 6
export const DEFAULT_AXIS_RATIO = 1.35
export const DEFAULT_TRACK_AXIS_RATIO = 1.0
export const TRACK_VERTICAL_LOCK_RATIO = 1.15
export const DEFAULT_DISTANCE_THRESHOLD_PX = 64
export const DEFAULT_DISTANCE_RATIO = 0.3
export const DEFAULT_FLICK_MIN_DISTANCE_PX = 32
export const DEFAULT_TRACK_FLICK_MIN_DISTANCE_PX = 24
export const DEFAULT_FLICK_MIN_VELOCITY = 0.35
export const DEFAULT_TRACK_FLICK_MIN_VELOCITY = 0.32
export const REVERSE_CANCEL_MIN_VELOCITY = 0.25
export const DEFAULT_DAMPING_FACTOR = 0.22
export const DEFAULT_MAX_OFFSET_PX = 36
export const DEFAULT_VIEWPORT_WIDTH_PX = 338
export const ENTER_ANIMATION_MS = 220

const RECENT_VELOCITY_WINDOW_MS = 80
const MIN_VELOCITY_SPAN_MS = 12
const SAMPLE_RETENTION_MS = 160
const STILL_PAUSE_MS = 120
const MIN_SETTLE_MS = 130
const MAX_SETTLE_MS = 280
const HIGH_VELOCITY_EASING_THRESHOLD = 0.6

export const hasActiveModalDialog = (): boolean =>
  typeof document !== 'undefined' && document.querySelector('[role="dialog"][aria-modal="true"]') !== null

export const hasNonEmptySelection = (): boolean => {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false
  const text = window.getSelection()?.toString()
  return typeof text === 'string' && text.trim().length > 0
}

export const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function isHorizontallyScrollable(el: HTMLElement): boolean {
  if (el.scrollWidth <= el.clientWidth + 1) return false
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false
  const overflowX = window.getComputedStyle(el).overflowX
  return overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay'
}

/** 判断一组横向可滚动祖先在指定滑动方向上是否仍可继续滚动（可滚则宿主应让步）。 */
export function shouldYieldForScrollableAncestors(
  ancestors: readonly HTMLElement[],
  direction?: 'left' | 'right',
): boolean {
  for (const el of ancestors) {
    if (el.scrollWidth <= el.clientWidth + 1) continue
    if (direction === 'right') {
      if (el.scrollLeft > 1) return true
    } else if (direction === 'left') {
      if (el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true
    } else {
      return true
    }
  }
  return false
}

/**
 * 在 `touchstart` 阶段一次性遍历事件目标祖先链至容器根（不含容器本身）：
 * - 命中 `data-swipe-ignore="true"` 返回 `null`（无条件放弃）；
 * - 否则返回所有可横向滚动祖先，供锁轴时按方向做 `scrollLeft` 边界检查。
 */
export function collectSwipeScrollableAncestors(
  target: EventTarget | null,
  boundary: HTMLElement | null,
): HTMLElement[] | null {
  const ancestors: HTMLElement[] = []
  let node: HTMLElement | null =
    target instanceof HTMLElement ? target : target instanceof Node ? target.parentElement : null
  while (node !== null && node !== boundary) {
    if (node.getAttribute('data-swipe-ignore') === 'true') return null
    if (isHorizontallyScrollable(node)) ancestors.push(node)
    node = node.parentElement
  }
  return ancestors
}

/**
 * 沿事件目标祖先链向上检查至容器根（不含容器本身）：
 * - 命中 `data-swipe-ignore="true"` 无条件让步；
 * - 命中自身可横向滚动元素时按方向检查 `scrollLeft` 边界（右滑且 `scrollLeft <= 1` 不让步；左滑且已达最右端不让步；未指定方向时一律让步）。
 */
export function shouldYieldHorizontalSwipe(
  target: EventTarget | null,
  boundary: HTMLElement | null,
  direction?: 'left' | 'right',
): boolean {
  const ancestors = collectSwipeScrollableAncestors(target, boundary)
  if (ancestors === null) return true
  return shouldYieldForScrollableAncestors(ancestors, direction)
}

export function blurFocusedEditableElement(): void {
  if (typeof document === 'undefined') return
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return
  if (
    active.tagName === 'INPUT' ||
    active.tagName === 'TEXTAREA' ||
    active.tagName === 'SELECT' ||
    active.isContentEditable
  ) {
    active.blur()
  }
}

export const clamp = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value

/** 非线性橡皮筋越界阻尼：初段跟手柔和，越拉阻力越大且有自然上限（`0.28 * viewportW`）。 */
export function applyRubberBand(dx: number, viewportW: number): number {
  if (dx === 0) return 0
  const abs = Math.abs(dx)
  const maxPull = viewportW * 0.28
  return Math.round((dx < 0 ? -1 : 1) * ((abs * maxPull) / (abs + maxPull * 1.8)) * 10) / 10
}

export function pushSample(samples: TouchSample[], x: number, t: number): void {
  samples.push({ x, t })
  const cutoff = t - SAMPLE_RETENTION_MS
  while (samples.length > 2 && samples[0]!.t < cutoff) samples.shift()
}

/** 计算松手前最近 80ms 滑动窗口内的有符号瞬时速度（px/ms）；停顿超过 120ms 返回 0。 */
export function computeEndVelocity(
  samples: readonly TouchSample[],
  endX: number,
  endTime: number,
): number {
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

export function computeSettleTransition(
  remainingPx: number,
  absVelocity: number,
  viewportW: number,
): { durationMs: number; easing: string } {
  const distMs = (remainingPx / Math.max(1, viewportW)) * 260
  const velMs = absVelocity > 0.25 ? remainingPx / Math.max(0.35, absVelocity * 1.15) : MAX_SETTLE_MS
  return {
    durationMs: Math.round(clamp(Math.min(distMs, velMs), MIN_SETTLE_MS, MAX_SETTLE_MS)),
    easing:
      absVelocity > HIGH_VELOCITY_EASING_THRESHOLD
        ? 'cubic-bezier(0.16, 1, 0.3, 1)'
        : 'cubic-bezier(0.22, 1, 0.36, 1)',
  }
}
