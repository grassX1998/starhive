import {
  DEFAULT_ENGINE,
  type BotDefinition,
  type EngineName,
  type FlowApprovalPolicy,
  type FlowRemoteCheckResponse,
  type FlowStepResult,
  type HostAgentScope,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type SourceTrust,
  type TaskDeliveryOverride,
  type TaskFindingMeta,
  type TaskTriggerOrigin,
} from '@starhive/protocol'

import { appendChatEvent, listChatMetas, readChatLog, readChatMeta } from '../chat/log.js'
import type { TaskConfirmationStore } from '../hostAgent/confirmationStore.js'
import { deviceWorkspacePathFor } from '../hostAgent/deviceWorkspace.js'
import { normalizeProjectPath } from '../hostAgent/storeHelpers.js'
import { taskProjectOf, type HostCreateTaskInput } from '../hostAgent/taskBridgeHelpers.js'
import type { Logger } from '../log.js'
import {
  FindingDedupeStore,
  canonicalizeFindingFingerprint,
  scopeKeyForProjectPath,
} from '../telemetry/findingDedupeStore.js'
import { guardFindingsForTrust } from './actionGuard.js'
import type { AttentionGateDecision, AttentionGateEvaluator } from './attentionGate.js'
import { evaluateAutoRepairDispatchGuardrails, recordFlowRepairedSignature } from './autoRepairGuard.js'
import {
  buildAutoDispatchFindingMeta,
  buildFindingTaskPrompt,
  selectTopRoiFindings,
  type BuildFindingTaskPromptOptions,
  type ParsedScoutFinding,
} from './findingProtocol.js'
import type {
  FlowDispatchTaskInput,
  FlowStepFinding,
  FlowStepRunnerDeps,
  FlowSynthesizeResult,
} from './stepRunner.js'
import type { ScenarioFlowStore } from './store.js'
import {
  evaluateAutoApproveGate,
  isExternalTriggerSource,
  isUntrustedFlowContext,
  type FlowTrustContext,
} from './trustGuard.js'

export type FlowEngineStopReason = 'broker_updating' | 'broker_restarting' | 'manual'

export class FlowEngineStoppedError extends Error {
  readonly stopReason: FlowEngineStopReason

  constructor(stopReason: FlowEngineStopReason) {
    super(`ScenarioFlowEngine stopped (${stopReason})`)
    this.name = 'FlowEngineStoppedError'
    this.stopReason = stopReason
  }
}

export function isGracefulDrainAbort(signal: AbortSignal, timedOut: boolean): boolean {
  if (timedOut || !signal.aborted) return false
  const reason: unknown = signal.reason
  return (
    reason instanceof FlowEngineStoppedError &&
    (reason.stopReason === 'broker_updating' || reason.stopReason === 'broker_restarting')
  )
}

export function buildSkippedFlowRunRecord(input: {
  runId: string
  flowId: string
  botId: string
  triggerSource: ScenarioFlowRunRecord['triggerSource']
  startedMs: number
  finishedMs: number
  reason: string
  stepResults: FlowStepResult[]
  triggerContext?: FlowRunTriggerContext
  guardBlocks?: readonly string[]
}): ScenarioFlowRunRecord {
  const { runId, flowId, botId, triggerSource, startedMs, finishedMs, reason, stepResults, triggerContext, guardBlocks } = input
  const mergedGuardBlocks = [...new Set([...(triggerContext?.guardBlocks ?? []), ...(guardBlocks ?? [])])].slice(0, 50)
  return {
    runId, flowId, botId, triggerSource, status: 'skipped',
    startedAt: new Date(startedMs).toISOString(), finishedAt: new Date(finishedMs).toISOString(),
    durationMs: Math.max(0, finishedMs - startedMs), preflightReason: reason, stepResults,
    anomalyDetected: false, attentionOutcome: 'silent', summary: reason,
    ...(triggerContext?.sourceTrust !== undefined ? { sourceTrust: triggerContext.sourceTrust } : {}),
    ...(triggerContext?.taintSources !== undefined && triggerContext.taintSources.length > 0 ? { taintSources: triggerContext.taintSources } : {}),
    ...(mergedGuardBlocks.length > 0 ? { guardBlocks: mergedGuardBlocks } : {}),
  }
}

