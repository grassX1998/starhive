import { useEffect, useRef } from 'react'

import { useVisibleInterval } from './useVisibleInterval'

export const DEFAULT_DEVICES_METRICS_SYNC_MS = 10_000

export interface UseDevicesMetricsSyncOptions {
  /** 「节点与项目」视图是否处于激活/打开状态。 */
  active: boolean
  /** 当前 WS 连接阶段；为 `'open'` 时直接消费 Broker 推送的 `device.status`，不开多余定时轮询。 */
  connectionPhase: string
  /** 轻量 O(1) 拉取 Broker 内存中的 `/api/devices`。 */
  onRefreshDevices?: () => void
  /** 切入视图时两次主动补拉的最小间隔，默认 10s。 */
  minGapMs?: number
  /** WS 非 open 时的可见期兜底同步周期，默认 10s。 */
  pollMs?: number
}

/**
 * 节点资源指标的按需与省电同步 Hook：
 * - WS `open` 时不启动定时器，直接吃 Broker 推送的 `device.status`（每 10s）；
 * - 每次进入/打开「节点与项目」视图时，若 WS 非 open 或距上次同步超过 10s，按需补拉一次 `GET /api/devices`；
 * - 仅在视图激活、WS 非 open 且页面可见时通过 `useVisibleInterval` 每 10s 兜底，离开视图或切后台立即停转。
 */
export function useDevicesMetricsSync({
  active,
  connectionPhase,
  onRefreshDevices,
  minGapMs = DEFAULT_DEVICES_METRICS_SYNC_MS,
  pollMs = DEFAULT_DEVICES_METRICS_SYNC_MS,
}: UseDevicesMetricsSyncOptions): void {
  const prevActiveRef = useRef(false)
  const lastSyncAtRef = useRef(0)
  const refreshRef = useRef(onRefreshDevices)
  refreshRef.current = onRefreshDevices

  useEffect(() => {
    const wasActive = prevActiveRef.current
    prevActiveRef.current = active
    if (!active || wasActive) return
    if (refreshRef.current === undefined) return
    const now = Date.now()
    if (connectionPhase !== 'open' || now - lastSyncAtRef.current >= minGapMs) {
      lastSyncAtRef.current = now
      refreshRef.current()
    }
  }, [active, connectionPhase, minGapMs])

  const shouldPoll = active && connectionPhase !== 'open' && onRefreshDevices !== undefined
  useVisibleInterval(
    () => {
      lastSyncAtRef.current = Date.now()
      refreshRef.current?.()
    },
    shouldPoll ? pollMs : null,
  )
}
