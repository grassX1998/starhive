import type {
  HostAgentCompressResponse,
  HostAgentQueueItem,
  HostAgentSendOutcome,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { CHAT_UI } from '../../copy'
import { newClientMessageId } from '../chat/composerUtils'
import { formatTokenCount } from '../chat/formatTokens'

/** 按后端返回的 `compressedCount` 与 `estimatedTokens` 统一格式化手动压缩 Toast 文案。 */
export function formatHostCompressToast(res: HostAgentCompressResponse): string {
  if (res.compressedCount === 0) return '当前已是最新压缩状态，无需压缩'
  if (res.compressedCount !== undefined && res.compressedCount > 0) {
    return `已压缩上下文（新增 ${res.compressedCount} 段），当前约 ${formatTokenCount(res.compression.estimatedTokens)} tokens`
  }
  return `已压缩上下文，当前约 ${formatTokenCount(res.compression.estimatedTokens)} tokens`
}

export interface QuickQueueSendOptions {
  delivery: 'queue'
  clientMessageId: string
}

/** 生成跨 Bot / 急件抽屉等统一走队列的发送参数（自动带幂等 clientMessageId）。 */
export function createQueueSendOptions(): QuickQueueSendOptions {
  return { delivery: 'queue', clientMessageId: newClientMessageId() }
}

/** 结合当前会话 `queueSupported` 构造快捷发送参数；旧端不支持队列时省略 `delivery`。 */
export function buildQuickQueueSendOptions(
  queueSupported: boolean,
): QuickQueueSendOptions | undefined {
  return queueSupported ? createQueueSendOptions() : undefined
}

/** 为 HostAgentStopBanner「继续」按钮构造防连点去重键。 */
export function continueQueueKey(seq: number): string {
  return `continue:${seq}`
}

export interface QuickSendBatchToastLabels {
  singleStarted?: string
  singleQueued?: string
  allStarted?: (count: number) => string
  allQueued?: (count: number) => string
  mixed?: (started: number, queued: number) => string
}

/** 按后端返回的 `outcome` 列表统一格式化快捷确认/批量发送的 Toast 文案。 */
export function formatQuickSendBatchToast(
  outcomes: readonly (HostAgentSendOutcome | undefined)[],
  labels?: QuickSendBatchToastLabels,
): string | null {
  if (outcomes.length === 0) return null
  let queuedCount = 0
  for (const outcome of outcomes) {
    if (outcome === 'queued') queuedCount += 1
  }
  const startedCount = outcomes.length - queuedCount
  if (outcomes.length === 1) {
    if (queuedCount === 1) return labels?.singleQueued ?? CHAT_UI.sendQueued
    return labels?.singleStarted ?? labels?.allStarted?.(1) ?? '已按推荐确认 1 项'
  }
  if (queuedCount === 0) {
    return labels?.allStarted?.(startedCount) ?? `已按推荐确认 ${startedCount} 项`
  }
  if (startedCount === 0) {
    return (
      labels?.allQueued?.(queuedCount) ??
      `已将 ${queuedCount} 项推荐确认加入排队，当前轮结束后自动执行`
    )
  }
  return (
    labels?.mixed?.(startedCount, queuedCount) ??
    `已发送 ${startedCount} 项，其余 ${queuedCount} 项已自动加入排队`
  )
}

interface QueuedEntry {
  clientMessageId: string
  seenInQueue: boolean
}

export interface UseQueuedConfirmationsResult {
  queuedIds: ReadonlySet<string>
  markQueued: (key: string, clientMessageId: string) => void
  clearQueued: () => void
}

/**
 * 维护「已排队快捷确认项 / 继续按钮 ↔ clientMessageId」本地映射并与 `session.queue` 联动：
 * - 入队后立即展示「已排队」防连点；
 * - 若用户在队列条取消该条，该 `clientMessageId` 从 `queue` 消失后自动释放，按钮恢复可点击；
 * - 若正常出队执行，后端同步调用 `markReplied` 消解待确认项，不会出现闪烁。
 */
export function useQueuedConfirmations(
  queue: readonly HostAgentQueueItem[],
  scopeKey: string,
  isRunning: boolean,
): UseQueuedConfirmationsResult {
  const [queuedMap, setQueuedMap] = useState<Record<string, QueuedEntry>>({})
  const queueIdsRef = useRef<Set<string>>(new Set())

  const currentQueueIds = useMemo(() => new Set(queue.map(item => item.clientMessageId)), [queue])
  queueIdsRef.current = currentQueueIds

  useEffect(() => {
    setQueuedMap({})
  }, [scopeKey])

  useEffect(() => {
    setQueuedMap(prev => {
      const keys = Object.keys(prev)
      if (keys.length === 0) return prev
      if (!isRunning && queue.length === 0) return {}

      let changed = false
      const next: Record<string, QueuedEntry> = {}
      for (const key of keys) {
        const entry = prev[key]!
        if (currentQueueIds.has(entry.clientMessageId)) {
          if (entry.seenInQueue) {
            next[key] = entry
          } else {
            next[key] = { ...entry, seenInQueue: true }
            changed = true
          }
        } else if (entry.seenInQueue) {
          // 曾在队列中出现，如今已离开（被用户取消或已出队执行）
          changed = true
        } else {
          // 刚入队尚未收到 WS `queue` 推送，暂保留占位
          next[key] = entry
        }
      }
      return changed ? next : prev
    })
  }, [currentQueueIds, isRunning, queue.length])

  const markQueued = useCallback((key: string, clientMessageId: string): void => {
    const seenInQueue = queueIdsRef.current.has(clientMessageId)
    setQueuedMap(prev => ({
      ...prev,
      [key]: { clientMessageId, seenInQueue },
    }))
  }, [])

  const clearQueued = useCallback((): void => {
    setQueuedMap(prev => (Object.keys(prev).length === 0 ? prev : {}))
  }, [])

  const queuedIds = useMemo<ReadonlySet<string>>(() => new Set(Object.keys(queuedMap)), [queuedMap])

  return { queuedIds, markQueued, clearQueued }
}
