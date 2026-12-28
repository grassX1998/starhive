import type {
  BotTelemetryDismissResponse,
  BotTelemetryPromoteToPlanResponse,
  TelemetryFindingInboxItem,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { BotRpcClient } from '../../../conn/botClient'
import type { ConnectionEvent } from '../../../conn/types'
import { useVisibilityRefresh } from '../../../hooks/useVisibilityRefresh'

export interface BotTelemetryConnection {
  bot: Pick<BotRpcClient, 'telemetry'>
  subscribe?: (listener: (event: ConnectionEvent) => void) => () => void
}

export interface UseBotTelemetryResult {
  items: TelemetryFindingInboxItem[]
  loading: boolean
  error: string | null
  busyFingerprints: ReadonlySet<string>
  clearError: () => void
  refresh: () => Promise<TelemetryFindingInboxItem[]>
  promoteToPlan: (
    fingerprint: string,
    projectPath?: string,
  ) => Promise<BotTelemetryPromoteToPlanResponse | null>
  dismiss: (fingerprint: string, reason?: string) => Promise<BotTelemetryDismissResponse | null>
}

function formatError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err)).trim()
  return msg.length > 0 ? msg : '操作失败，请稍后重试'
}

/**
 * 归属 Bot Tier 1 遥测聚合观测状态 Hook：
 * - 通过 `bot.rpc` (`telemetry.list` / `telemetry.promoteToPlan` / `telemetry.dismiss`) 读写聚合观测项；
 * - 升级为 Plan Task 或永久忽略后实时更新本地列表，并触发 `onBoardMutated` 刷新状态板与子任务列表。
 */
export function useBotTelemetry(
  connection: BotTelemetryConnection | null | undefined,
  botId: string | null | undefined,
  ready = true,
  options?: {
    onBoardMutated?: () => void
    onToast?: (message: string) => void
  },
): UseBotTelemetryResult {
  const [items, setItems] = useState<TelemetryFindingInboxItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyFingerprints, setBusyFingerprints] = useState<Set<string>>(() => new Set())

  const genRef = useRef(0)
  const onBoardMutatedRef = useRef(options?.onBoardMutated)
  const onToastRef = useRef(options?.onToast)
  onBoardMutatedRef.current = options?.onBoardMutated
  onToastRef.current = options?.onToast

  const hasClient =
    connection !== null &&
    connection !== undefined &&
    typeof connection.bot?.telemetry?.list === 'function'

  useEffect(() => {
    genRef.current += 1
    setItems([])
    setError(null)
    setBusyFingerprints(new Set())
  }, [botId])

  const refresh = useCallback(async (): Promise<TelemetryFindingInboxItem[]> => {
    if (!hasClient || !botId) return []
    const gen = genRef.current
    setLoading(true)
    try {
      const res = await connection.bot.telemetry.list(botId)
      if (gen !== genRef.current) return []
      setItems(res.items)
      setError(null)
      return res.items
    } catch (err) {
      if (gen === genRef.current) {
        setError(formatError(err))
      }
      return []
    } finally {
      if (gen === genRef.current) setLoading(false)
    }
  }, [botId, connection, hasClient])

  useEffect(() => {
    if (!hasClient || !botId || !ready) return
    void refresh()
    if (typeof connection?.subscribe !== 'function') return
    return connection.subscribe(event => {
      if (event.type === 'state' && event.state === 'open') {
        void refresh()
      }
    })
  }, [botId, connection, hasClient, ready, refresh])

  useVisibilityRefresh(hasClient && Boolean(botId) && ready, () => {
    void refresh()
  })

  const setBusy = useCallback((fingerprint: string, busy: boolean) => {
    setBusyFingerprints(prev => {
      const has = prev.has(fingerprint)
      if (busy === has) return prev
      const next = new Set(prev)
      if (busy) next.add(fingerprint)
      else next.delete(fingerprint)
      return next
    })
  }, [])

  const promoteToPlan = useCallback(
    async (
      fingerprint: string,
      projectPath?: string,
    ): Promise<BotTelemetryPromoteToPlanResponse | null> => {
      if (!hasClient || !botId) return null
      setBusy(fingerprint, true)
      setError(null)
      try {
        const res = await connection.bot.telemetry.promoteToPlan(botId, {
          fingerprint,
          ...(projectPath !== undefined ? { projectPath } : {}),
        })
        setItems(prev => prev.filter(item => item.fingerprint !== fingerprint))
        onToastRef.current?.(
          res.reused ? '已复用现有只读 Plan Task' : '已升级为只读 Plan Task，请前往子任务列表审阅',
        )
        onBoardMutatedRef.current?.()
        void refresh()
        return res
      } catch (err) {
        const msg = formatError(err)
        setError(msg)
        onToastRef.current?.(`升级为 Plan Task 失败：${msg}`)
        return null
      } finally {
        setBusy(fingerprint, false)
      }
    },
    [botId, connection, hasClient, refresh, setBusy],
  )

  const dismiss = useCallback(
    async (fingerprint: string, reason?: string): Promise<BotTelemetryDismissResponse | null> => {
      if (!hasClient || !botId) return null
      setBusy(fingerprint, true)
      setError(null)
      try {
        const res = await connection.bot.telemetry.dismiss(botId, {
          fingerprint,
          ...(reason !== undefined ? { reason } : {}),
        })
        setItems(prev => prev.filter(item => item.fingerprint !== fingerprint))
        onToastRef.current?.('已永久忽略该指纹，后续同类遥测不再回流')
        onBoardMutatedRef.current?.()
        void refresh()
        return res
      } catch (err) {
        const msg = formatError(err)
        setError(msg)
        onToastRef.current?.(`忽略指纹失败：${msg}`)
        return null
      } finally {
        setBusy(fingerprint, false)
      }
    },
    [botId, connection, hasClient, refresh, setBusy],
  )

  const clearError = useCallback(() => {
    setError(null)
  }, [])

  return {
    items,
    loading,
    error,
    busyFingerprints,
    clearError,
    refresh,
    promoteToPlan,
    dismiss,
  }
}
