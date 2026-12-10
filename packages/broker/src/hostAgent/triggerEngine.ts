import { randomUUID } from 'node:crypto'

import {
  DEFAULT_TASK_TRIGGER_EXPIRES_HOURS,
  MAX_PENDING_TASK_TRIGGERS,
  MAX_TASK_TRIGGER_CHAIN_DEPTH,
  taskTriggerActionSchema,
  taskTriggerConditionSchema,
  taskTriggerTargetKey,
  type TaskTriggerAction,
  type TaskTriggerBaseline,
  type TaskTriggerCondition,
  type TaskTriggerEvent,
  type TaskTriggerRecord,
  type TaskTriggerSourceSnapshot,
  type TaskTriggerTargetRef,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  buildSnapshotFromDetail,
  detectReconciledEvent,
  extractBaselineFromDetail,
  matchesTriggerTarget,
  normalizeTimerCondition,
  renderTriggerText,
  type TaskTriggerSignal,
} from './triggerHelpers.js'
import { TaskTriggerStore, triggerInvolvesChatId } from './triggerStore.js'
import type { HostTurnOrigin } from './types.js'

export { renderTriggerText, type TaskTriggerSignal }

const DEFAULT_TICK_INTERVAL_MS = 15_000
const DEFAULT_RECONCILE_INTERVAL_MS = 60_000
const DEFAULT_MAX_FIRES_PER_MINUTE = 10

export interface TaskTriggerWakeEvent {
  triggerId: string
  triggerName: string
  summary: string
  instruction: string
  severity: 'low' | 'medium' | 'high'
  chainId: string
  chainDepth: number
  chatId?: string
  deviceId?: string
}

export interface TaskTriggerDirectActionResult {
  affectedChatId?: string
  summary: string
}

export interface TaskTriggerEngineDeps {
  store: TaskTriggerStore
  getTaskDetail: (chatId: string, deviceId?: string) => Promise<Record<string, unknown>>
  executeDirectAction: (
    action: Exclude<TaskTriggerAction, { kind: 'wake_bot' }>,
    renderedText: string,
  ) => Promise<TaskTriggerDirectActionResult>
  publishWakeEvent: (ev: TaskTriggerWakeEvent) => void
  now?: () => Date
  tickIntervalMs?: number
  reconcileIntervalMs?: number
  maxFiresPerMinute?: number
  logger?: Logger
}

export interface UpsertTaskTriggerInput {
  triggerId?: string
  name: string
  when:
    | {
        kind: 'timer'
        delaySeconds?: number
        delayMinutes?: number
        at?: string
        misfirePolicy?: 'fire_if_within_grace' | 'fire_immediately' | 'skip_and_notify'
        graceSeconds?: number
      }
    | {
        kind: 'task_event'
        target: TaskTriggerTargetRef
        on: TaskTriggerEvent[]
        afterDelaySeconds?: number
      }
    | {
        kind: 'task_barrier'
        targets: TaskTriggerTargetRef[]
        on: TaskTriggerEvent[]
        mode?: 'all' | 'any'
        afterDelaySeconds?: number
      }
  then: TaskTriggerAction
  expiresInHours?: number
  onExpire?: 'silent' | 'wake_bot'
  idempotencyKey?: string
}

export interface UpsertTaskTriggerContext {
  origin: HostTurnOrigin
  triggerChainId?: string
  triggerDepth?: number
}

export class TaskTriggerEngine {
  private readonly now: () => Date
  private readonly tickIntervalMs: number
  private readonly reconcileIntervalMs: number
  private readonly maxFiresPerMinute: number
  private readonly logger: Logger
  private readonly firingIds = new Set<string>()
  private readonly fireTimestamps: number[] = []
  private timer: NodeJS.Timeout | null = null
  private lastReconcileMs = 0
  private started = false

  constructor(private readonly deps: TaskTriggerEngineDeps) {
    this.now = deps.now ?? (() => new Date())
    this.tickIntervalMs = Math.max(1_000, deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS)
    this.reconcileIntervalMs = Math.max(
      5_000,
      deps.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS,
    )
    this.maxFiresPerMinute = Math.max(1, deps.maxFiresPerMinute ?? DEFAULT_MAX_FIRES_PER_MINUTE)
    this.logger = deps.logger ?? silentLogger
  }

  get store(): TaskTriggerStore {
    return this.deps.store
  }

