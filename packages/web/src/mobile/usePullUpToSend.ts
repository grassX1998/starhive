import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from 'react'

import { hasActiveModalDialog, hasNonEmptySelection } from './horizontalSwipeHelpers'

export const DEFAULT_PULL_SEND_SLOP_PX = 8
export const DEFAULT_PULL_SEND_AXIS_RATIO = 1.35
export const DEFAULT_PULL_SEND_THRESHOLD_PX = 56
export const DEFAULT_PULL_SEND_CANCEL_THRESHOLD_PX = 46
export const DEFAULT_PULL_SEND_MAX_VISUAL_PX = 44
const RUBBER_BAND_RESISTANCE_PX = 48
const SCROLL_BOTTOM_EPSILON_PX = 2

const IGNORED_INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'INPUT', 'SELECT', 'LABEL'])

export interface UsePullUpToSendOptions {
  /** 是否允许激活上拉发送（外部综合设置开关、可发送状态、运行中能力判定）。 */
  enabled: boolean
  /** `.m-composer-shell` 壳体 ref（绑定原生非 passive `touchmove` 并由 rAF 直写 `transform`）。 */
  shellRef: RefObject<HTMLElement | null>
  /** `<textarea>` ref（用于检测内部文本选区与 IME 组字态）。 */
  textareaRef: RefObject<HTMLTextAreaElement | null>
  /** 越阈松手时触发发送回调。 */
  onTriggerSend: () => void
  /** 进入或退出「松手即发」武装态时回调（可用于触发中档触感反馈）。 */
  onArmedChange?: (armed: boolean) => void
  /** 锁轴前最小垂直死区（px），默认 8。 */
  slopPx?: number
  /** 纵向主轴锁定斜率 `|dy| / |dx|` 最小值，默认 1.35。 */
  axisRatio?: number
  /** 触发「松手发送」武装态的有效上拉位移阈值（px），默认 56。 */
  thresholdPx?: number
  /** 退出武装态的回拉阈值（px，形成滞回防抖），默认 46。 */
  cancelThresholdPx?: number
  /** 壳体向上位移视觉上限（px），默认 44。 */
  maxVisualOffsetPx?: number
}

export interface PullUpToSendTouchBind {
  onTouchStart: (event: ReactTouchEvent<HTMLElement>) => void
  onTouchMove: (event: ReactTouchEvent<HTMLElement>) => void
  onTouchEnd: (event: ReactTouchEvent<HTMLElement>) => void
  onTouchCancel: () => void
}

export interface UsePullUpToSendResult {
  /** 当前是否处于已锁定纵向轴的上拉拖拽中。 */
  pulling: boolean
  /** 当前是否已越过发送阈值（松手即发送）。 */
  armed: boolean
  /** 绑定到 `.m-composer-shell` 的 React Touch 事件。 */
  bind: PullUpToSendTouchBind
}

type PullPhase = 'idle' | 'undecided' | 'pulling' | 'cancelled'

interface PullGestureState {
  phase: PullPhase
  startX: number
  startY: number
  lockY: number
  lastY: number
  armed: boolean
}

const createInitialState = (): PullGestureState => ({
  phase: 'idle',
  startX: 0,
  startY: 0,
  lockY: 0,
  lastY: 0,
  armed: false,
})

function resolveElement(target: EventTarget | null): HTMLElement | null {
  if (target instanceof HTMLElement) return target
  if (target instanceof Node) return target.parentElement
  return null
}

function isTargetInsidePullHandle(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let node = resolveElement(target)
  while (node !== null) {
    if (node.getAttribute('data-pull-send-handle') === 'true') return true
    if (node === boundary) break
    node = node.parentElement
  }
  return false
}

function shouldIgnoreTarget(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let node = resolveElement(target)
  while (node !== null && node !== boundary) {
    if (IGNORED_INTERACTIVE_TAGS.has(node.tagName)) return true
    if (node.getAttribute('data-pull-send-ignore') === 'true') return true
    if (node.classList.contains('m-attach-strip') || node.classList.contains('m-reply-bar')) {
      return true
    }
    node = node.parentElement
  }
  return false
}

