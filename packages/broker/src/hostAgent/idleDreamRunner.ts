import type { HostAgentModelSelection, HostAgentTranscriptEntry } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { silentLogger, type Logger } from '../log.js'
import {
  DEFAULT_DREAM_IDLE_EXPLICIT_MS, DEFAULT_DREAM_IDLE_PERIODIC_MS, DEFAULT_DREAM_PERIODIC_INTERVAL_MS,
  DEFAULT_DREAM_SILENT_EVENT_THRESHOLD, DEFAULT_DREAM_SILENT_WINDOW_MS, DEFAULT_DREAM_STARTUP_RECONCILE_DELAY_MS,
  MemoryDreamEngine, evaluateDreamGate, isTaintedInboxEntry, listAccessibleManagedProjects,
  needsScopeBudgetMaintenance, readDreamWatermark, type DreamGateDecision, type DreamGateThresholds,
  type DreamRunResult, type HierarchicalMemoryStore, type MemoryActor, type MemoryScopeRef,
} from '../memory/index.js'
import {
  appendDreamScheduleTelemetry, classifyDreamErrorCode, hasUnconsumedTelemetryDigests,
  sanitizeDreamErrorSummary,
  type DreamScheduleErrorCode, type DreamScheduleOutcome, type DreamScheduleTrigger,
} from '../telemetry/dreamTelemetry.js'
import {
  runTelemetryPhase2Cycle,
  type TelemetryPhase2RoutingContext,
} from '../telemetry/phase2Runner.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import { streamHostLlm, type HostLlmFetch } from './llmClient.js'
import { buildMemoryActor } from './memoryBridge.js'
import { createStreamAbortGuard } from './sseStream.js'
import type { HostAgentBotContext } from './stateProjection.js'
import type { HostAgentMetaRecord, HostAgentStore } from './store.js'
import { DEVICE_HOST_ID } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostCreateTaskInput } from './taskBridgeHelpers.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

export const DEFAULT_DREAM_TIMEOUT_MS = 180_000
export const DEFAULT_DREAM_MAX_TOKENS = 2_048

export type SilentDreamActivityKind = 'auto_archive' | 'task_terminal' | 'silent_event'

export interface HostIdleDreamOptions {
  /** 是否启用后台无感 Dreaming 巩固（默认 true）。 */
  enabled?: boolean
  thresholds?: DreamGateThresholds
  timeoutMs?: number
  maxTokens?: number
  /** Broker 启动后延迟执行 0-Token 水位对账的毫秒数（默认 30s）。 */
  startupReconcileDelayMs?: number
  /** 0-Token 静默/归档事件累计达到该阈值后独立武装 Dreaming（默认 3）。 */
  silentEventThreshold?: number
  /** 0-Token 静默/归档事件保底武装窗口（默认 30min）。 */
  silentEventWindowMs?: number
}

export interface HostIdleDreamRunnerDeps {
  brokerRoot?: string
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  confirmations?: TaskConfirmationStore
  taskBridge?: Pick<HostTaskBridge, 'createTask'>
  createTelemetryPlanTask?: (input: HostCreateTaskInput) => Promise<{ chatId: string; branch?: string; projectPath: string }>
  getTelemetryRoutingContext?: () => TelemetryPhase2RoutingContext | null
  listManagedProjects: () => string[]
  botContext?: HostAgentBotContext
  onBotMemoryMutated?: (botId: string) => void | Promise<void>
  resolveLlmRoute: (selection?: HostAgentModelSelection) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  resolveDreamLlmRoute?: (selection?: HostAgentModelSelection) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  getProxyEnv?: () => Promise<Record<string, string>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  now: () => Date
  isStopped: () => boolean
  isDraining: () => boolean
  isBusy: () => boolean
  isCompressionRunning: () => boolean
  logger?: Logger
}

function primaryScopeForActor(actor: MemoryActor): MemoryScopeRef {
  return (actor.kind === 'scenario' || actor.kind === 'starhive') && actor.botId !== undefined
    ? { kind: 'bot', botId: actor.botId }
    : { kind: 'global' }
}

