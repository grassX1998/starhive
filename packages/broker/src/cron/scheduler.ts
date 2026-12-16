import { randomUUID } from 'node:crypto'

import {
  humanizeInplaceLockedError,
  type CronEventTrigger,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type HostAgentScope,
} from '@starhive/protocol'

import type { ChatManager } from '../chat/manager.js'
import { materializeFindingToPlanTask } from '../flow/findingDispatch.js'
import { selectTopRoiFindings } from '../flow/findingProtocol.js'
import type { GitManager } from '../git/runner.js'
import { ensureDeviceWorkspace } from '../hostAgent/deviceWorkspace.js'
import type { HostAgentManager } from '../hostAgent/manager.js'
import { resolveProposalScopeForCreation } from '../hostAgent/proposalDispatch.js'
import { assertCronOwnedByScope, type HostCronBridge } from '../hostAgent/rpcDispatch.js'
import { DEVICE_HOST_SCOPE, hostIdForScope } from '../hostAgent/store.js'
import { silentLogger, type Logger } from '../log.js'
import { FindingDedupeStore } from '../telemetry/findingDedupeStore.js'
import { runCronGate, type GateCheckResult } from './gateRunner.js'
import { computeNextRunAt } from './parser.js'
import {
  normalizeFindingForPlan,
  runScoutSubtask,
  type RunScoutSubtaskInput,
  type ScoutExecutionResult,
} from './scoutRunner.js'
import { CronStore } from './store.js'

const DEFAULT_TICK_MS = 30_000
const DEFAULT_MAX_GLOBAL_CONCURRENT = 2
const STOP_WAIT_MS = 3_000

export interface CronSchedulerOptions {
  brokerRoot: string
  homeDir?: string
  getChat: () => ChatManager | null
  getGit?: () => GitManager | undefined
  getHostAgent: () => HostAgentManager | null
  isManagedProject?: (projectPath: string) => boolean
  onCronsChanged?: (scope: HostAgentScope, jobs: CronJob[]) => void
  tickIntervalMs?: number
  maxGlobalConcurrent?: number
  now?: () => Date
  logger?: Logger
  /** 测试可注入 gate 与 scout 执行器。 */
  gateImpl?: (
    job: CronJob,
    options?: {
      isManual?: boolean
      homeDir?: string
      brokerRoot?: string
      signal?: AbortSignal
    },
  ) => Promise<GateCheckResult>
  scoutImpl?: (input: RunScoutSubtaskInput) => Promise<ScoutExecutionResult>
}

export interface CronBotResolver {
  selfDeviceId: string
  hostname: string
  resolveBot: (botId: string) => { id: string; name: string; hostDeviceId: string } | null
  getBotRuntime: (botId: string) => HostAgentManager | null
  onBotCronsChanged?: (botId: string, jobs: CronJob[]) => void
}

export class CronScheduler implements HostCronBridge {
  readonly store: CronStore
  private readonly now: () => Date
  private readonly logger: Logger
  private readonly tickMs: number
  private readonly maxGlobalConcurrent: number
  private readonly runningJobs = new Set<string>()
  private readonly activeAborts = new Map<string, AbortController>()
  private readonly inFlightPromises = new Set<Promise<unknown>>()
  private botResolver: CronBotResolver | null = null
  private timer: NodeJS.Timeout | null = null
  private stopped = false

  constructor(private readonly options: CronSchedulerOptions) {
    this.store = new CronStore(options.brokerRoot, options.isManagedProject)
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? silentLogger
    this.tickMs = Math.max(1_000, options.tickIntervalMs ?? DEFAULT_TICK_MS)
    this.maxGlobalConcurrent = Math.max(1, options.maxGlobalConcurrent ?? DEFAULT_MAX_GLOBAL_CONCURRENT)
  }

  /** 定时任务已按常规 Task 生命周期运行，不再屏蔽 HostEventBus 事件。 */
  isInternalScoutChat(_chatId: string): boolean {
    return false
  }

  /** 挂载 Scenario Bot 解析器。 */
  attachBotResolver(resolver: CronBotResolver): void {
    this.botResolver = resolver
  }

