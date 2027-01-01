import { randomUUID } from 'node:crypto'

import {
  DEFAULT_TASK_TRIGGER_EXPIRES_HOURS, MAX_PENDING_TASK_TRIGGERS, MAX_TASK_TRIGGER_CHAIN_DEPTH,
  taskTriggerActionSchema, taskTriggerTargetKey,
  type TaskTriggerBaseline, type TaskTriggerCategory, type TaskTriggerEvent, type TaskTriggerRecord,
  type TaskTriggerSourceSnapshot, type TaskTriggerTargetRef,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  buildDirectActionFailureWakeEvent, buildExpiredSendText, buildSnapshotFromDetail,
  buildUpstreamPrClosedWakeEvent, detectReconciledEvent, detectUpstreamPrClosedUnmerged,
  formatNodeVersionWakePrefix, formatTaskDetailPollError, hasNodeVersionAdvanced,
  isNotFoundTaskDetailError, matchesTriggerTarget, normalizeTriggerCondition,
  renderDirectActionText, renderTriggerText, type TaskDetailFetchResult,
  type TaskTriggerDirectActionMeta, type TaskTriggerDirectActionResult, type TaskTriggerEngineDeps,
  type TaskTriggerSignal, type TaskTriggerWakeEvent, type UpsertTaskTriggerContext,
  type UpsertTaskTriggerInput,
} from './triggerHelpers.js'
import { computeTransientRetryPlan, formatFinalFailureError, formatTransientRetryError } from './triggerRetry.js'
import {
  extractTriggerRemoteWhenTargets, normalizeTriggerAutoChainDepth, normalizeTriggerTaintSources,
  TaskTriggerStore, triggerInvolvesChatId, triggerWakeSecurityFields,
} from './triggerStore.js'

export {
  renderTriggerText, type TaskTriggerDirectActionMeta, type TaskTriggerDirectActionResult,
  type TaskTriggerEngineDeps, type TaskTriggerSignal, type TaskTriggerWakeEvent, type UpsertTaskTriggerContext, type UpsertTaskTriggerInput,
}

const DEFAULT_TICK_INTERVAL_MS = 15_000
const DEFAULT_RECONCILE_INTERVAL_MS = 60_000
const DEFAULT_MAX_FIRES_PER_MINUTE = 10
const MAX_BUSY_RETRY_ATTEMPTS = 3

export class TaskTriggerEngine {
  private readonly now: () => Date
  private readonly tickIntervalMs: number
  private readonly reconcileIntervalMs: number
  private readonly maxFiresPerMinute: number
  private readonly logger: Logger
  private readonly firingIds = new Set<string>()
  private readonly fireTimestamps: number[] = []
  private readonly detailWarnAt = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null
  private lastReconcileMs = 0
  private tickInFlight = false
  private started = false

  constructor(private readonly deps: TaskTriggerEngineDeps) {
    this.now = deps.now ?? (() => new Date())
    if (deps.now !== undefined) deps.store.bindClock(deps.now)
    this.tickIntervalMs = Math.max(1_000, deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS)
    this.reconcileIntervalMs = Math.max(5_000, deps.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS)
    this.maxFiresPerMinute = Math.max(1, deps.maxFiresPerMinute ?? DEFAULT_MAX_FIRES_PER_MINUTE)
    this.logger = deps.logger ?? silentLogger
  }

  get store(): TaskTriggerStore { return this.deps.store }