function candidateScopesForActor(actor: MemoryActor): MemoryScopeRef[] {
  const scopes: MemoryScopeRef[] = []
  if (actor.kind !== 'scenario') scopes.push({ kind: 'global' })
  if (actor.kind !== 'device_host' && actor.botId !== undefined) {
    scopes.push({ kind: 'bot', botId: actor.botId })
  }
  for (const projectPath of listAccessibleManagedProjects(actor)) {
    scopes.push({ kind: 'project', projectPath })
  }
  return scopes
}

function lastForegroundActivityMs(
  entries: readonly HostAgentTranscriptEntry[],
  meta: HostAgentMetaRecord | null,
): number | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!
    if (entry.kind === 'user' || entry.kind === 'assistant') {
      const ts = Date.parse(entry.at)
      if (Number.isFinite(ts)) return ts
    }
  }
  if (meta !== null) {
    const updatedMs = Date.parse(meta.updatedAt)
    if (Number.isFinite(updatedMs)) return updatedMs
  }
  return null
}

/**
 * 与 `HostIdleCompressor` 协同的后台 Dreaming 空闲调度器：
 * - 常规轨默认空闲 10 分钟，存在未处理 `explicit` inbox 时缩短至 6 分钟；
 * - 支持 Broker 启动 30s 延迟 0-Token 水位对账（含持久化真实空闲时长与遥测 digests 核查）；
 * - 支持 0-Token 自动归档/静默事件计数与保底窗口独立武装，不再强绑定前台 LLM 轮次结束；
 * - 与 DCP 空闲压缩严格互斥：若触发时 DCP 在途则延后至 DCP 完成回调接力执行（复用刚产出的 span 摘要）；
 * - 共享前台 `isBusy()` 检查与 `AbortController` 立即中止，绝不持有 turnLocks。
 */
export class HostIdleDreamRunner {
  private readonly enabled: boolean
  private readonly thresholds: DreamGateThresholds | undefined
  private readonly timeoutMs: number
  private readonly maxTokens: number
  private readonly startupReconcileDelayMs: number
  private readonly silentEventThreshold: number
  private readonly silentEventWindowMs: number
  private readonly logger: Logger
  private readonly engine: MemoryDreamEngine
  private timer: NodeJS.Timeout | null = null
  private timerDueAtMs: number | null = null
  private startupTimer: NodeJS.Timeout | null = null
  private activeAbort: AbortController | null = null
  private activeRun: Promise<DreamRunResult | null> | null = null
  private idleSinceMs: number | null = null
  private scheduledDelayMs = 0
  private pendingAfterCompression = false
  private pendingSilentCount = 0
  private firstSilentEventAtMs: number | null = null
  private stopped = false

  constructor(private readonly deps: HostIdleDreamRunnerDeps, options?: HostIdleDreamOptions) {
    this.enabled = options?.enabled ?? true
    this.thresholds = options?.thresholds
    this.timeoutMs = Math.max(2_000, options?.timeoutMs ?? DEFAULT_DREAM_TIMEOUT_MS)
    this.maxTokens = Math.max(512, options?.maxTokens ?? DEFAULT_DREAM_MAX_TOKENS)
    this.startupReconcileDelayMs = Math.max(0, options?.startupReconcileDelayMs ?? DEFAULT_DREAM_STARTUP_RECONCILE_DELAY_MS)
    this.silentEventThreshold = Math.max(1, Math.trunc(options?.silentEventThreshold ?? DEFAULT_DREAM_SILENT_EVENT_THRESHOLD))
    this.silentEventWindowMs = Math.max(0, options?.silentEventWindowMs ?? DEFAULT_DREAM_SILENT_WINDOW_MS)
    this.logger = deps.logger ?? silentLogger
    this.engine = new MemoryDreamEngine(deps.memoryStore, { now: deps.now, logger: this.logger })
  }

  private isInterrupted(signal?: AbortSignal): boolean {
    return this.stopped || this.deps.isStopped() || this.deps.isDraining() || this.deps.isBusy() || signal?.aborted === true
  }

