import type {
  BotDefinition,
  BotTagsRecord,
  FlowApprovalPolicy,
  FlowRemoteCheckResponse,
  FlowStepResult,
  FlowTrustTier,
  ScenarioFlow,
  ScenarioFlowRunRecord,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import { guardProposalsForTrust } from './actionGuard.js'
import type { AttentionGateDecision, AttentionGateEvaluator } from './attentionGate.js'
import type {
  FlowDispatchTaskInput,
  FlowStepProposal,
  FlowStepRunnerDeps,
  FlowSynthesizeResult,
} from './stepRunner.js'
import type { ScenarioFlowStore } from './store.js'
import { evaluateAutoApproveGate, type FlowTrustContext } from './trustGuard.js'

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

export interface FlowRunTriggerContext extends FlowTrustContext {
  trustTier?: FlowTrustTier
  taintSources?: string[]
  guardBlocks?: string[]
  downgradedReason?: string
}

export interface ScenarioFlowEngineDeps {
  selfDeviceId: string
  store: ScenarioFlowStore
  listHostedBots: () => BotDefinition[]
  /** 列出集群内活跃（未归档）非 Host Bot，用于运行时跳过已被 Scenario Bot 接管的旧 Host Flow。 */
  listActiveNonHostBots?: () => BotDefinition[]
  getBot: (botId: string) => BotDefinition | undefined
  getTags: () => BotTagsRecord
  listKnownDeviceIds: () => string[]
  listDeviceProjects?: (deviceId: string) => string[]
  dispatchTask: (input: FlowDispatchTaskInput) => Promise<{ chatId: string; branch?: string }>
  waitForTaskCompletion?: FlowStepRunnerDeps['waitForTaskCompletion']
  resolveGitBaseline?: FlowStepRunnerDeps['resolveGitBaseline']
  computeDirFingerprint?: FlowStepRunnerDeps['computeDirFingerprint']
  runRemoteCheck?: (
    deviceId: string,
    payload: { command: string; cwd?: string; timeoutMs?: number; callerBotId: string },
  ) => Promise<FlowRemoteCheckResponse>
  synthesize?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    prompt: string
    outputSchema: 'report' | 'proposals' | 'decision_request'
    stepResults: readonly FlowStepResult[]
  }) => Promise<FlowSynthesizeResult>
  onProposals?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    run: ScenarioFlowRunRecord
    proposals: FlowStepProposal[]
  }) => Promise<Array<{ proposalId: string; projectPath?: string }>>
  autoApproveProposal?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    proposalId: string
    deliveryOverride?: FlowApprovalPolicy['deliveryOverride']
  }) => Promise<{ taskChatId?: string }>
  onNotify?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    run: ScenarioFlowRunRecord
    proposals?: FlowSynthesizeResult['proposals']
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

export function collectGuardedFlowProposals(input: {
  flow: ScenarioFlow
  stepProposals: FlowStepProposal[]
  finalSynth: FlowSynthesizeResult
  policy: FlowApprovalPolicy
  triggerContext?: FlowTrustContext
  nowIso: string
}): { proposals: FlowStepProposal[]; guardBlocks: string[] } {
  const { flow, stepProposals, finalSynth, policy, triggerContext, nowIso } = input
  const rawProposals: FlowStepProposal[] = [
    ...stepProposals,
    ...(finalSynth.proposals ?? []).map((p, idx): FlowStepProposal => ({
      title: p.title,
      category: 'general',
      severity: finalSynth.severity,
      fingerprint: `${flow.id}:synth:${idx}:${p.title.slice(0, 48)}`,
      summary: p.summary,
      context: p.rationale ?? p.summary,
      proposedPlan: p.prompt ?? p.summary,
      affectedFiles: [],
      ...(p.projectPath !== undefined ? { projectPath: p.projectPath } : {}),
    })),
  ]
  return guardProposalsForTrust(rawProposals, {
    ...(triggerContext !== undefined ? { trustContext: triggerContext } : {}),
    policy,
    nowIso,
  })
}

export interface FlowProposalDispatchDeps {
  store: ScenarioFlowStore
  onProposals?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    run: ScenarioFlowRunRecord
    proposals: FlowStepProposal[]
  }) => Promise<Array<{ proposalId: string; projectPath?: string }>>
  autoApproveProposal?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    proposalId: string
    deliveryOverride?: FlowApprovalPolicy['deliveryOverride']
  }) => Promise<{ taskChatId?: string }>
  logger: Logger
}