  start(): void {
    if (this.started) return
    this.started = true
    void this.reconcileOnStart().catch(err => { this.logger.warn(`taskTrigger reconcileOnStart failed: ${String(err)}`) })
    this.timer = setInterval(() => {
      void this.tick().catch(err => { this.logger.warn(`taskTrigger tick failed: ${String(err)}`) })
    }, this.tickIntervalMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stop(): void {
    this.started = false
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null }
  }

  async upsertTrigger(
    input: UpsertTaskTriggerInput,
    ctx: UpsertTaskTriggerContext,
  ): Promise<{ trigger: TaskTriggerRecord; warning?: string }> {
    const currentDepth = ctx.triggerDepth ?? 0
    const incomingTaints = normalizeTriggerTaintSources(ctx.taintSources)
    const incomingAutoDepth = normalizeTriggerAutoChainDepth(ctx.autoChainDepth)
    if (ctx.origin === 'event') {
      if (incomingTaints.length > 0) {
        throw new Error(`安全拦截：当前后台事件轮次携带外部不可信/CI 失败污点来源（${incomingTaints.join(', ')}），禁止创建或更新触发器`)
      }
      if (input.then.kind !== 'wake_bot') {
        throw new Error('权限拒绝：后台事件轮次仅允许创建 wake_bot 类型的触发器，禁止直接创建写动作触发器')
      }
      if (currentDepth >= MAX_TASK_TRIGGER_CHAIN_DEPTH) {
        throw new Error(`链式深度超限：当前触发链深度已达上限 (${MAX_TASK_TRIGGER_CHAIN_DEPTH})，禁止继续嵌套创建触发器`)
      }
    }

    if (input.idempotencyKey !== undefined && input.triggerId === undefined) {
      const existing = this.deps.store.findByIdempotencyKey(input.idempotencyKey)
      if (existing !== null) return { trigger: existing }
    }

    const nowDate = this.now()
    const nowIso = nowDate.toISOString()
    const existingById = input.triggerId !== undefined ? this.deps.store.get(input.triggerId) : null
    if (input.triggerId !== undefined && existingById === null) throw new Error(`未找到触发器 ${input.triggerId}`)
    if (existingById !== null && existingById.status !== 'pending' && existingById.status !== 'delayed') {
      throw new Error(`触发器 ${existingById.id} 当前状态为 ${existingById.status}，无法修改`)
    }
    if (existingById === null && this.deps.store.listPending().length >= MAX_PENDING_TASK_TRIGGERS) {
      throw new Error(`挂起触发器数量已达上限 (${MAX_PENDING_TASK_TRIGGERS})，请先取消过期规则`)
    }

    const { when, baselineWarning } = await normalizeTriggerCondition(input.when, nowDate, {
      fetchTaskDetail: target => this.fetchTaskDetail(target),
      trackRemoteTarget: (target, detail) => this.trackRemoteTargetIfNeeded(target, detail),
      ...(this.deps.getNodeVersion !== undefined ? { getNodeVersion: this.deps.getNodeVersion } : {}),
    })
    const then = taskTriggerActionSchema.parse(input.then)
    const expiresMs =
      input.expiresInSeconds !== undefined
        ? Math.max(5, Math.trunc(input.expiresInSeconds)) * 1000
        : Math.max(1, input.expiresInHours ?? DEFAULT_TASK_TRIGGER_EXPIRES_HOURS) * 3_600_000
    const expiresAt =
      when.kind === 'timer' ? undefined : new Date(nowDate.getTime() + expiresMs).toISOString()

    const nextDepth = ctx.origin === 'event' ? currentDepth + 1 : 0
    const chainId =
      ctx.origin === 'event' && ctx.triggerChainId !== undefined
        ? ctx.triggerChainId
        : `chn_${randomUUID().slice(0, 12)}`

    const mergedTaints = normalizeTriggerTaintSources(existingById?.taintSources, incomingTaints)
    const mergedAutoDepth = normalizeTriggerAutoChainDepth(
      Math.max(existingById?.autoChainDepth ?? 0, incomingAutoDepth ?? 0),
    )

    const saved = this.deps.store.save({
      id: existingById?.id ?? `trg_${randomUUID().slice(0, 12)}`,
      name: input.name.trim().slice(0, 160), status: 'pending', when, then,
      createdAt: existingById?.createdAt ?? nowIso, updatedAt: nowIso,
      ...(expiresAt !== undefined ? { expiresAt } : {}), onExpire: input.onExpire ?? 'wake_bot',
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.ownerChatId !== undefined ? { ownerChatId: input.ownerChatId } : {}),
      category: input.category ?? 'host',
      ...(input.subtaskLinkId !== undefined ? { subtaskLinkId: input.subtaskLinkId } : {}),
      chainId, chainDepth: nextDepth, createdOrigin: ctx.origin,
      ...(mergedTaints.length > 0 ? { taintSources: mergedTaints } : {}),
      ...(mergedAutoDepth !== undefined ? { autoChainDepth: mergedAutoDepth } : {}),
    })
    this.notifyChanged()

    const selfLinkWarning =
      when.kind === 'task_event' &&
      then.kind === 'send_to_task' &&
      when.target.chatId === then.target.chatId
        ? '已检测到同一任务自联动（one-shot 仅触发一次，不会形成循环）。'
        : undefined
    const warning = [selfLinkWarning, baselineWarning].filter(Boolean).join(' ') || undefined
    return { trigger: saved, ...(warning !== undefined ? { warning } : {}) }
  }