export interface FlowExecutionOptions {
  /** 强制穿透 AttentionGate 静默/冷却/静默期抑制（用于手动异步触发，确保完成后必唤醒 Bot 汇报）。 */
  forceNotify?: boolean
}

export interface StartFlowRunResult {
  accepted: boolean
  run: ScenarioFlowRunRecord
  flowName: string
  willNotifyOnComplete: boolean
  /** 内部/单测可选等待句柄（不序列化到 JSON/MCP）。 */
  completion?: Promise<ScenarioFlowRunRecord>
}

export type FlowRunTriggerContext = FlowTrustContext

export interface FlowPlanTaskMaterializeResult {
  chatId: string
  reused: boolean
  projectPath?: string
}

export interface ScenarioFlowEngineDeps {
  selfDeviceId: string
  store: ScenarioFlowStore
  listHostedBots: () => BotDefinition[]
  /** 列出集群内活跃（未归档）非 Host Bot，用于运行时跳过已被 Scenario Bot 接管的旧 Host Flow。 */
  listActiveNonHostBots?: () => BotDefinition[]
  getBot: (botId: string) => BotDefinition | undefined
  listKnownDeviceIds: () => string[]
  listDeviceProjects?: (deviceId: string) => string[]
  dispatchTask: (input: FlowDispatchTaskInput) => Promise<{ chatId: string; branch?: string }>
  waitForTaskCompletion?: FlowStepRunnerDeps['waitForTaskCompletion']
  resolveGitBaseline?: FlowStepRunnerDeps['resolveGitBaseline']
  computeDirFingerprint?: FlowStepRunnerDeps['computeDirFingerprint']
  inspectProjectVcsKind?: FlowStepRunnerDeps['inspectProjectVcsKind']
  runRemoteCheck?: (
    deviceId: string,
    payload: { command: string; cwd?: string; timeoutMs?: number; callerBotId: string },
  ) => Promise<FlowRemoteCheckResponse>
  synthesize?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    prompt: string
    outputSchema: 'report' | 'findings' | 'decision_request'
    stepResults: readonly FlowStepResult[]
  }) => Promise<FlowSynthesizeResult>
  /** 可选：永久忽略存储，用于在阶段 2 前过滤已忽略指纹（命中全部忽略时 0-Token 静默）。 */
  findingDedupeStore?: FindingDedupeStore
  /** 阶段 2：将通过门禁的 Finding 落盘或原地复用为只读 Plan Task（并登记 `plan_approval`）。 */
  onFindingToPlanTask?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    run: ScenarioFlowRunRecord
    finding: FlowStepFinding
    triggerContext?: FlowTrustContext
  }) => Promise<FlowPlanTaskMaterializeResult | null>
  /** 仅 `auto_if_trusted` 且无 Taint、未超日配额时，直接派发 `execute` Worktree Task。 */
  onAutoDispatchFinding?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    run: ScenarioFlowRunRecord
    finding: FlowStepFinding
    deliveryOverride?: TaskDeliveryOverride
  }) => Promise<{ taskChatId?: string } | null>
  /** 可选覆盖：查询同仓/分支活跃自动修复 Task（默认扫描 brokerRoot 下未归档未合并的 execute Task）。 */
  findActiveAutoRepairTasks?: (query: { flowId: string; projectPath?: string; ownerRepo?: string; branch?: string }) => Promise<Array<{ chatId: string; title?: string }>>
  onNotify?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    run: ScenarioFlowRunRecord
    findings?: FlowSynthesizeResult['findings']
  }) => Promise<string[] | void> | string[] | void
  onSilentDigest?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    run: ScenarioFlowRunRecord
  }) => void
  onRunCompleted?: (input: {
    botId: string
    flow: ScenarioFlow
    run: ScenarioFlowRunRecord
  }) => void
  attentionGate?: AttentionGateEvaluator
  now?: () => number
  logger?: Logger
}

export {
  buildAutoDispatchFindingMeta,
  buildFindingTaskPrompt,
  type BuildFindingTaskPromptOptions,
}

