import { listChatMetas } from '../chat/log.js'
import { materializeFindingToPlanTask } from '../flow/findingDispatch.js'
import { selectTopRoiFindings, type ParsedScoutFinding } from '../flow/findingProtocol.js'
import type { TaskConfirmationStore } from '../hostAgent/confirmationStore.js'
import { deviceWorkspacePathFor, ensureDeviceWorkspace } from '../hostAgent/deviceWorkspace.js'
import type { HostCreateTaskInput } from '../hostAgent/taskBridgeHelpers.js'
import type { Logger } from '../log.js'
import type { HierarchicalMemoryStore } from '../memory/store.js'
import {
  evaluateTelemetryClusteringWakeup,
  type AdoptedFindingTarget,
  type FindingConvergenceReport,
  type TelemetrySignalCluster,
} from './clusterGate.js'
import { FindingDedupeStore, scopeKeyForProjectPath } from './findingDedupeStore.js'

export interface TelemetryPhase2RunInput {
  brokerRoot: string
  memoryStore: HierarchicalMemoryStore
  now?: Date
  createTask?: (input: HostCreateTaskInput) => Promise<{ chatId: string; branch?: string; projectPath: string }>
  confirmations?: TaskConfirmationStore
  resolveDeviceWorkspace?: () => Promise<string>
  maxPlanTasksPerCycle?: number
  logger?: Logger
}

export interface TelemetryPhase2RunResult {
  scannedCount: number
  routedMemoryCount: number
  createdPlanTaskIds: string[]
  reusedPlanTaskIds: string[]
  skippedDismissedCount: number
  convergenceReports: FindingConvergenceReport[]
}

function isMemoryPreferenceCluster(cluster: TelemetrySignalCluster): boolean {
  return cluster.category === 'prompt_skill' || cluster.signalKind === 'high_correction'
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
    .filter(r => r.category === cluster.category)
    .slice(0, 5)
    .map(r => `- ${r.taskChatId}「${r.title}」: ${r.beforeCount} -> ${r.afterCount} (${r.status})`)
  const contextLines = [
    `遥测聚类指纹：\`${cluster.fingerprint}\`（累计命中 ${cluster.occurrenceCount} 次，作用域：${scopeLabel}）`,
    cluster.category === 'engine_adapter'
      ? '归因说明：该信号属于 Starhive 平台级 engine_adapter 遥测（设备作用域），请勿归因或修改无关业务仓。'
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
 * 遥测 Phase 2 双出口闭环（接入 HostIdleDreamRunner 空闲周期）：
 * 1. 0-Token 扫描 `state/telemetry/digests.jsonl` 增量高信号；
 * 2. 出口 1（偏好/纠偏类：`prompt_skill` / `high_correction`）直写 Dreaming 分层记忆 Inbox，紧接着由同周期 DreamEngine 巩固；
 * 3. 出口 2（工程缺陷类：`engine_adapter` / `dcp_memory` / `ux_attention`）经 `FindingDedupeStore` 过滤永久忽略 + Top-3 ROI 限流，
 *    创建或原地复用只读 `Plan Task`（挂 `plan_approval` 待审），并基于 `findingMeta.adoptedAt` 执行采纳后频次收敛复验。
 */
export async function runTelemetryPhase2Cycle(
  input: TelemetryPhase2RunInput,
): Promise<TelemetryPhase2RunResult> {
  const now = input.now ?? new Date()
  const nowIso = now.toISOString()
  const allMetas = await listChatMetas(input.brokerRoot).catch(() => [])
  const adoptedFindings: AdoptedFindingTarget[] = allMetas
    .filter(m => m.findingMeta?.adoptedAt !== undefined)
    .map(m => ({
      chatId: m.chatId,
      ...(m.title !== undefined ? { title: m.title } : {}),
      findingMeta: m.findingMeta!,
    }))

  const wakeup = evaluateTelemetryClusteringWakeup({
    brokerRoot: input.brokerRoot,
    now,
    adoptedFindings,
    memoryStore: input.memoryStore,
  })

  const createdPlanTaskIds: string[] = []
  const reusedPlanTaskIds: string[] = []
  let skippedDismissedCount = 0

  if (wakeup.clusters.length === 0 || input.createTask === undefined) {
    return {
      scannedCount: wakeup.scannedCount,
      routedMemoryCount: wakeup.routedMemoryCount,
      createdPlanTaskIds,
      reusedPlanTaskIds,
      skippedDismissedCount,
      convergenceReports: wakeup.convergenceReports,
    }
  }

  const dedupeStore = new FindingDedupeStore(input.brokerRoot)
  const engineeringClusters = wakeup.clusters.filter(c => !isMemoryPreferenceCluster(c))
  const candidates: Array<{ cluster: TelemetrySignalCluster; finding: ParsedScoutFinding; projectPath?: string }> = []

  for (const cluster of engineeringClusters) {
    const projectPath =
      cluster.convergedScope.kind === 'project' ? cluster.convergedScope.projectPath : undefined
    const scopeKey = scopeKeyForProjectPath(projectPath)
    if (dedupeStore.isDismissed(scopeKey, cluster.fingerprint, cluster.category)) {
      skippedDismissedCount += 1
      continue
    }
    candidates.push({
      cluster,
      finding: telemetryClusterToFinding(cluster, wakeup.convergenceReports),
      ...(projectPath !== undefined ? { projectPath } : {}),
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
        createTask: input.createTask,
        ...(input.confirmations !== undefined ? { confirmations: input.confirmations } : {}),
        sourceLabel: '遥测 Phase 2 聚类',
        nowIso,
      })
      if (res.skipped === 'dismissed') {
        skippedDismissedCount += 1
      } else if (res.reused) {
        reusedPlanTaskIds.push(res.chatId)
      } else {
        createdPlanTaskIds.push(res.chatId)
      }
    } catch (err) {
      input.logger?.warn(`telemetry phase 2 plan task materialize failed (${finding.fingerprint}): ${String(err)}`)
    }
  }

  return {
    scannedCount: wakeup.scannedCount,
    routedMemoryCount: wakeup.routedMemoryCount,
    createdPlanTaskIds,
    reusedPlanTaskIds,
    skippedDismissedCount,
    convergenceReports: wakeup.convergenceReports,
  }
}
