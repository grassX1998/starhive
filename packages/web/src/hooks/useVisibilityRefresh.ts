import { useEffect, useRef } from 'react'

export const DEFAULT_VISIBILITY_REFRESH_MIN_INTERVAL_MS = 5_000

/**
 * 页面切回前台（`visibilitychange` → `visible`）时的节流补拉 Hook：
 * - 默认 5s 内至多触发一次，防止频繁切页引发 RPC 风暴；
 * - 持有最新 `onRefresh` 引用，不因回调变更反复解绑/绑定事件监听器。
 */
export function useVisibilityRefresh(
  enabled: boolean,
  onRefresh: () => void,
  minIntervalMs = DEFAULT_VISIBILITY_REFRESH_MIN_INTERVAL_MS,
): void {
  const onRefreshRef = useRef(onRefresh)
  onRefreshRef.current = onRefresh
  const lastTriggeredAtRef = useRef(0)

  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return
    const handleVisibility = (): void => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastTriggeredAtRef.current < minIntervalMs) return
      lastTriggeredAtRef.current = now
      onRefreshRef.current()
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [enabled, minIntervalMs])
}