export interface MaterializeFindingToPlanTaskInput {
  brokerRoot: string
  projectPath: string
  finding: ParsedScoutFinding
  defaultEngine?: EngineName
  dedupeStore: FindingDedupeStore
  createTask: (input: HostCreateTaskInput) => Promise<{ chatId: string; branch?: string; projectPath: string }>
  confirmations?: TaskConfirmationStore
  sourceFlowId?: string
  sourceScoutChatId?: string
  sourceLabel?: string
  sourceTrust?: SourceTrust
  taintSources?: readonly string[]
  triggerOrigin?: TaskTriggerOrigin
  deferConfirmation?: boolean
  nowIso?: string
}

/**
 * 统一的 Finding → Plan Task 落盘与原地复用原语（供 Flow / Cron / 遥测 Phase 2 共享）：
 * 1. 查 `dismissed-findings.json`：命中永久忽略直接返回 `{ skipped: 'dismissed' }`；
 * 2. 查未归档活跃同指纹 Plan Task：命中则原地累加 `occurrenceCount`、合并 `evidenceRefs`/`affectedFiles`，
 *    写入轻量 `system_note` 并刷新 `plan_approval` 待确认摘要；
 * 3. 否则创建新的只读 `Plan Task`（`taskIntent: 'plan'`, `workspaceMode: 'auto'`, `readonly: true`, `recyclePolicy: 'manual'`），
 *    在主目录分支漂移时自动挂载基于 `origin/<defaultBranch>` 的只读 detached worktree，
 *    持久化 `findingMeta` / `trustTier` / `taintSources` / `stagingDrafts`，并登记 `plan_approval` 待确认。
 */
export async function materializeFindingToPlanTask(
  input: MaterializeFindingToPlanTaskInput,
): Promise<
  | { skipped: 'dismissed'; fingerprint: string }
  | { skipped: false; chatId: string; reused: boolean; fingerprint: string; projectPath: string }
