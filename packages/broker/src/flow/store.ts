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
  type BotDefinition,
  type BotFlowsRecord,
  type BotTagsRecord,
  type CronJob,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { resetWorkflowRunAutoRepairCircuit } from './autoRepairGuard.js'
import {
  buildActiveBotFlowIndex,
  findSupersedingActiveBotForLegacyHostFlow,
  normalizeFlowNameForDedupe,
  type LegacyHostFlowSupersedeMatch,
} from './legacyCleanup.js'
import {
  normalizeLegacyBotFlowsRecord,
  runLegacyProposalFlowsMigration,
} from './legacyProposalMigration.js'

export interface LegacyCronMigrationOptions {
  resolveBotId?: (job: CronJob) => string
  /** 集群内活跃（未归档）非 Host Bot，用于跳过已迁出至 Scenario/Starhive Bot 的旧任务。 */
  listActiveNonHostBots?: () => readonly BotDefinition[]
  /** 可选标签表，用于判断 Scenario Bot 领地覆盖。 */
  getTags?: () => BotTagsRecord
}

export interface ReconcileLegacyHostFlowsInput {
  selfDeviceId: string
  activeNonHostBots: readonly BotDefinition[]
  /** 待对账的设备 ID 列表（仅 root/trusted 允许跨设备清理 NS2；untrusted 始终收敛为本机）。 */
  targetDeviceIds?: readonly string[]
  tags?: BotTagsRecord
}

export interface ReconcileLegacyHostFlowsItem {
  hostBotId: string
  removedFlowIds: string[]
  matchedBy: Record<string, LegacyHostFlowSupersedeMatch>
}

