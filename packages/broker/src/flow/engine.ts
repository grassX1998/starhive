import { randomBytes } from 'node:crypto'

import {
  isTargetInBotScope,
  type BotDefinition,
  type BotTagsRecord,
  type FlowApprovalPolicy,
  type FlowEventTrigger,
  type FlowRemoteCheckResponse,
  type FlowStepResult,
  type FlowTrustTier,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
} from '@starhive/protocol'

import { computeNextRunAt } from '../cron/parser.js'
import { silentLogger, type Logger } from '../log.js'
import { guardProposalsForTrust } from './actionGuard.js'
import { AttentionGateEvaluator } from './attentionGate.js'
import { createSupersededHostFlowChecker } from './legacyCleanup.js'
import {
  defaultSynthesizeFlow,
  runFlowPreflight,
  runFlowStep,
  type FlowDispatchTaskInput,
  type FlowStepProposal,
  type FlowStepRunnerDeps,
  type FlowSynthesizeResult,
  type FlowTaskCompletionResult,
} from './stepRunner.js'
import type { ScenarioFlowStore } from './store.js'
import { evaluateAutoApproveGate, type FlowTrustContext } from './trustGuard.js'

export type {
  FlowDispatchTaskInput,
  FlowStepProposal,
  FlowSynthesizeResult,
  FlowTaskCompletionResult,
} from './stepRunner.js'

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
  /** 列出集群内活跃（未归档）非 Host Bot，用于运行时防双跑兜底（跳过已被 Scenario Bot 接管的旧 Host Flow）。 */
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
  attentionGate?: AttentionGateEvaluator
  now?: () => number
  logger?: Logger
}

/**
 * 跨机 ScenarioFlowEngine：
 * - 统一调度 `schedule`（5 段 Cron）、`event`（跨机事件）与 `metric_threshold`（指标阈值）；
 * - 经由 `stepRunner` 执行 `preflight` / `remote_check` / 并行 `dispatch_task` / `bot_synthesize`；
 * - 经由 `AttentionGateEvaluator` 实现「正常零打扰、异常防刷屏」闭环；
 * - 强制并发锁、连续失败熔断与超时中止。
 */
export class ScenarioFlowEngine {
  private readonly attentionGate: AttentionGateEvaluator
  private readonly now: () => number
  private readonly logger: Logger
  private readonly activeRuns = new Map<string, number>()
  private readonly nextRunCache = new Map<string, { spec: string; nextDue: number }>()
  private readonly metricHighSince = new Map<string, number>()
  private readonly supersededLogged = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private started = false

  constructor(private readonly deps: ScenarioFlowEngineDeps) {
    this.attentionGate = deps.attentionGate ?? new AttentionGateEvaluator()
    this.now = deps.now ?? (() => Date.now())
    this.logger = deps.logger ?? silentLogger
  }

  private stepRunnerDeps(): FlowStepRunnerDeps {
    return {
      selfDeviceId: this.deps.selfDeviceId,
      getTags: this.deps.getTags,
      listKnownDeviceIds: this.deps.listKnownDeviceIds,
      ...(this.deps.listDeviceProjects !== undefined
        ? { listDeviceProjects: this.deps.listDeviceProjects }
        : {}),
      dispatchTask: this.deps.dispatchTask,
      ...(this.deps.waitForTaskCompletion !== undefined
        ? { waitForTaskCompletion: this.deps.waitForTaskCompletion }
        : {}),
      ...(this.deps.resolveGitBaseline !== undefined
        ? { resolveGitBaseline: this.deps.resolveGitBaseline }
        : {}),
      ...(this.deps.computeDirFingerprint !== undefined
        ? { computeDirFingerprint: this.deps.computeDirFingerprint }
        : {}),
      ...(this.deps.runRemoteCheck !== undefined ? { runRemoteCheck: this.deps.runRemoteCheck } : {}),
      ...(this.deps.synthesize !== undefined ? { synthesize: this.deps.synthesize } : {}),
      now: this.now,
    }
  }

