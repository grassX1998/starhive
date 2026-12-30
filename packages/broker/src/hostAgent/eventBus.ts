import {
  normalizeCrossPlatformPath,
  projectDisplayName,
  type HostAgentScope,
  type HostAgentTaskDigest,
  type TaskOrchestratorRef,
} from '@starhive/protocol'

import type { ChatManager } from '../chat/manager.js'
import type { TaskStalledNotice } from '../chat/managerParts/types.js'
import type { TaskNotifyPolicy } from '../chat/storage/paths.js'
import { silentLogger, type Logger } from '../log.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, normalizeProjectPath } from './storeHelpers.js'

const MAX_EVENTS_PER_BATCH = 32
const DEFAULT_BASE_WINDOW_MS = 3_000
const DEFAULT_EXTEND_WINDOW_MS = 1_500
const DEFAULT_MAX_WAIT_MS = 8_000
const DEFAULT_CIRCUIT_WINDOW_MS = 60_000
const DEFAULT_CIRCUIT_THRESHOLD = 5
const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000

export type HostControlEventSource =
  | 'task.completed'
  | 'task.error'
  | 'task.decision_needed'
  | 'task.ci_failed'
  | 'task.pr_merged'
  | 'task.auto_archived'
  | 'task.delivery_paused'
  | 'task.stalled'
  | 'cron.failed'
  | 'cron.reported'
  | 'trigger.fired'
  | 'bot.delegation_completed'

export interface HostControlEvent {
  scope: HostAgentScope
  source: HostControlEventSource
  summary: string
  dedupeKey?: string
  projectPath?: string
  chatId?: string
  /** task.decision_needed 对应的提问/审批请求 ID，供唤醒前复核是否已被用户解决。 */
  requestId?: string
  taskTitle?: string
  branch?: string
  /** hostAgent.remote.v1：若事件来自远端节点，标记来源设备 ID 与主机名。 */
  deviceId?: string
  deviceHostname?: string
  /** hostAgent.remote.v1：若事件来自被外部主控调度的本地任务，透传其主控归属用于抑制双端唤醒。 */
  orchestrator?: TaskOrchestratorRef
  /** taskTrigger.v1：由触发器唤醒时透传的链标识与链深度（用于事件轮次防环门禁）。 */
  triggerChainId?: string
  triggerDepth?: number
  /** 后台事件链 L0 自动派发深度（由 L0 自动派发/追加的任务回传，达上限 1 层时禁止再次自动派发）。 */
  autoChainDepth?: number
  /** 外部不可信污点来源（如 ci_failed、外部 PR 评论/Webhook 等；非空时该 event Turn 禁用 L0 放行与长期记忆写入）。 */
  taintSources?: readonly string[]
  /** 任务汇报策略（透传自 ChatMeta.notifyOn）。 */
  notifyOn?: TaskNotifyPolicy
  /** 标记该任务属于 Cron 巡检 / Mission 阶段等后台静默任务，PR 自动归档后免唤醒 Bot。 */
  silentAutoArchive?: boolean
  /** 若该任务由 Flow `auto_if_trusted` 自动派发自愈，记录来源 Flow ID（PR 合并归档后保留轻量摘要通知，不被 silentAutoArchive 吞掉）。 */
  autoRepairFlowId?: string
  /** 关联的 PR/MR 编号（用于合并归档后的轻量摘要通知）。 */
  prNumber?: number
  /** 翻译时已处于 PR 自动合并 / CI 运行中 / DeliveryAutopilot 自动处理中（仅由 AttentionGate 决定是否静默，不截断 Trigger）。 */
  autoHandledByDeliveryOrCi?: boolean
  /** 标记该 task.pr_merged 事件已由 0-Token 规则自动安全归档回收，唤醒 Bot 仅用于汇报结果。 */
  autoArchived?: boolean
  /** 仅投递给 0-Token Trigger 引擎，严禁进入 EventBus 唤醒 LLM（如 watched 远端任务或无主手动任务）。 */
  triggerOnly?: boolean
  at: string
}

export interface HostEventBatch {
  hostId: string
  scope: HostAgentScope
  events: HostControlEvent[]
  /** 因单任务高频熔断而被降频的事件（仅刷新状态板与轨迹，不主动唤醒 LLM）。 */
  circuitBrokenOnly?: boolean
}

export interface HostEventBusOptions {
  coalesceWindowMs?: number
  extendWindowMs?: number
  maxWaitMs?: number
  circuitBreakerWindowMs?: number
  circuitBreakerThreshold?: number
  circuitBreakerCooldownMs?: number
  isBusy?: (hostId: string) => boolean
  now?: () => number
  logger?: Logger
  onFlush: (batch: HostEventBatch) => void | Promise<void>
}