  start(): void {
    if (this.started) return
    this.started = true
    void this.reconcileOnStart().catch(err => {
      this.logger.warn(`taskTrigger reconcileOnStart failed: ${String(err)}`)
    })
    this.timer = setInterval(() => {
      void this.tick().catch(err => {
        this.logger.warn(`taskTrigger tick failed: ${String(err)}`)
      })
    }, this.tickIntervalMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stop(): void {
    this.started = false
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async upsertTrigger(
    input: UpsertTaskTriggerInput,
    ctx: UpsertTaskTriggerContext,
  ): Promise<{ trigger: TaskTriggerRecord; warning?: string }> {
    const currentDepth = ctx.triggerDepth ?? 0
    if (ctx.origin === 'event') {
      if (input.then.kind !== 'wake_bot') {
        throw new Error(
          '权限拒绝：后台事件轮次仅允许创建 wake_bot 类型的触发器，禁止直接创建写动作触发器',
        )
      }
      if (currentDepth >= MAX_TASK_TRIGGER_CHAIN_DEPTH) {
        throw new Error(
          `链式深度超限：当前触发链深度已达上限 (${MAX_TASK_TRIGGER_CHAIN_DEPTH})，禁止继续嵌套创建触发器`,
        )
      }
    }

    if (input.idempotencyKey !== undefined && input.triggerId === undefined) {
      const existing = this.deps.store.findByIdempotencyKey(input.idempotencyKey)
      if (existing !== null) return { trigger: existing }
    }

    const nowDate = this.now()
    const nowIso = nowDate.toISOString()
    const existingById =
      input.triggerId !== undefined ? this.deps.store.get(input.triggerId) : null
    if (input.triggerId !== undefined && existingById === null) {
      throw new Error(`未找到触发器 ${input.triggerId}`)
    }
    if (
      existingById !== null &&
      existingById.status !== 'pending' &&
      existingById.status !== 'delayed'
    ) {
      throw new Error(`触发器 ${existingById.id} 当前状态为 ${existingById.status}，无法修改`)
    }
    if (existingById === null && this.deps.store.listPending().length >= MAX_PENDING_TASK_TRIGGERS) {
      throw new Error(`挂起触发器数量已达上限 (${MAX_PENDING_TASK_TRIGGERS})，请先取消过期规则`)
    }

    const when = await this.normalizeCondition(input.when, nowDate)
    const then = taskTriggerActionSchema.parse(input.then)
    const expiresInHours = input.expiresInHours ?? DEFAULT_TASK_TRIGGER_EXPIRES_HOURS
    const expiresAt =
      when.kind === 'timer'
        ? undefined
        : new Date(nowDate.getTime() + Math.max(1, expiresInHours) * 3_600_000).toISOString()

    const nextDepth = ctx.origin === 'event' ? currentDepth + 1 : 0
    const chainId =
      ctx.origin === 'event' && ctx.triggerChainId !== undefined
        ? ctx.triggerChainId
        : `chn_${randomUUID().slice(0, 12)}`

    const saved = this.deps.store.save({
      id: existingById?.id ?? `trg_${randomUUID().slice(0, 12)}`,
      name: input.name.trim().slice(0, 160),
      status: 'pending',
      when,
      then,
      createdAt: existingById?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      onExpire: input.onExpire ?? 'wake_bot',
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      chainId,
      chainDepth: nextDepth,
      createdOrigin: ctx.origin,
    })

    const warning =
      when.kind === 'task_event' &&
      then.kind === 'send_to_task' &&
      when.target.chatId === then.target.chatId
        ? '已检测到同一任务自联动（one-shot 仅触发一次，不会形成循环）。'
        : undefined
    return { trigger: saved, ...(warning !== undefined ? { warning } : {}) }
  }

  cancelTriggers(input: { triggerId?: string; chatId?: string; reason?: string }): string[] {
    const nowIso = this.now().toISOString()
    const targets = this.deps.store.listPending().filter(t => {
      if (input.triggerId !== undefined) return t.id === input.triggerId
      if (input.chatId !== undefined) return triggerInvolvesChatId(t, input.chatId)
      return false
    })
    const cancelledIds: string[] = []
    for (const item of targets) {
      const updated = this.deps.store.update(item.id, prev => ({
        ...prev,
        status: 'cancelled',
        updatedAt: nowIso,
        cancelReason: input.reason ?? '用户取消',
      }))
      if (updated === null) continue
      cancelledIds.push(updated.id)
      this.recordRun(updated, 'cancelled', input.reason ?? '已取消触发器', nowIso)
    }
    return cancelledIds
  }

  async onTaskSignal(signal: TaskTriggerSignal): Promise<number> {
    const pending = this.deps.store.listPending().filter(t => t.status === 'pending')
    let matched = 0
    for (const trigger of pending) {
      if (trigger.when.kind === 'task_event') {
        if (!trigger.when.on.includes(signal.event)) continue
        if (!matchesTriggerTarget(trigger.when.target, signal)) continue
        matched += 1
        const snapshot = await this.captureSnapshot(trigger.when.target, signal.event)
        await this.handleEventMatch(trigger, [snapshot])
      } else if (trigger.when.kind === 'task_barrier') {
        if (!trigger.when.on.includes(signal.event)) continue
        const hitTarget = trigger.when.targets.find(t => matchesTriggerTarget(t, signal))
        if (hitTarget === undefined) continue
        const key = taskTriggerTargetKey(hitTarget)
        if (trigger.when.satisfied[key] !== undefined) continue
        matched += 1
        const snapshot = await this.captureSnapshot(hitTarget, signal.event)
        const nowIso = signal.at ?? this.now().toISOString()
        const updated = this.deps.store.update(trigger.id, prev => {
          if (prev.when.kind !== 'task_barrier') return prev
          return {
            ...prev,
            updatedAt: nowIso,
            when: {
              ...prev.when,
              satisfied: { ...prev.when.satisfied, [key]: { event: signal.event, at: nowIso, snapshot } },
            },
          }
        })
        if (updated === null || updated.when.kind !== 'task_barrier') continue
        const barrier = updated.when
        const ready =
          barrier.mode === 'any'
            ? Object.keys(barrier.satisfied).length >= 1
            : barrier.targets.every(t => barrier.satisfied[taskTriggerTargetKey(t)] !== undefined)
        if (ready) {
          const snapshots = barrier.targets
            .map(t => barrier.satisfied[taskTriggerTargetKey(t)]?.snapshot)
            .filter((s): s is TaskTriggerSourceSnapshot => s !== undefined)
          await this.handleEventMatch(updated, snapshots)
        }
      }
    }
    return matched
  }

  async reconcileOnStart(): Promise<void> {
    const nowIso = this.now().toISOString()
    for (const item of this.deps.store.listAll()) {
      if (item.status !== 'firing') continue
      const failed = this.deps.store.update(item.id, prev => ({
        ...prev,
        status: 'failed',
        updatedAt: nowIso,
        lastError: 'Broker 重启时正在执行，按防重放原则标记为失败',
      }))
      if (failed === null) continue
      this.recordRun(failed, 'failed', 'Broker 重启中断执行，未自动重放', nowIso, undefined, 'interrupted_during_fire')
      this.deps.publishWakeEvent({
        triggerId: failed.id,
        triggerName: failed.name,
        summary: `触发器「${failed.name}」在 Broker 重启期间中断，未自动重放，请确认是否需要手动补发。`,
        instruction: `请告知用户触发器「${failed.name}」因 Broker 重启中断，并确认后续处理。`,
        severity: 'high',
        chainId: failed.chainId,
        chainDepth: failed.chainDepth,
      })
    }
    await this.tick(true)
  }

  async tick(forceReconcile = false): Promise<number> {
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    let firedCount = 0

    for (const item of this.deps.store.listPending()) {
      if (item.expiresAt !== undefined && Date.parse(item.expiresAt) <= nowMs) {
        this.markExpired(item, nowIso, '等待超时已过期')
        continue
      }
      if (item.status === 'delayed' && item.delayedUntil !== undefined) {
        if (Date.parse(item.delayedUntil) <= nowMs && this.consumeRateLimit(nowMs)) {
          await this.fireTrigger(item, item.delayedSnapshots ?? [])
          firedCount += 1
        }
        continue
      }
      if (item.when.kind === 'timer') {
        const dueMs = Date.parse(item.when.fireAt)
        if (dueMs > nowMs) continue
        const overdueSec = Math.floor((nowMs - dueMs) / 1000)
        const shouldSkip =
          item.when.misfirePolicy === 'skip_and_notify' ||
          (item.when.misfirePolicy === 'fire_if_within_grace' && overdueSec > item.when.graceSeconds)
        if (shouldSkip) {
          this.markExpired(item, nowIso, `停机错过定时触发窗口（超期 ${overdueSec}s）`)
          continue
        }
        if (this.consumeRateLimit(nowMs)) {
          await this.fireTrigger(item, [])
          firedCount += 1
        }
      }
    }

    if (forceReconcile || nowMs - this.lastReconcileMs >= this.reconcileIntervalMs) {
      this.lastReconcileMs = nowMs
      firedCount += await this.reconcilePendingEventTriggers()
    }
    return firedCount
  }

  async reconcilePendingEventTriggers(): Promise<number> {
    let matched = 0
    for (const trigger of this.deps.store.listPending().filter(t => t.status === 'pending')) {
      if (trigger.when.kind === 'task_event') {
        const detail = await this.safeGetTaskDetail(trigger.when.target)
        const ev =
          detail !== null ? detectReconciledEvent(trigger.when.on, detail, trigger.when.baseline) : null
        if (ev !== null) {
          matched += await this.onTaskSignal({
            ...(trigger.when.target.deviceId !== undefined ? { deviceId: trigger.when.target.deviceId } : {}),
            chatId: trigger.when.target.chatId,
            event: ev,
          })
        }
      } else if (trigger.when.kind === 'task_barrier') {
        for (const target of trigger.when.targets) {
          const key = taskTriggerTargetKey(target)
          if (trigger.when.satisfied[key] !== undefined) continue
          const detail = await this.safeGetTaskDetail(target)
          const ev =
            detail !== null
              ? detectReconciledEvent(trigger.when.on, detail, trigger.when.baselines?.[key])
              : null
          if (ev !== null) {
            matched += await this.onTaskSignal({
              ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}),
              chatId: target.chatId,
              event: ev,
            })
          }
        }
      }
    }
    return matched
  }

  private async normalizeCondition(
    when: UpsertTaskTriggerInput['when'],
    nowDate: Date,
  ): Promise<TaskTriggerCondition> {
    if (when.kind === 'timer') return normalizeTimerCondition(when, nowDate)
    const nowIso = nowDate.toISOString()
    if (when.kind === 'task_event') {
      const detail = await this.safeGetTaskDetail(when.target)
      const baseline = detail !== null ? extractBaselineFromDetail(detail, nowIso) : undefined
      return taskTriggerConditionSchema.parse({
        kind: 'task_event',
        target: when.target,
        on: when.on,
        ...(when.afterDelaySeconds !== undefined ? { afterDelaySeconds: when.afterDelaySeconds } : {}),
        ...(baseline !== undefined ? { baseline } : {}),
      })
    }

    const baselines: Record<string, TaskTriggerBaseline> = {}
    for (const target of when.targets) {
      const detail = await this.safeGetTaskDetail(target)
      if (detail !== null) {
        baselines[taskTriggerTargetKey(target)] = extractBaselineFromDetail(detail, nowIso)
      }
    }
    return taskTriggerConditionSchema.parse({
      kind: 'task_barrier',
      targets: when.targets,
      on: when.on,
      mode: when.mode ?? 'all',
      ...(when.afterDelaySeconds !== undefined ? { afterDelaySeconds: when.afterDelaySeconds } : {}),
      ...(Object.keys(baselines).length > 0 ? { baselines } : {}),
      satisfied: {},
    })
  }

  private async handleEventMatch(
    trigger: TaskTriggerRecord,
    snapshots: TaskTriggerSourceSnapshot[],
  ): Promise<void> {
    const afterDelay =
      (trigger.when.kind === 'task_event' || trigger.when.kind === 'task_barrier') &&
      trigger.when.afterDelaySeconds !== undefined &&
      trigger.when.afterDelaySeconds > 0
        ? trigger.when.afterDelaySeconds
        : 0
    if (afterDelay > 0) {
      const nowDate = this.now()
      this.deps.store.update(trigger.id, prev => ({
        ...prev,
        status: 'delayed',
        updatedAt: nowDate.toISOString(),
        delayedUntil: new Date(nowDate.getTime() + afterDelay * 1000).toISOString(),
        delayedSnapshots: snapshots,
      }))
      return
    }
    if (this.consumeRateLimit(this.now().getTime())) {
      await this.fireTrigger(trigger, snapshots)
    } else {
      const nowDate = this.now()
      this.deps.store.update(trigger.id, prev => ({
        ...prev,
        status: 'delayed',
        updatedAt: nowDate.toISOString(),
        delayedUntil: new Date(nowDate.getTime() + this.tickIntervalMs).toISOString(),
        delayedSnapshots: snapshots,
      }))
    }
  }

  private async fireTrigger(
    trigger: TaskTriggerRecord,
    snapshots: readonly TaskTriggerSourceSnapshot[],
  ): Promise<void> {
    if (this.firingIds.has(trigger.id)) return
    this.firingIds.add(trigger.id)
    const nowIso = this.now().toISOString()
    try {
      const locked = this.deps.store.update(trigger.id, prev =>
        prev.status === 'pending' || prev.status === 'delayed'
          ? { ...prev, status: 'firing', updatedAt: nowIso }
          : prev,
      )
      if (locked === null || locked.status !== 'firing') return

      const action = locked.then
      let affectedChatId: string | undefined
      let summary: string
      if (action.kind === 'wake_bot') {
        const rendered = renderTriggerText(action.instruction, snapshots, action.includeSourceContext)
        const first = snapshots[0]
        this.deps.publishWakeEvent({
          triggerId: locked.id,
          triggerName: locked.name,
          summary: `触发器「${locked.name}」已命中，唤醒处理`,
          instruction: rendered,
          severity: action.severity,
          chainId: locked.chainId,
          chainDepth: locked.chainDepth,
          ...(first?.chatId !== undefined ? { chatId: first.chatId } : {}),
          ...(first?.deviceId !== undefined ? { deviceId: first.deviceId } : {}),
        })
        summary = `已唤醒 Bot（chainDepth=${locked.chainDepth}）`
      } else {
        const rawText =
          action.kind === 'send_to_task'
            ? action.text
            : action.kind === 'create_task'
              ? action.prompt
              : action.kind === 'restart_task'
                ? (action.prompt ?? '请继续并重新执行当前任务。')
                : ''
        const includeCtx =
          action.kind === 'send_to_task' ||
          action.kind === 'create_task' ||
          action.kind === 'restart_task'
            ? action.includeSourceContext
            : false
        const rendered = rawText.length > 0 ? renderTriggerText(rawText, snapshots, includeCtx) : ''
        const result = await this.deps.executeDirectAction(action, rendered)
        affectedChatId = result.affectedChatId
        summary = result.summary
      }

      const doneIso = this.now().toISOString()
      this.deps.store.update(locked.id, prev => ({
        ...prev,
        status: 'fired',
        firedAt: doneIso,
        updatedAt: doneIso,
      }))
      this.recordRun(locked, 'fired', summary, doneIso, affectedChatId)
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      const failIso = this.now().toISOString()
      this.deps.store.update(trigger.id, prev => ({
        ...prev,
        status: 'failed',
        updatedAt: failIso,
        lastError: errMsg.slice(0, 1000),
      }))
      this.recordRun(trigger, 'failed', `执行失败：${errMsg.slice(0, 300)}`, failIso, undefined, errMsg.slice(0, 1000))
    } finally {
      this.firingIds.delete(trigger.id)
    }
  }

  private markExpired(item: TaskTriggerRecord, nowIso: string, reason: string): void {
    const updated = this.deps.store.update(item.id, prev => ({
      ...prev,
      status: 'expired',
      updatedAt: nowIso,
      cancelReason: reason,
    }))
    if (updated === null) return
    this.recordRun(updated, 'expired', reason, nowIso)
    if (updated.onExpire === 'wake_bot') {
      this.deps.publishWakeEvent({
        triggerId: updated.id,
        triggerName: updated.name,
        summary: `触发器「${updated.name}」已过期：${reason}`,
        instruction: `触发器「${updated.name}」未能按期触发（${reason}），请向用户同步或决定是否重新安排。`,
        severity: 'medium',
        chainId: updated.chainId,
        chainDepth: updated.chainDepth,
      })
    }
  }

  private recordRun(
    trigger: TaskTriggerRecord,
    outcome: 'fired' | 'failed' | 'expired' | 'cancelled',
    summary: string,
    at: string,
    affectedChatId?: string,
    error?: string,
  ): void {
    this.deps.store.appendRun({
      runId: `run_${randomUUID().slice(0, 12)}`,
      triggerId: trigger.id,
      triggerName: trigger.name,
      outcome,
      at,
      actionKind: trigger.then.kind,
      summary,
      ...(affectedChatId !== undefined ? { affectedChatId } : {}),
      ...(error !== undefined ? { error } : {}),
      chainId: trigger.chainId,
      chainDepth: trigger.chainDepth,
    })
  }

  private consumeRateLimit(nowMs: number): boolean {
    const cutoff = nowMs - 60_000
    while (this.fireTimestamps.length > 0 && this.fireTimestamps[0]! < cutoff) {
      this.fireTimestamps.shift()
    }
    if (this.fireTimestamps.length >= this.maxFiresPerMinute) return false
    this.fireTimestamps.push(nowMs)
    return true
  }

  private async safeGetTaskDetail(target: TaskTriggerTargetRef): Promise<Record<string, unknown> | null> {
    try {
      return await this.deps.getTaskDetail(target.chatId, target.deviceId)
    } catch {
      return null
    }
  }

  private async captureSnapshot(
    target: TaskTriggerTargetRef,
    event: TaskTriggerEvent,
  ): Promise<TaskTriggerSourceSnapshot> {
    const detail = await this.safeGetTaskDetail(target)
    if (detail !== null) return buildSnapshotFromDetail(target, event, detail)
    return {
      ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}),
      chatId: target.chatId,
      title: target.chatId,
      event,
    }
  }
}