  /** 返回绑定到指定 Scenario/Starhive Bot 的隔离 `HostCronBridge` 视图。 */
  forBot(botId: string) {
    return {
      list: (scope?: HostAgentScope) => this.list(scope, botId),
      upsert: (input: CronJobUpsertInput, callerScope?: HostAgentScope) =>
        this.upsert({ ...input, botId }, callerScope, botId),
      toggle: (jobId: string, enabled: boolean, callerScope?: HostAgentScope) =>
        this.toggle(jobId, enabled, callerScope, botId),
      delete: (jobId: string, callerScope?: HostAgentScope) =>
        this.delete(jobId, callerScope, botId),
      runNow: (jobId: string, callerScope?: HostAgentScope, signal?: AbortSignal) =>
        this.runNow(jobId, callerScope, signal, botId),
      startNow: (jobId: string, callerScope?: HostAgentScope) =>
        this.startNow(jobId, callerScope, botId),
      countEnabled: (scope?: HostAgentScope) => this.countEnabled(scope, botId),
    }
  }

  private resolveTargetHostAgent(botId?: string): HostAgentManager | null {
    if (botId !== undefined && this.botResolver !== null) {
      const botRt = this.botResolver.getBotRuntime(botId)
      if (botRt !== null) return botRt
    }
    return this.options.getHostAgent()
  }

  private notifyChanged(_scope: HostAgentScope, botId?: string): void {
    if (botId !== undefined && this.botResolver?.onBotCronsChanged !== undefined) {
      this.botResolver.onBotCronsChanged(botId, this.store.listJobs(DEVICE_HOST_SCOPE, botId))
      return
    }
    this.options.onCronsChanged?.(DEVICE_HOST_SCOPE, this.store.listJobs(DEVICE_HOST_SCOPE))
  }

