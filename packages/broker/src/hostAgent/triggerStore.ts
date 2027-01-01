import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  taskTriggerRecordSchema,
  taskTriggerRunRecordSchema,
  taskTriggerTargetKey,
  type TaskTriggerCategory,
  type TaskTriggerRecord,
  type TaskTriggerRunRecord,
  type TaskTriggerStatus,
} from '@starhive/protocol'

import { atomicWriteFileSync, atomicWriteJsonSync } from '../shared/atomicFs.js'

const MAX_TERMINAL_TRIGGERS = 200
const MAX_RUN_RECORDS = 500
export const TERMINAL_TRIGGER_RETENTION_MS = 3 * 24 * 60 * 60 * 1000

export function isActiveTriggerStatus(status: TaskTriggerStatus): boolean {
  return status === 'pending' || status === 'delayed' || status === 'firing'
}

export function normalizeTriggerTaintSources(
  ...lists: ReadonlyArray<readonly string[] | undefined>
): string[] {
  const out: string[] = []
  for (const list of lists) {
    if (list === undefined) continue
    for (const raw of list) {
      const trimmed = raw.trim().slice(0, 256)
      if (trimmed.length > 0 && !out.includes(trimmed)) {
        out.push(trimmed)
        if (out.length >= 50) return out
      }
    }
  }
  return out
}

export function normalizeTriggerAutoChainDepth(raw?: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  const val = Math.trunc(raw)
  return val > 0 ? Math.min(10, val) : undefined
}

export function triggerWakeSecurityFields(trigger: TaskTriggerRecord): {
  taintSources?: readonly string[]
  autoChainDepth?: number
} {
  return {
    ...(trigger.taintSources !== undefined && trigger.taintSources.length > 0
      ? { taintSources: [...trigger.taintSources] }
      : {}),
    ...(trigger.autoChainDepth !== undefined && trigger.autoChainDepth > 0
      ? { autoChainDepth: trigger.autoChainDepth }
      : {}),
  }
}

export function isExpiredTerminalTrigger(
  record: TaskTriggerRecord,
  nowMs: number,
  retentionMs = TERMINAL_TRIGGER_RETENTION_MS,
): boolean {
  if (isActiveTriggerStatus(record.status)) return false
  if (retentionMs <= 0) return false
  const primaryMs = Date.parse(record.firedAt ?? record.updatedAt)
  const refMs = Number.isNaN(primaryMs) ? Date.parse(record.createdAt) : primaryMs
  if (Number.isNaN(refMs)) return false
  return nowMs - refMs > retentionMs
}

export function triggerInvolvesChatId(record: TaskTriggerRecord, chatId: string): boolean {
  if (record.ownerChatId === chatId) return true
  if (record.when.kind === 'task_event' && record.when.target.chatId === chatId) return true
  if (record.when.kind === 'task_barrier' && record.when.targets.some(t => t.chatId === chatId)) {
    return true
  }
  const then = record.then
  if (
    (then.kind === 'send_to_task' ||
      then.kind === 'stop_task' ||
      then.kind === 'restart_task' ||
      then.kind === 'archive_task' ||
      then.kind === 'promote_task') &&
    then.target.chatId === chatId
  ) {
    return true
  }
  if (then.kind === 'wake_mission' && then.missionChatId === chatId) {
    return true
  }
  return false
}