> {
  const nowIso = input.nowIso ?? new Date().toISOString()
  const parsedNow = Date.parse(nowIso)
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now()
  const scopeKey = scopeKeyForProjectPath(input.projectPath)
  const canonicalFp = canonicalizeFindingFingerprint(
    input.finding.fingerprint,
    input.finding.category,
    input.finding.affectedFiles[0] ?? 'general',
  )

  if (input.dedupeStore.isSuppressed(scopeKey, canonicalFp, input.finding.category, nowMs)) {
    return { skipped: 'dismissed', fingerprint: canonicalFp }
  }

  const allMetas = await listChatMetas(input.brokerRoot).catch(() => [])
  const existing = input.dedupeStore.findActivePlanTaskByFingerprint(
    allMetas,
    scopeKey,
    canonicalFp,
    input.finding.category,
  )

  if (existing !== null) {
    const merged = await input.dedupeStore.mergeFindingIntoActivePlanTask(
      existing.chatId,
      {
        occurrenceInc: input.finding.occurrenceCount ?? 1,
        severity: input.finding.severity,
        ...(input.finding.evidenceRefs !== undefined ? { evidenceRefs: input.finding.evidenceRefs } : {}),
        affectedFiles: input.finding.affectedFiles,
        ...(input.sourceFlowId !== undefined ? { sourceFlowId: input.sourceFlowId } : {}),
        ...(input.sourceScoutChatId !== undefined ? { sourceScoutChatId: input.sourceScoutChatId } : {}),
      },
      nowIso,
    )
    const occ = merged?.findingMeta?.occurrenceCount ?? (existing.findingMeta?.occurrenceCount ?? 1) + 1
    const sev = merged?.findingMeta?.severity ?? input.finding.severity
    const refHint =
      input.finding.evidenceRefs !== undefined && input.finding.evidenceRefs.length > 0
        ? `；新增证据：${input.finding.evidenceRefs.slice(0, 5).join(', ')}`
        : ''
    const currentLog = await readChatLog(input.brokerRoot, existing.chatId).catch(() => null)
    const nextSeq = (currentLog?.lastSeq ?? existing.baseSeq ?? 0) + 1
    await appendChatEvent(input.brokerRoot, existing.chatId, nextSeq, {
      type: 'notice',
      level: 'info',
      code: 'finding_reoccurred',
      message: `[巡检/遥测再次命中 · 累计 x${occ}] ${input.finding.summary}${refHint}`,
    }).catch(() => undefined)
    if (existing.findingMeta?.triageStage !== 'triaging') {
      input.confirmations?.upsertPending(
        {
          taskRef: {
            chatId: existing.chatId,
            title: existing.title ?? input.finding.title,
            projectPath: input.projectPath,
            ...(existing.worktree?.branch !== undefined ? { branch: existing.worktree.branch } : {}),
          },
          category: 'plan_approval',
          severity: sev,
          summary: `[${sev}/${input.finding.category} x${occ}] ${input.finding.summary}`,
        },
        nowIso,
      )
    }
    return {
      skipped: false,
      chatId: existing.chatId,
      reused: true,
      fingerprint: canonicalFp,
      projectPath: input.projectPath,
    }
  }

  const findingMeta: TaskFindingMeta = {
    fingerprint: canonicalFp,
    category: input.finding.category,
    severity: input.finding.severity,
    occurrenceCount: input.finding.occurrenceCount ?? 1,
    ...(input.finding.evidenceRefs !== undefined && input.finding.evidenceRefs.length > 0
      ? { evidenceRefs: input.finding.evidenceRefs.slice(0, 50) }
      : {}),
    ...(input.finding.affectedFiles.length > 0
      ? { affectedFiles: input.finding.affectedFiles.slice(0, 100) }
      : {}),
    ...(input.sourceFlowId !== undefined ? { sourceFlowId: input.sourceFlowId } : {}),
    ...(input.sourceScoutChatId !== undefined ? { sourceScoutChatId: input.sourceScoutChatId } : {}),
    ...(input.deferConfirmation === true ? { triageStage: 'triaging' as const } : {}),
  }

  const created = await input.createTask({
    projectPath: input.projectPath,
    title: input.finding.title,
    prompt: buildFindingTaskPrompt(input.finding, {
      mode: 'plan',
      ...(input.sourceLabel !== undefined ? { sourceLabel: input.sourceLabel } : {}),
      ...(input.deferConfirmation === true ? { deferTriage: true } : {}),
    }),
    engine: input.finding.suggestedEngine ?? input.defaultEngine ?? DEFAULT_ENGINE,
    workspaceMode: 'auto',
    readonly: true,
    taskIntent: 'plan',
    recyclePolicy: 'manual',
    findingMeta,
    ...(input.sourceTrust !== undefined ? { sourceTrust: input.sourceTrust } : {}),
    ...(input.taintSources !== undefined && input.taintSources.length > 0
      ? { taintSources: [...input.taintSources].slice(0, 50) }
      : {}),
    ...(input.finding.stagingDrafts !== undefined && input.finding.stagingDrafts.length > 0
      ? { stagingDrafts: input.finding.stagingDrafts.slice(0, 20) }
      : {}),
    ...(input.triggerOrigin !== undefined ? { triggerOrigin: input.triggerOrigin } : {}),
  })

  if (input.deferConfirmation !== true) {
    input.confirmations?.upsertPending(
      {
        taskRef: {
          chatId: created.chatId,
          title: input.finding.title,
          projectPath: created.projectPath,
          ...(created.branch !== undefined ? { branch: created.branch } : {}),
        },
        category: 'plan_approval',
        severity: input.finding.severity,
        summary: `[${input.finding.severity}/${input.finding.category}] ${input.finding.summary}`,
      },
      nowIso,
    )
  }

  return {
    skipped: false,
    chatId: created.chatId,
    reused: false,
    fingerprint: canonicalFp,
    projectPath: created.projectPath,
  }
}