  /** 启动调度器：仅对缺失或已过期的 Job 重算 nextRunAt，隔离单坏 Job。 */
  start(): void {
    this.stopped = false
    const now = this.now()
    const nowMs = now.getTime()

    for (const job of this.store.listJobs()) {
      if (!job.enabled || job.trigger.kind !== 'schedule') continue
      const dueMs = job.nextRunAt !== undefined ? Date.parse(job.nextRunAt) : NaN
      if (Number.isFinite(dueMs) && dueMs > nowMs) continue
      try {
        const next = computeNextRunAt(job.trigger.expr, now, job.trigger.timezone) ?? undefined
        this.store.updateJob(job.id, prev => {
          const updated = { ...prev }
          if (next !== undefined) updated.nextRunAt = next
          else delete updated.nextRunAt
          return updated
        })
      } catch (error) {
        this.logger.warn(`cron start skip invalid job ${job.id}: ${String(error)}`)
      }
    }

    if (this.timer !== null) clearInterval(this.timer)
    this.timer = setInterval(() => {
      void this.tick().catch(error => {
        this.logger.warn(`cron tick failed: ${String(error)}`)
      })
    }, this.tickMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    for (const ctrl of this.activeAborts.values()) {
      ctrl.abort()
    }
    this.activeAborts.clear()
    if (this.inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightPromises]),
        new Promise<void>(resolve => setTimeout(resolve, STOP_WAIT_MS)),
      ])
    }
  }

  list(scope?: HostAgentScope, botId?: string): { jobs: CronJob[]; recentRuns: CronRunRecord[] } {
    if (botId === undefined && this.botResolver !== null) {
      return {
        jobs: this.store.listJobs(scope).filter(j => j.botId === undefined),
        recentRuns: this.store.listRuns(scope, 50).filter(r => r.botId === undefined),
      }
    }
    return {
      jobs: this.store.listJobs(scope, botId),
      recentRuns: this.store.listRuns(scope, 50, botId),
    }
  }

  get(jobId: string): CronJob | null {
    return this.store.getJob(jobId)
  }

  upsert(input: CronJobUpsertInput, callerScope?: HostAgentScope, callerBotId?: string): CronJob {
    return this.store.upsertJob(input, this.now(), callerScope, callerBotId)
  }

  toggle(
    jobId: string,
    enabled: boolean,
    callerScope?: HostAgentScope,
    callerBotId?: string,
  ): CronJob {
    return this.store.toggleJob(jobId, enabled, this.now(), callerScope, callerBotId)
  }

  delete(
    jobId: string,
    callerScope?: HostAgentScope,
    callerBotId?: string,
  ): HostAgentScope | null {
    // 严格先校验归属并删除，再 abort 对应任务，杜绝跨作用域/跨 Bot 强杀
    const deletedScope = this.store.deleteJob(jobId, callerScope, callerBotId)
    if (deletedScope !== null) {
      this.activeAborts.get(jobId)?.abort()
    }
    return deletedScope
  }

  countEnabled(scope?: HostAgentScope, botId?: string): number {
    if (botId === undefined && this.botResolver !== null) {
      return this.store.listJobs(scope).filter(j => j.enabled && j.botId === undefined).length
    }
    return this.store.listJobs(scope, botId).filter(j => j.enabled).length
  }

  async runNow(
    jobId: string,
    callerScope?: HostAgentScope,
    signal?: AbortSignal,
    callerBotId?: string,
  ): Promise<CronRunRecord> {
    const job = this.store.getJob(jobId)
    if (job === null) throw new Error(`未找到定时任务：${jobId}`)
    assertCronOwnedByScope(job.scope, callerScope)
    if (callerBotId !== undefined && job.botId !== callerBotId) {
      throw new Error('权限拒绝：不允许跨 Bot 手动触发其他 Scenario Bot 的定时任务')
    }
    return this.executeJob(job, 'manual', signal)
  }

  /** 异步触发定时任务立即在后台执行（防阻塞会话 Turn），同步完成权限与并发锁校验。 */
  startNow(
    jobId: string,
    callerScope?: HostAgentScope,
    callerBotId?: string,
  ): CronRunRecord {
    const job = this.store.getJob(jobId)
    if (job === null) throw new Error(`未找到定时任务：${jobId}`)
    assertCronOwnedByScope(job.scope, callerScope)
    if (callerBotId !== undefined && job.botId !== callerBotId) {
      throw new Error('权限拒绝：不允许跨 Bot 手动触发其他 Scenario Bot 的定时任务')
    }
    const startedAt = this.now().toISOString()
    const runId = `run-${randomUUID().slice(0, 10)}`
    if (this.runningJobs.has(job.id)) {
      const skipped: CronRunRecord = {
        runId,
        jobId: job.id,
        ...(job.botId !== undefined ? { botId: job.botId } : {}),
        scope: job.scope,
        triggerSource: 'manual',
        status: 'skipped',
        startedAt,
        finishedAt: startedAt,
        durationMs: 0,
        gateReason: '上一次执行仍在进行中（maxConcurrent=1），本次跳过',
      }
      this.store.appendRun(skipped)
      return skipped
    }
    this.runningJobs.add(job.id)
    const runningRec: CronRunRecord = {
      runId,
      jobId: job.id,
      ...(job.botId !== undefined ? { botId: job.botId } : {}),
      scope: job.scope,
      triggerSource: 'manual',
      status: 'running',
      startedAt,
    }
    const p = this.executeJobInner(job, 'manual', undefined, {
      preAcquiredLock: true,
      runId,
      startedAt,
    })
    this.inFlightPromises.add(p)
    void p
      .catch(err => {
        this.logger.warn(`async manual cron job ${job.id} failed: ${String(err)}`)
      })
      .finally(() => this.inFlightPromises.delete(p))
    return runningRec
  }

  async triggerByEvent(
    event: CronEventTrigger,
    scope: HostAgentScope,
    botId?: string,
  ): Promise<void> {
    if (this.stopped) return
    const targetHostId = hostIdForScope(scope)
    const jobs = this.store
      .listJobs(undefined, botId)
      .filter(
        j =>
          j.enabled &&
          j.trigger.kind === 'event' &&
          j.trigger.on === event &&
          hostIdForScope(j.scope) === targetHostId,
      )
    for (const job of jobs) {
      void this.executeJob(job, 'event').catch(err => {
        this.logger.warn(`cron event job ${job.id} failed: ${String(err)}`)
      })
    }
  }

  async tick(): Promise<void> {
    if (this.stopped) return
    const now = this.now()
    const nowMs = now.getTime()
    for (const job of this.store.listJobs()) {
      if (!job.enabled || job.trigger.kind !== 'schedule' || job.nextRunAt === undefined) continue
      const dueMs = Date.parse(job.nextRunAt)
      if (!Number.isFinite(dueMs) || dueMs > nowMs) continue

      try {
        const nextRunAt =
          computeNextRunAt(job.trigger.expr, now, job.trigger.timezone) ?? undefined
        this.store.updateJob(job.id, prev => {
          const updated = { ...prev }
          if (nextRunAt !== undefined) updated.nextRunAt = nextRunAt
          else delete updated.nextRunAt
          return updated
        })
      } catch (error) {
        this.logger.warn(`cron tick invalid schedule for ${job.id}: ${String(error)}`)
        continue
      }

      void this.executeJob(job, 'schedule').catch(err => {
        this.logger.warn(`cron schedule job ${job.id} failed: ${String(err)}`)
      })
    }
  }

  executeJob(
    job: CronJob,
    triggerSource: 'schedule' | 'event' | 'manual',
    parentSignal?: AbortSignal,
  ): Promise<CronRunRecord> {
    const p = this.executeJobInner(job, triggerSource, parentSignal)
    this.inFlightPromises.add(p)
    void p.finally(() => this.inFlightPromises.delete(p))
    return p
  }

  private async executeJobInner(
    job: CronJob,
    triggerSource: 'schedule' | 'event' | 'manual',
    parentSignal?: AbortSignal,
    prepared?: { preAcquiredLock: boolean; runId: string; startedAt: string },
  ): Promise<CronRunRecord> {
    const startedAt = prepared?.startedAt ?? this.now().toISOString()
    const runId = prepared?.runId ?? `run-${randomUUID().slice(0, 10)}`
    const runBase = {
      runId,
      jobId: job.id,
      ...(job.botId !== undefined ? { botId: job.botId } : {}),
      scope: job.scope,
      triggerSource,
      startedAt,
    } as const
    const makeSkipped = (
      gateReason: string,
      finishedAt = this.now().toISOString(),
      scoutChatId?: string,
    ): CronRunRecord => ({
      ...runBase,
      status: 'skipped',
      finishedAt,
      durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
      gateReason,
      ...(scoutChatId !== undefined ? { scoutChatId } : {}),
    })

    if (prepared?.preAcquiredLock !== true) {
      if (this.runningJobs.has(job.id)) {
        const skipped = makeSkipped('上一次执行仍在进行中（maxConcurrent=1），本次跳过')
        this.store.appendRun(skipped)
        return skipped
      }

      if (triggerSource !== 'manual' && this.runningJobs.size >= this.maxGlobalConcurrent) {
        const skipped = makeSkipped(`达到全局并发定时任务上限（${this.maxGlobalConcurrent}），本次跳过`)
        this.store.appendRun(skipped)
        return skipped
      }

      if (parentSignal?.aborted) {
        return makeSkipped('调用方已中止本次手动触发')
      }

      this.runningJobs.add(job.id)
    }
    const abortCtrl = new AbortController()
    this.activeAborts.set(job.id, abortCtrl)
    const onParentAbort = (): void => {
      abortCtrl.abort()
    }
    parentSignal?.addEventListener('abort', onParentAbort, { once: true })

    try {
      const targetHostAgent = this.resolveTargetHostAgent(job.botId)
      const gateFn = this.options.gateImpl ?? runCronGate
      const gate = await gateFn(job, {
        isManual: triggerSource === 'manual',
        brokerRoot: this.options.brokerRoot,
        ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
        signal: abortCtrl.signal,
      })
      if (abortCtrl.signal.aborted || this.store.getJob(job.id) === null) {
        return makeSkipped('任务在执行期间被中止或已删除')
      }
      if (!gate.pass) {
        const finishedAt = this.now().toISOString()
        const rec = makeSkipped(gate.reason, finishedAt)
        this.store.appendRun(rec)
        this.store.updateJob(job.id, prev => ({
          ...prev,
          lastRunAt: finishedAt,
          lastStatus: 'skipped',
          lastSummary: gate.reason.slice(0, 1000),
          ...(gate.headSha !== undefined ? { lastHeadSha: gate.headSha } : {}),
          updatedAt: finishedAt,
        }))
        this.notifyChanged(job.scope, job.botId)
        return rec
      }

      const chat = this.options.getChat()
      if (chat === null && this.options.scoutImpl === undefined) {
        throw new Error('ChatManager 未就绪，无法启动定时任务')
      }

      const scopeKey = hostIdForScope(job.scope)
      const projectPathForMemory = job.scope.kind === 'project' ? job.scope.projectPath : undefined
      const memory =
        targetHostAgent?.memoryStore !== undefined
          ? targetHostAgent.memoryStore.readCombinedIndexForScout(projectPathForMemory)
          : (targetHostAgent?.store.readCombinedMemory(projectPathForMemory) ?? '')
      const dedupeStore = new FindingDedupeStore(this.options.brokerRoot)
      const dismissed = dedupeStore.listDismissed(scopeKey)
      const botInfo = job.botId !== undefined ? (this.botResolver?.resolveBot(job.botId) ?? null) : null
      const orchestrator =
        job.botId !== undefined && this.botResolver !== null
          ? {
              deviceId: this.botResolver.selfDeviceId,
              hostId: job.botId,
              botId: job.botId,
              botName: botInfo?.name ?? job.botId,
              hostname: this.botResolver.hostname,
            }
          : undefined

      const scoutFn = this.options.scoutImpl ?? runScoutSubtask
      const scoutRes = await scoutFn({
        brokerRoot: this.options.brokerRoot,
        job,
        gate,
        memory,
        dismissed,
        chat: chat!,
        ...(this.options.getGit?.() !== undefined ? { git: this.options.getGit()! } : {}),
        ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
        ...(orchestrator !== undefined ? { orchestrator } : {}),
        signal: abortCtrl.signal,
        logger: this.logger,
      })

      const finishedAt = this.now().toISOString()
      const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt))

      // 若执行期间任务被删除或调度器优雅停机中止，不计入失败熔断也不写孤儿提案
      if (scoutRes.aborted || this.store.getJob(job.id) === null) {
        return makeSkipped('任务在执行期间被中止或已删除', finishedAt, scoutRes.scoutChatId)
      }

      if (scoutRes.timedOut) {
        return this.recordFailure(job, runId, triggerSource, startedAt, finishedAt, durationMs, {
          status: 'timed_out',
          error: `定时任务超过硬超时上限（${job.guardrails.timeoutMs}ms）已自动中断`,
          scoutChatId: scoutRes.scoutChatId,
        })
      }

      const createdPlanTaskIds: string[] = []
      if (job.action.mode === 'plan' && targetHostAgent !== null) {
        const candidates = selectTopRoiFindings(scoutRes.findings.map(normalizeFindingForPlan), 3)
        const taskBridge = targetHostAgent.getTaskBridge()
        for (const item of candidates) {
          const resolvedScope = await resolveProposalScopeForCreation(this.options.brokerRoot, job.scope, item.evidenceRefs, this.options.isManagedProject)
          const targetProjectPath = resolvedScope.kind === 'project' ? resolvedScope.projectPath : await ensureDeviceWorkspace(this.options.brokerRoot, this.options.getGit?.())
          const materialized = await materializeFindingToPlanTask({
            brokerRoot: this.options.brokerRoot, projectPath: targetProjectPath, finding: { ...item, suggestedEngine: item.suggestedEngine ?? job.action.engine },
            dedupeStore, createTask: taskInput => taskBridge.createTask(taskInput), confirmations: targetHostAgent.confirmations,
            sourceFlowId: job.id, sourceScoutChatId: scoutRes.scoutChatId, sourceLabel: `Cron「${job.name}」`, nowIso: finishedAt,
          })
          if (materialized.skipped === false) createdPlanTaskIds.push(materialized.chatId)
        }
      }

      const status =
        job.action.mode === 'plan'
          ? 'scouted'
          : job.action.mode === 'task'
            ? 'completed'
            : 'reported'
      const summary =
        job.action.mode === 'plan'
          ? createdPlanTaskIds.length > 0
            ? `执行完成，沉淀 ${createdPlanTaskIds.length} 个待审 Plan Task（${createdPlanTaskIds.join(', ')}）`
            : '执行完成，未发现需要人工确认的新增问题'
          : job.action.mode === 'task'
            ? scoutRes.summary || '定时任务已执行完成'
            : scoutRes.summary || '定时任务报告已完成'

      const rec: CronRunRecord = {
        ...runBase,
        status,
        finishedAt,
        durationMs,
        gateReason: gate.reason,
        scoutChatId: scoutRes.scoutChatId,
        ...(createdPlanTaskIds.length > 0 ? { createdPlanTaskIds: createdPlanTaskIds.slice(0, 50) } : {}),
        summary,
      }
      this.store.appendRun(rec)
      this.store.updateJob(job.id, prev => {
        const next: CronJob = {
          ...prev,
          lastRunAt: finishedAt,
          lastStatus: status,
          lastSummary: summary.slice(0, 1000),
          consecutiveFailures: 0,
          updatedAt: finishedAt,
          ...(gate.headSha !== undefined ? { lastHeadSha: gate.headSha } : {}),
        }
        delete next.pausedReason
        return next
      })
      this.notifyChanged(job.scope, job.botId)

      if (job.action.mode === 'report_only' && targetHostAgent !== null) {
        targetHostAgent.publishControlEvent({
          scope: job.scope,
          source: 'cron.reported',
          summary: `定时任务「${job.name}」执行完成：${summary}`,
          dedupeKey: `cron:${job.id}:${runId}`,
          at: finishedAt,
        })
      }
      return rec
    } catch (error) {
      const finishedAt = this.now().toISOString()
      const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt))
      if (abortCtrl.signal.aborted || this.store.getJob(job.id) === null) {
        return makeSkipped('执行已中止', finishedAt)
      }
      return this.recordFailure(job, runId, triggerSource, startedAt, finishedAt, durationMs, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      parentSignal?.removeEventListener('abort', onParentAbort)
      this.runningJobs.delete(job.id)
      if (this.activeAborts.get(job.id) === abortCtrl) {
        this.activeAborts.delete(job.id)
      }
    }
  }

  private recordFailure(
    job: CronJob,
    runId: string,
    triggerSource: 'schedule' | 'event' | 'manual',
    startedAt: string,
    finishedAt: string,
    durationMs: number,
    info: { status: 'failed' | 'timed_out'; error: string; scoutChatId?: string },
  ): CronRunRecord {
    const formattedError = humanizeInplaceLockedError(info.error)
    const rec: CronRunRecord = {
      runId,
      jobId: job.id,
      ...(job.botId !== undefined ? { botId: job.botId } : {}),
      scope: job.scope,
      triggerSource,
      status: info.status,
      startedAt,
      finishedAt,
      durationMs,
      ...(info.scoutChatId !== undefined ? { scoutChatId: info.scoutChatId } : {}),
      error: formattedError.slice(0, 2000),
    }
    this.store.appendRun(rec)

    const updated = this.store.updateJob(job.id, prev => {
      const failures = prev.consecutiveFailures + 1
      const shouldPause = failures >= prev.guardrails.maxConsecutiveFailures
      const next: CronJob = {
        ...prev,
        lastRunAt: finishedAt,
        lastStatus: info.status,
        lastSummary: formattedError.slice(0, 1000),
        consecutiveFailures: failures,
        enabled: shouldPause ? false : prev.enabled,
        updatedAt: finishedAt,
        ...(shouldPause
          ? { pausedReason: `连续失败 ${failures} 次已自动熔断暂停：${info.error.slice(0, 300)}` }
          : {}),
      }
      if (shouldPause) delete next.nextRunAt
      return next
    })
    this.notifyChanged(job.scope, job.botId)

    const targetHostAgent = this.resolveTargetHostAgent(job.botId)
    if (targetHostAgent !== null) {
      const pauseHint = updated?.pausedReason !== undefined ? `（${updated.pausedReason}）` : ''
      targetHostAgent.publishControlEvent({
        scope: job.scope,
        source: 'cron.failed',
        summary: `定时任务「${job.name}」执行失败：${info.error.slice(0, 240)}${pauseHint}`,
        dedupeKey: `cron_fail:${job.id}:${runId}`,
        at: finishedAt,
      })
    }
    return rec
  }
}