/** 提取触发器 `when` 条件引用的所有远端任务目标（带 `deviceId`）。 */
export function extractTriggerRemoteWhenTargets(
  record: TaskTriggerRecord,
): Array<{ deviceId: string; chatId: string }> {
  if (record.when.kind === 'task_event' && record.when.target.deviceId !== undefined) {
    return [{ deviceId: record.when.target.deviceId, chatId: record.when.target.chatId }]
  }
  if (record.when.kind === 'task_barrier') {
    const out: Array<{ deviceId: string; chatId: string }> = []
    const seen = new Set<string>()
    for (const t of record.when.targets) {
      if (t.deviceId === undefined) continue
      const key = `${t.deviceId}\u0000${t.chatId}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ deviceId: t.deviceId, chatId: t.chatId })
    }
    return out
  }
  return []
}

export interface TaskTriggerStoreOptions {
  terminalRetentionMs?: number
  now?: () => Date
}

export class TaskTriggerStore {
  private readonly triggersPath: string
  private readonly runsPath: string
  private readonly terminalRetentionMs: number
  private now: () => Date
  private approxRunLines = 0

  constructor(private readonly dir: string, options?: TaskTriggerStoreOptions) {
    this.triggersPath = join(dir, 'triggers.json')
    this.runsPath = join(dir, 'trigger-runs.jsonl')
    this.terminalRetentionMs = options?.terminalRetentionMs ?? TERMINAL_TRIGGER_RETENTION_MS
    this.now = options?.now ?? (() => new Date())
  }

  bindClock(now: () => Date): void {
    this.now = now
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
  }

  listAll(): TaskTriggerRecord[] {
    if (!existsSync(this.triggersPath)) return []
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.triggersPath, 'utf8'))
    } catch {
      return []
    }
    if (!Array.isArray(raw)) return []
    const out: TaskTriggerRecord[] = []
    for (const item of raw) {
      const parsed = taskTriggerRecordSchema.safeParse(item)
      if (parsed.success) out.push(parsed.data)
    }
    return out
  }

  list(filter?: {
    status?: TaskTriggerStatus | 'active' | 'all'
    chatId?: string
    ownerChatId?: string
    category?: TaskTriggerCategory
    subtaskLinkId?: string
    limit?: number
  }): TaskTriggerRecord[] {
    let items = this.listAll()
    if (filter?.status === 'active') {
      items = items.filter(t => t.status === 'pending' || t.status === 'delayed')
    } else if (filter?.status !== undefined && filter.status !== 'all') {
      items = items.filter(t => t.status === filter.status)
    }
    if (filter?.chatId !== undefined) {
      const targetChatId = filter.chatId
      items = items.filter(t => triggerInvolvesChatId(t, targetChatId))
    }
    if (filter?.ownerChatId !== undefined) {
      items = items.filter(t => t.ownerChatId === filter.ownerChatId)
    }
    if (filter?.category !== undefined) {
      items = items.filter(t => t.category === filter.category)
    }
    if (filter?.subtaskLinkId !== undefined) {
      items = items.filter(t => t.subtaskLinkId === filter.subtaskLinkId)
    }
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    if (filter?.limit !== undefined && filter.limit > 0) {
      return items.slice(0, filter.limit)
    }
    return items
  }

  countRuns(filter: {
    ownerChatId?: string
    category?: TaskTriggerCategory
    outcomes?: readonly TaskTriggerRunRecord['outcome'][]
  }): number {
    const runs = this.listRecentRuns(MAX_RUN_RECORDS)
    let count = 0
    for (const run of runs) {
      if (filter.ownerChatId !== undefined && run.ownerChatId !== filter.ownerChatId) continue
      if (filter.category !== undefined && run.category !== filter.category) continue
      if (filter.outcomes !== undefined && !filter.outcomes.includes(run.outcome)) continue
      count += 1
    }
    return count
  }

  listPending(): TaskTriggerRecord[] {
    return this.listAll().filter(t => t.status === 'pending' || t.status === 'delayed')
  }

  get(triggerId: string): TaskTriggerRecord | null {
    return this.listAll().find(t => t.id === triggerId) ?? null
  }

  findByIdempotencyKey(key: string): TaskTriggerRecord | null {
    return (
      this.listAll().find(t => t.idempotencyKey === key && t.status !== 'cancelled') ?? null
    )
  }

  hasPendingForTarget(chatId: string, deviceId?: string): boolean {
    const key = taskTriggerTargetKey({
      chatId,
      ...(deviceId !== undefined ? { deviceId } : {}),
    })
    return this.listPending().some(record => {
      if (record.then.kind === 'wake_bot') return false
      if (record.when.kind === 'task_event') {
        return taskTriggerTargetKey(record.when.target) === key || record.when.target.chatId === chatId
      }
      if (record.when.kind === 'task_barrier') {
        return record.when.targets.some(
          t => taskTriggerTargetKey(t) === key || t.chatId === chatId,
        )
      }
      return false
    })
  }

  hasActiveRemoteWhenTarget(deviceId: string, chatId: string, excludeTriggerId?: string): boolean {
    return this.listAll().some(record => {
      if (record.id === excludeTriggerId || !isActiveTriggerStatus(record.status)) return false
      return extractTriggerRemoteWhenTargets(record).some(
        t => t.deviceId === deviceId && t.chatId === chatId,
      )
    })
  }

  save(record: TaskTriggerRecord, nowMs?: number): TaskTriggerRecord {
    const parsed = taskTriggerRecordSchema.parse(record)
    const all = this.listAll()
    const idx = all.findIndex(item => item.id === parsed.id)
    if (idx >= 0) {
      all[idx] = parsed
    } else {
      all.push(parsed)
    }
    this.writeAll(all, nowMs)
    return parsed
  }

  update(
    triggerId: string,
    updater: (prev: TaskTriggerRecord) => TaskTriggerRecord,
    nowMs?: number,
  ): TaskTriggerRecord | null {
    const all = this.listAll()
    const idx = all.findIndex(item => item.id === triggerId)
    if (idx < 0) return null
    const updated = taskTriggerRecordSchema.parse(updater(all[idx]!))
    all[idx] = updated
    this.writeAll(all, nowMs)
    return updated
  }

  pruneExpiredTerminals(nowMs = this.now().getTime()): number {
    const all = this.listAll()
    if (all.length === 0) return 0
    const kept = all.filter(
      t => !isExpiredTerminalTrigger(t, nowMs, this.terminalRetentionMs),
    )
    const pruned = all.length - kept.length
    if (pruned > 0) {
      this.writeAll(kept, nowMs)
    }
    return pruned
  }

  private writeAll(items: TaskTriggerRecord[], nowMs = this.now().getTime()): void {
    this.ensureDir()
    const active = items.filter(t => isActiveTriggerStatus(t.status))
    const terminal = items
      .filter(
        t =>
          !isActiveTriggerStatus(t.status) &&
          !isExpiredTerminalTrigger(t, nowMs, this.terminalRetentionMs),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_TERMINAL_TRIGGERS)
    atomicWriteJsonSync(this.triggersPath, [...active, ...terminal], 0o600)
  }

  appendRun(record: TaskTriggerRunRecord): void {
    const parsed = taskTriggerRunRecordSchema.parse(record)
    this.ensureDir()
    appendFileSync(this.runsPath, `${JSON.stringify(parsed)}\n`, { mode: 0o600 })
    this.approxRunLines += 1
    if (this.approxRunLines > MAX_RUN_RECORDS + 50) {
      this.trimRuns()
    }
  }

  listRecentRuns(limit = 20): TaskTriggerRunRecord[] {
    if (!existsSync(this.runsPath)) return []
    let raw: string
    try {
      raw = readFileSync(this.runsPath, 'utf8')
    } catch {
      return []
    }
    const lines = raw.split('\n').filter(Boolean)
    this.approxRunLines = lines.length
    const out: TaskTriggerRunRecord[] = []
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
      try {
        const parsed = taskTriggerRunRecordSchema.safeParse(JSON.parse(lines[i]!))
        if (parsed.success) out.push(parsed.data)
      } catch {
        // 忽略损坏行
      }
    }
    return out
  }

  private trimRuns(): void {
    if (!existsSync(this.runsPath)) return
    let raw: string
    try {
      raw = readFileSync(this.runsPath, 'utf8')
    } catch {
      return
    }
    const lines = raw.split('\n').filter(Boolean)
    if (lines.length <= MAX_RUN_RECORDS) {
      this.approxRunLines = lines.length
      return
    }
    const kept = lines.slice(-MAX_RUN_RECORDS)
    atomicWriteFileSync(this.runsPath, `${kept.join('\n')}\n`, 0o600)
    this.approxRunLines = kept.length
  }
}