export function collectGuardedFlowFindings(input: {
  flow: ScenarioFlow
  stepFindings: FlowStepFinding[]
  finalSynth: FlowSynthesizeResult
  policy: FlowApprovalPolicy
  triggerContext?: FlowTrustContext
  nowIso: string
}): { findings: FlowStepFinding[]; guardBlocks: string[] } {
  const { flow, stepFindings, finalSynth, policy, triggerContext, nowIso } = input
  const rawFindings: FlowStepFinding[] = [
    ...stepFindings,
    ...(finalSynth.findings ?? []).map((f, idx): FlowStepFinding => ({
      title: f.title,
      category: 'general',
      severity: finalSynth.severity,
      fingerprint: canonicalizeFindingFingerprint(
        `general:${flow.id}-synth-${idx}:${f.projectPath ?? 'repo'}`,
        'general',
        f.projectPath ?? 'repo',
      ),
      summary: f.summary,
      context: f.rationale ?? f.summary,
      proposedPlan: f.prompt ?? f.summary,
      affectedFiles: [],
      ...(f.projectPath !== undefined ? { projectPath: f.projectPath } : {}),
    })),
  ]
  return guardFindingsForTrust(rawFindings, {
    ...(triggerContext !== undefined ? { trustContext: triggerContext } : {}),
    policy,
    nowIso,
  })
}

export function filterEffectiveFlowFindings(
  allFindings: readonly FlowStepFinding[],
  policy: FlowApprovalPolicy,
  findingDedupeStore?: FindingDedupeStore,
  maxCount = 3,
  nowMs?: number,
): FlowStepFinding[] {
  if (policy.mode === 'report_only' || allFindings.length === 0) return []
  const nonDismissed = allFindings.filter(f => {
    if (findingDedupeStore === undefined) return true
    return !findingDedupeStore.isSuppressed(scopeKeyForProjectPath(f.projectPath), f.fingerprint, f.category, nowMs)
  })
  return selectTopRoiFindings(nonDismissed, maxCount)
}

export interface FlowFindingDispatchDeps {
  store: ScenarioFlowStore
  findingDedupeStore?: FindingDedupeStore
  onFindingToPlanTask?: ScenarioFlowEngineDeps['onFindingToPlanTask']
  onAutoDispatchFinding?: ScenarioFlowEngineDeps['onAutoDispatchFinding']
  findActiveAutoRepairTasks?: ScenarioFlowEngineDeps['findActiveAutoRepairTasks']
  logger: Logger
}

export interface FlowFindingDispatchOutcome {
  effectiveFindings: FlowStepFinding[]
  dismissedCount: number
  createdPlanTaskIds: string[]
  autoDispatchedTaskIds: string[]
}

/**
 * 阶段 2 Finding 分发器：
 * - 先经 `FindingDedupeStore` 过滤永久忽略指纹 + `selectTopRoiFindings(..., 3)` 限流；
 * - 若全部命中已忽略指纹或无发现，0-Token 静默返回；
 * - 仅 `auto_if_trusted` 且无 Taint、未超日配额且不含待人工外发 `stagingDrafts` 时，直派 `execute` Worktree Task；
 * - 其余（含 `manual`、T2/Taint 降级、配额耗尽或携带 `stagingDrafts`）一律落盘或原地复用只读 `Plan Task`。
 */