  cancelTriggers(input: {
    triggerId?: string
    chatId?: string
    ownerChatId?: string
    category?: TaskTriggerCategory
    subtaskLinkId?: string
    reason?: string
  }): string[] {
    const nowIso = this.now().toISOString()
    if (!input.triggerId && !input.chatId && !input.ownerChatId && !input.subtaskLinkId) return []
    const targets = this.deps.store.listPending().filter(t => {
      if (input.triggerId !== undefined && t.id !== input.triggerId) return false
      if (input.chatId !== undefined && !triggerInvolvesChatId(t, input.chatId)) return false
      if (input.ownerChatId !== undefined && t.ownerChatId !== input.ownerChatId) return false
      if (input.category !== undefined && t.category !== input.category) return false
      if (input.subtaskLinkId !== undefined && t.subtaskLinkId !== input.subtaskLinkId) return false
      return true
    })
    const cancelledIds: string[] = []
    for (const item of targets) {
      const updated = this.deps.store.update(item.id, prev => ({
        ...prev, status: 'cancelled', updatedAt: nowIso, cancelReason: input.reason ?? '用户取消',
      }))
      if (updated === null) continue
      cancelledIds.push(updated.id)
      this.recordRun(updated, 'cancelled', input.reason ?? '已取消触发器', nowIso)
    }
    if (cancelledIds.length > 0) this.notifyChanged()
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
        } else {
          this.notifyChanged()
        }
      }
    }
    return matched
  }

  async reconcileOnStart(): Promise<void> {
    const nowIso = this.now().toISOString()
    let changed = false
    for (const item of this.deps.store.listAll()) {
      if (item.status !== 'firing') continue
      const failed = this.deps.store.update(item.id, prev => ({
        ...prev,
        status: 'failed',
        updatedAt: nowIso,
        lastError: 'Broker 重启时正在执行，按防重放原则标记为失败',
      }))
      if (failed === null) continue
      changed = true
      this.recordRun(failed, 'failed', 'Broker 重启中断执行，未自动重放', nowIso, undefined, 'interrupted_during_fire')
      this.deps.publishWakeEvent({
        triggerId: failed.id, triggerName: failed.name,
        summary: `触发器「${failed.name}」在 Broker 重启期间中断，未自动重放，请确认是否需要手动补发。`,
        instruction: `请告知用户触发器「${failed.name}」因 Broker 重启中断，并确认后续处理。`,
        severity: 'high', chainId: failed.chainId, chainDepth: failed.chainDepth,
        ...triggerWakeSecurityFields(failed),
      })
    }
    if (this.deps.store.pruneExpiredTerminals(this.now().getTime()) > 0) changed = true
    if (changed) this.notifyChanged()
    await this.tick(true)
  }

  async tick(forceReconcile = false): Promise<number> {
    if (this.tickInFlight) return 0
    this.tickInFlight = true
    try {
      return await this.runTick(forceReconcile)
    } finally {
      this.tickInFlight = false
    }
  }

  private async runTick(forceReconcile: boolean): Promise<number> {
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    let firedCount = 0

    for (const item of this.deps.store.listPending()) {
      if (item.status === 'pending' && item.when.kind === 'node_version') {
        const curVer = this.deps.getNodeVersion?.(item.when.nodeId) ?? null
        if (hasNodeVersionAdvanced(item.when, curVer)) {
          if (this.consumeRateLimit(nowMs)) {
            await this.fireTrigger(item, [], this.buildNodeVersionPrefix(item, curVer))
            firedCount += 1
          }
          continue
        }
      }
      if (item.expiresAt !== undefined && Date.parse(item.expiresAt) <= nowMs) {
        this.markExpired(item, nowIso, '等待超时已过期')
        continue
      }
      if (item.status === 'delayed' && item.delayedUntil !== undefined) {
        if (Date.parse(item.delayedUntil) <= nowMs && this.consumeRateLimit(nowMs)) {
          const curVer = item.when.kind === 'node_version' ? (this.deps.getNodeVersion?.(item.when.nodeId) ?? null) : null
          await this.fireTrigger(item, item.delayedSnapshots ?? [], this.buildNodeVersionPrefix(item, curVer))
          firedCount += 1
        }
        continue
      }
      if (item.when.kind === 'timer') {
        const dueMs = Date.parse(item.when.fireAt)
        if (dueMs > nowMs) continue
        const overdueSec = Math.floor((nowMs - dueMs) / 1000)
        const skipWindowSec = Math.ceil(this.tickIntervalMs / 1000) * 2
        const shouldSkip =
          (item.when.misfirePolicy === 'skip_and_notify' && overdueSec > skipWindowSec) ||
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
      if (this.deps.store.pruneExpiredTerminals(nowMs) > 0) this.notifyChanged()
      firedCount += await this.reconcilePendingEventTriggers()
    }
    return firedCount
  }

  async reconcilePendingEventTriggers(): Promise<number> {
    let matched = 0
    for (const trigger of this.deps.store.listPending().filter(t => t.status === 'pending')) {
      if (trigger.when.kind === 'task_event') {
        const res = await this.fetchTaskDetail(trigger.when.target)
        const out = await this.handleReconcileTarget(trigger, trigger.when.target, trigger.when.on, trigger.when.baseline, res, true)
        matched += out.matched
      } else if (trigger.when.kind === 'task_barrier') {
        for (const target of trigger.when.targets) {
          const key = taskTriggerTargetKey(target)
          if (trigger.when.satisfied[key] !== undefined) continue
          const res = await this.fetchTaskDetail(target)
          const out = await this.handleReconcileTarget(trigger, target, trigger.when.on, trigger.when.baselines?.[key], res, trigger.when.mode === 'all')
          matched += out.matched
          if (out.terminated) break
        }
      }
    }
    return matched
  }

  private async handleReconcileTarget(
    trigger: TaskTriggerRecord, target: TaskTriggerTargetRef, onEvents: readonly TaskTriggerEvent[],
    baseline: TaskTriggerBaseline | undefined, res: TaskDetailFetchResult, terminateOnPrClosed: boolean,
  ): Promise<{ matched: number; terminated: boolean }> {
    if (res.detail !== null) {
      if (trigger.lastError !== undefined) {
        this.deps.store.update(trigger.id, prev => { const { lastError: _, ...rest } = prev; return { ...rest, updatedAt: this.now().toISOString() } })
      }
      const ev = detectReconciledEvent(onEvents, res.detail, baseline)
      if (ev !== null) {
        const matched = await this.onTaskSignal({ ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}), chatId: target.chatId, event: ev })
        return { matched, terminated: false }
      }
      if (terminateOnPrClosed) {
        const closedReason = detectUpstreamPrClosedUnmerged(onEvents, res.detail, baseline)
        if (closedReason !== null) {
          this.terminateForUpstreamPrClosed(trigger, closedReason, target)
          return { matched: 0, terminated: true }
        }
      }
      return { matched: 0, terminated: false }
    }
    if (res.notFound === true && onEvents.includes('archived')) {
      const matched = await this.onTaskSignal({ ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}), chatId: target.chatId, event: 'archived' })
      return { matched, terminated: false }
    }
    if (res.error !== undefined && trigger.lastError !== res.error) {
      this.deps.store.update(trigger.id, prev => ({ ...prev, lastError: res.error!, updatedAt: this.now().toISOString() }))
      this.notifyChanged()
    }
    return { matched: 0, terminated: false }
  }

  private terminateForUpstreamPrClosed(trigger: TaskTriggerRecord, reason: string, target: TaskTriggerTargetRef): void {
    const nowIso = this.now().toISOString()
    let transitioned = false
    const updated = this.deps.store.update(trigger.id, prev => {
      if (prev.status !== 'pending' && prev.status !== 'delayed') return prev
      transitioned = true
      return { ...prev, status: 'cancelled', updatedAt: nowIso, cancelReason: reason }
    })
    if (!transitioned || updated === null) return
    this.recordRun(updated, 'cancelled', reason, nowIso, target.chatId)
    this.notifyChanged()
    this.deps.publishWakeEvent(buildUpstreamPrClosedWakeEvent(updated, reason, target))
  }

  private trackRemoteTargetIfNeeded(target: TaskTriggerTargetRef, detail: Record<string, unknown> | null): void {
    if (target.deviceId === undefined || this.deps.onRemoteTargetReferenced === undefined) return
    const projectPath = typeof detail?.projectPath === 'string' && detail.projectPath.length > 0 ? detail.projectPath : undefined
    const title = typeof detail?.title === 'string' && detail.title.length > 0 ? detail.title : undefined
    this.deps.onRemoteTargetReferenced({ deviceId: target.deviceId, chatId: target.chatId, ...(projectPath !== undefined ? { projectPath } : {}), ...(title !== undefined ? { title } : {}) })
  }

  private async handleEventMatch(
    trigger: TaskTriggerRecord,
    snapshots: TaskTriggerSourceSnapshot[],
  ): Promise<void> {
    const afterDelay =
      (trigger.when.kind === 'task_event' || trigger.when.kind === 'task_barrier') &&
      (trigger.when.afterDelaySeconds ?? 0) > 0
        ? trigger.when.afterDelaySeconds!
        : 0
    const delayMs = afterDelay > 0 ? afterDelay * 1000 : this.consumeRateLimit(this.now().getTime()) ? 0 : this.tickIntervalMs
    if (delayMs === 0) {
      await this.fireTrigger(trigger, snapshots)
      return
    }
    const nowDate = this.now()
    let transitioned = false
    this.deps.store.update(trigger.id, prev => {
      if (prev.status !== 'pending') return prev
      transitioned = true
      return {
        ...prev, status: 'delayed', updatedAt: nowDate.toISOString(),
        delayedUntil: new Date(nowDate.getTime() + delayMs).toISOString(), delayedSnapshots: snapshots,
      }
    })
    if (transitioned) this.notifyChanged()
  }

  private async fireTrigger(
    trigger: TaskTriggerRecord,
    snapshots: readonly TaskTriggerSourceSnapshot[],
    nodeVersionPrefix?: string,
  ): Promise<void> {
    if (this.firingIds.has(trigger.id)) return
    this.firingIds.add(trigger.id)
    const nowIso = this.now().toISOString()
    let current = trigger
    try {
      const locked = this.deps.store.update(trigger.id, prev =>
        prev.status === 'pending' || prev.status === 'delayed' ? { ...prev, status: 'firing', updatedAt: nowIso } : prev,
      )
      if (locked === null || locked.status !== 'firing') return
      current = locked
      this.notifyChanged()

      const action = locked.then
      let affectedChatId: string | undefined
      let summary: string
      let notifyBot: TaskTriggerDirectActionResult['notifyBot']
      if (action.kind === 'wake_bot' || action.kind === 'wake_orchestrator') {
        const rendered = renderTriggerText(action.instruction, snapshots, action.includeSourceContext)
        const first = snapshots[0]
        this.deps.publishWakeEvent({
          triggerId: locked.id, triggerName: locked.name, summary: `触发器「${locked.name}」已命中，唤醒处理`,
          instruction: rendered, severity: action.severity, chainId: locked.chainId, chainDepth: locked.chainDepth,
          ...triggerWakeSecurityFields(locked),
          ...(first?.chatId !== undefined ? { chatId: first.chatId } : {}),
          ...(first?.deviceId !== undefined ? { deviceId: first.deviceId } : {}),
        })
        summary = `已唤醒 Bot（chainDepth=${locked.chainDepth}）`
      } else {
        if (action.kind === 'promote_task' && locked.createdOrigin !== 'user') {
          throw new Error('权限拒绝：promote_task 触发器仅允许在 user Turn 创建后执行')
        }
        const rendered = renderDirectActionText(action, snapshots, nodeVersionPrefix)
        const result = await this.deps.executeDirectAction(action, rendered, {
          triggerId: locked.id, triggerName: locked.name, createdOrigin: locked.createdOrigin, snapshots,
          ...(nodeVersionPrefix !== undefined ? { nodeVersionPrefix } : {}),
        })
        if (result.retryAfterSeconds !== undefined) {
          const nextRetry = (locked.retryCount ?? 0) + 1
          if (nextRetry <= MAX_BUSY_RETRY_ATTEMPTS) {
            const retryNow = this.now()
            this.deps.store.update(locked.id, prev => ({
              ...prev, status: 'delayed', updatedAt: retryNow.toISOString(),
              delayedUntil: new Date(retryNow.getTime() + result.retryAfterSeconds! * 1000).toISOString(),
              delayedSnapshots: [...snapshots], retryCount: nextRetry, lastError: result.summary.slice(0, 1000),
            }))
            this.notifyChanged()
            return
          }
          throw new Error(`目标任务持续繁忙（已重试 ${MAX_BUSY_RETRY_ATTEMPTS} 次）：${result.summary}`)
        }
        affectedChatId = result.affectedChatId
        summary = result.summary
        notifyBot = result.notifyBot
      }

      const doneIso = this.now().toISOString()
      this.deps.store.update(locked.id, prev => {
        const { lastError: _e, delayedUntil: _d, delayedSnapshots: _s, ...rest } = prev
        return { ...rest, status: 'fired', firedAt: doneIso, updatedAt: doneIso }
      })
      this.recordRun(locked, 'fired', summary, doneIso, affectedChatId)
      this.notifyChanged()
      if (notifyBot !== undefined) {
        this.deps.publishWakeEvent({
          triggerId: locked.id, triggerName: locked.name, summary: notifyBot.summary, instruction: notifyBot.instruction,
          severity: notifyBot.severity ?? 'low', chainId: locked.chainId, chainDepth: locked.chainDepth,
          ...triggerWakeSecurityFields(locked),
          ...(affectedChatId !== undefined ? { chatId: affectedChatId } : {}),
        })
      }
      if (locked.category === 'subtask_terminal' && locked.ownerChatId !== undefined && locked.subtaskLinkId !== undefined) {
        this.cancelTriggers({
          ownerChatId: locked.ownerChatId, subtaskLinkId: locked.subtaskLinkId,
          category: 'subtask_alert', reason: 'Subtask 已到达终态，自动清理异常监听器',
        })
      }
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error)
      const failDate = this.now()
      const failIso = failDate.toISOString()
      const plan = computeTransientRetryPlan({
        trigger: current, error, nowMs: failDate.getTime(), tickIntervalMs: this.tickIntervalMs,
        ...(this.deps.transientRetryDelaysSec !== undefined ? { retryDelaysSec: this.deps.transientRetryDelaysSec } : {}),
      })
      if (plan.shouldRetry) {
        const note = formatTransientRetryError(plan, rawMsg)
        this.deps.store.update(current.id, prev => ({
          ...prev, status: 'delayed', updatedAt: failIso, delayedUntil: plan.nextRetryAtIso,
          delayedSnapshots: [...snapshots], retryCount: plan.nextRetryCount, lastError: note,
        }))
        this.logger.warn(`taskTrigger transient retry (${current.id}): ${note}`)
        this.notifyChanged()
        return
      }
      const errMsg = formatFinalFailureError(plan, rawMsg)
      this.deps.store.update(current.id, prev => {
        const { delayedUntil: _d, ...rest } = prev
        return { ...rest, status: 'failed', updatedAt: failIso, lastError: errMsg.slice(0, 1000) }
      })
      this.recordRun(current, 'failed', `执行失败：${errMsg.slice(0, 300)}`, failIso, undefined, errMsg.slice(0, 1000))
      this.notifyChanged()
      if (current.then.kind !== 'wake_bot' && current.then.kind !== 'wake_orchestrator') {
        this.deps.publishWakeEvent(buildDirectActionFailureWakeEvent(current, errMsg, snapshots))
      }
    } finally {
      this.firingIds.delete(trigger.id)
    }
  }

  private buildNodeVersionPrefix(item: TaskTriggerRecord, currentVersion: string | null): string | undefined {
    if (item.when.kind !== 'node_version') return undefined
    return formatNodeVersionWakePrefix({
      ...(item.when.nodeId !== undefined ? { nodeId: item.when.nodeId } : {}),
      baselineVersion: item.when.baselineVersion, currentVersion,
      ...(item.when.expectedMinVersion !== undefined ? { expectedMinVersion: item.when.expectedMinVersion } : {}),
    })
  }

  private markExpired(item: TaskTriggerRecord, nowIso: string, reason: string): void {
    let transitioned = false
    const updated = this.deps.store.update(item.id, prev => {
      if (prev.status !== 'pending' && prev.status !== 'delayed') return prev
      transitioned = true
      return { ...prev, status: 'expired', updatedAt: nowIso, cancelReason: reason }
    })
    if (!transitioned || updated === null) return
    this.recordRun(updated, 'expired', reason, nowIso)
    this.notifyChanged()
    if (updated.onExpire === 'wake_bot') {
      this.deps.publishWakeEvent({
        triggerId: updated.id, triggerName: updated.name,
        summary: `触发器「${updated.name}」已过期：${reason}`,
        instruction: `触发器「${updated.name}」未能按期触发（${reason}），请向用户同步或决定是否重新安排。`,
        severity: 'medium', chainId: updated.chainId, chainDepth: updated.chainDepth,
        ...triggerWakeSecurityFields(updated),
      })
    } else if (updated.onExpire === 'send_to_task' && updated.then.kind === 'send_to_task') {
      const curVer =
        updated.when.kind === 'node_version'
          ? (this.deps.getNodeVersion?.(updated.when.nodeId) ?? null)
          : undefined
      const text = buildExpiredSendText(updated, reason, curVer)
      void this.deps.executeDirectAction(updated.then, text).catch(err => {
        this.logger.warn(`expired trigger send_to_task failed for ${updated.id}: ${String(err)}`)
      })
    }
  }

  private notifyChanged(): void {
    if (this.deps.onChanged === undefined) return
    try { this.deps.onChanged(this.deps.store.list({ limit: 200 })) }
    catch (err) { this.logger.warn(`taskTrigger onChanged callback failed: ${String(err)}`) }
  }

  private recordRun(
    trigger: TaskTriggerRecord, outcome: 'fired' | 'failed' | 'expired' | 'cancelled',
    summary: string, at: string, affectedChatId?: string, error?: string,
  ): void {
    this.deps.store.appendRun({
      runId: `run_${randomUUID().slice(0, 12)}`, triggerId: trigger.id, triggerName: trigger.name,
      outcome, at, actionKind: trigger.then.kind, summary,
      ...(affectedChatId !== undefined ? { affectedChatId } : {}),
      ...(trigger.ownerChatId !== undefined ? { ownerChatId: trigger.ownerChatId } : {}),
      ...(trigger.category !== undefined ? { category: trigger.category } : {}),
      ...(error !== undefined ? { error } : {}),
      chainId: trigger.chainId, chainDepth: trigger.chainDepth,
    })
    if (this.deps.onRemoteTargetReleased !== undefined) {
      for (const target of extractTriggerRemoteWhenTargets(trigger)) {
        if (!this.deps.store.hasActiveRemoteWhenTarget(target.deviceId, target.chatId, trigger.id)) {
          this.deps.onRemoteTargetReleased(target)
        }
      }
    }
  }

  private consumeRateLimit(nowMs: number): boolean {
    const cutoff = nowMs - 60_000
    while (this.fireTimestamps.length > 0 && this.fireTimestamps[0]! < cutoff) this.fireTimestamps.shift()
    if (this.fireTimestamps.length >= this.maxFiresPerMinute) return false
    this.fireTimestamps.push(nowMs)
    return true
  }

  private async fetchTaskDetail(target: TaskTriggerTargetRef): Promise<{ detail: Record<string, unknown> | null; error?: string; notFound?: boolean }> {
    try {
      const detail = await this.deps.getTaskDetail(target.chatId, target.deviceId)
      this.detailWarnAt.delete(taskTriggerTargetKey(target))
      return { detail }
    } catch (error) {
      const key = taskTriggerTargetKey(target)
      const nowMs = this.now().getTime()
      const msg = formatTaskDetailPollError(error)
      if (nowMs - (this.detailWarnAt.get(key) ?? 0) >= 300_000) {
        this.detailWarnAt.set(key, nowMs)
        this.logger.warn(`taskTrigger getTaskDetail failed (${key}): ${msg}`)
      }
      return { detail: null, error: msg, notFound: isNotFoundTaskDetailError(error) }
    }
  }

  private async captureSnapshot(target: TaskTriggerTargetRef, event: TaskTriggerEvent): Promise<TaskTriggerSourceSnapshot> {
    const { detail } = await this.fetchTaskDetail(target)
    if (detail !== null) return buildSnapshotFromDetail(target, event, detail)
    return { ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}), chatId: target.chatId, title: target.chatId, event }
  }
}
