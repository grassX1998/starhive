import type { HostAgentScope } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { hostIdForScope } from './store.js'

const MAX_EVENTS_PER_BATCH = 32

export interface HostControlEvent {
  scope: HostAgentScope
  source:
    | 'task.completed'
    | 'task.error'
    | 'task.decision_needed'
    | 'task.ci_failed'
    | 'task.pr_merged'
    | 'task.delivery_paused'
    | 'proposal.created'
    | 'cron.failed'
    | 'cron.reported'
  summary: string
  dedupeKey?: string
  at: string
}

export interface HostEventBatch {
  hostId: string
  scope: HostAgentScope
  events: HostControlEvent[]
}

export interface HostEventBusOptions {
  coalesceWindowMs?: number
  logger?: Logger
  onFlush: (batch: HostEventBatch) => void | Promise<void>
}

interface PendingBucket {
  scope: HostAgentScope
  events: HostControlEvent[]
  seenDedupeKeys: Set<string>
  timer: NodeJS.Timeout | null
}

/**
 * 确定性事件总线（0 Token）：
 * 将来自 ChatManager / DeliveryAutopilot / CronScheduler 的高频状态变化
 * 按作用域防抖合并（默认 3s 窗口，单批上限 32 条），聚合成单个批量事件包再唤醒对应 Host Agent。
 */
export class HostEventBus {
  private readonly windowMs: number
  private readonly logger: Logger
  private readonly onFlush: (batch: HostEventBatch) => void | Promise<void>
  private readonly buckets = new Map<string, PendingBucket>()
  private paused = false
  private stopped = false

  constructor(options: HostEventBusOptions) {
    this.windowMs = Math.max(0, options.coalesceWindowMs ?? 3_000)
    this.logger = options.logger ?? silentLogger
    this.onFlush = options.onFlush
  }

  publish(event: HostControlEvent): void {
    if (this.stopped) return
    const hostId = hostIdForScope(event.scope)
    const existing = this.buckets.get(hostId)
    if (existing !== undefined) {
      if (event.dedupeKey !== undefined && existing.seenDedupeKeys.has(event.dedupeKey)) {
        return
      }
      if (event.dedupeKey !== undefined) existing.seenDedupeKeys.add(event.dedupeKey)
      if (existing.events.length < MAX_EVENTS_PER_BATCH) {
        existing.events.push(event)
      }
      return
    }

    const seenDedupeKeys = new Set<string>()
    if (event.dedupeKey !== undefined) seenDedupeKeys.add(event.dedupeKey)
    let timer: NodeJS.Timeout | null = null
    if (!this.paused) {
      timer = setTimeout(() => {
        this.flushNow(hostId)
      }, this.windowMs)
      if (typeof timer.unref === 'function') timer.unref()
    }

    this.buckets.set(hostId, {
      scope: event.scope,
      events: [event],
      seenDedupeKeys,
      timer,
    })
  }

  /** 进入排空期：暂停新/已有防抖定时器触发唤醒，继续收容事件等待持久化落盘。 */
  pause(): void {
    this.paused = true
    for (const bucket of this.buckets.values()) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer)
        bucket.timer = null
      }
    }
  }

  flushNow(hostId: string): void {
    const bucket = this.buckets.get(hostId)
    if (bucket === undefined) return
    if (bucket.timer !== null) clearTimeout(bucket.timer)
    this.buckets.delete(hostId)
    if (this.stopped || this.paused || bucket.events.length === 0) return
    void Promise.resolve(
      this.onFlush({
        hostId,
        scope: bucket.scope,
        events: bucket.events,
      }),
    ).catch(error => {
      this.logger.warn(`hostEventBus flush failed (${hostId}): ${String(error)}`)
    })
  }

  /** 停止事件总线并返回尚未 flush 的所有防抖批次，供停机前原子落盘。 */
  drainAndStop(): HostEventBatch[] {
    this.stopped = true
    this.paused = true
    const batches: HostEventBatch[] = []
    for (const [hostId, bucket] of this.buckets) {
      if (bucket.timer !== null) clearTimeout(bucket.timer)
      if (bucket.events.length > 0) {
        batches.push({ hostId, scope: bucket.scope, events: [...bucket.events] })
      }
    }
    this.buckets.clear()
    return batches
  }

  stop(): void {
    this.drainAndStop()
  }
}

export function formatEventBatchSummary(events: readonly HostControlEvent[]): string {
  if (events.length === 1) {
    const e = events[0]!
    return `[${e.source}] ${e.summary}`
  }
  return events.map((e, i) => `${i + 1}. [${e.source}] ${e.summary}`).join('\n')
}
