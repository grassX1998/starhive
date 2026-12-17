import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  botProjectTagKey,
  isTargetInBotScope,
  normalizeBotProjectPath,
  type BotDefinition,
  type BotTagsRecord,
  type TaskFindingSeverity,
  type TelemetryDomain,
} from '@starhive/protocol'

import { atomicWriteFileSync } from '../shared/atomicFs.js'
import type { TelemetrySignalCluster } from './clusterGate.js'

export const TELEMETRY_OUTBOX_TTL_MS = 72 * 60 * 60 * 1000
const MAX_OUTBOX_ENTRIES = 200

const PLATFORM_HINT_TAGS = new Set(['telemetry:platform', 'starhive'])
const SEVERITY_RANK: Record<TaskFindingSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 }

export type TelemetryRouteDisposition = 'local_host' | 'deferred_outbox'

export interface TelemetryBotRouteContext {
  selfDeviceId: string
  bots: readonly BotDefinition[]
  tags: Pick<BotTagsRecord, 'deviceTags' | 'projectTags'>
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

function hasTagIntersection(
  wanted: readonly string[] | undefined,
  candidate: readonly string[] | undefined,
): boolean {
  if (wanted === undefined || wanted.length === 0) return false
  if (candidate === undefined || candidate.length === 0) return false
  const set = new Set(candidate)
  return wanted.some(tag => set.has(tag))
}

function isStarhiveRepoPath(projectPath: string): boolean {
  const norm = normalizeBotProjectPath(projectPath)
  if (norm.length === 0) return false
  return basename(norm).toLowerCase() === 'starhive'
}

function parseProjectTagEntryKey(key: string): { deviceId: string; projectPath: string } | null {
  const idx = key.indexOf(':')
  if (idx <= 0 || idx === key.length - 1) return null
  return { deviceId: key.slice(0, idx), projectPath: key.slice(idx + 1) }
}

function coversStarhivePlatform(
  bot: BotDefinition,
  tags: Pick<BotTagsRecord, 'deviceTags' | 'projectTags'>,
): boolean {
  if (bot.scope.tags?.some(t => PLATFORM_HINT_TAGS.has(t.trim().toLowerCase())) === true) {
    return true
  }
  if (bot.scope.projects?.some(p => isStarhiveRepoPath(p.projectPath)) === true) {
    return true
  }
  if (bot.scope.mode === 'scoped' && bot.scope.tags !== undefined && bot.scope.tags.length > 0) {
    for (const [key, projectTagList] of Object.entries(tags.projectTags)) {
      const parsed = parseProjectTagEntryKey(key)
      if (parsed === null) continue
      const isPlatformProject =
        isStarhiveRepoPath(parsed.projectPath) ||
        projectTagList.some(t => PLATFORM_HINT_TAGS.has(t.trim().toLowerCase()))
      if (isPlatformProject && isTargetInBotScope(bot, parsed, tags)) {
        return true
      }
    }
  }
  return false
}

/** 计算 Scenario Bot 对 `(deviceId, projectPath?)` 的领地精确度：`scope.projects`(4) > `projectTags`(3) > `deviceIds`/`deviceTags`(2) > `cluster`(1)。 */
function scopeSpecificityRank(
  bot: BotDefinition,
  target: { deviceId: string; projectPath?: string },
  tags: Pick<BotTagsRecord, 'deviceTags' | 'projectTags'>,
): number {
  const { scope } = bot
  if (scope.mode === 'cluster') return 1
  if (scope.mode === 'host') return 2
  const normPath = target.projectPath !== undefined ? normalizeBotProjectPath(target.projectPath) : undefined
  if (
    normPath !== undefined &&
    scope.projects?.some(
      p => p.deviceId === target.deviceId && normalizeBotProjectPath(p.projectPath) === normPath,
    ) === true
  ) {
    return 4
  }
  if (normPath !== undefined && scope.tags !== undefined && scope.tags.length > 0) {
    const key = botProjectTagKey(target.deviceId, normPath)
    if (hasTagIntersection(scope.tags, tags.projectTags[key])) return 3
  }
  if (scope.deviceIds?.includes(target.deviceId) === true) return 2
  if (hasTagIntersection(scope.tags, tags.deviceTags[target.deviceId])) return 2
  return 1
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
 * 0-Token 四层确定性遥测路由器：
 * - 严格排除已归档 Bot 与内置单机 `bot:host:*`；
 * - 目标 Bot 非本机托管或宿主不可达时返回 `deferred_outbox`，绝不退回 `bot:host:<deviceId>` 私自建 Plan Task。
 */
export function routeTelemetryCluster(
  cluster: TelemetrySignalCluster,
  ctx: TelemetryBotRouteContext,
): TelemetryRouteDecision {
  const domain = classifyTelemetryDomain(cluster)
  const activeScenarios = ctx.bots.filter(b => b.kind === 'scenario' && b.archived !== true)
  const activeStarhive = ctx.bots.find(b => b.id === STARHIVE_BOT_ID && b.archived !== true)
  const sourceDeviceId = cluster.deviceIds?.[0] ?? ctx.selfDeviceId

  if (domain === 'platform_engine') {
    const subscribed = activeScenarios
      .filter(b => b.telemetrySubscriptions?.includes('platform_engine') === true)
      .sort(compareScenarioBots)
    if (subscribed.length > 0) {
      return finalizeDecision(domain, subscribed[0], 'platform_subscription', ctx)
    }
    const starhiveScoped = activeScenarios
      .filter(b => coversStarhivePlatform(b, ctx.tags))
      .sort(compareScenarioBots)
    if (starhiveScoped.length > 0) {
      return finalizeDecision(domain, starhiveScoped[0], 'platform_starhive_scope', ctx)
    }
    return finalizeDecision(domain, activeStarhive, 'fallback_starhive', ctx)
  }

  if (domain === 'infra_ops') {
    const subscribed = activeScenarios
      .filter(
        b =>
          b.telemetrySubscriptions?.includes('infra_ops') === true &&
          isTargetInBotScope(b, { deviceId: sourceDeviceId }, ctx.tags),
      )
      .sort(compareScenarioBots)
    if (subscribed.length > 0) {
      return finalizeDecision(domain, subscribed[0], 'infra_subscription_scope', ctx)
    }
    return finalizeDecision(domain, activeStarhive, 'fallback_starhive', ctx)
  }

  // project_domain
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

  const targetProjectPath =
    cluster.convergedScope.kind === 'project' ? cluster.convergedScope.projectPath : cluster.projectPaths[0]
  const target = {
    deviceId: sourceDeviceId,
    ...(targetProjectPath !== undefined ? { projectPath: targetProjectPath } : {}),
  }
  const scopedMatches = activeScenarios
    .filter(b => isTargetInBotScope(b, target, ctx.tags))
    .map(bot => ({ bot, rank: scopeSpecificityRank(bot, target, ctx.tags) }))
    .sort((a, b) => b.rank - a.rank || compareScenarioBots(a.bot, b.bot))

  if (scopedMatches.length > 0) {
    return finalizeDecision(domain, scopedMatches[0]!.bot, 'scope_narrowest_match', ctx)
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
