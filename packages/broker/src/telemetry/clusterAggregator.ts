import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  telemetryPullClustersResponseSchema,
  type BotDefinition,
  type BotTagsRecord,
  type SourceTrust,
  type HostAgentScope,
  type TelemetryClusterReport,
} from '@starhive/protocol'

import { materializeFindingToPlanTask } from '../flow/findingDispatch.js'
import { deviceWorkspacePathFor, ensureDeviceWorkspace } from '../hostAgent/deviceWorkspace.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import type { PeerEffectiveRole } from '../hostAgent/types.js'
import type { Logger } from '../log.js'
import type { MemoryScopeRef } from '../memory/paths.js'
import type { HierarchicalMemoryStore } from '../memory/store.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { fenceUntrustedContent, sanitizeUntrustedText } from '../shared/untrustedFence.js'
import { routeTelemetryCluster } from './botRouter.js'
import {
  normalizeThreePartFingerprint,
  type TelemetrySignalCluster,
} from './clusterGate.js'
import {
  FindingDedupeStore,
  scopeKeyForProjectPath,
} from './findingDedupeStore.js'
import {
  TelemetryFindingInboxStore,
  inboxItemToFinding,
  shouldPromoteInboxItemToTier2,
  untrustedPeerTaintSource,
} from './findingInboxStore.js'
import type { TelemetryLocalBotTarget } from './phase2Runner.js'

const DEFAULT_POLL_INTERVAL_MS = 20 * 60 * 1000
const PULL_RPC_TIMEOUT_MS = 10_000
const MAX_PULL_PAGES_PER_RUN = 5
const PULL_PAGE_LIMIT = 20

interface PullCursorsFile {
  version: 1
  cursors: Record<string, string>
}

export interface TelemetryClusterAggregatorDeps {
  brokerRoot: string
  selfDeviceId: string
  isTrustedNode: () => boolean
  getPeerRole: (deviceId: string) => PeerEffectiveRole
  getPeerPool: () => HostRemotePeerPool | null
  listBots: () => BotDefinition[]
  getTags: () => BotTagsRecord
  resolveLocalBotTarget: (botId: string) => TelemetryLocalBotTarget | null
  inboxStore: TelemetryFindingInboxStore
  dedupeStore: FindingDedupeStore
  memoryStore: HierarchicalMemoryStore
  resolveDeviceWorkspace?: () => Promise<string>
  pollIntervalMs?: number
  now?: () => Date
  logger?: Logger
}

export interface TelemetryPeerPullSummary {
  peerDeviceId: string
  pulledCount: number
  inboxUpdatedCount: number
  promotedPlanTaskIds: string[]
  reusedPlanTaskIds: string[]
  routedMemoryCount: number
  skippedDismissedCount: number
  skippedRemoteTargetCount: number
  nextCursor?: string
}

export function telemetryPullCursorsPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'telemetry', 'pull-cursors.json')
}

export { shouldPromoteInboxItemToTier2, untrustedPeerTaintSource }

