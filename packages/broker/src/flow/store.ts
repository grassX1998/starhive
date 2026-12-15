import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DEFAULT_FLOW_ATTENTION_GATE,
  DEFAULT_FLOW_GUARDRAILS,
  botFlowsNs2Key,
  botFlowsRecordSchema,
  cronJobSchema,
  cronJobToScenarioFlow,
  hostBotIdForDevice,
  scenarioFlowRunRecordSchema,
  scenarioFlowSchema,
  scenarioFlowUpsertInputSchema,
  type BotFlowsRecord,
  type CronJob,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'

interface FlowLocalStats {
  lastRunAt?: number
  lastHeadSha?: string
  lastStatus?: ScenarioFlow['lastStatus']
  lastSummary?: string
  consecutiveFailures: number
  pausedReason?: string
  silentCount: number
  autoDispatchDay?: string
  autoDispatchCount?: number
}

function generateFlowId(): string {
  return `flow_${randomBytes(6).toString('hex')}`
}

function normalizePathForMatch(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

function triggerSignature(flow: ScenarioFlow): string {
  if (flow.trigger.kind === 'schedule') {
    return `schedule:${flow.trigger.expr.trim()}`
  }
  if (flow.trigger.kind === 'event') {
    return `event:${flow.trigger.on}`
  }
  if (flow.trigger.kind === 'metric_threshold') {
    return `metric:${flow.trigger.metric}:${flow.trigger.op}:${flow.trigger.value}`
  }
  return `other:${JSON.stringify(flow.trigger)}`
}

function flowProjectPaths(flow: ScenarioFlow): string[] {
  const out: string[] = []
  for (const step of flow.steps) {
    if (
      step.kind === 'dispatch_task' &&
      'projectPath' in step.target &&
      typeof step.target.projectPath === 'string'
    ) {
      const normalized = normalizePathForMatch(step.target.projectPath)
      if (normalized.length > 0 && !out.includes(normalized)) out.push(normalized)
    }
  }
  return out
}

interface LegacyCronMigrationLedger {
  version: 1
  migratedJobIds: string[]
  updatedAt: number
}

export interface MigrateLegacyCronJobsOptions {
  /** 同集群其他活跃 Scenario Bot ID 列表，用于检测同源 Flow 去重并防止双跑。 */
  otherActiveBotIds?: readonly string[]
}

export interface MigrateLegacyCronJobsResult {
  migratedCount: number
  flowIds: string[]
  supersededFlowIds: string[]
  disabledLegacyJobIds: string[]
}

/**
 * Scenario Flow 存储层：
 * - 权威定义优先读写 NS2 `bots.flows.<botId>`（`root`/`trusted` 签名同步至全网）；
 * - 若节点非管理角色或无 WorkspaceRuntime，本地回退读取 `<botStateDir>/flows.json`；
 * - 运行态统计（`lastRunAt`/`silentCount`/`consecutiveFailures`）与执行历史 `flow-runs.jsonl` 仅存于宿主本地目录；
 * - 支持幂等迁移旧版 `<brokerRoot>/state/cron/jobs.json` 到 `bot:host:<selfDeviceId>`。
 */
export class ScenarioFlowStore {
  private readonly now: () => number

  constructor(
    private readonly deps: {
      brokerRoot: string
      getBotStateDir: (botId: string) => string
      workspace?: WorkspaceRuntime | null
      onFlowsChanged?: (botId: string, flows: ScenarioFlow[]) => void
      now?: () => number
    },
  ) {
    this.now = deps.now ?? (() => Date.now())
  }

  private localFlowsPath(botId: string): string {
    return join(this.deps.getBotStateDir(botId), 'flows.json')
  }

  private localStatsPath(botId: string): string {
    return join(this.deps.getBotStateDir(botId), 'flow-stats.json')
  }

  private localRunsPath(botId: string): string {
    return join(this.deps.getBotStateDir(botId), 'flow-runs.jsonl')
  }

  private readLocalStatsMap(botId: string): Record<string, FlowLocalStats> {
    const p = this.localStatsPath(botId)
    if (!existsSync(p)) return {}
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as Record<string, FlowLocalStats>
      return typeof parsed === 'object' && parsed !== null ? parsed : {}
    } catch {
      return {}
    }
  }

  private writeLocalStatsMap(botId: string, map: Record<string, FlowLocalStats>): void {
    const dir = this.deps.getBotStateDir(botId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(this.localStatsPath(botId), map)
  }

  private legacyMigrationLedgerPath(): string {
    return join(this.deps.brokerRoot, 'state', 'cron', 'migrated-to-flow.json')
  }

  private readMigratedCronJobIds(): Set<string> {
    const p = this.legacyMigrationLedgerPath()
    if (!existsSync(p)) return new Set()
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<LegacyCronMigrationLedger>
      if (!Array.isArray(raw.migratedJobIds)) return new Set()
      return new Set(raw.migratedJobIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))
    } catch {
      return new Set()
    }
  }

  private writeMigratedCronJobIds(ids: ReadonlySet<string>): void {
    const dir = join(this.deps.brokerRoot, 'state', 'cron')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const record: LegacyCronMigrationLedger = {
      version: 1,
      migratedJobIds: [...ids].sort(),
      updatedAt: this.now(),
    }
    atomicWriteJsonSync(this.legacyMigrationLedgerPath(), record)
  }

  private readNs2Record(botId: string): BotFlowsRecord | null {
    const ws = this.deps.workspace
    if (ws === undefined || ws === null) return null
    const raw = ws.getConfig<unknown>(botFlowsNs2Key(botId))
    if (raw === undefined) return null
    const parsed = botFlowsRecordSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  }

  private readLocalRecord(botId: string): BotFlowsRecord | null {
    const localPath = this.localFlowsPath(botId)
    if (!existsSync(localPath)) return null
    try {
      const raw = JSON.parse(readFileSync(localPath, 'utf8')) as unknown
      const parsed = botFlowsRecordSchema.safeParse(raw)
      if (parsed.success) return parsed.data
      if (Array.isArray(raw)) {
        const flows = raw
          .map(item => scenarioFlowSchema.safeParse(item))
          .filter(r => r.success)
          .map(r => r.data)
        return { version: 1, botId, flows, updatedAt: 0 }
      }
    } catch {
      // ignore corrupted file
    }
    return null
  }

  private readRawDefinitions(botId: string): ScenarioFlow[] {
    const ns2Rec = this.readNs2Record(botId)
    const localRec = this.readLocalRecord(botId)
    if (ns2Rec !== null && localRec !== null) {
      // untrusted 节点本地自管理变更的 updatedAt 严格高于旧 NS2 快照时优先本地，避免被旧 NS2 阴影覆盖
      const isUntrusted = this.deps.workspace !== undefined && this.deps.workspace !== null && !this.deps.workspace.isTrusted
      if (isUntrusted && localRec.updatedAt > ns2Rec.updatedAt) {
        return localRec.flows
      }
      return ns2Rec.flows
    }
    if (ns2Rec !== null) return ns2Rec.flows
    if (localRec !== null) return localRec.flows
    return []
  }

  private async persistDefinitions(botId: string, flows: ScenarioFlow[]): Promise<void> {
    const ns2UpdatedAt = this.readNs2Record(botId)?.updatedAt ?? 0
    const localUpdatedAt = this.readLocalRecord(botId)?.updatedAt ?? 0
    const record: BotFlowsRecord = {
      version: 1,
      botId,
      flows,
      updatedAt: Math.max(this.now(), ns2UpdatedAt + 1, localUpdatedAt + 1),
    }
    const dir = this.deps.getBotStateDir(botId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(this.localFlowsPath(botId), record)

    const ws = this.deps.workspace
    if (ws !== undefined && ws !== null && ws.isTrusted) {
      await ws.putConfig(botFlowsNs2Key(botId), record)
    }
    this.deps.onFlowsChanged?.(botId, this.listFlows(botId))
  }

  /**
   * 仅由 Root/Trusted 管理节点调用：将指定 Bot（含远端 untrusted 节点上的 Bot）最新 Flow 定义同步写回 NS2，
   * 确保全网配置收敛且不会因旧 NS2 快照导致远端修改被阴影覆盖。
   */
  async syncNs2Definitions(
    botId: string,
    flows: ScenarioFlow[],
    minUpdatedAt = 0,
  ): Promise<boolean> {
    const ws = this.deps.workspace
    if (ws === undefined || ws === null || !ws.isTrusted) return false
    const ns2UpdatedAt = this.readNs2Record(botId)?.updatedAt ?? 0
    const record: BotFlowsRecord = {
      version: 1,
      botId,
      flows,
      updatedAt: Math.max(this.now(), ns2UpdatedAt + 1, minUpdatedAt + 1),
    }
    await ws.putConfig(botFlowsNs2Key(botId), record)
    return true
  }

  hasNs2Record(botId: string): boolean {
    return this.readNs2Record(botId) !== null
  }

  listFlows(botId: string): ScenarioFlow[] {
    const defs = this.readRawDefinitions(botId)
    const statsMap = this.readLocalStatsMap(botId)
    return defs.map(flow => {
      const st = statsMap[flow.id]
      if (st === undefined) return flow
      return {
        ...flow,
        ...(st.lastRunAt !== undefined ? { lastRunAt: st.lastRunAt } : {}),
        ...(st.lastHeadSha !== undefined ? { lastHeadSha: st.lastHeadSha } : {}),
        ...(st.lastStatus !== undefined ? { lastStatus: st.lastStatus } : {}),
        ...(st.lastSummary !== undefined ? { lastSummary: st.lastSummary } : {}),
        consecutiveFailures: st.consecutiveFailures,
        ...(st.pausedReason !== undefined ? { pausedReason: st.pausedReason } : {}),
        silentCount: st.silentCount,
      }
    })
  }

  getFlow(botId: string, flowId: string): ScenarioFlow | undefined {
    return this.listFlows(botId).find(f => f.id === flowId)
  }

  async upsertFlow(botId: string, rawInput: ScenarioFlowUpsertInput): Promise<ScenarioFlow> {
    const input = scenarioFlowUpsertInputSchema.parse(rawInput)
    const existingList = this.readRawDefinitions(botId)
    const id = input.id ?? generateFlowId()
    const prev = existingList.find(f => f.id === id)
    const nowMs = this.now()

    const next: ScenarioFlow = scenarioFlowSchema.parse({
      id,
      botId,
      name: input.name,
      description: input.description ?? prev?.description ?? '',
      enabled: input.enabled,
      trigger: input.trigger,
      ...(input.preflight !== undefined ? { preflight: input.preflight } : {}),
      ...(input.inputGuard !== undefined ? { inputGuard: input.inputGuard } : {}),
      steps: input.steps,
      ...(input.approvalPolicy !== undefined ? { approvalPolicy: input.approvalPolicy } : {}),
      attentionGate: input.attentionGate ?? prev?.attentionGate ?? DEFAULT_FLOW_ATTENTION_GATE,
      guardrails: input.guardrails ?? prev?.guardrails ?? DEFAULT_FLOW_GUARDRAILS,
      createdBy: input.createdBy ?? prev?.createdBy ?? 'user',
      version: (prev?.version ?? 0) + 1,
      updatedAt: nowMs,
      consecutiveFailures: prev?.consecutiveFailures ?? 0,
      silentCount: prev?.silentCount ?? 0,
    })

    const nextList =
      prev !== undefined
        ? existingList.map(f => (f.id === id ? next : f))
        : [...existingList, next]

    await this.persistDefinitions(botId, nextList)
    return this.getFlow(botId, id) ?? next
  }

  async toggleFlow(botId: string, flowId: string, enabled: boolean): Promise<ScenarioFlow> {
    const existingList = this.readRawDefinitions(botId)
    const prev = existingList.find(f => f.id === flowId)
    if (prev === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `未找到 Flow "${flowId}"`)
    }
    const next: ScenarioFlow = {
      ...prev,
      enabled,
      ...(enabled ? { pausedReason: undefined, consecutiveFailures: 0 } : {}),
      updatedAt: this.now(),
    }
    const nextList = existingList.map(f => (f.id === flowId ? next : f))
    await this.persistDefinitions(botId, nextList)

    if (enabled) {
      const statsMap = this.readLocalStatsMap(botId)
      const st = statsMap[flowId]
      if (st !== undefined) {
        statsMap[flowId] = { ...st, consecutiveFailures: 0, pausedReason: undefined }
        this.writeLocalStatsMap(botId, statsMap)
      }
    }
    return this.getFlow(botId, flowId) ?? next
  }

  async deleteFlow(botId: string, flowId: string): Promise<boolean> {
    const existingList = this.readRawDefinitions(botId)
    const filtered = existingList.filter(f => f.id !== flowId)
    if (filtered.length === existingList.length) return false
    await this.persistDefinitions(botId, filtered)
    // 删除由旧 Cron 迁移而来的 Flow 时同步登记墓碑，防止重启后从 state/cron/jobs.json 复活
    if (botId.startsWith('bot:host:') && flowId.startsWith('cron_')) {
      const legacyJobId = flowId.slice('cron_'.length).trim()
      if (legacyJobId.length > 0) {
        const migrated = this.readMigratedCronJobIds()
        if (!migrated.has(legacyJobId)) {
          migrated.add(legacyJobId)
          this.writeMigratedCronJobIds(migrated)
        }
      }
    }
    return true
  }

  recordRunStats(
    botId: string,
    flowId: string,
    patch: {
      status: NonNullable<ScenarioFlow['lastStatus']>
      summary?: string
      headSha?: string
      failed: boolean
      silent: boolean
      pausedReason?: string
    },
  ): void {
    const statsMap = this.readLocalStatsMap(botId)
    const cur: FlowLocalStats = statsMap[flowId] ?? {
      consecutiveFailures: 0,
      silentCount: 0,
    }
    const nextHeadSha = patch.headSha ?? cur.lastHeadSha
    statsMap[flowId] = {
      ...cur,
      lastRunAt: this.now(),
      ...(nextHeadSha !== undefined ? { lastHeadSha: nextHeadSha } : {}),
      lastStatus: patch.status,
      ...(patch.summary !== undefined ? { lastSummary: patch.summary.slice(0, 1000) } : {}),
      consecutiveFailures: patch.failed ? cur.consecutiveFailures + 1 : 0,
      ...(patch.pausedReason !== undefined ? { pausedReason: patch.pausedReason } : {}),
      silentCount: patch.silent ? cur.silentCount + 1 : cur.silentCount,
    }
    this.writeLocalStatsMap(botId, statsMap)
  }

  getAutoDispatchCountToday(botId: string, flowId: string, dayKey: string): number {
    const st = this.readLocalStatsMap(botId)[flowId]
    if (st === undefined || st.autoDispatchDay !== dayKey) return 0
    return st.autoDispatchCount ?? 0
  }

  incrementAutoDispatchCount(botId: string, flowId: string, dayKey: string, delta = 1): number {
    const statsMap = this.readLocalStatsMap(botId)
    const cur: FlowLocalStats = statsMap[flowId] ?? {
      consecutiveFailures: 0,
      silentCount: 0,
    }
    const base = cur.autoDispatchDay === dayKey ? (cur.autoDispatchCount ?? 0) : 0
    const next = base + Math.max(0, delta)
    statsMap[flowId] = {
      ...cur,
      autoDispatchDay: dayKey,
      autoDispatchCount: next,
    }
    this.writeLocalStatsMap(botId, statsMap)
    return next
  }

  appendRun(botId: string, run: ScenarioFlowRunRecord): void {
    const dir = this.deps.getBotStateDir(botId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const validated = scenarioFlowRunRecordSchema.parse(run)
    appendFileSync(this.localRunsPath(botId), `${JSON.stringify(validated)}\n`, { mode: 0o600 })
  }

  listRecentRuns(botId: string, limit = 30, flowId?: string): ScenarioFlowRunRecord[] {
    const p = this.localRunsPath(botId)
    if (!existsSync(p)) return []
    try {
      const lines = readFileSync(p, 'utf8')
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean)
      const out: ScenarioFlowRunRecord[] = []
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
        const parsed = scenarioFlowRunRecordSchema.safeParse(JSON.parse(lines[i]!))
        if (!parsed.success) continue
        if (flowId !== undefined && parsed.data.flowId !== flowId) continue
        out.push(parsed.data)
      }
      return out
    } catch {
      return []
    }
  }

  private findSupersedingScenarioBot(
    mapped: ScenarioFlow,
    job: CronJob,
    otherActiveBotIds: readonly string[],
  ): string | undefined {
    if (otherActiveBotIds.length === 0) return undefined
    const mappedName = mapped.name.trim().toLowerCase()
    const mappedTrigger = triggerSignature(mapped)
    const mappedProject =
      job.scope.kind === 'project' ? normalizePathForMatch(job.scope.projectPath) : undefined

    for (const otherBotId of otherActiveBotIds) {
      if (otherBotId === mapped.botId) continue
      const otherFlows = this.listFlows(otherBotId)
      for (const other of otherFlows) {
        if (!other.enabled) continue
        if (other.id === mapped.id) return otherBotId
        const otherName = other.name.trim().toLowerCase()
        const otherTrigger = triggerSignature(other)
        if (mappedName.length > 0 && otherName === mappedName && otherTrigger === mappedTrigger) {
          return otherBotId
        }
        if (mappedProject !== undefined && mappedProject.length > 0) {
          const otherProjects = flowProjectPaths(other)
          if (
            otherProjects.includes(mappedProject) &&
            (otherTrigger === mappedTrigger || (mappedName.length > 0 && otherName === mappedName))
          ) {
            return otherBotId
          }
        }
      }
    }
    return undefined
  }

  /**
   * 幂等将旧版 `<brokerRoot>/state/cron/jobs.json` 中单机无归属的 CronJob 自动迁移为本机 `bot:host:<selfDeviceId>` 的 Flow：
   * - 跳过显式归属其他 Bot（`job.botId !== undefined && job.botId !== hostBotId`）的任务，防止跨 Bot 克隆双跑；
   * - 维护持久化迁移墓碑（`state/cron/migrated-to-flow.json`），已被迁移或删除的旧任务重启永不复活；
   * - 迁移后自动停用源 `jobs.json` 中的旧记录（`enabled: false`），消除 `CronScheduler` 与 `ScenarioFlowEngine` 双跑；
   * - 若其他活跃 Scenario Bot 已存在同源启用 Flow，自动将 `bot:host` 侧副本置为停用并标注 `pausedReason`。
   */
  async migrateLegacyCronJobs(
    selfDeviceId: string,
    options?: MigrateLegacyCronJobsOptions,
  ): Promise<MigrateLegacyCronJobsResult> {
    const legacyPath = join(this.deps.brokerRoot, 'state', 'cron', 'jobs.json')
    if (!existsSync(legacyPath)) {
      return { migratedCount: 0, flowIds: [], supersededFlowIds: [], disabledLegacyJobIds: [] }
    }
    let parsedContainer: { jobs?: unknown[] } | unknown[]
    let rawJobs: unknown[] = []
    let isArrayFormat = false
    try {
      parsedContainer = JSON.parse(readFileSync(legacyPath, 'utf8')) as { jobs?: unknown[] } | unknown[]
      if (Array.isArray(parsedContainer)) {
        isArrayFormat = true
        rawJobs = parsedContainer
      } else if (Array.isArray(parsedContainer.jobs)) {
        rawJobs = parsedContainer.jobs
      }
    } catch {
      return { migratedCount: 0, flowIds: [], supersededFlowIds: [], disabledLegacyJobIds: [] }
    }
    if (rawJobs.length === 0) {
      return { migratedCount: 0, flowIds: [], supersededFlowIds: [], disabledLegacyJobIds: [] }
    }

    const hostBotId = hostBotIdForDevice(selfDeviceId)
    const existing = this.readRawDefinitions(hostBotId)
    const existingIds = new Set(existing.map(f => f.id))
    const migratedJobIds = this.readMigratedCronJobIds()
    const otherActiveBotIds = options?.otherActiveBotIds ?? []

    const additions: ScenarioFlow[] = []
    const supersededFlowIds: string[] = []
    const disabledLegacyJobIds: string[] = []
    let ledgerChanged = false
    let jobsFileChanged = false

    const updatedRawJobs = rawJobs.map(raw => {
      const parsedJob = cronJobSchema.safeParse(raw)
      if (!parsedJob.success) return raw
      const job = parsedJob.data

      // 显式归属其他 Bot 的 CronJob 绝不迁入 bot:host:<selfDeviceId>
      if (job.botId !== undefined && job.botId !== hostBotId) {
        return raw
      }

      const mapped = cronJobToScenarioFlow(job, hostBotId, selfDeviceId)
      const alreadyInLedger = migratedJobIds.has(job.id)
      const alreadyExists = existingIds.has(mapped.id)

      if (!alreadyInLedger && !alreadyExists) {
        const supersededBy = mapped.enabled
          ? this.findSupersedingScenarioBot(mapped, job, otherActiveBotIds)
          : undefined
        const finalFlow: ScenarioFlow =
          supersededBy !== undefined
            ? {
                ...mapped,
                enabled: false,
                pausedReason: `superseded_by_scenario_bot:${supersededBy}`,
              }
            : mapped
        if (supersededBy !== undefined) supersededFlowIds.push(finalFlow.id)
        existingIds.add(finalFlow.id)
        additions.push(finalFlow)
      }

      if (!alreadyInLedger) {
        migratedJobIds.add(job.id)
        ledgerChanged = true
      }

      if (job.enabled) {
        jobsFileChanged = true
        disabledLegacyJobIds.push(job.id)
        const nowIso = new Date(this.now()).toISOString()
        return {
          ...job,
          enabled: false,
          pausedReason: 'migrated_to_unified_flow',
          updatedAt: nowIso,
        }
      }
      return raw
    })

    if (additions.length > 0) {
      await this.persistDefinitions(hostBotId, [...existing, ...additions])
    }
    if (ledgerChanged) {
      this.writeMigratedCronJobIds(migratedJobIds)
    }
    if (jobsFileChanged) {
      const nextPayload = isArrayFormat
        ? updatedRawJobs
        : { ...(parsedContainer as Record<string, unknown>), jobs: updatedRawJobs }
      atomicWriteJsonSync(legacyPath, nextPayload)
    }

    return {
      migratedCount: additions.length,
      flowIds: additions.map(f => f.id),
      supersededFlowIds,
      disabledLegacyJobIds,
    }
  }
}

export { ScenarioFlowStore as UnifiedFlowStore }