interface PendingBucket {
  scope: HostAgentScope
  events: HostControlEvent[]
  seenDedupeKeys: Set<string>
  firstAtMs: number
  timer: NodeJS.Timeout | null
  circuitBrokenCount: number
}

interface CircuitTracker {
  timestamps: number[]
  cooldownUntilMs: number
  warnedInCooldown: boolean
}

const SOURCE_PRIORITY: Record<HostControlEventSource, number> = {
  'task.decision_needed': 60,
  'task.delivery_paused': 50,
  'task.stalled': 48,
  'task.ci_failed': 45,
  'task.error': 40,
  'task.pr_merged': 35,
  'task.auto_archived': 10,
  'task.completed': 20,
  'cron.failed': 40,
  'cron.reported': 15,
  'trigger.fired': 42,
  'bot.delegation_completed': 30,
}

function isHighFreqGuardSource(source: HostControlEventSource): boolean {
  return source === 'task.error' || source === 'task.completed'
}

/**
 * 单机防风暴事件总线（0 Token）：
 * 1. 自适应滑动防抖窗口（base 3s + 续窗 1.5s + 硬上限 8s，单批上限 32 条）；
 * 2. 同 Task 优先级折叠去重（同一 chatId 在批次内保留最高信号项）；
 * 3. 执行中合批队列（Host 运行中时新事件持续合入缓冲，Turn 结束一次性打包为 1 轮）；
 * 4. 单 Task 高频异常/完成熔断（60s 内 ≥5 次自动进入 60s 冷却降频）。
 */
export class HostEventBus {
  private readonly baseWindowMs: number
  private readonly extendWindowMs: number
  private readonly maxWaitMs: number
  private readonly circuitWindowMs: number
  private readonly circuitThreshold: number
  private readonly circuitCooldownMs: number
  private readonly isBusy: (hostId: string) => boolean
  private readonly now: () => number
  private readonly logger: Logger
  private readonly onFlush: (batch: HostEventBatch) => void | Promise<void>
  private readonly buckets = new Map<string, PendingBucket>()
  private readonly deferred = new Map<string, PendingBucket>()
  private readonly circuits = new Map<string, CircuitTracker>()
  private paused = false
  private stopped = false

  constructor(options: HostEventBusOptions) {
    this.baseWindowMs = Math.max(0, options.coalesceWindowMs ?? DEFAULT_BASE_WINDOW_MS)
    const defaultExtend =
      options.coalesceWindowMs !== undefined
        ? Math.min(DEFAULT_EXTEND_WINDOW_MS, Math.ceil(this.baseWindowMs / 2))
        : DEFAULT_EXTEND_WINDOW_MS
    const defaultMaxWait =
      options.coalesceWindowMs !== undefined
        ? Math.max(this.baseWindowMs, Math.min(DEFAULT_MAX_WAIT_MS, this.baseWindowMs * 3))
        : DEFAULT_MAX_WAIT_MS
    this.extendWindowMs = Math.max(0, options.extendWindowMs ?? defaultExtend)
    this.maxWaitMs = Math.max(this.baseWindowMs, options.maxWaitMs ?? defaultMaxWait)
    this.circuitWindowMs = Math.max(1_000, options.circuitBreakerWindowMs ?? DEFAULT_CIRCUIT_WINDOW_MS)
    this.circuitThreshold = Math.max(2, options.circuitBreakerThreshold ?? DEFAULT_CIRCUIT_THRESHOLD)
    this.circuitCooldownMs = Math.max(1_000, options.circuitBreakerCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS)
    this.isBusy = options.isBusy ?? (() => false)
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger ?? silentLogger
    this.onFlush = options.onFlush
  }

