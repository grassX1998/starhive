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

  private readRawDefinitions(botId: string): ScenarioFlow[] {
    const ws = this.deps.workspace
    if (ws !== undefined && ws !== null) {
      const raw = ws.getConfig<unknown>(botFlowsNs2Key(botId))
      if (raw !== undefined) {
        const parsed = botFlowsRecordSchema.safeParse(raw)
        if (parsed.success) return parsed.data.flows
      }
    }
    const localPath = this.localFlowsPath(botId)
    if (!existsSync(localPath)) return []
    try {
      const raw = JSON.parse(readFileSync(localPath, 'utf8')) as unknown
      const parsed = botFlowsRecordSchema.safeParse(raw)
      if (parsed.success) return parsed.data.flows
      if (Array.isArray(raw)) {
        return raw
          .map(item => scenarioFlowSchema.safeParse(item))
          .filter(r => r.success)
          .map(r => r.data)
      }
    } catch {
      // ignore corrupted file
    }
    return []
  }

  private async persistDefinitions(botId: string, flows: ScenarioFlow[]): Promise<void> {
    const record: BotFlowsRecord = {
      version: 1,
      botId,
      flows,
      updatedAt: this.now(),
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
      const seenRunIds = new Set<string>()
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
        const parsed = scenarioFlowRunRecordSchema.safeParse(JSON.parse(lines[i]!))
        if (!parsed.success) continue
        if (flowId !== undefined && parsed.data.flowId !== flowId) continue
        if (seenRunIds.has(parsed.data.runId)) continue
        seenRunIds.add(parsed.data.runId)
        out.push(parsed.data)
      }
      return out
    } catch {
      return []
    }
  }

  /**
   * 一次性幂等将旧版 `<brokerRoot>/state/cron/jobs.json` 迁移至对应 Bot 的 Unified Flow：
   * - 若 `<brokerRoot>/state/cron/migrated-to-flow.json` 标记已存在，直接跳过（避免已删除 Flow 复活或重复迁移）；
   * - 按 `options.resolveBotId(job) ?? job.botId ?? bot:host:<selfDeviceId>` 分发至目标 Bot；
   * - 迁移完成后落盘 `migrated-to-flow.json` 标记文件。
   */
  async migrateLegacyCronJobs(
    selfDeviceId: string,
    options?: { resolveBotId?: (job: CronJob) => string },
  ): Promise<{ migratedCount: number; flowIds: string[]; alreadyMigrated?: boolean }> {
    const cronDir = join(this.deps.brokerRoot, 'state', 'cron')
    const markerPath = join(cronDir, 'migrated-to-flow.json')
    if (existsSync(markerPath)) {
      return { migratedCount: 0, flowIds: [], alreadyMigrated: true }
    }
    const legacyPath = join(cronDir, 'jobs.json')
    if (!existsSync(legacyPath)) {
      return { migratedCount: 0, flowIds: [], alreadyMigrated: false }
    }
    let rawJobs: unknown[] = []
    try {
      const parsed = JSON.parse(readFileSync(legacyPath, 'utf8')) as { jobs?: unknown[] } | unknown[]
      rawJobs = Array.isArray(parsed) ? parsed : Array.isArray(parsed.jobs) ? parsed.jobs : []
    } catch {
      return { migratedCount: 0, flowIds: [], alreadyMigrated: false }
    }

    const hostBotId = hostBotIdForDevice(selfDeviceId)
    const grouped = new Map<string, CronJob[]>()
    for (const raw of rawJobs) {
      const parsedJob = cronJobSchema.safeParse(raw)
      if (!parsedJob.success) continue
      const targetBotId = options?.resolveBotId?.(parsedJob.data) ?? parsedJob.data.botId ?? hostBotId
      const bucket = grouped.get(targetBotId)
      if (bucket !== undefined) bucket.push(parsedJob.data)
      else grouped.set(targetBotId, [parsedJob.data])
    }

    const migratedFlowIds: string[] = []
    const touchedBotIds: string[] = []
    for (const [botId, jobs] of grouped.entries()) {
      const existing = this.readRawDefinitions(botId)
      const existingIds = new Set(existing.map(f => f.id))
      const additions: ScenarioFlow[] = []
      for (const job of jobs) {
        const mapped = cronJobToScenarioFlow(job, botId, selfDeviceId)
        if (existingIds.has(mapped.id)) continue
        existingIds.add(mapped.id)
        additions.push(mapped)
      }
      if (additions.length === 0) continue
      await this.persistDefinitions(botId, [...existing, ...additions])
      touchedBotIds.push(botId)
      for (const f of additions) migratedFlowIds.push(f.id)
    }

    mkdirSync(cronDir, { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(markerPath, {
      version: 1,
      migratedAt: new Date(this.now()).toISOString(),
      selfDeviceId,
      migratedCount: migratedFlowIds.length,
      flowIds: migratedFlowIds,
      botIds: touchedBotIds,
    })

    return {
      migratedCount: migratedFlowIds.length,
      flowIds: migratedFlowIds,
      alreadyMigrated: false,
    }
  }
}

export { ScenarioFlowStore as UnifiedFlowStore }