function readPullCursors(brokerRoot: string): Record<string, string> {
  const file = telemetryPullCursorsPath(brokerRoot)
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PullCursorsFile>
    if (parsed.cursors === null || typeof parsed.cursors !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.cursors)) {
      if (typeof v === 'string' && v.length > 0) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writePullCursors(brokerRoot: string, cursors: Record<string, string>): void {
  mkdirSync(join(brokerRoot, 'state', 'telemetry'), { recursive: true, mode: 0o700 })
  atomicWriteJsonSync(telemetryPullCursorsPath(brokerRoot), {
    version: 1,
    cursors,
  } satisfies PullCursorsFile)
}

function reportToCluster(
  report: TelemetryClusterReport,
  peerDeviceId: string,
  isUntrustedPeer: boolean,
): {
  cluster: TelemetrySignalCluster
  sourceTrust: SourceTrust
  taintSources?: string[]
} {
  const canonicalFp = normalizeThreePartFingerprint(
    report.fingerprint,
    report.category,
    report.targetKey,
  )
  const details = isUntrustedPeer
    ? report.details.map(d => sanitizeUntrustedText(d, { singleLine: true, maxChars: 200 })).filter(Boolean)
    : report.details.map(d => d.slice(0, 200))
  const snippets = isUntrustedPeer
    ? report.snippets
        .map(s =>
          fenceUntrustedContent(s, {
            source: 'telemetry_report',
            label: peerDeviceId,
            maxChars: 240,
          }),
        )
        .filter(Boolean)
    : report.snippets.map(s => s.slice(0, 240))

  const isPlatformOrInfra =
    report.domain === 'platform_engine' ||
    report.domain === 'infra_ops' ||
    report.category === 'engine_adapter' ||
    report.category === 'dcp_memory'
  const convergedScope: HostAgentScope =
    !isPlatformOrInfra && report.projectPaths.length === 1
      ? { kind: 'project', projectPath: report.projectPaths[0]! }
      : { kind: 'device' }

  const cluster: TelemetrySignalCluster = {
    fingerprint: canonicalFp,
    category: report.category,
    signalKind: report.signalKind,
    targetKey: report.targetKey,
    severity: report.severity,
    score: report.score,
    occurrenceCount: report.occurrenceCount,
    evidenceRefs: report.evidenceRefs,
    projectPaths: isPlatformOrInfra ? [] : report.projectPaths,
    ...(report.ownerBotIds !== undefined ? { ownerBotIds: report.ownerBotIds } : {}),
    // 强制以 mTLS 已认证的对端 deviceId 作为来源，禁止信任对端伪造的 sourceDeviceId
    deviceIds: [peerDeviceId],
    convergedScope,
    details,
    snippets,
  }

  return isUntrustedPeer
    ? { cluster, sourceTrust: 'untrusted', taintSources: [untrustedPeerTaintSource(peerDeviceId)] }
    : { cluster, sourceTrust: 'trusted' }
}

/**
 * `root`/`trusted` 节点主动 Pull 跨节点遥测安全汇聚器：
 * 1. 监听 `PeerPool.onPeerConnected` 立即增量拉取，并辅以低频周期轮询（默认 20min）；
 * 2. 严格维持 `untrusted -> trusted` 零入站红线：仅由 `root`/`trusted` 主动发起只读 `telemetry.pullClusters`；
 * 3. 对来自 `untrusted` 节点的聚类强制打标 `trustTier: 'T2'` + `taintSources` + `fenceUntrustedContent(..., { source: 'telemetry_report' })`，
 *    禁止写入 Dreaming 长期记忆、禁止自动建 Plan Task（落入 Tier 1 聚合观测）；
 * 4. 在归属 Bot 宿主统一完成集群级 `FindingDedupeStore` 去重与 Tier 1/Tier 2 分层触达。
 */
export class TelemetryClusterAggregator {
  private readonly now: () => Date
  private readonly pollIntervalMs: number
  private readonly inFlightPeers = new Set<string>()
  private readonly unsupportedPeers = new Set<string>()
  private detachPeerListener: (() => void) | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false

  constructor(private readonly deps: TelemetryClusterAggregatorDeps) {
    this.now = deps.now ?? (() => new Date())
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  }

  /** 挂载到 PeerPool：仅在 `root`/`trusted` 节点生效。 */
  attachPeerPool(): void {
    if (this.disposed || !this.deps.isTrustedNode()) return
    const pool = this.deps.getPeerPool()
    if (pool === null) return

    if (this.detachPeerListener === null && pool.addEventListener !== undefined) {
      this.detachPeerListener = pool.addEventListener({
        onPeerConnected: deviceId => {
          this.unsupportedPeers.delete(deviceId)
          if (this.disposed || !this.deps.isTrustedNode()) return
          void this.pullFromPeer(deviceId).catch(err => {
            this.deps.logger?.warn(`telemetry pull onPeerConnected(${deviceId}) failed: ${String(err)}`)
          })
        },
        onPeerDisconnected: deviceId => {
          this.unsupportedPeers.delete(deviceId)
        },
      })
    }

    if (this.pollTimer === null && this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        if (this.disposed || !this.deps.isTrustedNode()) return
        void this.pullAllOnlinePeers().catch(() => undefined)
      }, this.pollIntervalMs)
      this.pollTimer.unref?.()
    }
  }

  stop(): void {
    this.disposed = true
    this.detachPeerListener?.()
    this.detachPeerListener = null
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  async pullAllOnlinePeers(): Promise<TelemetryPeerPullSummary[]> {
    if (this.disposed || !this.deps.isTrustedNode()) return []
    const pool = this.deps.getPeerPool()
    if (pool === null) return []
    const summaries = pool.listSummaries()
    const results: TelemetryPeerPullSummary[] = []
    for (const summary of summaries) {
      if (summary.deviceId === this.deps.selfDeviceId) continue
      if (summary.status !== 'online' || !pool.isOnline(summary.deviceId)) continue
      if (
        !pool.hasFeature(summary.deviceId, 'mesh.v1') ||
        !pool.hasFeature(summary.deviceId, 'telemetry.pull.v1')
      ) {
        continue
      }
      if (this.unsupportedPeers.has(summary.deviceId)) continue
      const res = await this.pullFromPeer(summary.deviceId).catch(err => {
        this.deps.logger?.warn(`telemetry periodic pull(${summary.deviceId}) failed: ${String(err)}`)
        return null
      })
      if (res !== null) results.push(res)
    }
    return results
  }

  async pullFromPeer(peerDeviceId: string): Promise<TelemetryPeerPullSummary | null> {
    if (this.disposed || !this.deps.isTrustedNode()) return null
    if (peerDeviceId === this.deps.selfDeviceId) return null
    const role = this.deps.getPeerRole(peerDeviceId)
    if (role === 'revoked' || role === 'unknown') return null
    const pool = this.deps.getPeerPool()
    if (
      pool === null ||
      !pool.isOnline(peerDeviceId) ||
      !pool.hasFeature(peerDeviceId, 'mesh.v1') ||
      !pool.hasFeature(peerDeviceId, 'telemetry.pull.v1')
    ) {
      return null
    }
    if (this.unsupportedPeers.has(peerDeviceId)) return null
    if (this.inFlightPeers.has(peerDeviceId)) return null

    this.inFlightPeers.add(peerDeviceId)
    const summary: TelemetryPeerPullSummary = {
      peerDeviceId,
      pulledCount: 0,
      inboxUpdatedCount: 0,
      promotedPlanTaskIds: [],
      reusedPlanTaskIds: [],
      routedMemoryCount: 0,
      skippedDismissedCount: 0,
      skippedRemoteTargetCount: 0,
    }
    try {
      const cursors = readPullCursors(this.deps.brokerRoot)
      let cursor = cursors[peerDeviceId]
      const isUntrustedPeer = role === 'untrusted'

      for (let page = 0; page < MAX_PULL_PAGES_PER_RUN; page += 1) {
        let raw: unknown
        try {
          raw = await pool.request(
            peerDeviceId,
            'telemetry.pullClusters',
            {
              ...(cursor !== undefined ? { sinceCursor: cursor } : {}),
              limit: PULL_PAGE_LIMIT,
            },
            PULL_RPC_TIMEOUT_MS,
          )
        } catch (error) {
          const code =
            typeof error === 'object' && error !== null && 'code' in error
              ? (error as { code?: unknown }).code
              : undefined
          if (code === 'UNSUPPORTED_BY_DEVICE') {
            this.unsupportedPeers.add(peerDeviceId)
            this.deps.logger?.info(
              `telemetry pull disabled for peer ${peerDeviceId} on current connection (UNSUPPORTED_BY_DEVICE)`,
            )
            return null
          }
          throw error
        }
        const parsed = telemetryPullClustersResponseSchema.safeParse(raw)
        if (!parsed.success) {
          this.deps.logger?.warn(`telemetry pull from ${peerDeviceId} returned invalid payload`)
          break
        }
        const res = parsed.data
        for (const report of res.clusters) {
          summary.pulledCount += 1
          await this.ingestReport(report, peerDeviceId, isUntrustedPeer, summary)
        }
        if (res.nextCursor !== undefined && res.nextCursor !== cursor) {
          cursor = res.nextCursor
          cursors[peerDeviceId] = cursor
          writePullCursors(this.deps.brokerRoot, cursors)
          summary.nextCursor = cursor
        }
        if (res.hasMore !== true || res.clusters.length === 0) break
      }
      return summary
    } finally {
      this.inFlightPeers.delete(peerDeviceId)
    }
  }

  private async ingestReport(
    report: TelemetryClusterReport,
    peerDeviceId: string,
    isUntrustedPeer: boolean,
    summary: TelemetryPeerPullSummary,
  ): Promise<void> {
    const now = this.now()
    const nowMs = now.getTime()
    const nowIso = now.toISOString()
    const { cluster, sourceTrust, taintSources } = reportToCluster(report, peerDeviceId, isUntrustedPeer)
    const decision = routeTelemetryCluster(cluster, {
      selfDeviceId: this.deps.selfDeviceId,
      bots: this.deps.listBots(),
      tags: this.deps.getTags(),
    })

    if (decision.disposition !== 'local_host') {
      summary.skippedRemoteTargetCount += 1
      return
    }
    const localTarget = this.deps.resolveLocalBotTarget(decision.targetBotId)
    if (localTarget === null) {
      summary.skippedRemoteTargetCount += 1
      return
    }

    // Tier 3（偏好/纠偏）：仅可信节点允许写入 Dreaming 长期记忆；untrusted 来源严禁写长期记忆，降级进 Tier 1 观测
    if (cluster.category === 'prompt_skill' || cluster.signalKind === 'high_correction') {
      if (!isUntrustedPeer) {
        const memScope: MemoryScopeRef =
          cluster.convergedScope.kind === 'project'
            ? { kind: 'project', projectPath: cluster.convergedScope.projectPath }
            : { kind: 'bot', botId: localTarget.botId }
        const content = `[跨节点遥测聚类 ${cluster.fingerprint} x${cluster.occurrenceCount} @${peerDeviceId}] ${cluster.details.join('；')}${
          cluster.snippets.length > 0 ? ` | 片段: ${cluster.snippets.slice(0, 2).join(' ; ')}` : ''
        }`
        this.deps.memoryStore.appendInboxNote(memScope, {
          content,
          topicHint: `${cluster.category}-${cluster.signalKind}`,
          source: 'telemetry_cluster',
          explicit: false,
        })
        summary.routedMemoryCount += 1
        return
      }
      this.deps.inboxStore.upsert(
        localTarget.botId,
        {
          fingerprint: cluster.fingerprint,
          domain: decision.domain,
          category: cluster.category,
          signalKind: cluster.signalKind,
          targetKey: cluster.targetKey,
          severity: cluster.severity,
          score: cluster.score,
          occurrenceCount: cluster.occurrenceCount,
          sourceDevices: [peerDeviceId],
          evidenceRefs: cluster.evidenceRefs,
          projectPaths: cluster.projectPaths,
          details: cluster.details,
          snippets: cluster.snippets,
          sourceTrust,
          ...(taintSources !== undefined ? { taintSources } : {}),
        },
        nowIso,
      )
      summary.inboxUpdatedCount += 1
      return
    }

    const projectPath =
      cluster.convergedScope.kind === 'project' ? cluster.convergedScope.projectPath : undefined
    const scopeKey = scopeKeyForProjectPath(projectPath)
    const deviceWsScopeKey =
      projectPath === undefined
        ? scopeKeyForProjectPath(deviceWorkspacePathFor(this.deps.brokerRoot))
        : undefined
    if (
      this.deps.dedupeStore.isSuppressed(scopeKey, cluster.fingerprint, cluster.category, nowMs) ||
      (deviceWsScopeKey !== undefined &&
        this.deps.dedupeStore.isSuppressed(deviceWsScopeKey, cluster.fingerprint, cluster.category, nowMs))
    ) {
      summary.skippedDismissedCount += 1
      return
    }

    const item = this.deps.inboxStore.upsert(
      localTarget.botId,
      {
        fingerprint: cluster.fingerprint,
        domain: decision.domain,
        category: cluster.category,
        signalKind: cluster.signalKind,
        targetKey: cluster.targetKey,
        severity: cluster.severity,
        score: cluster.score,
        occurrenceCount: cluster.occurrenceCount,
        sourceDevices: [peerDeviceId],
        evidenceRefs: cluster.evidenceRefs,
        projectPaths: cluster.projectPaths,
        details: cluster.details,
        snippets: cluster.snippets,
        sourceTrust,
        ...(taintSources !== undefined ? { taintSources } : {}),
      },
      nowIso,
    )
    summary.inboxUpdatedCount += 1

    if (!shouldPromoteInboxItemToTier2(item, nowMs)) {
      return
    }

    try {
      const targetProjectPath =
        projectPath ??
        (this.deps.resolveDeviceWorkspace !== undefined
          ? await this.deps.resolveDeviceWorkspace()
          : await ensureDeviceWorkspace(this.deps.brokerRoot).catch(() =>
              deviceWorkspacePathFor(this.deps.brokerRoot),
            ))
      const res = await materializeFindingToPlanTask({
        brokerRoot: this.deps.brokerRoot,
        projectPath: targetProjectPath,
        finding: inboxItemToFinding(item),
        dedupeStore: this.deps.dedupeStore,
        createTask: localTarget.createTask,
        confirmations: localTarget.confirmations,
        sourceLabel: '跨节点遥测汇聚',
        deferConfirmation: true,
        sourceTrust: item.sourceTrust,
        ...(item.taintSources !== undefined && item.taintSources.length > 0
          ? { taintSources: item.taintSources }
          : {}),
        nowIso,
      })
      if (res.skipped === 'dismissed') {
        summary.skippedDismissedCount += 1
        return
      }
      this.deps.inboxStore.markPromoted(localTarget.botId, item.fingerprint, res.chatId, nowIso)
      if (res.reused) {
        summary.reusedPlanTaskIds.push(res.chatId)
      } else {
        summary.promotedPlanTaskIds.push(res.chatId)
      }
      localTarget.onPlanTaskMutated?.()
    } catch (err) {
      this.deps.logger?.warn(
        `telemetry aggregator materialize plan task failed (${item.fingerprint}): ${String(err)}`,
      )
    }
  }
}
