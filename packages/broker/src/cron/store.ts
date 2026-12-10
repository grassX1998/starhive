import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  HOST_BOT_ID_PREFIX,
  cronJobSchema,
  cronRunRecordSchema,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type HostAgentScope,
} from '@starhive/protocol'

import { assertCronOwnedByScope } from '../hostAgent/rpcDispatch.js'
import { hostIdForScope, normalizeProjectPath } from '../hostAgent/store.js'
import { atomicWriteFileSync, atomicWriteJsonSync } from '../shared/atomicFs.js'
import { computeNextRunAt, parseCronExpression, validateTimezone } from './parser.js'

const MAX_CRON_JOBS = 200
const MAX_RUN_RECORDS = 500

export interface ActiveScoutRecord {
  chatId: string
  jobId: string
  scope: HostAgentScope
  startedAt: string
}

function normalizeScope(scope: HostAgentScope): HostAgentScope {
  return scope.kind === 'project'
    ? { kind: 'project', projectPath: normalizeProjectPath(scope.projectPath) }
    : { kind: 'device' }
}

const GATE_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

function validateGateCommand(
  incomingCommand: string | undefined,
  existingCommand: string | undefined,
  callerScope: HostAgentScope | undefined,
): void {
  if (callerScope !== undefined && incomingCommand !== existingCommand) {
    throw new Error('权限拒绝：Host Agent 工具不允许新增或修改 gate.command 预检命令')
  }
  if (incomingCommand === undefined) return
  if (incomingCommand.trim().length === 0) {
    throw new Error('gate.command 不能为空白字符串')
  }
  if (GATE_CONTROL_CHARS_RE.test(incomingCommand)) {
    throw new Error('gate.command 不允许包含换行符或控制字符')
  }
}

export class CronStore {
  private readonly dir: string
  private readonly jobsPath: string
  private readonly runsPath: string
  private readonly scoutsPath: string
  private approxRunLines = 0

  constructor(
    brokerRoot: string,
    private readonly isManagedProject?: (projectPath: string) => boolean,
  ) {
    this.dir = join(brokerRoot, 'state', 'cron')
    this.jobsPath = join(this.dir, 'jobs.json')
    this.runsPath = join(this.dir, 'runs.jsonl')
    this.scoutsPath = join(this.dir, 'active-scouts.json')
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
  }