export interface ReconcileLegacyHostFlowsResult {
  cleaned: ReconcileLegacyHostFlowsItem[]
}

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

  getBrokerRoot(): string {
    return this.deps.brokerRoot
  }

  getBotStateDir(botId: string): string {
    return this.deps.getBotStateDir(botId)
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

  private readNs2Record(botId: string): BotFlowsRecord | null {
    const ws = this.deps.workspace
    if (ws === undefined || ws === null) return null
    const raw = ws.getConfig<unknown>(botFlowsNs2Key(botId))
    if (raw === undefined) return null
    const normalized = normalizeLegacyBotFlowsRecord(raw)
    const parsed = botFlowsRecordSchema.safeParse(normalized.data)
    return parsed.success ? parsed.data : null
  }

  private readLocalRecord(botId: string): BotFlowsRecord | null {
    const localPath = this.localFlowsPath(botId)
    if (!existsSync(localPath)) return null
    try {
      const raw = JSON.parse(readFileSync(localPath, 'utf8')) as unknown
      const normalized = normalizeLegacyBotFlowsRecord(raw)
      const parsed = botFlowsRecordSchema.safeParse(normalized.data)
      if (parsed.success) return parsed.data
      if (Array.isArray(normalized.data)) {
        const flows = normalized.data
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
      // untrusted 节点本地自管理或对账清理的 updatedAt 严格高于旧 NS2 快照时优先本地，避免被旧 NS2 阴影覆盖
      const isUntrusted =
        this.deps.workspace !== undefined &&
        this.deps.workspace !== null &&
        !this.deps.workspace.isTrusted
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
      resetWorkflowRunAutoRepairCircuit(this.deps.getBotStateDir(botId), flowId, this.now())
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
      preserveConsecutiveFailures?: boolean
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
      consecutiveFailures:
        patch.preserveConsecutiveFailures === true
          ? cur.consecutiveFailures
          : patch.failed
            ? cur.consecutiveFailures + 1
            : 0,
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
   * - 若目标解析为 `bot:host:<selfDeviceId>` 但已被活跃 Scenario/Starhive Bot 接管（同 ID 或领地内同名），跳过不回填；
   * - 迁移完成后落盘 `migrated-to-flow.json` 标记文件。
   */
  async migrateLegacyCronJobs(
    selfDeviceId: string,
    options?: LegacyCronMigrationOptions,
  ): Promise<{
    migratedCount: number
    flowIds: string[]
    skippedSupersededIds: string[]
    disabledLegacyJobIds?: string[]
    alreadyMigrated?: boolean
  }> {
    const cronDir = join(this.deps.brokerRoot, 'state', 'cron')
    const markerPath = join(cronDir, 'migrated-to-flow.json')
    if (existsSync(markerPath)) {
      return {
        migratedCount: 0,
        flowIds: [],
        skippedSupersededIds: [],
        disabledLegacyJobIds: [],
        alreadyMigrated: true,
      }
    }
    const legacyPath = join(cronDir, 'jobs.json')
    if (!existsSync(legacyPath)) {
      return {
        migratedCount: 0,
        flowIds: [],
        skippedSupersededIds: [],
        disabledLegacyJobIds: [],
        alreadyMigrated: false,
      }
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
      return {
        migratedCount: 0,
        flowIds: [],
        skippedSupersededIds: [],
        disabledLegacyJobIds: [],
        alreadyMigrated: false,
      }
    }

    const hostBotId = hostBotIdForDevice(selfDeviceId)
    const activeNonHostBots = (options?.listActiveNonHostBots?.() ?? []).filter(
      b => b.archived !== true && b.kind !== 'host',
    )
    const tags = options?.getTags?.()
    const activeIndex = buildActiveBotFlowIndex(activeNonHostBots, botId => this.readRawDefinitions(botId))

    const grouped = new Map<string, CronJob[]>()
    const disabledLegacyJobIds: string[] = []
    let jobsFileChanged = false
    const updatedRawJobs = rawJobs.map(raw => {
      const normalizedRaw =
        raw !== null &&
        typeof raw === 'object' &&
        !Array.isArray(raw) &&
        typeof (raw as { action?: { mode?: unknown } }).action === 'object' &&
        (raw as { action?: { mode?: unknown } }).action !== null &&
        (raw as { action?: { mode?: unknown } }).action?.mode === 'proposal'
          ? {
              ...(raw as Record<string, unknown>),
              action: {
                ...((raw as { action: Record<string, unknown> }).action),
                mode: 'plan',
              },
            }
          : raw
      const parsedJob = cronJobSchema.safeParse(normalizedRaw)
      if (!parsedJob.success) return raw
      const job = parsedJob.data
      const targetBotId = options?.resolveBotId?.(job) ?? job.botId ?? hostBotId
      const bucket = grouped.get(targetBotId)
      if (bucket !== undefined) bucket.push(job)
      else grouped.set(targetBotId, [job])
      if (job.enabled) {
        jobsFileChanged = true
        disabledLegacyJobIds.push(job.id)
        return {
          ...job,
          enabled: false,
          pausedReason: 'migrated_to_unified_flow',
          updatedAt: new Date(this.now()).toISOString(),
        }
      }
      return raw
    })

    const migratedFlowIds: string[] = []
    const skippedSupersededIds: string[] = []
    const touchedBotIds: string[] = []
    for (const [botId, jobs] of grouped.entries()) {
      const existing = this.readRawDefinitions(botId)
      const existingIds = new Set(existing.map(f => f.id))
      const existingNames = new Set(
        existing.map(f => normalizeFlowNameForDedupe(f.name)).filter(Boolean),
      )
      const additions: ScenarioFlow[] = []
      for (const job of jobs) {
        const mapped = cronJobToScenarioFlow(job, botId, selfDeviceId)
        if (existingIds.has(mapped.id)) continue
        if (botId === hostBotId) {
          const superseded = findSupersedingActiveBotForLegacyHostFlow({
            flow: mapped,
            hostDeviceId: selfDeviceId,
            index: activeIndex,
            ...(tags !== undefined ? { tags } : {}),
          })
          if (superseded !== null) {
            skippedSupersededIds.push(mapped.id)
            continue
          }
        } else {
          const normName = normalizeFlowNameForDedupe(mapped.name)
          if (normName.length > 0 && existingNames.has(normName)) {
            skippedSupersededIds.push(mapped.id)
            continue
          }
          if (normName.length > 0) existingNames.add(normName)
        }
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
      skippedSupersededIds,
      disabledLegacyJobIds,
      botIds: touchedBotIds,
    })
    if (jobsFileChanged) {
      const nextPayload = isArrayFormat
        ? updatedRawJobs
        : { ...(parsedContainer as Record<string, unknown>), jobs: updatedRawJobs }
      atomicWriteJsonSync(legacyPath, nextPayload)
    }

    return {
      migratedCount: migratedFlowIds.length,
      flowIds: migratedFlowIds,
      skippedSupersededIds,
      disabledLegacyJobIds,
      alreadyMigrated: false,
    }
  }

  /**
   * 自动清理 Host Bot（`bot:host:<deviceId>`）中已迁出至活跃 Scenario/Starhive Bot 的遗留迁移副本，防止双跑：
   * - 严禁触碰任何 Scenario/Starhive Bot 的正式 Flow，也严禁误删未迁移或手工新建的 Host Bot Flow；
   * - `root`/`trusted` 管理节点可对全集群 `targetDeviceIds` 的 NS2 `bots.flows.bot:host:<dev>` 执行持久化清理；
   * - `untrusted` 节点严格收敛为仅清理本机 `selfDeviceId` 的本地 `flows.json`（不写 NS2）。
   */
  async reconcileLegacyHostFlows(
    input: ReconcileLegacyHostFlowsInput,
  ): Promise<ReconcileLegacyHostFlowsResult> {
    const canWriteNs2 = this.deps.workspace?.isTrusted === true
    const candidateDevices = canWriteNs2
      ? [...new Set((input.targetDeviceIds ?? [input.selfDeviceId]).filter(d => d.trim().length > 0))]
      : [input.selfDeviceId]

    if (candidateDevices.length === 0) return { cleaned: [] }
    const activeNonHostBots = input.activeNonHostBots.filter(
      b => b.archived !== true && b.kind !== 'host',
    )
    if (activeNonHostBots.length === 0) return { cleaned: [] }

    const index = buildActiveBotFlowIndex(activeNonHostBots, botId => this.readRawDefinitions(botId))
    const cleaned: ReconcileLegacyHostFlowsItem[] = []

    for (const deviceId of candidateDevices) {
      const hostBotId = hostBotIdForDevice(deviceId)
      if (deviceId !== input.selfDeviceId) {
        const rawNs2 = this.deps.workspace?.getConfig<unknown>(botFlowsNs2Key(hostBotId))
        if (rawNs2 === undefined) continue
      }
      const existing = this.readRawDefinitions(hostBotId)
      if (existing.length === 0) continue

      const kept: ScenarioFlow[] = []
      const removedFlowIds: string[] = []
      const matchedBy: Record<string, LegacyHostFlowSupersedeMatch> = {}

      for (const flow of existing) {
        const match = findSupersedingActiveBotForLegacyHostFlow({
          flow,
          hostDeviceId: deviceId,
          index,
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
        })
        if (match !== null) {
          removedFlowIds.push(flow.id)
          matchedBy[flow.id] = match
        } else {
          kept.push(flow)
        }
      }

      if (removedFlowIds.length === 0) continue
      await this.persistDefinitions(hostBotId, kept)
      cleaned.push({ hostBotId, removedFlowIds, matchedBy })
    }

    return { cleaned }
  }

  /** 启动幂等迁移存量 Flow（3B 拍板）：自动改写旧 Proposal / `json-proposals` / `on_anomaly_or_proposal`。 */
  async migrateLegacyProposalFlows(
    botIds: readonly string[],
  ): Promise<{ migratedBotIds: string[]; migratedFlowIds: string[] }> {
    return runLegacyProposalFlowsMigration({
      botIds,
      readRawNs2: botId => this.deps.workspace?.getConfig<unknown>(botFlowsNs2Key(botId)),
      readRawLocal: botId => {
        const p = this.localFlowsPath(botId)
        if (!existsSync(p)) return undefined
        try { return JSON.parse(readFileSync(p, 'utf8')) as unknown } catch { return undefined }
      },
      readNormalizedFlows: botId => this.readRawDefinitions(botId),
      persistDefinitions: (botId, flows) => this.persistDefinitions(botId, flows),
    })
  }
}

export { ScenarioFlowStore as UnifiedFlowStore }
