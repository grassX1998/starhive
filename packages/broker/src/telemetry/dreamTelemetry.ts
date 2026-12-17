import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { MemoryDreamTrack } from '@starhive/protocol'

import { atomicWriteFileSync } from '../shared/atomicFs.js'
import { readTelemetryWatermark } from './clusterGate.js'
import { readSessionDigests } from './sessionDigest.js'

export const MAX_DREAM_SCHEDULE_TELEMETRY_EVENTS = 100

export type DreamScheduleTrigger =
  | 'turn_idle'
  | 'startup_reconcile'
  | 'silent_activity'
  | 'after_compression'

export type DreamScheduleOutcome =
  | 'scheduled'
  | 'ran'
  | 'skipped'
  | 'deferred'
  | 'aborted'
  | 'failed'

export interface DreamScheduleTelemetryEvent {
  at: string
  scope: string
  trigger: DreamScheduleTrigger
  outcome: DreamScheduleOutcome
  track?: MemoryDreamTrack | null
  reason?: string
  nextPlannedAt?: string
  pendingSilentCount?: number
  idleMs?: number
}

export function dreamScheduleTelemetryPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'telemetry', 'dream-schedule.jsonl')
}

export function readDreamScheduleTelemetry(
  brokerRoot: string,
  limit = MAX_DREAM_SCHEDULE_TELEMETRY_EVENTS,
): DreamScheduleTelemetryEvent[] {
  const file = dreamScheduleTelemetryPath(brokerRoot)
  if (!existsSync(file)) return []
  try {
    const raw = readFileSync(file, 'utf8')
    const events: DreamScheduleTelemetryEvent[] = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = JSON.parse(trimmed) as Partial<DreamScheduleTelemetryEvent>
        if (
          typeof parsed.at === 'string' &&
          typeof parsed.scope === 'string' &&
          typeof parsed.trigger === 'string' &&
          typeof parsed.outcome === 'string'
        ) {
          events.push({
            at: parsed.at,
            scope: parsed.scope,
            trigger: parsed.trigger as DreamScheduleTrigger,
            outcome: parsed.outcome as DreamScheduleOutcome,
            ...(parsed.track !== undefined ? { track: parsed.track } : {}),
            ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
            ...(typeof parsed.nextPlannedAt === 'string'
              ? { nextPlannedAt: parsed.nextPlannedAt }
              : {}),
            ...(typeof parsed.pendingSilentCount === 'number'
              ? { pendingSilentCount: parsed.pendingSilentCount }
              : {}),
            ...(typeof parsed.idleMs === 'number' ? { idleMs: parsed.idleMs } : {}),
          })
        }
      } catch {
        // 忽略损坏单行，保持其余记录可读
      }
    }
    const maxItems = Math.max(1, Math.trunc(limit))
    return events.slice(-maxItems)
  } catch {
    return []
  }
}

/** 原子滚动写入 Dreaming 调度轨迹（仅记录枚举/计数/时间戳，严禁包含对话内容或敏感信息）。 */
export function appendDreamScheduleTelemetry(
  brokerRoot: string,
  event: DreamScheduleTelemetryEvent,
): void {
  const dir = join(brokerRoot, 'state', 'telemetry')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const existing = readDreamScheduleTelemetry(brokerRoot, MAX_DREAM_SCHEDULE_TELEMETRY_EVENTS)
  const sanitized: DreamScheduleTelemetryEvent = {
    at: event.at,
    scope: event.scope,
    trigger: event.trigger,
    outcome: event.outcome,
    ...(event.track !== undefined ? { track: event.track } : {}),
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
    ...(event.nextPlannedAt !== undefined ? { nextPlannedAt: event.nextPlannedAt } : {}),
    ...(event.pendingSilentCount !== undefined
      ? { pendingSilentCount: event.pendingSilentCount }
      : {}),
    ...(event.idleMs !== undefined ? { idleMs: Math.max(0, Math.trunc(event.idleMs)) } : {}),
  }
  const next = [...existing, sanitized].slice(-MAX_DREAM_SCHEDULE_TELEMETRY_EVENTS)
  const body = `${next.map(item => JSON.stringify(item)).join('\n')}\n`
  atomicWriteFileSync(dreamScheduleTelemetryPath(brokerRoot), body, 0o600)
}

/** 0-Token 检查是否存在尚未被遥测 Phase 2 水位消费的新增 SessionTelemetryDigest。 */
export function hasUnconsumedTelemetryDigests(brokerRoot: string): boolean {
  const digests = readSessionDigests(brokerRoot)
  if (digests.length === 0) return false
  const wm = readTelemetryWatermark(brokerRoot)
  const wmMs = wm.lastDigestUpdatedAt ? Date.parse(wm.lastDigestUpdatedAt) : Number.NaN
  if (!Number.isFinite(wmMs)) return true
  return digests.some(d => {
    const ts = Date.parse(d.updatedAt)
    return !Number.isFinite(ts) || ts > wmMs
  })
}
