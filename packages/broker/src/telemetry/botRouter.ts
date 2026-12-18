import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  type BotDefinition,
  type TaskFindingSeverity,
  type TelemetryDomain,
} from '@starhive/protocol'

import { atomicWriteFileSync } from '../shared/atomicFs.js'
import type { TelemetrySignalCluster } from './clusterGate.js'

export const TELEMETRY_OUTBOX_TTL_MS = 72 * 60 * 60 * 1000
const MAX_OUTBOX_ENTRIES = 200

const SEVERITY_RANK: Record<TaskFindingSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 }

export type TelemetryRouteDisposition = 'local_host' | 'deferred_outbox'

export interface TelemetryBotRouteContext {
  selfDeviceId: string
  bots: readonly BotDefinition[]
  isHostOnline?: (deviceId: string) => boolean
  isLocalBotHosted?: (botId: string) => boolean
}

export interface TelemetryRouteDecision {
  domain: TelemetryDomain
  targetBotId: string
  targetBot?: BotDefinition
  targetHostDeviceId?: string
  disposition: TelemetryRouteDisposition
  reason: string
}

export interface TelemetryOutboxEntry {
  version: 1
  domain: TelemetryDomain
  targetBotId: string
  targetHostDeviceId?: string
  sourceDeviceId: string
  reason: string
  cluster: TelemetrySignalCluster
  enqueuedAt: string
  updatedAt: string
}

/** 将聚类信号映射至三类确定性遥测域（0-Token）。 */
export function classifyTelemetryDomain(
  cluster: Pick<TelemetrySignalCluster, 'category' | 'signalKind'>,
): TelemetryDomain {
  if (cluster.signalKind === 'host_restart') return 'infra_ops'
  if (cluster.category === 'engine_adapter' || cluster.category === 'dcp_memory') {
    return 'platform_engine'
  }
  return 'project_domain'
}

function compareScenarioBots(a: BotDefinition, b: BotDefinition): number {
  const pinDiff = (b.pinned === true ? 1 : 0) - (a.pinned === true ? 1 : 0)
  if (pinDiff !== 0) return pinDiff
  return a.id.localeCompare(b.id)
}

function finalizeDecision(
  domain: TelemetryDomain,
  selected: BotDefinition | undefined,
  reason: string,
  ctx: TelemetryBotRouteContext,
): TelemetryRouteDecision {
  if (selected === undefined) {
    return {
      domain,
      targetBotId: STARHIVE_BOT_ID,
      disposition: 'deferred_outbox',
      reason: `${reason}:target_bot_missing`,
    }
  }
  if (selected.hostDeviceId !== ctx.selfDeviceId) {
    return {
      domain,
      targetBotId: selected.id,
      targetBot: selected,
      targetHostDeviceId: selected.hostDeviceId,
      disposition: 'deferred_outbox',
      reason: `${reason}:remote_host`,
    }
  }
  if (
    (ctx.isHostOnline !== undefined && !ctx.isHostOnline(selected.hostDeviceId)) ||
    (ctx.isLocalBotHosted !== undefined && !ctx.isLocalBotHosted(selected.id))
  ) {
    return {
      domain,
      targetBotId: selected.id,
      targetBot: selected,
      targetHostDeviceId: selected.hostDeviceId,
      disposition: 'deferred_outbox',
      reason: `${reason}:host_unavailable`,
    }
  }
  return {
    domain,
    targetBotId: selected.id,
    targetBot: selected,
    targetHostDeviceId: selected.hostDeviceId,
    disposition: 'local_host',
    reason,
  }
}

/**
 * 0-Token 三级确定性遥测路由器：
 * 1. 原会话活跃 Bot（`cluster.ownerBotIds` 中未归档的 Scenario Bot）；
 * 2. 订阅对应 `telemetryDomain` 的活跃 Scenario Bot；
 * 3. 兜底 `bot:starhive`。
 * 目标 Bot 非本机托管或宿主不可达时返回 `deferred_outbox`。
 */
export function routeTelemetryCluster(
  cluster: TelemetrySignalCluster,
  ctx: TelemetryBotRouteContext,
): TelemetryRouteDecision {
  const domain = classifyTelemetryDomain(cluster)
  const activeScenarios = ctx.bots.filter(b => b.kind === 'scenario' && b.archived !== true)
  const activeStarhive = ctx.bots.find(b => b.id === STARHIVE_BOT_ID && b.archived !== true)

  const ownerIds = cluster.ownerBotIds ?? []
  if (ownerIds.length > 0) {
    const scenarioById = new Map(activeScenarios.map(b => [b.id, b] as const))
    const matchedOwners: BotDefinition[] = []
    for (const id of ownerIds) {
      const found = scenarioById.get(id)
      if (found !== undefined) matchedOwners.push(found)
    }
    if (matchedOwners.length > 0) {
      matchedOwners.sort(compareScenarioBots)
      return finalizeDecision(domain, matchedOwners[0], 'owner_bot_active', ctx)
    }
  }

  const subscribed = activeScenarios
    .filter(b => b.telemetrySubscriptions?.includes(domain) === true)
    .sort(compareScenarioBots)
  if (subscribed.length > 0) {
    return finalizeDecision(domain, subscribed[0], 'domain_subscription', ctx)
  }

  return finalizeDecision(domain, activeStarhive, 'fallback_starhive', ctx)
}

