import type { BotDefinition, BotTagsRecord } from '@starhive/protocol'

import { listChatMetas } from '../chat/log.js'
import { materializeFindingToPlanTask } from '../flow/findingDispatch.js'
import { selectTopRoiFindings, type ParsedScoutFinding } from '../flow/findingProtocol.js'
import type { TaskConfirmationStore } from '../hostAgent/confirmationStore.js'
import { deviceWorkspacePathFor, ensureDeviceWorkspace } from '../hostAgent/deviceWorkspace.js'
import type { HostCreateTaskInput } from '../hostAgent/taskBridgeHelpers.js'
import type { Logger } from '../log.js'
import type { MemoryScopeRef } from '../memory/paths.js'
import type { HierarchicalMemoryStore } from '../memory/store.js'
import {
  enqueueTelemetryOutbox,
  routeTelemetryCluster,
  type TelemetryRouteDecision,
} from './botRouter.js'
import {
  classifyClusterDispatchTier,
  evaluateTelemetryClusteringWakeup,
  type AdoptedFindingTarget,
  type FindingConvergenceReport,
  type TelemetrySignalCluster,
} from './clusterGate.js'
import { FindingDedupeStore, scopeKeyForProjectPath } from './findingDedupeStore.js'
import {
  TelemetryFindingInboxStore,
  inboxItemToFinding,
  shouldPromoteInboxItemToTier2,
  untrustedPeerTaintSource,
} from './findingInboxStore.js'

export interface TelemetryLocalBotTarget {
  botId: string
  createTask: (input: HostCreateTaskInput) => Promise<{ chatId: string; branch?: string; projectPath: string }>
  confirmations: TaskConfirmationStore
  onPlanTaskMutated?: () => void
}

export interface TelemetryPhase2RoutingContext {
  selfDeviceId: string
  isSelfUntrusted?: boolean
  listBots: () => BotDefinition[]
  getTags: () => BotTagsRecord
  resolveLocalBotTarget: (botId: string) => TelemetryLocalBotTarget | null
  inboxStore?: TelemetryFindingInboxStore
}

export interface TelemetryPhase2RunInput {
  brokerRoot: string
  memoryStore: HierarchicalMemoryStore
  now?: Date
  routing?: TelemetryPhase2RoutingContext
  createTask?: (input: HostCreateTaskInput) => Promise<{ chatId: string; branch?: string; projectPath: string }>
  confirmations?: TaskConfirmationStore
  resolveDeviceWorkspace?: () => Promise<string>
  maxPlanTasksPerCycle?: number
  logger?: Logger
}

export interface TelemetryPhase2RunResult {
  scannedCount: number
  routedMemoryCount: number
  observedOnlyCount: number
  deferredOutboxCount: number
  createdPlanTaskIds: string[]
  reusedPlanTaskIds: string[]
  skippedDismissedCount: number
  convergenceReports: FindingConvergenceReport[]
}

export function telemetryClusterToFinding(
  cluster: TelemetrySignalCluster,
  convergenceReports: readonly FindingConvergenceReport[] = [],
): ParsedScoutFinding {
  const scopeLabel =
    cluster.convergedScope.kind === 'project'
      ? cluster.convergedScope.projectPath
      : 'device'
  const convergenceLines = convergenceReports
    .filter(r => r.category === cluster.category && (r.signalKind === undefined || r.signalKind === cluster.signalKind))
    .slice(0, 5)
    .map(r => `- ${r.taskChatId}「${r.title}」: ${r.beforeCount} -> ${r.afterCount} (${r.status})`)
  const contextLines = [
    `遥测聚类指纹：\`${cluster.fingerprint}\`（累计命中 ${cluster.occurrenceCount} 次，作用域：${scopeLabel}）`,
    cluster.category === 'engine_adapter' || cluster.category === 'dcp_memory'
      ? `归因说明：该信号属于 Starhive 平台级 ${cluster.category} 遥测（设备作用域），请勿归因或修改无关业务仓。`
      : '',
    cluster.details.length > 0 ? `信号详情：${cluster.details.join('；')}` : '',
    cluster.snippets.length > 0 ? `脱敏片段：\n${cluster.snippets.map(s => `- ${s}`).join('\n')}` : '',
    convergenceLines.length > 0
      ? `历史采纳收敛复验（adoptedAt 前后同类信号频次）：\n${convergenceLines.join('\n')}`
      : '',
  ].filter(Boolean)

  return {
    title: `[遥测聚类] ${cluster.category}/${cluster.signalKind} (${cluster.targetKey})`,
    category: cluster.category,
    severity: cluster.severity,
    fingerprint: cluster.fingerprint,
    summary: `${cluster.details[0] ?? `${cluster.signalKind} 高频异常`}（累计 ${cluster.occurrenceCount} 次）`,
    context: contextLines.join('\n\n'),
    proposedPlan: `请基于上述遥测聚类证据（${cluster.evidenceRefs.slice(0, 5).join(', ')}）定位 ${cluster.category} 模块根因，设计可验证的修复方案并补充回归测试。`,
    affectedFiles: [],
    occurrenceCount: cluster.occurrenceCount,
    evidenceRefs: cluster.evidenceRefs.slice(0, 50),
  }
}