  private checkCircuit(event: HostControlEvent): { blocked: boolean; notice?: string } {
    if (event.chatId === undefined || !isHighFreqGuardSource(event.source)) {
      return { blocked: false }
    }
    const nowMs = this.now()
    let tracker = this.circuits.get(event.chatId)
    if (tracker === undefined) {
      tracker = { timestamps: [], cooldownUntilMs: 0, warnedInCooldown: false }
      this.circuits.set(event.chatId, tracker)
    }
    if (nowMs < tracker.cooldownUntilMs) {
      if (!tracker.warnedInCooldown) {
        tracker.warnedInCooldown = true
        return {
          blocked: false,
          notice: `任务「${event.taskTitle ?? event.chatId}」(${event.chatId}) 短时间内连续高频触发，已自动降频冷却 60 秒（仅同步状态板）`,
        }
      }
      return { blocked: true }
    }
    tracker.warnedInCooldown = false
    tracker.timestamps = tracker.timestamps.filter(ts => nowMs - ts <= this.circuitWindowMs)
    tracker.timestamps.push(nowMs)
    if (tracker.timestamps.length >= this.circuitThreshold) {
      tracker.cooldownUntilMs = nowMs + this.circuitCooldownMs
      tracker.warnedInCooldown = true
      return {
        blocked: false,
        notice: `任务「${event.taskTitle ?? event.chatId}」(${event.chatId}) 在 60 秒内连续触发 ${tracker.timestamps.length} 次事件，已自动熔断降频 60 秒，请检查是否存在异常循环`,
      }
    }
    return { blocked: false }
  }

  private mergeIntoBucket(bucket: PendingBucket, incoming: HostControlEvent): void {
    if (incoming.dedupeKey !== undefined && bucket.seenDedupeKeys.has(incoming.dedupeKey)) {
      return
    }
    if (incoming.dedupeKey !== undefined) bucket.seenDedupeKeys.add(incoming.dedupeKey)

    // 同 Task 优先级折叠去重：同一批次同一 (deviceId, chatId) 保留最高信号源
    if (incoming.chatId !== undefined) {
      const existingIdx = bucket.events.findIndex(
        e => e.chatId === incoming.chatId && (e.deviceId ?? '') === (incoming.deviceId ?? ''),
      )
      if (existingIdx >= 0) {
        const existing = bucket.events[existingIdx]!
        if (SOURCE_PRIORITY[incoming.source] >= SOURCE_PRIORITY[existing.source]) {
          bucket.events[existingIdx] = incoming
        }
        return
      }
    }

    if (bucket.events.length < MAX_EVENTS_PER_BATCH) {
      bucket.events.push(incoming)
    }
  }

  publish(rawEvent: HostControlEvent): void {
    if (this.stopped) return
    const normalizeEventProjectPath = (rawPath: string): string =>
      rawEvent.deviceId !== undefined
        ? normalizeCrossPlatformPath(rawPath)
        : normalizeProjectPath(rawPath)
    const projectPath =
      rawEvent.projectPath !== undefined
        ? normalizeEventProjectPath(rawEvent.projectPath)
        : rawEvent.scope.kind === 'project'
          ? normalizeEventProjectPath(rawEvent.scope.projectPath)
          : undefined
    const event: HostControlEvent = {
      ...rawEvent,
      scope: DEVICE_HOST_SCOPE,
      ...(projectPath !== undefined ? { projectPath } : {}),
    }

    const hostId = DEVICE_HOST_ID
    const circuit = this.checkCircuit(event)
    const effectiveEvent: HostControlEvent =
      circuit.notice !== undefined
        ? { ...event, summary: `${event.summary}（${circuit.notice}）` }
        : event

    // Host 正在执行 Turn 或处于停机排空期时，直接合入缓冲队列不再启动防抖唤醒
    if (this.paused || this.isBusy(hostId)) {
      let buf = this.deferred.get(hostId)
      if (buf === undefined) {
        buf = {
          scope: DEVICE_HOST_SCOPE,
          events: [],
          seenDedupeKeys: new Set<string>(),
          firstAtMs: this.now(),
          timer: null,
          circuitBrokenCount: 0,
        }
        this.deferred.set(hostId, buf)
      }
      if (circuit.blocked) buf.circuitBrokenCount += 1
      this.mergeIntoBucket(buf, effectiveEvent)
      return
    }

    const nowMs = this.now()
    const existing = this.buckets.get(hostId)
    if (existing !== undefined) {
      if (circuit.blocked) existing.circuitBrokenCount += 1
      this.mergeIntoBucket(existing, effectiveEvent)
      // 滑动续窗（受 maxWaitMs 硬上限保护）
      if (existing.timer !== null && this.extendWindowMs > 0) {
        const elapsed = nowMs - existing.firstAtMs
        const remainingMax = Math.max(0, this.maxWaitMs - elapsed)
        const nextDelay = Math.min(this.extendWindowMs, remainingMax)
        clearTimeout(existing.timer)
        existing.timer = setTimeout(() => this.flushNow(hostId), nextDelay)
        if (typeof existing.timer.unref === 'function') existing.timer.unref()
      }
      return
    }

    const bucket: PendingBucket = {
      scope: DEVICE_HOST_SCOPE,
      events: [],
      seenDedupeKeys: new Set<string>(),
      firstAtMs: nowMs,
      timer: null,
      circuitBrokenCount: circuit.blocked ? 1 : 0,
    }
    this.mergeIntoBucket(bucket, effectiveEvent)
    bucket.timer = setTimeout(() => {
      this.flushNow(hostId)
    }, this.baseWindowMs)
    if (typeof bucket.timer.unref === 'function') bucket.timer.unref()
    this.buckets.set(hostId, bucket)
  }