  private isTelemetryOwnerScope(): boolean {
    return this.deps.botContext === undefined || this.deps.botContext.kind === 'starhive'
  }

  private telemetryScope(): string {
    if (this.deps.botContext === undefined) return 'global'
    const id = this.deps.botContext.id.trim()
    if (id.length === 0) return 'global'
    return id.startsWith('bot:') ? id : `bot:${id}`
  }

  private buildActor(): MemoryActor {
    return buildMemoryActor({
      ...(this.deps.botContext !== undefined ? { botContext: this.deps.botContext } : {}),
      listManagedProjects: this.deps.listManagedProjects,
    })
  }

  private recordTelemetry(event: {
    trigger: DreamScheduleTrigger
    outcome: DreamScheduleOutcome
    track?: DreamRunResult['track']
    reason?: string
    errorCode?: DreamScheduleErrorCode
    errorSummary?: string
    nextPlannedAt?: string
    idleMs?: number
  }): void {
    if (this.deps.brokerRoot === undefined) return
    try {
      appendDreamScheduleTelemetry(this.deps.brokerRoot, {
        at: this.deps.now().toISOString(),
        scope: this.telemetryScope(),
        trigger: event.trigger,
        outcome: event.outcome,
        ...(event.track !== undefined ? { track: event.track } : {}),
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
        ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
        ...(event.errorSummary !== undefined ? { errorSummary: event.errorSummary } : {}),
        ...(event.nextPlannedAt !== undefined ? { nextPlannedAt: event.nextPlannedAt } : {}),
        pendingSilentCount: this.pendingSilentCount,
        ...(event.idleMs !== undefined ? { idleMs: event.idleMs } : {}),
      })
    } catch {
      // 调度遥测落盘失败不影响主流程
    }
  }

  private computeEffectiveIdleMs(
    nowMs: number,
    entries: readonly HostAgentTranscriptEntry[],
    meta: HostAgentMetaRecord | null,
  ): number {
    const memoryIdleMs = this.idleSinceMs !== null ? Math.max(0, nowMs - this.idleSinceMs) : 0
    const lastFgMs = lastForegroundActivityMs(entries, meta)
    const persistedIdleMs = lastFgMs !== null ? Math.max(0, nowMs - lastFgMs) : 0
    return Math.max(memoryIdleMs, persistedIdleMs, this.scheduledDelayMs)
  }

  private evaluateCurrentGate(
    nowMs: number,
    idleMs: number,
    entries: readonly HostAgentTranscriptEntry[],
  ): DreamGateDecision {
    const actor = this.buildActor()
    const scopes = candidateScopesForActor(actor)
    const watermark = readDreamWatermark(this.deps.memoryStore.brokerRoot, primaryScopeForActor(actor))
    const lastInboxMs = watermark.lastInboxAt ? Date.parse(watermark.lastInboxAt) : Number.NEGATIVE_INFINITY
    let hasExplicitInbox = false
    let hasUnprocessedInbox = false
    for (const scope of scopes) {
      for (const entry of this.deps.memoryStore.readInboxEntries(scope)) {
        if (isTaintedInboxEntry(entry)) continue
        const ts = Date.parse(entry.at)
        if (Number.isFinite(lastInboxMs) && Number.isFinite(ts) && ts <= lastInboxMs) continue
        hasUnprocessedInbox = true
        if (entry.explicit) hasExplicitInbox = true
      }
    }
    const newInteractionCount = entries.filter(
      e => e.seq > watermark.lastTranscriptSeq && (e.kind === 'user' || e.kind === 'assistant'),
    ).length
    const lastDigestMs = watermark.lastDigestAt ? Date.parse(watermark.lastDigestAt) : Number.NEGATIVE_INFINITY
    const newTaskDigestCount = this.deps.store.readArchiveDigests(DEVICE_HOST_ID).filter(d => {
      if (d.kind !== 'task') return false
      const ts = Date.parse(d.at)
      return !Number.isFinite(lastDigestMs) || !Number.isFinite(ts) || ts > lastDigestMs
    }).length
    const needsMaintenance = scopes.some(s => needsScopeBudgetMaintenance(this.deps.memoryStore, s, nowMs))
    return evaluateDreamGate({
      nowMs,
      idleMs,
      watermark,
      hasUnprocessedExplicitInbox: hasExplicitInbox,
      hasUnprocessedInbox,
      newInteractionCount,
      newTaskDigestCount,
      needsBudgetMaintenance: needsMaintenance,
      ...(this.thresholds !== undefined ? { thresholds: this.thresholds } : {}),
    })
  }