function isVerticallyScrollable(el: HTMLElement): boolean {
  if (el.scrollHeight <= el.clientHeight + 1) return false
  if (el.tagName === 'TEXTAREA') return true
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false
  const overflowY = window.getComputedStyle(el).overflowY
  return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay'
}

/**
 * 动态检测事件目标至 `.m-composer-shell` 之间的全部纵向溢出滚动容器：
 * 零硬编码高度，兼容任意静态/动态 `max-height` 约束；
 * 只要任一内部滚动容器尚未滚到底部，本次手势即 100% 让步给原生滚动。
 */
export function hasUnscrolledVerticalContainer(
  target: EventTarget | null,
  boundary: HTMLElement | null,
): boolean {
  let node = resolveElement(target)
  while (node !== null) {
    if (isVerticallyScrollable(node)) {
      if (node.scrollTop + node.clientHeight < node.scrollHeight - SCROLL_BOTTOM_EPSILON_PX) {
        return true
      }
    }
    if (node === boundary) break
    node = node.parentElement
  }
  return false
}

function hasTextareaSelection(textarea: HTMLTextAreaElement | null): boolean {
  if (textarea === null) return false
  return (
    typeof textarea.selectionStart === 'number' &&
    typeof textarea.selectionEnd === 'number' &&
    textarea.selectionStart !== textarea.selectionEnd
  )
}

/** 非线性阻尼映射：初段跟手自然，越靠近上限阻力越大。 */
export function computePullVisualOffset(pullPx: number, maxVisualPx: number): number {
  if (pullPx <= 0 || maxVisualPx <= 0) return 0
  const raw = (pullPx * maxVisualPx) / (pullPx + RUBBER_BAND_RESISTANCE_PX)
  return Math.round(Math.min(maxVisualPx, raw) * 10) / 10
}

/**
 * 移动端输入框「上拉直接发送」手势纯 Hook：
 * - 纵向主轴锁定（`|dy| >= |dx| * 1.35`）+ 原生非 passive `touchmove` 阻断 WebView 过滚；
 * - 零硬编码高度的实时 DOM 触底检测，兼容多行 textarea 与动态 `max-height` 内部滚动，顶部抓手支持免滚底直拉；
 * - rAF 直写壳体 `transform` 与 CSS 变量，拖拽过程零 React 重渲染；
 * - 越阈滞回（56px 武装 / 46px 回退）防止边缘抖动误触发，拉回即弹性取消不误发。
 */
