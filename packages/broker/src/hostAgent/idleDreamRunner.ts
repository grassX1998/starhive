import type { HostAgentModelSelection } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { silentLogger, type Logger } from '../log.js'
import {
  DEFAULT_DREAM_IDLE_EXPLICIT_MS,
  DEFAULT_DREAM_IDLE_PERIODIC_MS,
  MemoryDreamEngine,
  type DreamGateThresholds,
  type DreamRunResult,
  type HierarchicalMemoryStore,
} from '../memory/index.js'
import { runTelemetryPhase2Cycle } from '../telemetry/phase2Runner.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import { streamHostLlm, type HostLlmFetch } from './llmClient.js'
import { buildMemoryActor } from './memoryBridge.js'
import type { HostAgentBotContext } from './stateProjection.js'
import type { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostCreateTaskInput } from './taskBridgeHelpers.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

export const DEFAULT_DREAM_TIMEOUT_MS = 60_000
export const DEFAULT_DREAM_MAX_TOKENS = 2_048

export interface HostIdleDreamOptions {
  /** 是否启用后台无感 Dreaming 巩固（默认 true）。 */
  enabled?: boolean
  thresholds?: DreamGateThresholds
  timeoutMs?: number
  maxTokens?: number
}

export interface HostIdleDreamRunnerDeps {
  brokerRoot?: string
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  confirmations?: TaskConfirmationStore
  taskBridge?: Pick<HostTaskBridge, 'createTask'>
  createTelemetryPlanTask?: (input: HostCreateTaskInput) => Promise<{ chatId: string; branch?: string; projectPath: string }>
  listManagedProjects: () => string[]
  botContext?: HostAgentBotContext
  onBotMemoryMutated?: (botId: string) => void | Promise<void>
  resolveLlmRoute: (
    selection?: HostAgentModelSelection,
  ) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  resolveDreamLlmRoute?: (
    selection?: HostAgentModelSelection,
  ) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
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

/**
 * 与 `HostIdleCompressor` 协同的后台 Dreaming 空闲调度器：
 * - 常规轨默认空闲 10 分钟，存在未处理 `explicit` inbox 时缩短至 6 分钟；
 * - 与 DCP 空闲压缩严格互斥：若触发时 DCP 在途则延后至 DCP 完成回调接力执行（复用刚产出的 span 摘要）；
 * - 共享前台 `isBusy()` 检查与 `AbortController` 立即中止，绝不持有 turnLocks。
 */
export class HostIdleDreamRunner {
  private readonly enabled: boolean
  private readonly thresholds: DreamGateThresholds | undefined
  private readonly timeoutMs: number
  private readonly maxTokens: number
  private readonly logger: Logger
  private readonly engine: MemoryDreamEngine
  private timer: NodeJS.Timeout | null = null
  private activeAbort: AbortController | null = null
  private activeRun: Promise<DreamRunResult | null> | null = null
  private idleSinceMs: number | null = null
  private scheduledDelayMs = 0
  private pendingAfterCompression = false
  private stopped = false

  constructor(
    private readonly deps: HostIdleDreamRunnerDeps,
    options?: HostIdleDreamOptions,
  ) {
    this.enabled = options?.enabled ?? true
    this.thresholds = options?.thresholds
    this.timeoutMs = Math.max(2_000, options?.timeoutMs ?? DEFAULT_DREAM_TIMEOUT_MS)
    this.maxTokens = Math.max(512, options?.maxTokens ?? DEFAULT_DREAM_MAX_TOKENS)
    this.logger = deps.logger ?? silentLogger
    this.engine = new MemoryDreamEngine(deps.memoryStore, {
      now: deps.now,
      logger: this.logger,
    })
  }

  private isInterrupted(signal?: AbortSignal): boolean {
    return (
      this.stopped ||
      this.deps.isStopped() ||
      this.deps.isDraining() ||
      this.deps.isBusy() ||
      signal?.aborted === true
    )
  }

  isRunning(): boolean {
    return this.activeRun !== null
  }

  hasPendingTimer(): boolean {
    return this.timer !== null
  }

