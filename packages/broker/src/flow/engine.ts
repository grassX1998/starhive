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
import { AttentionGateEvaluator, mergeProposalSignalsIntoSynth, type FlowProposalParseFailure } from './attentionGate.js'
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
import { evaluateAutoApproveGate, isExternalTriggerSource, type FlowTrustContext } from './trustGuard.js'

export type { FlowDispatchTaskInput, FlowStepProposal, FlowSynthesizeResult, FlowTaskCompletionResult } from './stepRunner.js'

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
  getBot: (botId: string) => BotDefinition | undefined
  getTags: () => BotTagsRecord
  listKnownDeviceIds: () => string[]
  listDeviceProjects?: (deviceId: string) => string[]
  dispatchTask: (input: FlowDispatchTaskInput) => Promise<{ chatId: string; branch?: string }>
  waitForTaskCompletion?: FlowStepRunnerDeps['waitForTaskCompletion']
  resolveGitBaseline?: FlowStepRunnerDeps['resolveGitBaseline']
  computeDirFingerprint?: FlowStepRunnerDeps['computeDirFingerprint']
  runRemoteCheck?: (deviceId: string, payload: { command: string; cwd?: string; timeoutMs?: number; callerBotId: string }) => Promise<FlowRemoteCheckResponse>
  synthesize?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    prompt: string
    outputSchema: 'report' | 'proposals' | 'decision_request'
    stepResults: readonly FlowStepResult[]
  }) => Promise<FlowSynthesizeResult>
  onProposals?: (input: { bot: BotDefinition; flow: ScenarioFlow; run: ScenarioFlowRunRecord; proposals: FlowStepProposal[] }) => Promise<Array<{ proposalId: string; projectPath?: string }>>
  autoApproveProposal?: (input: { bot: BotDefinition; flow: ScenarioFlow; proposalId: string; deliveryOverride?: FlowApprovalPolicy['deliveryOverride'] }) => Promise<{ taskChatId?: string }>
  onNotify?: (input: { bot: BotDefinition; flow: ScenarioFlow; run: ScenarioFlowRunRecord; proposals?: FlowSynthesizeResult['proposals'] }) => Promise<string[] | void> | string[] | void
  onSilentDigest?: (input: { bot: BotDefinition; flow: ScenarioFlow; run: ScenarioFlowRunRecord }) => void
  attentionGate?: AttentionGateEvaluator
  now?: () => number
  logger?: Logger
}