  /** 进入排空期：冻结所有待触发防抖定时器，新事件继续合入缓冲等待落盘。 */
  pause(): void {
    this.paused = true
    for (const bucket of this.buckets.values()) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer)
        bucket.timer = null
      }
    }
  }

  /** 当单机 Host Agent 完成当前 Turn 进入空闲时调用，一次性冲刷执行期间积攒的事件。 */
  notifyIdle(hostId = DEVICE_HOST_ID): void {
    if (this.stopped || this.paused || this.isBusy(hostId)) return
    const buf = this.deferred.get(hostId)
    if (buf === undefined || buf.events.length === 0) return
    this.deferred.delete(hostId)
    this.dispatchBucket(hostId, buf)
  }

  /** 提取并清空执行期间积攒的事件摘要（供用户主动发新消息时顺带附着，避免旧事件插队）。 */
  drainDeferred(hostId = DEVICE_HOST_ID): HostControlEvent[] {
    const buf = this.deferred.get(hostId)
    if (buf === undefined) return []
    this.deferred.delete(hostId)
    return buf.events
  }

  flushNow(hostId = DEVICE_HOST_ID): void {
    const bucket = this.buckets.get(hostId)
    if (bucket === undefined) return
    if (bucket.timer !== null) clearTimeout(bucket.timer)
    this.buckets.delete(hostId)
    if (this.stopped || this.paused || bucket.events.length === 0) return

    if (this.isBusy(hostId)) {
      let buf = this.deferred.get(hostId)
      if (buf === undefined) {
        buf = {
          scope: DEVICE_HOST_SCOPE,
          events: [],
          seenDedupeKeys: new Set<string>(),
          firstAtMs: bucket.firstAtMs,
          timer: null,
          circuitBrokenCount: 0,
        }
        this.deferred.set(hostId, buf)
      }
      buf.circuitBrokenCount += bucket.circuitBrokenCount
      for (const ev of bucket.events) this.mergeIntoBucket(buf, ev)
      return
    }
    this.dispatchBucket(hostId, bucket)
  }

  private dispatchBucket(hostId: string, bucket: PendingBucket): void {
    const allCircuitBroken =
      bucket.circuitBrokenCount > 0 && bucket.circuitBrokenCount >= bucket.events.length
    void Promise.resolve(
      this.onFlush({
        hostId,
        scope: bucket.scope,
        events: bucket.events,
        ...(allCircuitBroken ? { circuitBrokenOnly: true } : {}),
      }),
    ).catch(error => {
      this.logger.warn(`hostEventBus flush failed (${hostId}): ${String(error)}`)
    })
  }

  /** 停止事件总线并返回 buckets 与 deferred 中尚未 flush 的全部事件批次，供停机前原子落盘。 */
  drainAndStop(): HostEventBatch[] {
    this.stopped = true
    this.paused = true
    const merged = new Map<string, { scope: HostAgentScope; events: HostControlEvent[]; seen: Set<string> }>()
    const collect = (map: Map<string, PendingBucket>): void => {
      for (const [hostId, bucket] of map) {
        if (bucket.timer !== null) clearTimeout(bucket.timer)
        if (bucket.events.length === 0) continue
        let acc = merged.get(hostId)
        if (acc === undefined) {
          acc = { scope: bucket.scope, events: [], seen: new Set<string>() }
          merged.set(hostId, acc)
        }
        for (const ev of bucket.events) {
          if (ev.dedupeKey !== undefined) {
            if (acc.seen.has(ev.dedupeKey)) continue
            acc.seen.add(ev.dedupeKey)
          }
          if (acc.events.length < MAX_EVENTS_PER_BATCH) acc.events.push(ev)
        }
      }
      map.clear()
    }
    collect(this.buckets)
    collect(this.deferred)
    return [...merged.entries()].map(([hostId, acc]) => ({
      hostId,
      scope: acc.scope,
      events: acc.events,
    }))
  }

  stop(): void {
    this.drainAndStop()
  }
}