  start(tickIntervalMs = 30_000): void {
    if (this.started) return
    this.started = true
    this.timer = setInterval(() => {
      void this.tickSchedule()
    }, Math.max(1_000, tickIntervalMs))
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stop(): void {
    this.started = false
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private buildHostDedupeChecker(): (bot: BotDefinition, flow: ScenarioFlow) => boolean {
    return createSupersededHostFlowChecker({
      activeNonHostBots: this.deps.listActiveNonHostBots?.() ?? this.deps.listHostedBots(),
      listFlows: botId => this.deps.store.listFlows(botId),
      tags: this.deps.getTags(),
      onSuperseded: (bot, flow, match) => {
        const logKey = `${bot.id}::${flow.id}::${match.botId}`
        if (this.supersededLogged.has(logKey)) return
        this.supersededLogged.add(logKey)
        this.logger.info(`skipping superseded legacy host flow ${bot.id}/${flow.id} -> ${match.botId}/${match.flowId} (${match.matchKind})`)
      },
    })
  }

  async tickSchedule(): Promise<number> {
    const nowMs = this.now()
    let triggered = 0
    const activeKeys = new Set<string>()
    const isSupersededHostFlow = this.buildHostDedupeChecker()
    for (const bot of this.deps.listHostedBots()) {
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (!flow.enabled || flow.trigger.kind !== 'schedule') continue
        if (isSupersededHostFlow(bot, flow)) continue
        const key = `${bot.id}::${flow.id}`
        activeKeys.add(key)
        const spec = `${flow.trigger.expr}\0${flow.trigger.timezone ?? ''}`
        const cached = this.nextRunCache.get(key)
        let nextDue: number
        if (cached === undefined || cached.spec !== spec) {
          const base =
            cached === undefined ? new Date(flow.lastRunAt ?? nowMs - 60_000) : new Date(nowMs)
          const nextIso = computeNextRunAt(flow.trigger.expr, base, flow.trigger.timezone)
          nextDue = nextIso !== null ? Date.parse(nextIso) : Number.POSITIVE_INFINITY
          this.nextRunCache.set(key, { spec, nextDue })
        } else {
          nextDue = cached.nextDue
        }
        if (nowMs >= nextDue) {
          const nextIso = computeNextRunAt(flow.trigger.expr, new Date(nowMs), flow.trigger.timezone)
          this.nextRunCache.set(key, {
            spec,
            nextDue: nextIso !== null ? Date.parse(nextIso) : Number.POSITIVE_INFINITY,
          })
          triggered += 1
          void this.executeFlow(bot.id, flow.id, 'schedule').catch(err => {
            this.logger.warn(`flow schedule run failed (${bot.id}/${flow.id}): ${String(err)}`)
          })
        }
      }
    }
    for (const key of this.nextRunCache.keys()) {
      if (!activeKeys.has(key)) {
        this.nextRunCache.delete(key)
      }
    }
    return triggered
  }

  async emitEvent(
    eventType: FlowEventTrigger,
    context?: { deviceId?: string; projectPath?: string },
  ): Promise<ScenarioFlowRunRecord[]> {
    const tags = this.deps.getTags()
    const runs: ScenarioFlowRunRecord[] = []
    const isSupersededHostFlow = this.buildHostDedupeChecker()
    for (const bot of this.deps.listHostedBots()) {
      if (
        context?.deviceId !== undefined &&
        !isTargetInBotScope(
          bot,
          {
            deviceId: context.deviceId,
            ...(context.projectPath !== undefined ? { projectPath: context.projectPath } : {}),
          },
          tags,
        )
      ) {
        continue
      }
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (!flow.enabled || flow.trigger.kind !== 'event' || flow.trigger.on !== eventType) {
          continue
        }
        if (isSupersededHostFlow(bot, flow)) continue
        runs.push(await this.executeFlow(bot.id, flow.id, 'event'))
      }
    }
    return runs
  }

