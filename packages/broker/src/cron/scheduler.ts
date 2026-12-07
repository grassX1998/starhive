import { randomUUID } from 'node:crypto'

import type {
  CronEventTrigger,
  CronJob,
  CronJobUpsertInput,
  CronRunRecord,
  HostAgentScope,
} from '@starhive/protocol'

import type { ChatManager } from '../chat/manager.js'
import type { GitManager } from '../git/runner.js'
import type { HostAgentManager } from '../hostAgent/manager.js'
import { assertCronOwnedByScope, type HostCronBridge } from '../hostAgent/rpcDispatch.js'
import { DEVICE_HOST_SCOPE, hostIdForScope } from '../hostAgent/store.js'
import { silentLogger, type Logger } from '../log.js'
import { runCronGate, type GateCheckResult } from './gateRunner.js'
import { computeNextRunAt } from './parser.js'
import {
  cleanupScoutSession,
  runScoutSubtask,
  toCreateProposalInput,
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
    options?: { isManual?: boolean; homeDir?: string; signal?: AbortSignal },
  ) => Promise<GateCheckResult>
  scoutImpl?: (input: RunScoutSubtaskInput) => Promise<ScoutExecutionResult>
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
  /** 屏蔽集合：内部只读调研 Subtask 不应触发 HostEventBus 唤醒或计入活跃用户任务。 */
  private readonly scoutChatIds = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private stopped = false

  constructor(private readonly options: CronSchedulerOptions) {
    this.store = new CronStore(options.brokerRoot, options.isManagedProject)
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? silentLogger
    this.tickMs = Math.max(1_000, options.tickIntervalMs ?? DEFAULT_TICK_MS)
    this.maxGlobalConcurrent = Math.max(1, options.maxGlobalConcurrent ?? DEFAULT_MAX_GLOBAL_CONCURRENT)
  }

  /** 判断指定 chatId 是否属于内部只读调研会话（用于屏蔽事件洪泛）。 */
  isInternalScoutChat(chatId: string): boolean {
    return this.scoutChatIds.has(chatId)
  }

  private notifyChanged(_scope: HostAgentScope): void {
    this.options.onCronsChanged?.(DEVICE_HOST_SCOPE, this.store.listJobs(DEVICE_HOST_SCOPE))
  }

  /** 启动调度器：仅对缺失或已过期的 Job 重算 nextRunAt，隔离单坏 Job，并反熵回收崩溃残留孤儿调研 Worktree。 */
  start(): void {
    this.stopped = false
    const now = this.now()
    const nowMs = now.getTime()

    // 反熵清理上次崩溃遗留的孤儿调研 Worktree（仅在清理成功后移除 activeScout 记录）
    const orphanScouts = this.store.listActiveScouts()
    if (orphanScouts.length > 0) {
      const chat = this.options.getChat()
      if (chat !== null) {
        for (const scout of orphanScouts) {
          this.scoutChatIds.add(scout.chatId)
          void cleanupScoutSession(chat, scout.chatId, scout.scope.kind === 'project', this.logger)
            .then(cleaned => {
              if (cleaned) {
                this.store.removeActiveScout(scout.chatId)
              }
            })
            .catch(error => {
              this.logger.warn(
                `cron orphan scout cleanup failed (${scout.chatId}): ${String(error)}`,
              )
            })
            .finally(() => {
              this.scoutChatIds.delete(scout.chatId)
            })
        }
      }
    }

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

  list(scope?: HostAgentScope): { jobs: CronJob[]; recentRuns: CronRunRecord[] } {
    return {
      jobs: this.store.listJobs(scope),
      recentRuns: this.store.listRuns(scope, 50),
    }
  }

  get(jobId: string): CronJob | null {
    return this.store.getJob(jobId)
  }

  upsert(input: CronJobUpsertInput, callerScope?: HostAgentScope): CronJob {
    return this.store.upsertJob(input, this.now(), callerScope)
  }

  toggle(jobId: string, enabled: boolean, callerScope?: HostAgentScope): CronJob {
    return this.store.toggleJob(jobId, enabled, this.now(), callerScope)
  }

  delete(jobId: string, callerScope?: HostAgentScope): HostAgentScope | null {
    // 严格先校验归属并删除，再 abort 对应任务，杜绝跨作用域强杀
    const deletedScope = this.store.deleteJob(jobId, callerScope)
    if (deletedScope !== null) {
      this.activeAborts.get(jobId)?.abort()
    }
    return deletedScope
  }

  countEnabled(scope?: HostAgentScope): number {
    return this.store.listJobs(scope).filter(j => j.enabled).length
  }

  async runNow(
    jobId: string,
    callerScope?: HostAgentScope,
    signal?: AbortSignal,
  ): Promise<CronRunRecord> {
    const job = this.store.getJob(jobId)
    if (job === null) throw new Error(`未找到定时任务：${jobId}`)
    assertCronOwnedByScope(job.scope, callerScope)
    return this.executeJob(job, 'manual', signal)
  }

  async triggerByEvent(event: CronEventTrigger, scope: HostAgentScope): Promise<void> {
    if (this.stopped) return
    const targetHostId = hostIdForScope(scope)
    const jobs = this.store
      .listJobs()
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
  ): Promise<CronRunRecord> {
    const startedDate = this.now()
    const startedAt = startedDate.toISOString()
    const runId = `run-${randomUUID().slice(0, 10)}`

    if (this.runningJobs.has(job.id)) {
      const skipped: CronRunRecord = {
        runId,
        jobId: job.id,
        scope: job.scope,
        triggerSource,
        status: 'skipped',
        startedAt,
        finishedAt: this.now().toISOString(),
        durationMs: 0,
        gateReason: '上一次执行仍在进行中（maxConcurrent=1），本次跳过',
      }
      this.store.appendRun(skipped)
      return skipped
    }

    if (triggerSource !== 'manual' && this.runningJobs.size >= this.maxGlobalConcurrent) {
      const skipped: CronRunRecord = {
        runId,
        jobId: job.id,
        scope: job.scope,
        triggerSource,
        status: 'skipped',
        startedAt,
        finishedAt: this.now().toISOString(),
        durationMs: 0,
        gateReason: `达到全局并发调研上限（${this.maxGlobalConcurrent}），本次跳过`,
      }
      this.store.appendRun(skipped)
      return skipped
    }

    if (parentSignal?.aborted) {
      return {
        runId,
        jobId: job.id,
        scope: job.scope,
        triggerSource,
        status: 'skipped',
        startedAt,
        finishedAt: this.now().toISOString(),
        durationMs: 0,
        gateReason: '调用方已中止本次手动触发',
      }
    }

    this.runningJobs.add(job.id)
    const abortCtrl = new AbortController()
    this.activeAborts.set(job.id, abortCtrl)
    const onParentAbort = (): void => {
      abortCtrl.abort()
    }
    parentSignal?.addEventListener('abort', onParentAbort, { once: true })

    try {
      const gateFn = this.options.gateImpl ?? runCronGate
      const gate = await gateFn(job, {
        isManual: triggerSource === 'manual',
        ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
        signal: abortCtrl.signal,
      })
      if (abortCtrl.signal.aborted || this.store.getJob(job.id) === null) {
        const finishedAt = this.now().toISOString()
        return {
          runId,
          jobId: job.id,
          scope: job.scope,
          triggerSource,
          status: 'skipped',
          startedAt,
          finishedAt,
          durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
          gateReason: '任务在执行期间被中止或已删除',
        }
      }
      if (!gate.pass) {
        const finishedAt = this.now().toISOString()
        const rec: CronRunRecord = {
          runId,
          jobId: job.id,
          scope: job.scope,
          triggerSource,
          status: 'skipped',
          startedAt,
          finishedAt,
          durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
          gateReason: gate.reason,
        }
        this.store.appendRun(rec)
        this.store.updateJob(job.id, prev => ({
          ...prev,
          lastRunAt: finishedAt,
          lastStatus: 'skipped',
          lastSummary: gate.reason.slice(0, 1000),
          ...(gate.headSha !== undefined ? { lastHeadSha: gate.headSha } : {}),
          updatedAt: finishedAt,
        }))
        this.notifyChanged(job.scope)
        return rec
      }

      const chat = this.options.getChat()
      if (chat === null && this.options.scoutImpl === undefined) {
        throw new Error('ChatManager 未就绪，无法启动只读调研 Subtask')
      }

      const hostAgent = this.options.getHostAgent()
      const scopeKey = hostIdForScope(job.scope)
      const memory =
        hostAgent?.store.readCombinedMemory(
          job.scope.kind === 'project' ? job.scope.projectPath : undefined,
        ) ?? ''
      const dismissed = hostAgent?.proposals.listDismissed(scopeKey) ?? []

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
        signal: abortCtrl.signal,
        logger: this.logger,
        onScoutRegistered: chatId => {
          this.scoutChatIds.add(chatId)
          this.store.addActiveScout({ chatId, jobId: job.id, scope: job.scope, startedAt })
        },
        onScoutCleaned: (chatId, cleaned) => {
          if (cleaned !== false) {
            this.store.removeActiveScout(chatId)
          }
          setTimeout(() => this.scoutChatIds.delete(chatId), 5_000).unref?.()
        },
      })

      const finishedAt = this.now().toISOString()
      const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt))

      // 若执行期间任务被删除或调度器优雅停机中止，不计入失败熔断也不写孤儿提案
      if (scoutRes.aborted || this.store.getJob(job.id) === null) {
        return {
          runId,
          jobId: job.id,
          scope: job.scope,
          triggerSource,
          status: 'skipped',
          startedAt,
          finishedAt,
          durationMs,
          gateReason: '任务在执行期间被中止或已删除',
          scoutChatId: scoutRes.scoutChatId,
        }
      }

      if (scoutRes.timedOut) {
        return this.recordFailure(job, runId, triggerSource, startedAt, finishedAt, durationMs, {
          status: 'timed_out',
          error: `只读调研超过硬超时上限（${job.guardrails.timeoutMs}ms）已自动中止并回收`,
          scoutChatId: scoutRes.scoutChatId,
        })
      }

      const createdProposalIds: string[] = []
      if (job.action.mode === 'proposal' && hostAgent !== null) {
        for (const item of scoutRes.proposals.slice(0, 50)) {
          const created = hostAgent.createProposal(
            toCreateProposalInput(job, scoutRes.scoutChatId, item),
          )
          if (created !== null) createdProposalIds.push(created.id)
        }
      }

      const status = job.action.mode === 'proposal' ? 'scouted' : 'reported'
      const summary =
        job.action.mode === 'proposal'
          ? createdProposalIds.length > 0
            ? `调研完成，产出 ${createdProposalIds.length} 条待确认提案（${createdProposalIds.join(', ')}）`
            : '调研完成，未发现需要人工确认的新增问题'
          : scoutRes.summary || '巡检报告已完成'

      const rec: CronRunRecord = {
        runId,
        jobId: job.id,
        scope: job.scope,
        triggerSource,
        status,
        startedAt,
        finishedAt,
        durationMs,
        gateReason: gate.reason,
        scoutChatId: scoutRes.scoutChatId,
        ...(createdProposalIds.length > 0 ? { proposalIds: createdProposalIds.slice(0, 50) } : {}),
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
      this.notifyChanged(job.scope)

      if (job.action.mode === 'report_only' && hostAgent !== null) {
        hostAgent.publishControlEvent({
          scope: job.scope,
          source: 'cron.reported',
          summary: `定时任务「${job.name}」巡检完成：${summary}`,
          dedupeKey: `cron:${job.id}:${runId}`,
          at: finishedAt,
        })
      }
      return rec
    } catch (error) {
      const finishedAt = this.now().toISOString()
      const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt))
      if (abortCtrl.signal.aborted || this.store.getJob(job.id) === null) {
        return {
          runId,
          jobId: job.id,
          scope: job.scope,
          triggerSource,
          status: 'skipped',
          startedAt,
          finishedAt,
          durationMs,
          gateReason: '执行已中止',
        }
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
    const rec: CronRunRecord = {
      runId,
      jobId: job.id,
      scope: job.scope,
      triggerSource,
      status: info.status,
      startedAt,
      finishedAt,
      durationMs,
      ...(info.scoutChatId !== undefined ? { scoutChatId: info.scoutChatId } : {}),
      error: info.error.slice(0, 2000),
    }
    this.store.appendRun(rec)

    const updated = this.store.updateJob(job.id, prev => {
      const failures = prev.consecutiveFailures + 1
      const shouldPause = failures >= prev.guardrails.maxConsecutiveFailures
      const next: CronJob = {
        ...prev,
        lastRunAt: finishedAt,
        lastStatus: info.status,
        lastSummary: info.error.slice(0, 1000),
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
    this.notifyChanged(job.scope)

    const hostAgent = this.options.getHostAgent()
    if (hostAgent !== null) {
      const pauseHint = updated?.pausedReason !== undefined ? `（${updated.pausedReason}）` : ''
      hostAgent.publishControlEvent({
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