/**
 * 遥测 Phase 2 路由收口与分层闭环（接入 HostIdleDreamRunner 空闲周期）：
 * 1. 0-Token 扫描 `state/telemetry/digests.jsonl` 增量高信号；
 * 2. Tier 3（偏好/纠偏类：`prompt_skill` / `high_correction`）写入归属 Bot / Project 的 Dreaming Memory Inbox；
 * 3. Tier 1（工程缺陷 `severity <= medium` 且 `occurrenceCount < 2`）仅保留观测，不自动建 Plan Task；
 * 4. Tier 2（达复现阈值或高危工程缺陷）经四层确定性路由器绑定归属 Scenario Bot / `bot:starhive`：
 *    - 归属 Bot 宿主在本机时，直接通过归属 Bot 运行时落盘只读 Plan Task 与 `plan_approval`；
 *    - 归属 Bot 非本机托管或宿主不可达时，暂存本地 `outbox.jsonl`，严禁退回 `bot:host:<deviceId>` 私自建 Task。
 */
export async function runTelemetryPhase2Cycle(
  input: TelemetryPhase2RunInput,
): Promise<TelemetryPhase2RunResult> {
  const now = input.now ?? new Date()
  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  const allMetas = await listChatMetas(input.brokerRoot).catch(() => [])
  const adoptedFindings: AdoptedFindingTarget[] = allMetas
    .filter(m => m.findingMeta?.adoptedAt !== undefined)
    .map(m => ({
      chatId: m.chatId,
      ...(m.title !== undefined ? { title: m.title } : {}),
      findingMeta: m.findingMeta!,
    }))

  const routing = input.routing
  const routeCache = new Map<string, TelemetryRouteDecision>()
  const resolveRoute = (cluster: TelemetrySignalCluster): TelemetryRouteDecision | null => {
    if (routing === undefined) return null
    const cached = routeCache.get(cluster.fingerprint)
    if (cached !== undefined) return cached
    const decision = routeTelemetryCluster(cluster, {
      selfDeviceId: routing.selfDeviceId,
      bots: routing.listBots(),
      tags: routing.getTags(),
    })
    routeCache.set(cluster.fingerprint, decision)
    return decision
  }

  let deferredOutboxCount = 0
  const enqueueDeferred = (cluster: TelemetrySignalCluster, decision: TelemetryRouteDecision): void => {
    enqueueTelemetryOutbox(
      input.brokerRoot,
      {
        domain: decision.domain,
        targetBotId: decision.targetBotId,
        ...(decision.targetHostDeviceId !== undefined ? { targetHostDeviceId: decision.targetHostDeviceId } : {}),
        sourceDeviceId: cluster.deviceIds?.[0] ?? routing?.selfDeviceId ?? 'local',
        reason: decision.reason,
        cluster,
      },
      nowMs,
    )
    deferredOutboxCount += 1
  }

  const resolveMemoryScope =
    routing !== undefined
      ? (cluster: TelemetrySignalCluster): MemoryScopeRef | null => {
          if (cluster.convergedScope.kind === 'project') {
            return { kind: 'project', projectPath: cluster.convergedScope.projectPath }
          }
          const decision = resolveRoute(cluster)
          if (decision === null) return { kind: 'global' }
          if (decision.disposition === 'local_host' && routing.resolveLocalBotTarget(decision.targetBotId) !== null) {
            return { kind: 'bot', botId: decision.targetBotId }
          }
          enqueueDeferred(cluster, decision)
          return null
        }
      : undefined

  const wakeup = evaluateTelemetryClusteringWakeup({
    brokerRoot: input.brokerRoot,
    now,
    adoptedFindings,
    memoryStore: input.memoryStore,
    ...(resolveMemoryScope !== undefined ? { resolveMemoryScope } : {}),
  })

  const createdPlanTaskIds: string[] = []
  const reusedPlanTaskIds: string[] = []
  let skippedDismissedCount = 0
  let observedOnlyCount = 0

  if (wakeup.clusters.length === 0) {
    return {
      scannedCount: wakeup.scannedCount,
      routedMemoryCount: wakeup.routedMemoryCount,
      observedOnlyCount,
      deferredOutboxCount,
      createdPlanTaskIds,
      reusedPlanTaskIds,
      skippedDismissedCount,
      convergenceReports: wakeup.convergenceReports,
    }
  }

  const dedupeStore = new FindingDedupeStore(input.brokerRoot)
  const candidates: Array<{
    cluster: TelemetrySignalCluster
    finding: ParsedScoutFinding
    projectPath?: string
    createTask: (taskInput: HostCreateTaskInput) => Promise<{ chatId: string; branch?: string; projectPath: string }>
    confirmations?: TaskConfirmationStore
    onPlanTaskMutated?: () => void
  }> = []

  for (const cluster of wakeup.clusters) {
    const tier = classifyClusterDispatchTier(cluster)
    if (tier === 'tier3_memory') continue

    const projectPath =
      cluster.convergedScope.kind === 'project' ? cluster.convergedScope.projectPath : undefined
    const scopeKey = scopeKeyForProjectPath(projectPath)
    if (dedupeStore.isSuppressed(scopeKey, cluster.fingerprint, cluster.category, nowMs)) {
      skippedDismissedCount += 1
      continue
    }

    if (routing !== undefined) {
      const decision = resolveRoute(cluster)!
      if (decision.disposition !== 'local_host') {
        enqueueDeferred(cluster, decision)
        continue
      }
      const localTarget = routing.resolveLocalBotTarget(decision.targetBotId)
      if (localTarget === null) {
        enqueueDeferred(cluster, {
          ...decision,
          disposition: 'deferred_outbox',
          reason: `${decision.reason}:local_runtime_unavailable`,
        })
        continue
      }
      const isUntrustedSelf = routing.isSelfUntrusted === true
      const inboxStore = routing.inboxStore
      if (tier === 'tier1_observe' || isUntrustedSelf) {
        if (inboxStore !== undefined) {
          const item = inboxStore.upsert(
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
              sourceDevices: cluster.deviceIds ?? [routing.selfDeviceId],
              evidenceRefs: cluster.evidenceRefs,
              projectPaths: cluster.projectPaths,
              details: cluster.details,
              snippets: cluster.snippets,
              sourceTrust: isUntrustedSelf ? 'untrusted' : 'trusted',
              ...(isUntrustedSelf
                ? { taintSources: [untrustedPeerTaintSource(routing.selfDeviceId)] }
                : {}),
            },
            nowIso,
          )
          if (shouldPromoteInboxItemToTier2(item, nowMs)) {
            candidates.push({
              cluster,
              finding: inboxItemToFinding(item),
              ...(projectPath !== undefined ? { projectPath } : {}),
              createTask: localTarget.createTask,
              confirmations: localTarget.confirmations,
              ...(localTarget.onPlanTaskMutated !== undefined
                ? { onPlanTaskMutated: localTarget.onPlanTaskMutated }
                : {}),
            })
            continue
          }
        }
        observedOnlyCount += 1
        continue
      }
      candidates.push({
        cluster,
        finding: telemetryClusterToFinding(cluster, wakeup.convergenceReports),
        ...(projectPath !== undefined ? { projectPath } : {}),
        createTask: localTarget.createTask,
        confirmations: localTarget.confirmations,
        ...(localTarget.onPlanTaskMutated !== undefined ? { onPlanTaskMutated: localTarget.onPlanTaskMutated } : {}),
      })
      continue
    }

    if (tier === 'tier1_observe') {
      observedOnlyCount += 1
      continue
    }
    if (input.createTask === undefined) continue
    candidates.push({
      cluster,
      finding: telemetryClusterToFinding(cluster, wakeup.convergenceReports),
      ...(projectPath !== undefined ? { projectPath } : {}),
      createTask: input.createTask,
      ...(input.confirmations !== undefined ? { confirmations: input.confirmations } : {}),
    })
  }

  const topFindings = selectTopRoiFindings(
    candidates.map(c => c.finding),
    input.maxPlanTasksPerCycle ?? 3,
  )
  const byFp = new Map(candidates.map(c => [c.finding.fingerprint, c] as const))

  for (const finding of topFindings) {
    const entry = byFp.get(finding.fingerprint)
    if (entry === undefined) continue
    try {
      const targetProjectPath =
        entry.projectPath ??
        (input.resolveDeviceWorkspace !== undefined
          ? await input.resolveDeviceWorkspace()
          : await ensureDeviceWorkspace(input.brokerRoot).catch(() => deviceWorkspacePathFor(input.brokerRoot)))
      const res = await materializeFindingToPlanTask({
        brokerRoot: input.brokerRoot,
        projectPath: targetProjectPath,
        finding,
        dedupeStore,
        createTask: entry.createTask,
        ...(entry.confirmations !== undefined ? { confirmations: entry.confirmations } : {}),
        sourceLabel: '遥测 Phase 2 聚类',
        deferConfirmation: true,
        nowIso,
      })
      if (res.skipped === 'dismissed') {
        skippedDismissedCount += 1
      } else if (res.reused) {
        reusedPlanTaskIds.push(res.chatId)
        entry.onPlanTaskMutated?.()
      } else {
        createdPlanTaskIds.push(res.chatId)
        entry.onPlanTaskMutated?.()
      }
    } catch (err) {
      input.logger?.warn(`telemetry phase 2 plan task materialize failed (${finding.fingerprint}): ${String(err)}`)
    }
  }

  return {
    scannedCount: wakeup.scannedCount,
    routedMemoryCount: wakeup.routedMemoryCount,
    observedOnlyCount,
    deferredOutboxCount,
    createdPlanTaskIds,
    reusedPlanTaskIds,
    skippedDismissedCount,
    convergenceReports: wakeup.convergenceReports,
  }
}