  listJobs(scope?: HostAgentScope, botId?: string): CronJob[] {
    if (!existsSync(this.jobsPath)) return []
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.jobsPath, 'utf8'))
    } catch {
      return []
    }
    if (!Array.isArray(raw)) return []
    // 单机模式：scope 为 undefined 或 device 时返回匹配 botId 的全部（设备级 + 所有托管项目）定时任务
    const filterHostId =
      scope !== undefined && scope.kind === 'project' ? hostIdForScope(normalizeScope(scope)) : null
    const out: CronJob[] = []
    for (const item of raw) {
      const parsed = cronJobSchema.safeParse(item)
      if (!parsed.success) continue
      if (botId !== undefined && parsed.data.botId !== botId) continue
      if (filterHostId !== null && hostIdForScope(parsed.data.scope) !== filterHostId) continue
      out.push(parsed.data)
    }
    return out
  }

  getJob(jobId: string): CronJob | null {
    return this.listJobs().find(job => job.id === jobId) ?? null
  }

  private saveJobs(jobs: readonly CronJob[]): void {
    this.ensureDir()
    atomicWriteJsonSync(this.jobsPath, jobs)
  }

  upsertJob(
    input: CronJobUpsertInput,
    now: Date,
    callerScope?: HostAgentScope,
    callerBotId?: string,
  ): CronJob {
    const scope = normalizeScope(input.scope)
    assertCronOwnedByScope(scope, callerScope)
    if (callerBotId !== undefined && input.botId !== undefined && input.botId !== callerBotId) {
      throw new Error('权限拒绝：不允许跨 Bot 创建或修改其他 Scenario Bot 的定时任务')
    }
    const effectiveBotId = callerBotId ?? input.botId
    if (
      scope.kind === 'project' &&
      this.isManagedProject !== undefined &&
      !this.isManagedProject(scope.projectPath)
    ) {
      throw new Error(`项目路径 "${scope.projectPath}" 不在已托管项目白名单中`)
    }

    let nextRunAt: string | undefined
    if (input.trigger.kind === 'schedule') {
      parseCronExpression(input.trigger.expr)
      validateTimezone(input.trigger.timezone)
      const computed = computeNextRunAt(input.trigger.expr, now, input.trigger.timezone)
      if (computed === null) {
        throw new Error(`Cron 表达式在未来 8 年内无有效触发时间：${input.trigger.expr}`)
      }
      if (input.enabled) nextRunAt = computed
    }

    const jobs = this.listJobs()
    const nowIso = now.toISOString()
    const existingIdx = input.id !== undefined ? jobs.findIndex(j => j.id === input.id) : -1
    const existingJob = existingIdx >= 0 ? jobs[existingIdx] : undefined
    validateGateCommand(input.gate?.command, existingJob?.gate?.command, callerScope)

    if (existingIdx >= 0) {
      const prev = jobs[existingIdx]!
      assertCronOwnedByScope(prev.scope, callerScope)
      if (callerBotId !== undefined && prev.botId !== callerBotId) {
        throw new Error('权限拒绝：不允许跨 Bot 修改其他 Scenario Bot 的定时任务')
      }
      if (hostIdForScope(prev.scope) !== hostIdForScope(scope)) {
        throw new Error('不允许修改已有定时任务的所属作用域，请删除后新建')
      }
      const nextBotId = effectiveBotId ?? prev.botId
      // 显式重建字段，允许清除可选的 description / gate
      const updated = cronJobSchema.parse({
        id: prev.id,
        ...(nextBotId !== undefined ? { botId: nextBotId } : {}),
        scope: prev.scope,
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        enabled: input.enabled,
        trigger: input.trigger,
        ...(input.gate !== undefined ? { gate: input.gate } : {}),
        action: input.action,
        guardrails: input.guardrails ?? prev.guardrails,
        createdAt: prev.createdAt,
        updatedAt: nowIso,
        ...(prev.lastRunAt !== undefined ? { lastRunAt: prev.lastRunAt } : {}),
        ...(prev.lastStatus !== undefined ? { lastStatus: prev.lastStatus } : {}),
        ...(prev.lastSummary !== undefined ? { lastSummary: prev.lastSummary } : {}),
        ...(prev.lastHeadSha !== undefined ? { lastHeadSha: prev.lastHeadSha } : {}),
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        consecutiveFailures: input.enabled ? 0 : prev.consecutiveFailures,
        ...(!input.enabled && prev.pausedReason !== undefined
          ? { pausedReason: prev.pausedReason }
          : {}),
      })
      jobs[existingIdx] = updated
      this.saveJobs(jobs)
      return updated
    }

    if (jobs.length >= MAX_CRON_JOBS) {
      throw new Error(`定时任务数量已达上限（${MAX_CRON_JOBS}），请先清理旧任务`)
    }

    const created = cronJobSchema.parse({
      id: input.id ?? `cron-${randomUUID().slice(0, 8)}`,
      ...(effectiveBotId !== undefined ? { botId: effectiveBotId } : {}),
      scope,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      enabled: input.enabled,
      trigger: input.trigger,
      ...(input.gate !== undefined ? { gate: input.gate } : {}),
      action: input.action,
      guardrails: input.guardrails ?? {
        maxConcurrent: 1,
        maxConsecutiveFailures: 2,
        timeoutMs: 900_000,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
      consecutiveFailures: 0,
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
    })
    jobs.push(created)
    this.saveJobs(jobs)
    return created
  }

  updateJob(jobId: string, mutate: (job: CronJob) => CronJob): CronJob | null {
    const jobs = this.listJobs()
    const idx = jobs.findIndex(j => j.id === jobId)
    if (idx === -1) return null
    const updated = cronJobSchema.parse(mutate(jobs[idx]!))
    jobs[idx] = updated
    this.saveJobs(jobs)
    return updated
  }

  toggleJob(
    jobId: string,
    enabled: boolean,
    now: Date,
    callerScope?: HostAgentScope,
    callerBotId?: string,
  ): CronJob {
    const existing = this.getJob(jobId)
    if (existing === null) throw new Error(`未找到定时任务：${jobId}`)
    assertCronOwnedByScope(existing.scope, callerScope)
    if (callerBotId !== undefined && existing.botId !== callerBotId) {
      throw new Error('权限拒绝：不允许跨 Bot 启停其他 Scenario Bot 的定时任务')
    }
    const nextRunAt =
      enabled && existing.trigger.kind === 'schedule'
        ? (computeNextRunAt(existing.trigger.expr, now, existing.trigger.timezone) ?? undefined)
        : undefined
    const updated = this.updateJob(jobId, prev => {
      const next: CronJob = {
        ...prev,
        enabled,
        updatedAt: now.toISOString(),
        ...(enabled ? { consecutiveFailures: 0 } : {}),
      }
      if (nextRunAt !== undefined) next.nextRunAt = nextRunAt
      else delete next.nextRunAt
      if (enabled) delete next.pausedReason
      return next
    })
    if (updated === null) throw new Error(`更新定时任务失败：${jobId}`)
    return updated
  }

  deleteJob(
    jobId: string,
    callerScope?: HostAgentScope,
    callerBotId?: string,
  ): HostAgentScope | null {
    const jobs = this.listJobs()
    const idx = jobs.findIndex(j => j.id === jobId)
    if (idx === -1) return null
    const target = jobs[idx]!
    assertCronOwnedByScope(target.scope, callerScope)
    if (callerBotId !== undefined && target.botId !== callerBotId) {
      throw new Error('权限拒绝：不允许跨 Bot 删除其他 Scenario Bot 的定时任务')
    }
    jobs.splice(idx, 1)
    this.saveJobs(jobs)
    return target.scope
  }

  /**
   * 幂等迁移存量未归属（无 `botId` 或仍挂在 `bot:host:*`）的定时任务到对应 Scenario Bot 或 `bot:starhive`。
   */
  migrateUnassignedJobs(
    resolveBotId: (job: CronJob) => string,
    now = new Date(),
  ): { migratedCount: number; assignments: Array<{ jobId: string; botId: string }> } {
    const jobs = this.listJobs()
    if (jobs.length === 0) return { migratedCount: 0, assignments: [] }
    const nowIso = now.toISOString()
    const assignments: Array<{ jobId: string; botId: string }> = []
    let changed = false

    const nextJobs = jobs.map(job => {
      if (job.botId !== undefined && !job.botId.startsWith(HOST_BOT_ID_PREFIX)) {
        return job
      }
      const assignedBotId = resolveBotId(job)
      if (assignedBotId === job.botId) return job
      changed = true
      assignments.push({ jobId: job.id, botId: assignedBotId })
      return cronJobSchema.parse({
        ...job,
        botId: assignedBotId,
        updatedAt: nowIso,
      })
    })

    if (changed) {
      this.saveJobs(nextJobs)
    }
    return { migratedCount: assignments.length, assignments }
  }

  private readAllRuns(): CronRunRecord[] {
    if (!existsSync(this.runsPath)) return []
    let raw: string
    try {
      raw = readFileSync(this.runsPath, 'utf8')
    } catch {
      return []
    }
    const out: CronRunRecord[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = cronRunRecordSchema.safeParse(JSON.parse(trimmed))
        if (parsed.success) out.push(parsed.data)
      } catch {
        // 跳过损坏行
      }
    }
    return out
  }

  appendRun(record: CronRunRecord): void {
    const validated = cronRunRecordSchema.parse(record)
    this.ensureDir()
    appendFileSync(this.runsPath, `${JSON.stringify(validated)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    this.approxRunLines += 1
    if (this.approxRunLines >= MAX_RUN_RECORDS + 50 || this.approxRunLines % 100 === 0) {
      const all = this.readAllRuns()
      this.approxRunLines = all.length
      if (all.length > MAX_RUN_RECORDS + 50) {
        const trimmed = all.slice(-MAX_RUN_RECORDS)
        atomicWriteFileSync(this.runsPath, `${trimmed.map(r => JSON.stringify(r)).join('\n')}\n`)
        this.approxRunLines = trimmed.length
      }
    }
  }

  listRuns(scope?: HostAgentScope, limit = 50, botId?: string): CronRunRecord[] {
    const all = this.readAllRuns()
    const filterHostId =
      scope !== undefined && scope.kind === 'project' ? hostIdForScope(normalizeScope(scope)) : null
    const jobBotMap =
      botId !== undefined
        ? new Map(this.listJobs().map(j => [j.id, j.botId] as const))
        : null
    const filtered = all.filter(item => {
      if (botId !== undefined) {
        const ownerBotId = item.botId ?? jobBotMap?.get(item.jobId)
        if (ownerBotId !== botId) return false
      }
      if (filterHostId !== null && hostIdForScope(item.scope) !== filterHostId) return false
      return true
    })
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(Math.floor(limit), MAX_RUN_RECORDS)) : 50
    return filtered.slice(-safeLimit)
  }

  listActiveScouts(): ActiveScoutRecord[] {
    if (!existsSync(this.scoutsPath)) return []
    try {
      const parsed = JSON.parse(readFileSync(this.scoutsPath, 'utf8')) as unknown
      if (!Array.isArray(parsed)) return []
      return parsed.filter(
        (item): item is ActiveScoutRecord =>
          item !== null &&
          typeof item === 'object' &&
          typeof (item as ActiveScoutRecord).chatId === 'string' &&
          typeof (item as ActiveScoutRecord).jobId === 'string',
      )
    } catch {
      return []
    }
  }

  addActiveScout(record: ActiveScoutRecord): void {
    const next = this.listActiveScouts().filter(item => item.chatId !== record.chatId)
    next.push(record)
    this.ensureDir()
    atomicWriteJsonSync(this.scoutsPath, next)
  }

  removeActiveScout(chatId: string): void {
    const existing = this.listActiveScouts()
    const next = existing.filter(item => item.chatId !== chatId)
    if (next.length === existing.length) return
    this.ensureDir()
    atomicWriteJsonSync(this.scoutsPath, next)
  }
}
