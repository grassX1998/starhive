import { useEffect, useRef, useState } from 'react'

import { isPageHidden, subscribePageVisibility } from '../lib/pageLifecycle'

export interface UseVisibleIntervalOptions {
  /** 页面从后台切回前台时是否立即补刷一次，默认 `true`。 */
  immediateOnResume?: boolean
}

/**
 * 可见性感知定时器 Hook：
 * - 页面可见且 `intervalMs !== null` 时运行 `setInterval`；
 * - 页面进入后台（`document.visibilityState !== 'visible'` 或收到 Android 后台回调）时立即停转，后台零空转；
 * - 切回前台瞬间立即补刷一次并恢复周期执行。
 */
export function useVisibleInterval(
  callback: () => void,
  intervalMs: number | null,
  options?: UseVisibleIntervalOptions,
): void {
  const callbackRef = useRef(callback)
  callbackRef.current = callback
  const immediateOnResume = options?.immediateOnResume ?? true

  useEffect(() => {
    if (intervalMs === null) return
    let timer: ReturnType<typeof setInterval> | null = null

    const stop = (): void => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }

    const start = (): void => {
      if (timer !== null) return
      timer = setInterval(() => {
        callbackRef.current()
      }, intervalMs)
    }

    if (!isPageHidden()) {
      start()
    }

    const unsub = subscribePageVisibility(hidden => {
      if (hidden) {
        stop()
      } else {
        if (immediateOnResume) callbackRef.current()
        start()
      }
    })

    return () => {
      stop()
      unsub()
    }
  }, [intervalMs, immediateOnResume])
}

/**
 * 可见性感知的自适应相对时间时钟（用于 HostAgentMessageList）：
 * - 最新消息 <1 分钟时每 1s 刷新，<1 小时每 30s，更久每 60s；
 * - 页面不可见时彻底停止定时，切回前台瞬间补刷一次。
 */
export function useVisibleRelativeClock(latestAtIso: string | undefined): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (latestAtIso === undefined) return
    let timer: ReturnType<typeof setTimeout> | null = null

    const stop = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }

    const schedule = (): void => {
      stop()
      if (isPageHidden()) return
      const parsed = Date.parse(latestAtIso)
      const ageMs = Number.isNaN(parsed) ? 60_000 : Math.max(0, Date.now() - parsed)
      const delay = ageMs < 60_000 ? 1_000 : ageMs < 3_600_000 ? 30_000 : 60_000
      timer = setTimeout(() => {
        timer = null
        setNow(Date.now())
      }, delay)
    }

    schedule()
    const unsub = subscribePageVisibility(hidden => {
      if (hidden) {
        stop()
      } else {
        setNow(Date.now())
      }
    })

    return () => {
      stop()
      unsub()
    }
  }, [latestAtIso, now])

  return now
}