export function telemetryOutboxPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'telemetry', 'outbox.jsonl')
}

export function readTelemetryOutbox(brokerRoot: string, nowMs = Date.now()): TelemetryOutboxEntry[] {
  const file = telemetryOutboxPath(brokerRoot)
  if (!existsSync(file)) return []
  try {
    const out: TelemetryOutboxEntry[] = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = JSON.parse(trimmed) as Partial<TelemetryOutboxEntry>
        if (parsed.version !== 1 || !parsed.targetBotId || !parsed.cluster?.fingerprint || !parsed.updatedAt) {
          continue
        }
        const updatedMs = Date.parse(parsed.updatedAt)
        if (Number.isFinite(updatedMs) && nowMs - updatedMs > TELEMETRY_OUTBOX_TTL_MS) continue
        out.push(parsed as TelemetryOutboxEntry)
      } catch {
        continue
      }
    }
    return out
  } catch {
    return []
  }
}

/** 将非本机托管或宿主离线时的归属聚类暂存到本地待汇聚队列（TTL 72h，同 `(targetBotId, fingerprint)` 合并）。 */
export function enqueueTelemetryOutbox(
  brokerRoot: string,
  input: {
    domain: TelemetryDomain
    targetBotId: string
    targetHostDeviceId?: string
    sourceDeviceId: string
    reason: string
    cluster: TelemetrySignalCluster
  },
  nowMs = Date.now(),
): TelemetryOutboxEntry {
  const nowIso = new Date(nowMs).toISOString()
  const existing = readTelemetryOutbox(brokerRoot, nowMs)
  const key = `${input.targetBotId}::${input.cluster.fingerprint}`
  let merged: TelemetryOutboxEntry | undefined
  const nextList: TelemetryOutboxEntry[] = []

  for (const item of existing) {
    if (`${item.targetBotId}::${item.cluster.fingerprint}` === key) {
      const prev = item.cluster
      const inc = input.cluster
      const mergedRefs = [...new Set([...prev.evidenceRefs, ...inc.evidenceRefs])].slice(0, 50)
      const mergedProjects = [...new Set([...prev.projectPaths, ...inc.projectPaths])]
      const mergedDetails = [...new Set([...prev.details, ...inc.details])].slice(0, 4)
      const mergedSnippets = [...new Set([...prev.snippets, ...inc.snippets])].slice(0, 4)
      const mergedOwners = [...new Set([...(prev.ownerBotIds ?? []), ...(inc.ownerBotIds ?? [])])].slice(0, 20)
      const mergedDevices = [...new Set([...(prev.deviceIds ?? []), ...(inc.deviceIds ?? [])])].slice(0, 20)
      merged = {
        version: 1,
        domain: input.domain,
        targetBotId: input.targetBotId,
        ...(input.targetHostDeviceId !== undefined ? { targetHostDeviceId: input.targetHostDeviceId } : {}),
        sourceDeviceId: input.sourceDeviceId,
        reason: input.reason,
        cluster: {
          ...prev,
          severity: SEVERITY_RANK[inc.severity] > SEVERITY_RANK[prev.severity] ? inc.severity : prev.severity,
          score: prev.score + inc.score,
          occurrenceCount: prev.occurrenceCount + inc.occurrenceCount,
          evidenceRefs: mergedRefs,
          projectPaths: mergedProjects,
          ownerBotIds: mergedOwners,
          deviceIds: mergedDevices,
          details: mergedDetails,
          snippets: mergedSnippets,
        },
        enqueuedAt: item.enqueuedAt,
        updatedAt: nowIso,
      }
      nextList.push(merged)
    } else {
      nextList.push(item)
    }
  }

  if (merged === undefined) {
    merged = {
      version: 1,
      domain: input.domain,
      targetBotId: input.targetBotId,
      ...(input.targetHostDeviceId !== undefined ? { targetHostDeviceId: input.targetHostDeviceId } : {}),
      sourceDeviceId: input.sourceDeviceId,
      reason: input.reason,
      cluster: input.cluster,
      enqueuedAt: nowIso,
      updatedAt: nowIso,
    }
    nextList.push(merged)
  }

  const trimmed = nextList.slice(-MAX_OUTBOX_ENTRIES)
  mkdirSync(join(brokerRoot, 'state', 'telemetry'), { recursive: true, mode: 0o700 })
  atomicWriteFileSync(telemetryOutboxPath(brokerRoot), `${trimmed.map(e => JSON.stringify(e)).join('\n')}\n`)
  return merged
}