  private armTimer(
    delayMs: number,
    trigger: DreamScheduleTrigger,
    opts?: { keepEarlier?: boolean; outcome?: 'scheduled' | 'deferred'; reason?: string; idleMs?: number },
  ): void {
    const nowMs = this.deps.now().getTime()
    const effectiveDelayMs = Math.max(0, Math.trunc(delayMs))
    const dueAtMs = nowMs + effectiveDelayMs
    if (opts?.keepEarlier === true && this.timer !== null && this.timerDueAtMs !== null && this.timerDueAtMs <= dueAtMs) {
      return
    }
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.scheduledDelayMs = trigger === 'turn_idle' ? effectiveDelayMs : 0
    this.timerDueAtMs = dueAtMs
    this.timer = setTimeout(() => {
      this.timer = null
      this.timerDueAtMs = null
      void this.triggerIfIdle(trigger)
    }, effectiveDelayMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
    this.recordTelemetry({
      trigger,
      outcome: opts?.outcome ?? 'scheduled',
      ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
      nextPlannedAt: new Date(dueAtMs).toISOString(),
      ...(opts?.idleMs !== undefined ? { idleMs: opts.idleMs } : {}),
    })
  }

  isRunning(): boolean { return this.activeRun !== null }
  hasPendingTimer(): boolean { return this.timer !== null }
  hasPendingStartupReconcile(): boolean { return this.startupTimer !== null }

  schedule(): void {
    if (!this.enabled || this.isInterrupted()) return
    const nowMs = this.deps.now().getTime()
    if (this.idleSinceMs === null) this.idleSinceMs = nowMs
    const hasExplicit = this.engine.hasPendingExplicitInbox(this.buildActor())
    const delayMs = hasExplicit
      ? (this.thresholds?.idleExplicitMs ?? DEFAULT_DREAM_IDLE_EXPLICIT_MS)
      : (this.thresholds?.idlePeriodicMs ?? DEFAULT_DREAM_IDLE_PERIODIC_MS)
    this.armTimer(delayMs, 'turn_idle', {
      reason: hasExplicit ? 'turn_idle_explicit' : 'turn_idle_periodic',
    })
  }

  /** Broker 启动就绪后延迟执行一次 0-Token 水位对账，消除高频热更新/重启导致的调度饿死。 */
  scheduleStartupReconcile(): void {
    if (!this.enabled || this.stopped || this.deps.isStopped() || this.deps.isDraining()) return
    if (this.startupTimer !== null) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null
      void this.reconcileOnStartup()
    }, this.startupReconcileDelayMs)
    if (typeof this.startupTimer.unref === 'function') this.startupTimer.unref()
  }

  /** 立即执行一次 0-Token 启动水位对账（供启动定时器与单测复用）。 */
  async reconcileOnStartup(): Promise<void> {
    if (!this.enabled || this.activeRun !== null || this.isInterrupted()) return
    const meta = this.deps.store.readMeta(DEVICE_HOST_ID)
    const hasPendingTelemetry =
      this.isTelemetryOwnerScope() && this.deps.brokerRoot !== undefined && hasUnconsumedTelemetryDigests(this.deps.brokerRoot)
    if (meta === null && !hasPendingTelemetry) {
      this.recordTelemetry({ trigger: 'startup_reconcile', outcome: 'skipped', reason: 'no_meta' })
      return
    }
    const nowMs = this.deps.now().getTime()
    const entries = meta !== null ? this.deps.store.readAllTranscript(DEVICE_HOST_ID) : []
    const idleMs = this.computeEffectiveIdleMs(nowMs, entries, meta)
    const gate = this.evaluateCurrentGate(nowMs, idleMs, entries)

    if (gate.shouldRun) {
      await this.triggerIfIdle('startup_reconcile')
      return
    }
    if (hasPendingTelemetry) {
      const minIdleMs = this.thresholds?.idleExplicitMs ?? DEFAULT_DREAM_IDLE_EXPLICIT_MS
      if (idleMs >= minIdleMs) {
        await this.triggerIfIdle('startup_reconcile')
      } else {
        this.armTimer(minIdleMs - idleMs, 'startup_reconcile', {
          keepEarlier: true,
          outcome: 'deferred',
          reason: 'telemetry_digests_pending_idle',
          idleMs,
        })
      }
      return
    }
    if (
      (gate.reason === 'idle_too_short' || gate.reason === 'interval_not_elapsed' || gate.reason === 'backoff_active') &&
      gate.nextEligibleAt !== undefined
    ) {
      const nextMs = Date.parse(gate.nextEligibleAt)
      if (Number.isFinite(nextMs)) {
        this.armTimer(Math.max(0, nextMs - nowMs), 'startup_reconcile', {
          keepEarlier: true,
          outcome: 'deferred',
          reason: gate.reason,
          idleMs,
        })
        return
      }
    }
    this.recordTelemetry({
      trigger: 'startup_reconcile',
      outcome: 'skipped',
      reason: gate.reason,
      ...(gate.nextEligibleAt !== undefined ? { nextPlannedAt: gate.nextEligibleAt } : {}),
      idleMs,
    })
  }

  /**
   * 0-Token 自动归档、任务终态或静默事件到达时调用：
   * - 不重置 `idleSinceMs`，也不覆盖已存在的更早定时器；
   * - 达到累计阈值、超过保底窗口或距上次 Dream 已超过周期阈值时独立武装 Dreaming 定时器。
   */
  notifySilentActivity(kind: SilentDreamActivityKind): void {
    if (!this.enabled || this.stopped || this.deps.isStopped() || this.deps.isDraining()) return
    const nowMs = this.deps.now().getTime()
    this.pendingSilentCount += 1
    if (this.firstSilentEventAtMs === null) this.firstSilentEventAtMs = nowMs
    if (this.deps.isBusy()) return

    const meta = this.deps.store.readMeta(DEVICE_HOST_ID)
    const entries = meta !== null ? this.deps.store.readAllTranscript(DEVICE_HOST_ID) : []
    const idleMs = this.computeEffectiveIdleMs(nowMs, entries, meta)
    const watermark = readDreamWatermark(this.deps.memoryStore.brokerRoot, primaryScopeForActor(this.buildActor()))
    const periodicIntervalMs = this.thresholds?.periodicIntervalMs ?? DEFAULT_DREAM_PERIODIC_INTERVAL_MS
    const idlePeriodicMs = this.thresholds?.idlePeriodicMs ?? DEFAULT_DREAM_IDLE_PERIODIC_MS
    const lastDreamMs = watermark.lastDreamAt ? Date.parse(watermark.lastDreamAt) : Number.NaN
    const intervalRemainingMs = Number.isFinite(lastDreamMs)
      ? Math.max(0, lastDreamMs + periodicIntervalMs - nowMs)
      : 0
    const idleRemainingMs = Math.max(0, idlePeriodicMs - idleMs)

    const reachedCount = this.pendingSilentCount >= this.silentEventThreshold
    const reachedWindow = nowMs - this.firstSilentEventAtMs >= this.silentEventWindowMs
    const periodicDueWithArchive =
      intervalRemainingMs === 0 && (kind === 'auto_archive' || kind === 'task_terminal')

    if (reachedCount || reachedWindow || periodicDueWithArchive) {
      this.armTimer(Math.max(idleRemainingMs, intervalRemainingMs), 'silent_activity', {
        keepEarlier: true,
        outcome: 'scheduled',
        reason: reachedCount
          ? `silent_${kind}_count_threshold`
          : reachedWindow
            ? `silent_${kind}_window_elapsed`
            : `silent_${kind}_periodic_due`,
        idleMs,
      })
      return
    }
    this.armTimer(Math.max(idleRemainingMs, this.firstSilentEventAtMs + this.silentEventWindowMs - nowMs), 'silent_activity', {
      keepEarlier: true,
      outcome: 'deferred',
      reason: `silent_${kind}_waiting_window`,
      idleMs,
    })
  }

  /** DCP 空闲压缩完成后由 `HostIdleCompressor` 回调，若 Dreaming 正在等待则立即接力执行。 */
  onCompressionFinished(): void {
    if (!this.enabled || !this.pendingAfterCompression || this.isInterrupted()) return
    this.pendingAfterCompression = false
    void this.triggerIfIdle('after_compression')
  }

  cancel(): void {
    this.idleSinceMs = null
    this.pendingAfterCompression = false
    this.timerDueAtMs = null
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null }
    if (this.startupTimer !== null) { clearTimeout(this.startupTimer); this.startupTimer = null }
    if (this.activeAbort !== null) { this.activeAbort.abort(); this.activeAbort = null }
  }

  stop(): void {
    this.stopped = true
    this.cancel()
  }

  async triggerIfIdle(trigger: DreamScheduleTrigger = 'turn_idle'): Promise<DreamRunResult | null> {
    if (!this.enabled || this.activeRun !== null || this.isInterrupted()) return null
    if (this.deps.isCompressionRunning()) {
      this.pendingAfterCompression = true
      this.recordTelemetry({ trigger, outcome: 'deferred', reason: 'compression_running' })
      return null
    }
    const runPromise = this.executeOnce(trigger)
    this.activeRun = runPromise
    try {
      return await runPromise
    } catch (error) {
      this.logger.warn(`hostAgent idle dreaming failed: ${String(error)}`)
      const rawError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      this.recordTelemetry({
        trigger,
        outcome: 'failed',
        reason: 'unexpected_error',
        errorCode: 'unexpected_error',
        errorSummary: sanitizeDreamErrorSummary(rawError),
      })
      return null
    } finally {
      if (this.activeRun === runPromise) this.activeRun = null
    }
  }

  private async executeOnce(trigger: DreamScheduleTrigger): Promise<DreamRunResult | null> {
    const meta = this.deps.store.readMeta(DEVICE_HOST_ID)
    const nowMs = this.deps.now().getTime()
    const entries = meta !== null ? this.deps.store.readAllTranscript(DEVICE_HOST_ID) : []
    const idleMs = this.computeEffectiveIdleMs(nowMs, entries, meta)

    const abortCtrl = new AbortController()
    this.activeAbort = abortCtrl
    try {
      // 遥测 Phase 2 双出口（0-Token 聚类门控 + 归属 Bot 路由收口）
      if (this.isTelemetryOwnerScope() && this.deps.brokerRoot !== undefined && !this.isInterrupted(abortCtrl.signal)) {
        const routing = this.deps.getTelemetryRoutingContext?.() ?? null
        const createTask =
          routing !== null
            ? undefined
            : this.deps.createTelemetryPlanTask ??
              (this.deps.taskBridge !== undefined
                ? (taskInput: HostCreateTaskInput) => this.deps.taskBridge!.createTask(taskInput)
                : undefined)
        await runTelemetryPhase2Cycle({
          brokerRoot: this.deps.brokerRoot,
          memoryStore: this.deps.memoryStore,
          now: this.deps.now(),
          ...(routing !== null ? { routing } : {}),
          ...(createTask !== undefined ? { createTask } : {}),
          ...(routing === null && this.deps.confirmations !== undefined ? { confirmations: this.deps.confirmations } : {}),
          logger: this.logger,
        }).catch(err => {
          this.logger.warn(`hostAgent idle telemetry phase 2 failed: ${String(err)}`)
        })
        if (this.isInterrupted(abortCtrl.signal)) return null
      }

      if (meta === null) {
        this.recordTelemetry({ trigger, outcome: 'skipped', reason: 'no_meta', idleMs })
        return null
      }

      const actor = this.buildActor()
      const routeResolver = this.deps.resolveDreamLlmRoute ?? this.deps.resolveLlmRoute
      const shellProxy =
        this.deps.getProxyEnv !== undefined
          ? await this.deps.getProxyEnv().catch(() => ({} as Record<string, string>))
          : undefined
      if (this.isInterrupted(abortCtrl.signal)) return null
      const proxyEnv =
        shellProxy !== undefined && Object.keys(shellProxy).length > 0
          ? { ...shellProxy, ...process.env }
          : undefined

      const result = await this.engine.runIfEligible({
        actor,
        idleMs,
        entries,
        compressions: this.deps.store.readCompressions(DEVICE_HOST_ID),
        archiveDigests: this.deps.store.readArchiveDigests(DEVICE_HOST_ID),
        signal: abortCtrl.signal,
        ...(this.deps.onBotMemoryMutated !== undefined ? { onBotMemoryMutated: this.deps.onBotMemoryMutated } : {}),
        ...(this.thresholds !== undefined ? { thresholds: this.thresholds } : {}),
        callLlm: async ({ systemPrompt, userPrompt, signal }) => {
          const routeRes = routeResolver(meta.modelSelection)
          if (!routeRes.ok) throw new Error(routeRes.reason)
          const guard = createStreamAbortGuard(signal, this.timeoutMs)
          try {
            const callStream =
              this.deps.streamImpl ??
              ((route: ResolvedHostLlmRoute, req: LlmStreamRequest) =>
                streamHostLlm(route, proxyEnv !== undefined ? { ...req, proxyEnv } : req, this.deps.fetchImpl))
            const res = await guard.race(
              callStream(routeRes.route, {
                systemPrefix: systemPrompt,
                messages: [{ role: 'user', content: userPrompt }],
                tools: [],
                maxTokens: this.maxTokens,
                signal: guard.signal,
                timeoutMs: this.timeoutMs,
              }),
            )
            return {
              text: res.text,
              ...(res.usage?.inputTokens !== undefined ? { inputTokens: res.usage.inputTokens } : {}),
              ...(res.usage?.outputTokens !== undefined ? { outputTokens: res.usage.outputTokens } : {}),
            }
          } finally {
            guard.dispose()
          }
        },
      })

      this.recordRunOutcome(trigger, result, idleMs, nowMs)
      return result
    } finally {
      if (this.activeAbort === abortCtrl) this.activeAbort = null
    }
  }

  private recordRunOutcome(
    trigger: DreamScheduleTrigger,
    result: DreamRunResult,
    idleMs: number,
    nowMs: number,
  ): void {
    if (result.ran) {
      this.pendingSilentCount = 0
      this.firstSilentEventAtMs = null
      this.recordTelemetry({ trigger, outcome: 'ran', track: result.track, reason: result.reason, idleMs })
      return
    }
    if (result.aborted) {
      this.recordTelemetry({ trigger, outcome: 'aborted', track: result.track, reason: result.reason, idleMs })
      return
    }
    if (result.error !== undefined) {
      this.recordTelemetry({
        trigger,
        outcome: 'failed',
        track: result.track,
        reason: result.reason,
        errorCode: classifyDreamErrorCode(result.error),
        errorSummary: sanitizeDreamErrorSummary(result.error),
        idleMs,
      })
      return
    }
    this.recordTelemetry({
      trigger,
      outcome: 'skipped',
      track: result.track,
      reason: result.reason,
      ...(result.nextEligibleAt !== undefined ? { nextPlannedAt: result.nextEligibleAt } : {}),
      idleMs,
    })
    if (
      trigger === 'silent_activity' &&
      result.nextEligibleAt !== undefined &&
      (result.reason === 'idle_too_short' || result.reason === 'interval_not_elapsed' || result.reason === 'backoff_active')
    ) {
      const nextMs = Date.parse(result.nextEligibleAt)
      if (Number.isFinite(nextMs) && nextMs > nowMs) {
        this.armTimer(nextMs - nowMs, 'silent_activity', {
          keepEarlier: true,
          outcome: 'deferred',
          reason: `rescheduled_${result.reason}`,
          idleMs,
        })
      }
    }
  }
}