export async function dispatchFlowFindings(
  deps: FlowFindingDispatchDeps,
  input: {
    bot: BotDefinition
    flow: ScenarioFlow
    record: ScenarioFlowRunRecord
    allFindings: FlowStepFinding[]
    policy: FlowApprovalPolicy
    triggerSource: ScenarioFlowRunRecord['triggerSource']
    triggerContext?: FlowTrustContext
    collectedGuardBlocks: Set<string>
    finishedMs: number
  },
): Promise<FlowFindingDispatchOutcome> {
  const { bot, flow, record, allFindings, policy, triggerSource, triggerContext, collectedGuardBlocks, finishedMs } = input
  if (allFindings.length === 0 || policy.mode === 'report_only') {
    return { effectiveFindings: [], dismissedCount: 0, createdPlanTaskIds: [], autoDispatchedTaskIds: [] }
  }

  let dismissedCount = 0
  const nonDismissed = allFindings.filter(f => {
    if (deps.findingDedupeStore === undefined) return true
    const scopeKey = scopeKeyForProjectPath(f.projectPath)
    if (deps.findingDedupeStore.isSuppressed(scopeKey, f.fingerprint, f.category, finishedMs)) {
      dismissedCount += 1
      return false
    }
    return true
  })

  const effectiveFindings = selectTopRoiFindings(nonDismissed, 3)
  if (effectiveFindings.length === 0) {
    return { effectiveFindings: [], dismissedCount, createdPlanTaskIds: [], autoDispatchedTaskIds: [] }
  }

  const baseGate =
    policy.mode === 'auto_if_trusted'
      ? evaluateAutoApproveGate({
          policy,
          triggerSource,
          ...(triggerContext !== undefined ? { triggerContext } : {}),
        })
      : { allowed: false, highRiskDowngraded: false }

  if (policy.mode === 'auto_if_trusted' && !baseGate.allowed) {
    record.downgradedReason =
      record.downgradedReason ??
      baseGate.reason ??
      '触发上下文包含外部不可信来源（Taint），已确定性降级为只读 Plan Task 等待人工审批'
  }

  const maxPerDay = policy.maxAutoDispatchesPerDay ?? (triggerSource === 'github_workflow_run' ? 3 : 5)
  const dayKey = new Date(finishedMs).toISOString().slice(0, 10)
  let usedToday =
    policy.mode === 'auto_if_trusted'
      ? deps.store.getAutoDispatchCountToday(bot.id, flow.id, dayKey)
      : 0

  const createdPlanTaskIds: string[] = []
  const autoDispatchedTaskIds: string[] = []

  for (const finding of effectiveFindings) {
    const hasStagingDrafts = (finding.stagingDrafts?.length ?? 0) > 0
    const canTryAutoDispatch =
      policy.mode === 'auto_if_trusted' &&
      baseGate.allowed &&
      !isUntrustedFlowContext(triggerContext) &&
      !hasStagingDrafts &&
      deps.onAutoDispatchFinding !== undefined

    if (canTryAutoDispatch) {
      const repairGuard = await evaluateAutoRepairDispatchGuardrails({
        brokerRoot: deps.store.getBrokerRoot(), botStateDir: deps.store.getBotStateDir(bot.id), flowId: flow.id,
        policy, triggerSource, finding, alreadyDispatchedInRun: autoDispatchedTaskIds.length, nowMs: finishedMs,
        ...(triggerContext !== undefined ? { triggerContext } : {}),
        ...(deps.findActiveAutoRepairTasks !== undefined ? { findActiveTasks: deps.findActiveAutoRepairTasks } : {}),
      })
      if (repairGuard.blocked) {
        if (repairGuard.guardBlock !== undefined) {
          collectedGuardBlocks.add(repairGuard.guardBlock)
          record.guardBlocks = [...collectedGuardBlocks].slice(0, 50)
        }
        if (repairGuard.reason !== undefined) record.downgradedReason = record.downgradedReason ?? repairGuard.reason
      } else if (usedToday >= maxPerDay) {
        record.downgradedReason = `已达到每日自动派发上限（${maxPerDay}），剩余发现已降级为只读 Plan Task`
      } else {
        const findingGate = evaluateAutoApproveGate({
          policy, triggerSource, affectedFiles: finding.affectedFiles,
          ...(triggerContext !== undefined ? { triggerContext } : {}),
        })
        if (findingGate.allowed) {
          if (findingGate.highRiskDowngraded && findingGate.reason !== undefined) {
            record.downgradedReason = record.downgradedReason ?? findingGate.reason
            collectedGuardBlocks.add('downgraded:high_risk_path_draft_pr')
            record.guardBlocks = [...collectedGuardBlocks].slice(0, 50)
          }
          try {
            const dispatched = await deps.onAutoDispatchFinding!({
              bot,
              flow,
              run: record,
              finding,
              ...(findingGate.effectiveDeliveryOverride !== undefined
                ? { deliveryOverride: findingGate.effectiveDeliveryOverride }
                : {}),
            })
            if (dispatched?.taskChatId !== undefined) {
              usedToday = deps.store.incrementAutoDispatchCount(bot.id, flow.id, dayKey, 1)
              if (repairGuard.activeGuard && repairGuard.signatureCooldownHours > 0) {
                recordFlowRepairedSignature(deps.store.getBotStateDir(bot.id), flow.id, repairGuard.signatureKey, finishedMs)
              }
              autoDispatchedTaskIds.push(dispatched.taskChatId)
              continue
            }
          } catch (err) {
            deps.logger.warn(`auto dispatch finding failed (${finding.fingerprint}): ${String(err)}`)
          }
        } else if (findingGate.reason !== undefined) {
          record.downgradedReason = record.downgradedReason ?? findingGate.reason
        }
      }
    }

    if (deps.onFindingToPlanTask !== undefined) {
      try {
        const res = await deps.onFindingToPlanTask({
          bot,
          flow,
          run: record,
          finding,
          ...(triggerContext !== undefined ? { triggerContext } : {}),
        })
        if (res !== null) {
          createdPlanTaskIds.push(res.chatId)
        }
      } catch (err) {
        deps.logger.warn(`materialize finding to plan task failed (${finding.fingerprint}): ${String(err)}`)
      }
    }
  }

  if (createdPlanTaskIds.length > 0) record.createdPlanTaskIds = createdPlanTaskIds
  if (autoDispatchedTaskIds.length > 0) record.autoDispatchedTaskIds = autoDispatchedTaskIds
  return { effectiveFindings, dismissedCount, createdPlanTaskIds, autoDispatchedTaskIds }
}