  schedule(): void {
    if (!this.enabled || this.isInterrupted()) return
    const nowMs = this.deps.now().getTime()
    if (this.idleSinceMs === null) {
      this.idleSinceMs = nowMs
    }
    const actor = buildMemoryActor({
      ...(this.deps.botContext !== undefined ? { botContext: this.deps.botContext } : {}),
      listManagedProjects: this.deps.listManagedProjects,
    })
    const hasExplicit = this.engine.hasPendingExplicitInbox(actor)
    const delayMs = hasExplicit
      ? (this.thresholds?.idleExplicitMs ?? DEFAULT_DREAM_IDLE_EXPLICIT_MS)
      : (this.thresholds?.idlePeriodicMs ?? DEFAULT_DREAM_IDLE_PERIODIC_MS)

    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const effectiveDelayMs = Math.max(0, delayMs)
    this.scheduledDelayMs = effectiveDelayMs
    this.timer = setTimeout(() => {
      this.timer = null
      void this.triggerIfIdle()
    }, effectiveDelayMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  /** DCP 空闲压缩完成后由 `HostIdleCompressor` 回调，若 Dreaming 正在等待则立即接力执行。 */
  onCompressionFinished(): void {
    if (!this.enabled || !this.pendingAfterCompression || this.isInterrupted()) return
    this.pendingAfterCompression = false
    void this.triggerIfIdle()
  }

  cancel(): void {
    this.idleSinceMs = null
    this.pendingAfterCompression = false
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.activeAbort !== null) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
  }

  stop(): void {
    this.stopped = true
    this.cancel()
  }

  async triggerIfIdle(): Promise<DreamRunResult | null> {
    if (!this.enabled || this.activeRun !== null || this.isInterrupted()) return null
    if (this.deps.isCompressionRunning()) {
      this.pendingAfterCompression = true
      return null
    }
    const runPromise = this.executeOnce()
    this.activeRun = runPromise
    try {
      return await runPromise
    } catch (error) {
      this.logger.warn(`hostAgent idle dreaming failed: ${String(error)}`)
      return null
    } finally {
      if (this.activeRun === runPromise) this.activeRun = null
    }
  }

  private async executeOnce(): Promise<DreamRunResult | null> {
    const meta = this.deps.store.readMeta(DEVICE_HOST_ID)
    if (meta === null) return null

    const nowMs = this.deps.now().getTime()
    const idleMs = Math.max(
      this.idleSinceMs !== null ? Math.max(0, nowMs - this.idleSinceMs) : 0,
      this.scheduledDelayMs,
    )

    const actor = buildMemoryActor({
      ...(this.deps.botContext !== undefined ? { botContext: this.deps.botContext } : {}),
      listManagedProjects: this.deps.listManagedProjects,
    })

    const abortCtrl = new AbortController()
    this.activeAbort = abortCtrl
    try {
      // 遥测 Phase 2 双出口（0-Token 聚类门控）：偏好/纠偏类直写 Dreaming Inbox，工程缺陷类沉淀/复用只读 Plan Task
      const isHostScope =
        this.deps.botContext === undefined || this.deps.botContext.kind === 'host'
      if (isHostScope && this.deps.brokerRoot !== undefined && !this.isInterrupted(abortCtrl.signal)) {
        const createTask =
          this.deps.createTelemetryPlanTask ??
          (this.deps.taskBridge !== undefined
            ? (taskInput: HostCreateTaskInput) => this.deps.taskBridge!.createTask(taskInput)
            : undefined)
        await runTelemetryPhase2Cycle({
          brokerRoot: this.deps.brokerRoot,
          memoryStore: this.deps.memoryStore,
          now: this.deps.now(),
          ...(createTask !== undefined ? { createTask } : {}),
          ...(this.deps.confirmations !== undefined ? { confirmations: this.deps.confirmations } : {}),
          logger: this.logger,
        }).catch(err => {
          this.logger.warn(`hostAgent idle telemetry phase 2 failed: ${String(err)}`)
        })
        if (this.isInterrupted(abortCtrl.signal)) return null
      }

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

      return await this.engine.runIfEligible({
        actor,
        idleMs,
        entries: this.deps.store.readAllTranscript(DEVICE_HOST_ID),
        compressions: this.deps.store.readCompressions(DEVICE_HOST_ID),
        archiveDigests: this.deps.store.readArchiveDigests(DEVICE_HOST_ID),
        signal: abortCtrl.signal,
        ...(this.deps.onBotMemoryMutated !== undefined
          ? { onBotMemoryMutated: this.deps.onBotMemoryMutated }
          : {}),
        ...(this.thresholds !== undefined ? { thresholds: this.thresholds } : {}),
        callLlm: async ({ systemPrompt, userPrompt, signal }) => {
          const routeRes = routeResolver(meta.modelSelection)
          if (!routeRes.ok) {
            throw new Error(routeRes.reason)
          }
          const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
          const combinedSignal = AbortSignal.any([signal, timeoutSignal])
          const callStream =
            this.deps.streamImpl ??
            ((route: ResolvedHostLlmRoute, req: LlmStreamRequest) =>
              streamHostLlm(
                route,
                proxyEnv !== undefined ? { ...req, proxyEnv } : req,
                this.deps.fetchImpl,
              ))
          const res = await callStream(routeRes.route, {
            systemPrefix: systemPrompt,
            messages: [{ role: 'user', content: userPrompt }],
            tools: [],
            maxTokens: this.maxTokens,
            signal: combinedSignal,
            timeoutMs: this.timeoutMs,
          })
          return {
            text: res.text,
            ...(res.usage?.inputTokens !== undefined ? { inputTokens: res.usage.inputTokens } : {}),
            ...(res.usage?.outputTokens !== undefined ? { outputTokens: res.usage.outputTokens } : {}),
          }
        },
      })
    } finally {
      if (this.activeAbort === abortCtrl) this.activeAbort = null
    }
  }
}
