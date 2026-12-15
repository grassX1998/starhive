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
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  buildActiveBotFlowIndex,
  findSupersedingActiveBotForLegacyHostFlow,
  normalizeFlowNameForDedupe,
  type LegacyHostFlowSupersedeMatch,
} from './legacyCleanup.js'

export interface LegacyCronMigrationOptions {
  /** 集群内所有活跃（未归档）非 Host Bot，用于跳过已迁出至 Scenario/Starhive Bot 的旧任务。 */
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

  /**
   * 幂等将旧版 `<brokerRoot>/state/cron/jobs.json` 自动迁移为单步 Flow：
   * - 若旧 CronJob 已指定非 Host 的 `botId`（如 Scenario Bot），绝不回填到 `bot:host:<selfDeviceId>`，
   *   仅在该 Bot 活跃且宿主在本机、且尚无同 ID/同名 Flow 时迁入目标 Bot；
   * - 若旧 CronJob 归属 Host Bot 但已被活跃 Scenario/Starhive Bot 接管（同 ID 或领地内同名），跳过不再回填；
   * - 仅迁移尚未存在的 `cron_<job.id>`，保证零数据丢失与重复调用安全。
   */
  async migrateLegacyCronJobs(
    selfDeviceId: string,
    options?: LegacyCronMigrationOptions,
  ): Promise<{ migratedCount: number; flowIds: string[]; skippedSupersededIds: string[] }> {
    const legacyPath = join(this.deps.brokerRoot, 'state', 'cron', 'jobs.json')
    if (!existsSync(legacyPath)) return { migratedCount: 0, flowIds: [], skippedSupersededIds: [] }
    let rawJobs: unknown[] = []
    try {
      const parsed = JSON.parse(readFileSync(legacyPath, 'utf8')) as { jobs?: unknown[] } | unknown[]
      rawJobs = Array.isArray(parsed) ? parsed : Array.isArray(parsed.jobs) ? parsed.jobs : []
    } catch {
      return { migratedCount: 0, flowIds: [], skippedSupersededIds: [] }
    }
    if (rawJobs.length === 0) return { migratedCount: 0, flowIds: [], skippedSupersededIds: [] }

    const hostBotId = hostBotIdForDevice(selfDeviceId)
    const activeNonHostBots = (options?.listActiveNonHostBots?.() ?? []).filter(
      b => b.archived !== true && b.kind !== 'host',
    )
    const tags = options?.getTags?.()
    const activeIndex = buildActiveBotFlowIndex(activeNonHostBots, botId => this.readRawDefinitions(botId))
    const activeById = new Map(activeNonHostBots.map(b => [b.id, b]))

    const pendingByBot = new Map<string, ScenarioFlow[]>()
    const existingByBot = new Map<string, ScenarioFlow[]>()
    const existingIdsByBot = new Map<string, Set<string>>()
    const existingNamesByBot = new Map<string, Set<string>>()
    const getBotTracking = (botId: string) => {
      let existing = existingByBot.get(botId)
      if (existing === undefined) {
        existing = this.readRawDefinitions(botId)
        existingByBot.set(botId, existing)
        existingIdsByBot.set(botId, new Set(existing.map(f => f.id)))
        existingNamesByBot.set(
          botId,
          new Set(existing.map(f => normalizeFlowNameForDedupe(f.name)).filter(Boolean)),
        )
      }
      return {
        existing,
        ids: existingIdsByBot.get(botId)!,
        names: existingNamesByBot.get(botId)!,
      }
    }

    const migratedFlowIds: string[] = []
    const skippedSupersededIds: string[] = []

    for (const raw of rawJobs) {
      const parsedJob = cronJobSchema.safeParse(raw)
      if (!parsedJob.success) continue
      const job = parsedJob.data
      const explicitBotId = job.botId?.trim()

      // 若旧 CronJob 已绑定非 Host Bot，绝不写入 bot:host:<selfDeviceId>
      if (explicitBotId !== undefined && explicitBotId.length > 0 && explicitBotId !== hostBotId) {
        const targetBot = activeById.get(explicitBotId)
        if (targetBot === undefined || targetBot.hostDeviceId !== selfDeviceId) {
          skippedSupersededIds.push(`cron_${job.id}`)
          continue
        }
        const mapped = cronJobToScenarioFlow(job, targetBot.id, selfDeviceId)
        const track = getBotTracking(targetBot.id)
        const normName = normalizeFlowNameForDedupe(mapped.name)
        if (track.ids.has(mapped.id) || (normName.length > 0 && track.names.has(normName))) {
          skippedSupersededIds.push(mapped.id)
          continue
        }
        track.ids.add(mapped.id)
        if (normName.length > 0) track.names.add(normName)
        const list = pendingByBot.get(targetBot.id) ?? []
        list.push(mapped)
        pendingByBot.set(targetBot.id, list)
        migratedFlowIds.push(mapped.id)
        continue
      }

      const mapped = cronJobToScenarioFlow(job, hostBotId, selfDeviceId)
      const track = getBotTracking(hostBotId)
      if (track.ids.has(mapped.id)) continue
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
      track.ids.add(mapped.id)
      const list = pendingByBot.get(hostBotId) ?? []
      list.push(mapped)
      pendingByBot.set(hostBotId, list)
      migratedFlowIds.push(mapped.id)
    }

    for (const [botId, additions] of pendingByBot.entries()) {
      if (additions.length === 0) continue
      const existing = existingByBot.get(botId) ?? this.readRawDefinitions(botId)
      await this.persistDefinitions(botId, [...existing, ...additions])
    }

    return {
      migratedCount: migratedFlowIds.length,
      flowIds: migratedFlowIds,
      skippedSupersededIds,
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
      // 跨设备对账时仅处理 NS2 中实际存在记录的 Host Bot，避免在 Root 本地制造多余空目录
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
}

export { ScenarioFlowStore as UnifiedFlowStore }