export function formatEventBatchSummary(events: readonly HostControlEvent[]): string {
  if (events.length === 1) {
    const e = events[0]!
    const projTag = e.projectPath !== undefined ? `[${projectDisplayName(e.projectPath)}] ` : ''
    return `[${e.source}] ${projTag}${e.summary}`
  }
  const byProject = new Map<string, HostControlEvent[]>()
  for (const e of events) {
    const key = e.projectPath !== undefined ? projectDisplayName(e.projectPath) : '设备全局'
    const list = byProject.get(key) ?? []
    list.push(e)
    byProject.set(key, list)
  }
  if (byProject.size <= 1) {
    return events.map((e, i) => `${i + 1}. [${e.source}] ${e.summary}`).join('\n')
  }
  const lines: string[] = []
  let idx = 1
  for (const [projName, group] of byProject.entries()) {
    lines.push(`### 项目：${projName}`)
    for (const e of group) {
      lines.push(`${idx}. [${e.source}] ${e.summary}`)
      idx += 1
    }
  }
  return lines.join('\n')
}

/** 提取内存态活跃度/卡死字段，供 stateBoard 摘要与 get_task_detail 透出（0 磁盘 I/O）。 */
export function pickTaskActivityFields(
  chatMgr: ChatManager | null,
  chatId: string,
  includeSilentMs: boolean,
): Record<string, unknown> {
  const snap = chatMgr?.getActivitySnapshot?.(chatId)
  if (snap === undefined) return {}
  return {
    runningSince: snap.runningSince,
    lastActivityAt: snap.lastActivityAt,
    ...(includeSilentMs ? { silentMs: snap.silentMs } : {}),
    stallLevel: snap.stallLevel,
    ...(snap.stalledSince !== undefined ? { stalledSince: snap.stalledSince } : {}),
    ...(snap.activeToolSummary !== undefined ? { activeToolSummary: snap.activeToolSummary } : {}),
    ...(snap.stallMutedTurnId !== undefined ? { stallMutedTurnId: snap.stallMutedTurnId } : {}),
  }
}

/** 将本地 Watchdog 触发的 critical 卡死通知转为 HostControlEvent('task.stalled')。 */
export function buildTaskStalledControlEvent(notice: TaskStalledNotice): HostControlEvent {
  const mins = Math.max(1, Math.floor(notice.silentMs / 60_000))
  const toolPart = notice.activeToolSummary ? `，挂起工具：${notice.activeToolSummary}` : ''
  return {
    scope: DEVICE_HOST_SCOPE,
    source: 'task.stalled',
    projectPath: normalizeProjectPath(notice.projectPath),
    chatId: notice.chatId,
    taskTitle: notice.title,
    ...(notice.branch !== undefined ? { branch: notice.branch } : {}),
    ...(notice.orchestrator !== undefined ? { orchestrator: notice.orchestrator } : {}),
    summary: `任务「${notice.title}」(${notice.chatId}) 疑似卡死（已静默 ${mins} 分钟${toolPart}），请检查进展或决定是否中断/重启引擎。`,
    dedupeKey: `stall:${notice.chatId}:${notice.turnId}`,
    at: notice.stalledSince,
  }
}

/** 从远端状态板摘要构造跨设备转发的 task.stalled 事件。 */
export function buildRemoteStalledControlEvent(input: {
  deviceId: string
  hostname: string
  projectPath: string
  task: HostAgentTaskDigest
  nowIso: string
}): HostControlEvent {
  const { deviceId, hostname, projectPath, task, nowIso } = input
  const refMs = Date.parse(task.lastActivityAt ?? task.stalledSince ?? '')
  const nowMs = Date.parse(nowIso)
  const mins = Number.isFinite(refMs) && Number.isFinite(nowMs) ? Math.max(1, Math.floor((nowMs - refMs) / 60_000)) : 1
  const toolPart = task.activeToolSummary ? `，挂起工具：${task.activeToolSummary}` : ''
  return {
    scope: DEVICE_HOST_SCOPE,
    source: 'task.stalled',
    projectPath,
    chatId: task.chatId,
    taskTitle: task.title,
    ...(task.branch !== undefined ? { branch: task.branch } : {}),
    deviceId,
    deviceHostname: hostname,
    summary: `[${hostname}|${deviceId}] 任务「${task.title}」(${task.chatId}) 疑似卡死（已静默 ${mins} 分钟${toolPart}），请检查进展或决定是否中断/重启引擎。`,
    dedupeKey: `rem-stall:${deviceId}:${task.chatId}:${task.stalledSince ?? task.runningSince ?? task.updatedAt}`,
    at: task.stalledSince ?? nowIso,
  }
}