const MAX_DISPATCH_CONCURRENCY = 4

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
  private readonly activeControllers = new Set<AbortController>()
  private readonly nextRunCache = new Map<string, { spec: string; nextDue: number }>()
  private readonly metricHighSince = new Map<string, { spec: string; since: number }>()
  private timer: NodeJS.Timeout | null = null
  private started = false

  constructor(private readonly deps: ScenarioFlowEngineDeps) {
    this.attentionGate = deps.attentionGate ?? new AttentionGateEvaluator()
    this.now = deps.now ?? (() => Date.now())
    this.logger = deps.logger ?? silentLogger
  }

  private stepRunnerDeps(): FlowStepRunnerDeps {
    const d = this.deps
    return {
      selfDeviceId: d.selfDeviceId,
      getTags: d.getTags,
      listKnownDeviceIds: d.listKnownDeviceIds,
      ...(d.listDeviceProjects !== undefined ? { listDeviceProjects: d.listDeviceProjects } : {}),
      dispatchTask: d.dispatchTask,
      ...(d.waitForTaskCompletion !== undefined ? { waitForTaskCompletion: d.waitForTaskCompletion } : {}),
      ...(d.resolveGitBaseline !== undefined ? { resolveGitBaseline: d.resolveGitBaseline } : {}),
      ...(d.computeDirFingerprint !== undefined ? { computeDirFingerprint: d.computeDirFingerprint } : {}),
      ...(d.runRemoteCheck !== undefined ? { runRemoteCheck: d.runRemoteCheck } : {}),
      ...(d.synthesize !== undefined ? { synthesize: d.synthesize } : {}),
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
    for (const ctrl of this.activeControllers) {
      ctrl.abort(new Error('ScenarioFlowEngine stopped'))
    }
    this.activeControllers.clear()
  }

  pruneMetricStates(botId?: string, flows?: readonly ScenarioFlow[]): void {
    if (this.metricHighSince.size === 0) return
    const activeSpecs = new Map<string, string>()
    const bots = botId !== undefined ? [{ id: botId }] : this.deps.listHostedBots()
    for (const bot of bots) {
      const list = botId !== undefined && flows !== undefined ? flows : this.deps.store.listFlows(bot.id)
      for (const flow of list) {
        if (!flow.enabled || flow.trigger.kind !== 'metric_threshold') continue
        const t = flow.trigger
        activeSpecs.set(`${bot.id}::${flow.id}`, `${t.metric}\0${t.op}\0${t.value}\0${t.durationSec}`)
      }
    }
    const known = botId === undefined ? new Set([...this.deps.listKnownDeviceIds(), this.deps.selfDeviceId]) : null
    for (const [key, entry] of this.metricHighSince) {
      if (botId !== undefined && !key.startsWith(`${botId}::`)) continue
      const sep = key.lastIndexOf('::')
      const flowKey = sep >= 0 ? key.slice(0, sep) : key
      const deviceId = sep >= 0 ? key.slice(sep + 2) : ''
      if (activeSpecs.get(flowKey) !== entry.spec || (known !== null && !known.has(deviceId))) {
        this.metricHighSince.delete(key)
      }
    }
  }

  private async dispatchBatch(
    targets: ReadonlyArray<{ botId: string; flowId: string }>,
    triggerSource: ScenarioFlowRunRecord['triggerSource'],
  ): Promise<ScenarioFlowRunRecord[]> {
    if (targets.length === 0) return []
    const results: Array<ScenarioFlowRunRecord | undefined> = new Array(targets.length)
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const idx = cursor++
        const { botId, flowId } = targets[idx]!
        try {
          results[idx] = await this.executeFlow(botId, flowId, triggerSource)
        } catch (err) {
          this.logger.warn(`flow ${triggerSource} dispatch failed (${botId}/${flowId}): ${String(err)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(MAX_DISPATCH_CONCURRENCY, targets.length) }, worker))
    return results.filter((r): r is ScenarioFlowRunRecord => r !== undefined)
  }

  async tickSchedule(): Promise<number> {
    const nowMs = this.now()
    let triggered = 0
    const activeKeys = new Set<string>()
    for (const bot of this.deps.listHostedBots()) {
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (!flow.enabled || flow.trigger.kind !== 'schedule') continue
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
    this.pruneMetricStates()
    return triggered
  }

  async emitEvent(
    eventType: FlowEventTrigger,
    context?: { deviceId?: string; projectPath?: string },
  ): Promise<ScenarioFlowRunRecord[]> {
    const tags = this.deps.getTags()
    const targets: Array<{ botId: string; flowId: string }> = []
    for (const bot of this.deps.listHostedBots()) {
      const targetScope =
        context?.deviceId !== undefined
          ? { deviceId: context.deviceId, ...(context.projectPath !== undefined ? { projectPath: context.projectPath } : {}) }
          : undefined
      if (targetScope !== undefined && !isTargetInBotScope(bot, targetScope, tags)) continue
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (flow.enabled && flow.trigger.kind === 'event' && flow.trigger.on === eventType) {
          targets.push({ botId: bot.id, flowId: flow.id })
        }
      }
    }
    return this.dispatchBatch(targets, 'event')
  }

  async reportMetric(
    deviceId: string,
    metric: 'cpu' | 'mem' | 'disk',
    value: number,
  ): Promise<ScenarioFlowRunRecord[]> {
    const nowMs = this.now()
    const tags = this.deps.getTags()
    this.pruneMetricStates()
    const targets: Array<{ botId: string; flowId: string }> = []
    for (const bot of this.deps.listHostedBots()) {
      if (!isTargetInBotScope(bot, { deviceId }, tags)) continue
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (!flow.enabled || flow.trigger.kind !== 'metric_threshold' || flow.trigger.metric !== metric) continue
        const t = flow.trigger
        const hit = t.op === '>' ? value > t.value : value >= t.value
        const key = `${bot.id}::${flow.id}::${deviceId}`
        const spec = `${t.metric}\0${t.op}\0${t.value}\0${t.durationSec}`
        if (!hit) {
          this.metricHighSince.delete(key)
          continue
        }
        const entry = this.metricHighSince.get(key)
        if (entry === undefined || entry.spec !== spec) {
          this.metricHighSince.set(key, { spec, since: nowMs })
          continue
        }
        if (nowMs - entry.since >= t.durationSec * 1_000) {
          this.metricHighSince.delete(key)
          targets.push({ botId: bot.id, flowId: flow.id })
        }
      }
    }
    return this.dispatchBatch(targets, 'metric')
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
    this.activeControllers.add(abortCtrl)
    let timedOut = false
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      abortCtrl.abort()
    }, flow.guardrails.timeoutMs)
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref()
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
      const proposalParseFailures: FlowProposalParseFailure[] = []
      const collectedGuardBlocks = new Set<string>(triggerContext?.guardBlocks ?? [])
      let downgradedReason = triggerContext?.downgradedReason
      let synthesized: FlowSynthesizeResult | undefined
      let anyFailed = false

      const stepTriggerOrigin = isExternalTriggerSource(triggerSource, triggerContext) ? ('external' as const) : undefined
      for (const step of flow.steps) {
        if (abortCtrl.signal.aborted) {
          throw new Error(timedOut ? `flow timed out after ${flow.guardrails.timeoutMs}ms` : 'flow aborted by engine stop')
        }
        const {
          result,
          synth,
          proposals,
          proposalParseFailures: stepParseFailures,
          guardBlocks: stepBlocks,
          downgradedReason: stepDowngraded,
        } = await runFlowStep(runnerDeps, bot, flow, step, runId, prevById, stepResults, abortCtrl.signal, triggerContext, stepTriggerOrigin)
        stepResults.push(result)
        prevById.set(step.id, result)
        if (result.status === 'failed') anyFailed = true
        if (synth !== undefined) synthesized = synth
        if (proposals !== undefined && proposals.length > 0) stepProposals.push(...proposals)
        if (stepParseFailures !== undefined && stepParseFailures.length > 0) proposalParseFailures.push(...stepParseFailures)
        for (const b of stepBlocks ?? []) collectedGuardBlocks.add(b)
        if (downgradedReason === undefined && stepDowngraded !== undefined) downgradedReason = stepDowngraded
      }

      const baseSynth = synthesized ?? defaultSynthesizeFlow(flow, stepResults)
      const rawProposals: FlowStepProposal[] = [
        ...stepProposals,
        ...(baseSynth.proposals ?? []).map((p, idx): FlowStepProposal => ({
          title: p.title,
          category: 'general',
          severity: baseSynth.severity,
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
      const effectiveProposals = policy.mode === 'report_only' ? [] : allProposals
      const finalSynth = mergeProposalSignalsIntoSynth(flow, baseSynth, effectiveProposals, proposalParseFailures)
      const hasProposals = effectiveProposals.length > 0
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

      await this.persistRunOutcome(botId, flow, record, {
        status,
        summary: finalSynth.summary,
        ...(!anyFailed && preflightHeadSha !== undefined ? { headSha: preflightHeadSha } : {}),
        failed: anyFailed,
        silent: !gateDecision.shouldNotify,
      })
      return record
    } catch (error) {
      const finishedMs = this.now()
      const errMsg = error instanceof Error ? error.message : String(error)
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
        try {
          await this.deps.onNotify({ bot, flow, run: record })
        } catch (notifyErr) {
          this.logger.warn(`flow error notify failed (${botId}/${flowId}): ${String(notifyErr)}`)
        }
      }

      await this.persistRunOutcome(botId, flow, record, {
        status,
        summary: record.summary ?? errMsg,
        failed: true,
        silent: !gateDecision.shouldNotify,
      })
      return record
    } finally {
      clearTimeout(timeoutTimer)
      this.activeControllers.delete(abortCtrl)
      const cur = this.activeRuns.get(lockKey) ?? 1
      if (cur <= 1) this.activeRuns.delete(lockKey)
      else this.activeRuns.set(lockKey, cur - 1)
    }
  }

  private async persistRunOutcome(
    botId: string,
    flow: ScenarioFlow,
    record: ScenarioFlowRunRecord,
    opts: { status: NonNullable<ScenarioFlow['lastStatus']>; summary: string; headSha?: string; failed: boolean; silent: boolean },
  ): Promise<void> {
    const latest = this.deps.store.getFlow(botId, flow.id) ?? flow
    const nextFailures = opts.failed ? latest.consecutiveFailures + 1 : 0
    const pausedReason =
      opts.failed && nextFailures >= latest.guardrails.maxConsecutiveFailures
        ? `连续失败 ${nextFailures} 次，已自动熔断暂停`
        : undefined
    this.deps.store.recordRunStats(botId, flow.id, {
      status: opts.status,
      summary: opts.summary,
      ...(!opts.failed && opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
      failed: opts.failed,
      silent: opts.silent,
      ...(pausedReason !== undefined ? { pausedReason } : {}),
    })
    this.deps.store.appendRun(botId, record)
    if (pausedReason !== undefined) {
      await this.deps.store.toggleFlow(botId, flow.id, false).catch(() => undefined)
    }
  }
}

export { ScenarioFlowEngine as UnifiedFlowEngine }