/**
 * 将 Flow 执行产出的提案写入 ProposalStore，并在 `auto_if_trusted` 策略下执行受控自动审批派发。
 */
export async function dispatchFlowProposals(
  deps: FlowProposalDispatchDeps,
  input: {
    bot: BotDefinition
    flow: ScenarioFlow
    record: ScenarioFlowRunRecord
    allProposals: FlowStepProposal[]
    policy: FlowApprovalPolicy
    triggerSource: ScenarioFlowRunRecord['triggerSource']
    triggerContext?: FlowTrustContext
    collectedGuardBlocks: Set<string>
    finishedMs: number
  },
): Promise<void> {
  const { bot, flow, record, allProposals, policy, triggerSource, triggerContext, collectedGuardBlocks, finishedMs } = input
  if (allProposals.length === 0 || policy.mode === 'report_only' || deps.onProposals === undefined) return

  const created = await deps.onProposals({ bot, flow, run: record, proposals: allProposals })
  const createdIds = created.map(c => c.proposalId)
  if (createdIds.length > 0) record.proposalIds = createdIds

  if (policy.mode !== 'auto_if_trusted' || createdIds.length === 0) return

  const baseGate = evaluateAutoApproveGate({
    policy,
    triggerSource,
    ...(triggerContext !== undefined ? { triggerContext } : {}),
  })
  if (!baseGate.allowed) {
    record.downgradedReason =
      record.downgradedReason ??
      baseGate.reason ??
      '触发上下文包含外部不可信来源（Taint），已确定性降级为人工审批'
    return
  }
  if (deps.autoApproveProposal === undefined) return

  const maxPerDay = policy.maxAutoDispatchesPerDay ?? 5
  const dayKey = new Date(finishedMs).toISOString().slice(0, 10)
  let usedToday = deps.store.getAutoDispatchCountToday(bot.id, flow.id, dayKey)
  const autoDispatched: string[] = []
  for (const [idx, proposalId] of createdIds.entries()) {
    if (usedToday >= maxPerDay) {
      record.downgradedReason = `已达到每日自动派发上限（${maxPerDay}），剩余提案已降级为人工审批`
      break
    }
    const prop = allProposals[idx]
    const propGate = evaluateAutoApproveGate({
      policy,
      triggerSource,
      ...(triggerContext !== undefined ? { triggerContext } : {}),
      ...(prop !== undefined ? { affectedFiles: prop.affectedFiles } : {}),
    })
    if (!propGate.allowed) {
      record.downgradedReason = record.downgradedReason ?? propGate.reason
      continue
    }
    if (propGate.highRiskDowngraded && propGate.reason !== undefined) {
      record.downgradedReason = record.downgradedReason ?? propGate.reason
      collectedGuardBlocks.add('downgraded:high_risk_path_draft_pr')
      record.guardBlocks = [...collectedGuardBlocks].slice(0, 50)
    }
    try {
      await deps.autoApproveProposal({
        bot,
        flow,
        proposalId,
        ...(propGate.effectiveDeliveryOverride !== undefined
          ? { deliveryOverride: propGate.effectiveDeliveryOverride }
          : {}),
      })
      usedToday = deps.store.incrementAutoDispatchCount(bot.id, flow.id, dayKey, 1)
      autoDispatched.push(proposalId)
    } catch (err) {
      deps.logger.warn(`auto approve proposal failed (${proposalId}): ${String(err)}`)
    }
  }
  if (autoDispatched.length > 0) record.autoDispatchedProposalIds = autoDispatched
}

export function evaluateFlowAttentionGate(
  evaluator: AttentionGateEvaluator,
  input: {
    bot: BotDefinition
    flow: ScenarioFlow
    failed: boolean
    anomalyDetected: boolean
    hasProposals: boolean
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
    hasProposals: input.hasProposals,
    severity: input.severity,
    ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
    nowMs: input.nowMs,
  })
  return input.forceNotify && !raw.shouldNotify
    ? { ...raw, outcome: 'notify', shouldNotify: true, reason: '手动触发强制汇报结果' }
    : raw
}