  async reportMetric(
    deviceId: string,
    metric: 'cpu' | 'mem' | 'disk',
    value: number,
  ): Promise<ScenarioFlowRunRecord[]> {
    const nowMs = this.now()
    const tags = this.deps.getTags()
    const runs: ScenarioFlowRunRecord[] = []
    const isSupersededHostFlow = this.buildHostDedupeChecker()

    for (const bot of this.deps.listHostedBots()) {
      if (!isTargetInBotScope(bot, { deviceId }, tags)) continue
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (
          !flow.enabled ||
          flow.trigger.kind !== 'metric_threshold' ||
          flow.trigger.metric !== metric
        ) {
          continue
        }
        if (isSupersededHostFlow(bot, flow)) continue
        const hit =
          flow.trigger.op === '>' ? value > flow.trigger.value : value >= flow.trigger.value
        const key = `${bot.id}::${flow.id}::${deviceId}`
        if (!hit) {
          this.metricHighSince.delete(key)
          continue
        }
        const since = this.metricHighSince.get(key)
        if (since === undefined) {
          this.metricHighSince.set(key, nowMs)
          continue
        }
        if (nowMs - since >= flow.trigger.durationSec * 1_000) {
          this.metricHighSince.delete(key)
          runs.push(await this.executeFlow(bot.id, flow.id, 'metric'))
        }
      }
    }
    return runs
  }

  async runFlowNow(botId: string, flowId: string): Promise<ScenarioFlowRunRecord> {
    return this.executeFlow(botId, flowId, 'manual')
  }

  async executeFlow(
    botId: string,
    flowId: string,
    triggerSource: ScenarioFlowRunRecord['triggerSource'],
    triggerContext?: FlowRunTriggerContext,
  ): Promise<ScenarioFlowRunRecord> {
    const bot = this.deps.getBot(botId)
    if (bot === undefined) throw new Error(`bot not found: ${botId}`)
    const flow = this.deps.store.getFlow(botId, flowId)
    if (flow === undefined) throw new Error(`flow not found: ${flowId}`)

    const lockKey = `${botId}::${flowId}`
    const runningCount = this.activeRuns.get(lockKey) ?? 0
    const startedMs = this.now()
    const runId = `run_${randomBytes(6).toString('hex')}`

    if (runningCount >= flow.guardrails.maxConcurrent) {
      const skipped: ScenarioFlowRunRecord = {
        runId,
        flowId,
        botId,
        triggerSource,
        status: 'skipped',
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: new Date(startedMs).toISOString(),
        durationMs: 0,
        preflightReason: `已达到并发上限 (${flow.guardrails.maxConcurrent})，跳过本次触发`,
        stepResults: [],
      }
      this.deps.store.appendRun(botId, skipped)
      return skipped
    }

    this.activeRuns.set(lockKey, runningCount + 1)
    const abortCtrl = new AbortController()
    const timeoutTimer = setTimeout(() => abortCtrl.abort(), flow.guardrails.timeoutMs)
    const runnerDeps = this.stepRunnerDeps()

    try {
      let preflightHeadSha: string | undefined
      if (flow.preflight !== undefined && triggerSource !== 'manual') {
        const preflightRes = await runFlowPreflight(runnerDeps, bot, flow, abortCtrl.signal)
        preflightHeadSha = preflightRes.headSha
        if (!preflightRes.pass) {
          const finishedMs = this.now()
          const skipped: ScenarioFlowRunRecord = {
            runId,
            flowId,
            botId,
            triggerSource,
            status: 'skipped',
            startedAt: new Date(startedMs).toISOString(),
            finishedAt: new Date(finishedMs).toISOString(),
            durationMs: Math.max(0, finishedMs - startedMs),
            preflightReason: preflightRes.reason,
            stepResults: [],
            attentionOutcome: 'silent',
            summary: preflightRes.reason,
            ...(triggerContext?.trustTier !== undefined ? { trustTier: triggerContext.trustTier } : {}),
            ...(triggerContext?.taintSources !== undefined && triggerContext.taintSources.length > 0
              ? { taintSources: triggerContext.taintSources }
              : {}),
          }
          this.deps.store.recordRunStats(botId, flowId, {
            status: 'skipped',
            summary: preflightRes.reason,
            ...(preflightHeadSha !== undefined ? { headSha: preflightHeadSha } : {}),
            failed: false,
            silent: true,
          })
          this.deps.store.appendRun(botId, skipped)
          return skipped
        }
      }

      const stepResults: FlowStepResult[] = []
      const prevById = new Map<string, FlowStepResult>()
      const stepProposals: FlowStepProposal[] = []
      const collectedGuardBlocks = new Set<string>(triggerContext?.guardBlocks ?? [])
      let downgradedReason = triggerContext?.downgradedReason
      let synthesized: FlowSynthesizeResult | undefined
      let anyFailed = false

      for (const step of flow.steps) {
        if (abortCtrl.signal.aborted) {
          throw new Error(`flow timed out after ${flow.guardrails.timeoutMs}ms`)
        }
        const {
          result,
          synth,
          proposals,
          guardBlocks: stepBlocks,
          downgradedReason: stepDowngraded,
        } = await runFlowStep(
          runnerDeps,
          bot,
          flow,
          step,
          runId,
          prevById,
          stepResults,
          abortCtrl.signal,
          triggerContext,
        )
        stepResults.push(result)
        prevById.set(step.id, result)
        if (result.status === 'failed') anyFailed = true
        if (synth !== undefined) synthesized = synth
        if (proposals !== undefined && proposals.length > 0) stepProposals.push(...proposals)
        for (const b of stepBlocks ?? []) collectedGuardBlocks.add(b)
        if (downgradedReason === undefined && stepDowngraded !== undefined) {
          downgradedReason = stepDowngraded
        }
      }

      const finalSynth = synthesized ?? defaultSynthesizeFlow(flow, stepResults)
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
      const policy = flow.approvalPolicy ?? { mode: 'manual' as const }
      const guardedProposalsRes = guardProposalsForTrust(rawProposals, {
        ...(triggerContext !== undefined ? { trustContext: triggerContext } : {}),
        policy,
        nowIso: new Date(this.now()).toISOString(),
      })
      const allProposals = guardedProposalsRes.proposals
      for (const b of guardedProposalsRes.guardBlocks) collectedGuardBlocks.add(b)
      const hasProposals = allProposals.length > 0
      const gateDecision = this.attentionGate.evaluate({
        flowId: flow.id,
        botId: bot.id,
        gate: flow.attentionGate,
        botPolicy: bot.attentionPolicy,
        failed: anyFailed,
        anomalyDetected: finalSynth.anomalyDetected,
        hasProposals,
        severity: finalSynth.severity,
        ...(finalSynth.fingerprint !== undefined ? { fingerprint: finalSynth.fingerprint } : {}),
        nowMs: this.now(),
      })

      const finishedMs = this.now()
      const status: ScenarioFlowRunRecord['status'] = anyFailed
        ? 'failed'
        : gateDecision.shouldNotify
          ? 'notified'
          : 'silent'

      const record: ScenarioFlowRunRecord = {
        runId,
        flowId,
        botId,
        triggerSource,
        status,
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs),
        stepResults,
        severity: finalSynth.severity,
        anomalyDetected: finalSynth.anomalyDetected,
        fingerprint: gateDecision.fingerprint,
        attentionOutcome: gateDecision.outcome,
        summary: finalSynth.summary,
        ...(triggerContext?.trustTier !== undefined ? { trustTier: triggerContext.trustTier } : {}),
        ...(triggerContext?.taintSources !== undefined && triggerContext.taintSources.length > 0
          ? { taintSources: triggerContext.taintSources }
          : {}),
        ...(collectedGuardBlocks.size > 0
          ? { guardBlocks: [...collectedGuardBlocks].slice(0, 50) }
          : {}),
        ...(downgradedReason !== undefined ? { downgradedReason } : {}),
      }

      if (hasProposals && policy.mode !== 'report_only' && this.deps.onProposals !== undefined) {
        const created = await this.deps.onProposals({ bot, flow, run: record, proposals: allProposals })
        const createdIds = created.map(c => c.proposalId)
        if (createdIds.length > 0) record.proposalIds = createdIds

        if (policy.mode === 'auto_if_trusted' && createdIds.length > 0) {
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
          } else if (this.deps.autoApproveProposal !== undefined) {
            const maxPerDay = policy.maxAutoDispatchesPerDay ?? 5
            const dayKey = new Date(finishedMs).toISOString().slice(0, 10)
            let usedToday = this.deps.store.getAutoDispatchCountToday(botId, flowId, dayKey)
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
                await this.deps.autoApproveProposal({
                  bot,
                  flow,
                  proposalId,
                  ...(propGate.effectiveDeliveryOverride !== undefined
                    ? { deliveryOverride: propGate.effectiveDeliveryOverride }
                    : {}),
                })
                usedToday = this.deps.store.incrementAutoDispatchCount(botId, flowId, dayKey, 1)
                autoDispatched.push(proposalId)
              } catch (err) {
                this.logger.warn(`auto approve proposal failed (${proposalId}): ${String(err)}`)
              }
            }
            if (autoDispatched.length > 0) record.autoDispatchedProposalIds = autoDispatched
          }
        }
      }

      if (gateDecision.shouldNotify && this.deps.onNotify !== undefined) {
        const proposalIds = await this.deps.onNotify({
          bot,
          flow,
          run: record,
          ...(finalSynth.proposals !== undefined ? { proposals: finalSynth.proposals } : {}),
        })
        if (Array.isArray(proposalIds) && proposalIds.length > 0) {
          record.proposalIds = [...new Set([...(record.proposalIds ?? []), ...proposalIds])]
        }
      } else if (!gateDecision.shouldNotify && flow.attentionGate.recordDigestOnSilent !== false) {
        this.deps.onSilentDigest?.({ bot, flow, run: record })
      }

      const nextFailures = anyFailed ? flow.consecutiveFailures + 1 : 0
      let pausedReason: string | undefined
      if (anyFailed && nextFailures >= flow.guardrails.maxConsecutiveFailures) {
        pausedReason = `连续失败 ${nextFailures} 次，已自动熔断暂停`
        await this.deps.store.toggleFlow(botId, flowId, false).catch(() => undefined)
      }

      this.deps.store.recordRunStats(botId, flowId, {
        status,
        summary: finalSynth.summary,
        ...(!anyFailed && preflightHeadSha !== undefined ? { headSha: preflightHeadSha } : {}),
        failed: anyFailed,
        silent: !gateDecision.shouldNotify,
        ...(pausedReason !== undefined ? { pausedReason } : {}),
      })
      this.deps.store.appendRun(botId, record)
      return record
    } catch (error) {
      const finishedMs = this.now()
      const errMsg = error instanceof Error ? error.message : String(error)
      const timedOut = abortCtrl.signal.aborted
      const status: ScenarioFlowRunRecord['status'] = timedOut ? 'timed_out' : 'failed'
      const record: ScenarioFlowRunRecord = {
        runId,
        flowId,
        botId,
        triggerSource,
        status,
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs),
        stepResults: [],
        severity: 'high',
        anomalyDetected: true,
        error: errMsg.slice(0, 2000),
        summary: `Flow 执行异常：${errMsg.slice(0, 500)}`,
      }

      const gateDecision = this.attentionGate.evaluate({
        flowId: flow.id,
        botId: bot.id,
        gate: flow.attentionGate,
        botPolicy: bot.attentionPolicy,
        failed: true,
        anomalyDetected: true,
        hasProposals: false,
        severity: 'high',
        nowMs: finishedMs,
      })
      record.attentionOutcome = gateDecision.outcome
      record.fingerprint = gateDecision.fingerprint

      if (gateDecision.shouldNotify && this.deps.onNotify !== undefined) {
        await this.deps.onNotify({ bot, flow, run: record })
      }

      const nextFailures = flow.consecutiveFailures + 1
      let pausedReason: string | undefined
      if (nextFailures >= flow.guardrails.maxConsecutiveFailures) {
        pausedReason = `连续失败 ${nextFailures} 次，已自动熔断暂停`
        await this.deps.store.toggleFlow(botId, flowId, false).catch(() => undefined)
      }

      this.deps.store.recordRunStats(botId, flowId, {
        status,
        summary: record.summary,
        failed: true,
        silent: !gateDecision.shouldNotify,
        ...(pausedReason !== undefined ? { pausedReason } : {}),
      })
      this.deps.store.appendRun(botId, record)
      return record
    } finally {
      clearTimeout(timeoutTimer)
      const cur = this.activeRuns.get(lockKey) ?? 1
      if (cur <= 1) this.activeRuns.delete(lockKey)
      else this.activeRuns.set(lockKey, cur - 1)
    }
  }
}

export { ScenarioFlowEngine as UnifiedFlowEngine }