export function usePullUpToSend(options: UsePullUpToSendOptions): UsePullUpToSendResult {
  const [pulling, setPulling] = useState(false)
  const [armed, setArmed] = useState(false)

  const optionsRef = useRef(options)
  optionsRef.current = options

  const gestureRef = useRef<PullGestureState>(createInitialState())
  const composingRef = useRef(false)
  const nativeAttachedRef = useRef(false)
  const rafIdRef = useRef<number | null>(null)
  const pendingFrameRef = useRef<{ visualY: number; progress: number } | null>(null)

  const cancelPendingRaf = (): void => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current)
    }
    rafIdRef.current = null
    pendingFrameRef.current = null
  }

  const applyVisualStyle = (visualY: number, progress: number): void => {
    const shellEl = optionsRef.current.shellRef.current
    if (!shellEl) return
    shellEl.style.transform = visualY > 0 ? `translate3d(0, -${visualY}px, 0)` : ''
    const wrapEl = shellEl.parentElement
    if (wrapEl) {
      if (visualY > 0) {
        wrapEl.style.setProperty('--pull-y', `${visualY}px`)
        wrapEl.style.setProperty('--pull-progress', `${Math.round(progress * 1000) / 1000}`)
      } else {
        wrapEl.style.removeProperty('--pull-y')
        wrapEl.style.removeProperty('--pull-progress')
      }
    }
  }

  const scheduleVisualFrame = (visualY: number, progress: number): void => {
    pendingFrameRef.current = { visualY, progress }
    if (rafIdRef.current !== null) return
    const flush = (): void => {
      rafIdRef.current = null
      const latest = pendingFrameRef.current
      pendingFrameRef.current = null
      if (latest !== null) applyVisualStyle(latest.visualY, latest.progress)
    }
    if (typeof requestAnimationFrame !== 'function') {
      flush()
      return
    }
    let firedSync = false
    const id = requestAnimationFrame(() => {
      firedSync = true
      flush()
    })
    if (!firedSync) rafIdRef.current = id
  }

  const resetGesture = (): void => {
    const prev = gestureRef.current
    const wasPulling = prev.phase === 'pulling'
    const wasArmed = prev.armed
    cancelPendingRaf()
    gestureRef.current = createInitialState()
    const shellEl = optionsRef.current.shellRef.current
    if (shellEl) {
      shellEl.classList.remove('is-pulling')
    }
    applyVisualStyle(0, 0)
    if (wasArmed) {
      setArmed(false)
      optionsRef.current.onArmedChange?.(false)
    }
    if (wasPulling) {
      setPulling(false)
    }
  }

  useEffect(() => {
    if (!options.enabled) resetGesture()
  }, [options.enabled])

  useEffect(() => {
    const ta = options.textareaRef.current
    if (!ta) return
    const onStart = (): void => {
      composingRef.current = true
      resetGesture()
    }
    const onEnd = (): void => {
      composingRef.current = false
    }
    ta.addEventListener('compositionstart', onStart)
    ta.addEventListener('compositionend', onEnd)
    return () => {
      ta.removeEventListener('compositionstart', onStart)
      ta.removeEventListener('compositionend', onEnd)
      composingRef.current = false
    }
  }, [options.textareaRef])

  useEffect(() => () => cancelPendingRaf(), [])

  const handlers = useMemo(() => {
    const cancel = (): void => {
      if (gestureRef.current.phase === 'idle') return
      resetGesture()
    }

    const movePointer = (clientX: number, clientY: number): boolean => {
      const state = gestureRef.current
      if (state.phase === 'idle' || state.phase === 'cancelled') return false
      const opts = optionsRef.current
      if (!opts.enabled || composingRef.current || hasActiveModalDialog()) {
        cancel()
        return false
      }

      const dx = clientX - state.startX
      const dy = clientY - state.startY
      state.lastY = clientY

      if (state.phase === 'undecided') {
        if (hasNonEmptySelection() || hasTextareaSelection(opts.textareaRef.current)) {
          state.phase = 'cancelled'
          return false
        }
        const slopPx = opts.slopPx ?? DEFAULT_PULL_SEND_SLOP_PX
        const absX = Math.abs(dx)
        const absY = Math.abs(dy)
        if (absX < slopPx && absY < slopPx) return false

        const axisRatio = opts.axisRatio ?? DEFAULT_PULL_SEND_AXIS_RATIO
        if (dy <= -slopPx && absY >= absX * axisRatio) {
          state.phase = 'pulling'
          state.lockY = state.startY - slopPx
          opts.shellRef.current?.classList.add('is-pulling')
          setPulling(true)
        } else {
          state.phase = 'cancelled'
          return false
        }
      }

      const pullPx = Math.max(0, state.lockY - clientY)
      const thresholdPx = opts.thresholdPx ?? DEFAULT_PULL_SEND_THRESHOLD_PX
      const cancelThresholdPx = Math.min(
        thresholdPx,
        opts.cancelThresholdPx ?? DEFAULT_PULL_SEND_CANCEL_THRESHOLD_PX,
      )
      const maxVisualPx = opts.maxVisualOffsetPx ?? DEFAULT_PULL_SEND_MAX_VISUAL_PX

      const visualY = computePullVisualOffset(pullPx, maxVisualPx)
      const progress = Math.min(1, pullPx / Math.max(1, thresholdPx))
      scheduleVisualFrame(visualY, progress)

      const nextArmed = state.armed ? pullPx >= cancelThresholdPx : pullPx >= thresholdPx
      if (nextArmed !== state.armed) {
        state.armed = nextArmed
        setArmed(nextArmed)
        opts.onArmedChange?.(nextArmed)
      }
      return true
    }

    const handleNativeTouchMove = (event: TouchEvent): void => {
      if (gestureRef.current.phase === 'idle' || gestureRef.current.phase === 'cancelled') return
      if (event.touches.length !== 1) {
        cancel()
        return
      }
      const touch = event.touches[0]
      if (!touch) return
      if (movePointer(touch.clientX, touch.clientY) && event.cancelable) {
        event.preventDefault()
      }
    }

    const onTouchStart = (event: ReactTouchEvent<HTMLElement>): void => {
      const opts = optionsRef.current
      if (!opts.enabled || composingRef.current) return
      if (event.touches.length !== 1) {
        cancel()
        return
      }
      if (hasActiveModalDialog() || hasNonEmptySelection() || hasTextareaSelection(opts.textareaRef.current)) {
        return
      }
      const shellEl = opts.shellRef.current ?? event.currentTarget
      const fromHandle = isTargetInsidePullHandle(event.target, shellEl)
      if (!fromHandle) {
        if (shouldIgnoreTarget(event.target, shellEl)) return
        if (hasUnscrolledVerticalContainer(event.target, shellEl)) return
      }

      const touch = event.touches[0]
      if (!touch) return
      gestureRef.current = {
        phase: 'undecided',
        startX: touch.clientX,
        startY: touch.clientY,
        lockY: touch.clientY,
        lastY: touch.clientY,
        armed: false,
      }
    }

    const onTouchMove = (event: ReactTouchEvent<HTMLElement>): void => {
      if (nativeAttachedRef.current) return
      if (gestureRef.current.phase === 'idle' || gestureRef.current.phase === 'cancelled') return
      if (event.touches.length !== 1) {
        cancel()
        return
      }
      const touch = event.touches[0]
      if (!touch) return
      movePointer(touch.clientX, touch.clientY)
    }

    const onTouchEnd = (event: ReactTouchEvent<HTMLElement>): void => {
      const state = gestureRef.current
      if (state.phase !== 'pulling') {
        gestureRef.current = createInitialState()
        return
      }
      const opts = optionsRef.current
      const endTouch = event.changedTouches[0]
      const endY = endTouch !== undefined ? endTouch.clientY : state.lastY
      const pullPx = Math.max(0, state.lockY - endY)
      const thresholdPx = opts.thresholdPx ?? DEFAULT_PULL_SEND_THRESHOLD_PX
      const cancelThresholdPx = Math.min(
        thresholdPx,
        opts.cancelThresholdPx ?? DEFAULT_PULL_SEND_CANCEL_THRESHOLD_PX,
      )
      const shouldSend =
        opts.enabled &&
        !composingRef.current &&
        !hasActiveModalDialog() &&
        (state.armed ? pullPx >= cancelThresholdPx : pullPx >= thresholdPx)

      resetGesture()
      if (shouldSend) {
        opts.onTriggerSend()
      }
    }

    return {
      handleNativeTouchMove,
      bind: {
        onTouchStart,
        onTouchMove,
        onTouchEnd,
        onTouchCancel: cancel,
      },
    }
  }, [])

  useEffect(() => {
    const el = options.shellRef.current
    if (!el) {
      nativeAttachedRef.current = false
      return
    }
    nativeAttachedRef.current = true
    el.addEventListener('touchmove', handlers.handleNativeTouchMove, { passive: false })
    return () => {
      el.removeEventListener('touchmove', handlers.handleNativeTouchMove)
      nativeAttachedRef.current = false
    }
  }, [handlers.handleNativeTouchMove, options.shellRef])

  return {
    pulling,
    armed,
    bind: handlers.bind,
  }
}
