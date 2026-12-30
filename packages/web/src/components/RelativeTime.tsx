import { useSyncExternalStore, type ReactNode } from 'react'

import { formatMessageRelativeTime, relativeTime } from '../copy'
import { isPageHidden, subscribePageVisibility } from '../lib/pageLifecycle'

const TICK_INTERVAL_MS = 30_000
const listeners = new Set<() => void>()
let currentTick = Date.now()
let tickerId: ReturnType<typeof setInterval> | null = null
let unsubVisibility: (() => void) | null = null

function notifyAll(): void {
  currentTick = Date.now()
  for (const cb of listeners) cb()
}

function startTicker(): void {
  if (tickerId !== null || isPageHidden() || listeners.size === 0) return
  tickerId = setInterval(notifyAll, TICK_INTERVAL_MS)
}

function stopTicker(): void {
  if (tickerId !== null) {
    clearInterval(tickerId)
    tickerId = null
  }
}

function subscribeRelativeClock(listener: () => void): () => void {
  listeners.add(listener)
  if (unsubVisibility === null) {
    currentTick = Date.now()
    unsubVisibility = subscribePageVisibility(hidden => {
      if (hidden) {
        stopTicker()
      } else {
        notifyAll()
        startTicker()
      }
    })
  }
  startTicker()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      stopTicker()
      unsubVisibility?.()
      unsubVisibility = null
    }
  }
}

function getRelativeClockSnapshot(): number {
  return currentTick
}

function subscribeNoop(): () => void {
  return () => undefined
}

/**
 * 叶子级相对时间组件：
 * - 未显式传入 `now` 时订阅模块级共享 30s 时钟，仅重渲染本叶子节点而非整棵 App 树；
 * - 显式传入 `now`（如单测固定时间）时不订阅定时器，保持确定性渲染。
 */
export function RelativeTime(props: {
  timestamp: string | null
  variant?: 'relative' | 'message'
  now?: number
  className?: string
  prefix?: string
}): ReactNode {
  const tickedNow = useSyncExternalStore(
    props.now !== undefined ? subscribeNoop : subscribeRelativeClock,
    props.now !== undefined ? () => props.now! : getRelativeClockSnapshot,
    props.now !== undefined ? () => props.now! : getRelativeClockSnapshot,
  )
  const effectiveNow = props.now ?? tickedNow
  const text =
    props.variant === 'message'
      ? props.timestamp !== null
        ? formatMessageRelativeTime(props.timestamp, effectiveNow)
        : null
      : relativeTime(props.timestamp, effectiveNow)
  if (text === null) return null
  const content = props.prefix !== undefined ? `${props.prefix}${text}` : text
  if (props.className !== undefined) {
    return <span className={props.className}>{content}</span>
  }
  return content
}