export function evaluateFlowAttentionGate(
  evaluator: AttentionGateEvaluator,
  input: {
    bot: BotDefinition
    flow: ScenarioFlow
    failed: boolean
    anomalyDetected: boolean
    hasFindings: boolean
    severity: 'low' | 'medium' | 'high' | 'critical'
    fingerprint?: string
    nowMs: number
    forceNotify: boolean
  },
): AttentionGateDecision {
  const raw = evaluator.evaluate({
    flowId: input.flow.id,
    botId: input.bot.id,
    gate: input.flow.attentionGate,
    botPolicy: input.bot.attentionPolicy,
    failed: input.failed,
    anomalyDetected: input.anomalyDetected,
    hasFindings: input.hasFindings,
    severity: input.severity,
    ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
    nowMs: input.nowMs,
  })
  return input.forceNotify && !raw.shouldNotify
    ? { ...raw, outcome: 'notify', shouldNotify: true, reason: '手动触发强制汇报结果' }
    : raw
}

const CHAT_EVIDENCE_REF_RE = /^chat:([^:\s]+)/

/** 从 `evidenceRefs`（如 `chat:<chatId>`）推导唯一关联的已托管项目路径，将设备级单项目证据收敛为项目级 scope。 */
export async function resolveFindingScopeForCreation(
  brokerRoot: string,
  baseScope: HostAgentScope,
  evidenceRefs: readonly string[] | undefined,
  isManagedProject?: (projectPath: string) => boolean,
): Promise<HostAgentScope> {
  if (baseScope.kind !== 'device' || isManagedProject === undefined) return baseScope
  if (evidenceRefs === undefined || evidenceRefs.length === 0) return baseScope
  const seenChatIds = new Set<string>()
  const matchedProjects = new Set<string>()
  const normalizedDeviceWs = normalizeProjectPath(deviceWorkspacePathFor(brokerRoot))
  for (const ref of evidenceRefs) {
    const chatId = CHAT_EVIDENCE_REF_RE.exec(ref.trim())?.[1]
    if (!chatId || seenChatIds.has(chatId)) continue
    seenChatIds.add(chatId)
    const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
    if (meta === null) continue
    const projectPath = normalizeProjectPath(taskProjectOf(meta))
    if (projectPath.length === 0 || projectPath === normalizedDeviceWs || !isManagedProject(projectPath)) {
      return baseScope
    }
    matchedProjects.add(projectPath)
    if (matchedProjects.size > 1) return baseScope
  }
  const inferred = matchedProjects.size === 1 ? [...matchedProjects][0] : undefined
  return inferred !== undefined ? { kind: 'project', projectPath: inferred } : baseScope
}

export { isExternalTriggerSource }
