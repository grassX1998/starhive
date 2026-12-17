import { randomBytes } from 'node:crypto'

import {
  isTargetInBotScope,
  type BotDefinition,
  type FlowEventTrigger,
  type FlowStepResult,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
} from '@starhive/protocol'

import { computeNextRunAt } from '../cron/parser.js'
import { silentLogger, type Logger } from '../log.js'
import {
  AttentionGateEvaluator,
  mergeFindingSignalsIntoSynth,
  type FlowFindingParseFailure,
} from './attentionGate.js'
import {
  FlowEngineStoppedError,
  buildSkippedFlowRunRecord,
  collectGuardedFlowFindings,
  dispatchFlowFindings,
  evaluateFlowAttentionGate,
  filterEffectiveFlowFindings,
  isGracefulDrainAbort,
  type FlowEngineStopReason,
  type FlowExecutionOptions,
  type FlowPlanTaskMaterializeResult,
  type FlowRunTriggerContext,
  type ScenarioFlowEngineDeps,
  type StartFlowRunResult,
} from './findingDispatch.js'
import { createSupersededHostFlowChecker } from './legacyCleanup.js'
import {
  defaultSynthesizeFlow,
  runFlowPreflight,
  runFlowStep,
  type FlowStepFinding,
  type FlowStepRunnerDeps,
  type FlowSynthesizeResult,
} from './stepRunner.js'
import { isExternalTriggerSource } from './trustGuard.js'

export { FlowEngineStoppedError } from './findingDispatch.js'
export type {
  FlowEngineStopReason,
  FlowExecutionOptions,
  FlowPlanTaskMaterializeResult,
  FlowRunTriggerContext,
  ScenarioFlowEngineDeps,
  StartFlowRunResult,
} from './findingDispatch.js'
export type {
  FlowDispatchTaskInput,
  FlowStepFinding,
  FlowSynthesizeResult,
  FlowTaskCompletionResult,
} from './stepRunner.js'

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
  private readonly supersededLogged = new Set<string>()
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
      ...(d.inspectProjectVcsKind !== undefined ? { inspectProjectVcsKind: d.inspectProjectVcsKind } : {}),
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

  stop(reason: FlowEngineStopReason = 'manual'): void {
    this.started = false
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    for (const ctrl of this.activeControllers) {
      ctrl.abort(new FlowEngineStoppedError(reason))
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

  private buildHostDedupe(): (bot: BotDefinition, flow: ScenarioFlow) => boolean { return createSupersededHostFlowChecker({ activeNonHostBots: this.deps.listActiveNonHostBots?.() ?? this.deps.listHostedBots(), listFlows: botId => this.deps.store.listFlows(botId), tags: this.deps.getTags(), loggedKeys: this.supersededLogged, onLog: msg => this.logger.info(msg) }) }

  async tickSchedule(): Promise<number> {
    const nowMs = this.now()
    let triggered = 0
    const activeKeys = new Set<string>()
    const isSuperseded = this.buildHostDedupe()
    for (const bot of this.deps.listHostedBots()) {
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (!flow.enabled || flow.trigger.kind !== 'schedule' || isSuperseded(bot, flow)) continue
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
    const isSuperseded = this.buildHostDedupe()
    for (const bot of this.deps.listHostedBots()) {
      const targetScope =
        context?.deviceId !== undefined
          ? { deviceId: context.deviceId, ...(context.projectPath !== undefined ? { projectPath: context.projectPath } : {}) }
          : undefined
      if (targetScope !== undefined && !isTargetInBotScope(bot, targetScope, tags)) continue
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (flow.enabled && flow.trigger.kind === 'event' && flow.trigger.on === eventType && !isSuperseded(bot, flow)) {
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
    const isSuperseded = this.buildHostDedupe()
    for (const bot of this.deps.listHostedBots()) {
      if (!isTargetInBotScope(bot, { deviceId }, tags)) continue
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (!flow.enabled || flow.trigger.kind !== 'metric_threshold' || flow.trigger.metric !== metric || isSuperseded(bot, flow)) continue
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

  async runFlowNow(
    botId: string,
    flowId: string,
    options?: FlowExecutionOptions,
  ): Promise<ScenarioFlowRunRecord> {
    return this.executeFlow(botId, flowId, 'manual', undefined, options)
  }

  /**
   * 异步触发 Flow 立即执行（不阻塞调用方）：
   * 同步完成存在性校验与并发槽位预占；校验通过后立即返回 `running` 态记录并在后台执行。
   */
  startFlowNow(
    botId: string,
    flowId: string,
    options?: FlowExecutionOptions,
  ): StartFlowRunResult {
    const prep = this.prepareFlowRun(botId, flowId, 'manual')
    if (!prep.accepted) {
      return {
        accepted: false,
        run: prep.skipped,
        flowName: prep.flow.name,
        willNotifyOnComplete: false,
      }
    }
    const forceNotify = options?.forceNotify ?? true
    const runningRecord: ScenarioFlowRunRecord = {
      runId: prep.runId,
      flowId,
      botId,
      triggerSource: 'manual',
      status: 'running',
      startedAt: new Date(prep.startedMs).toISOString(),
      stepResults: [],
    }
    this.deps.store.appendRun(botId, runningRecord)
    const completion = this.runPreparedFlow(
      prep.bot,
      prep.flow,
      'manual',
      prep.lockKey,
      prep.runId,
      prep.startedMs,
      undefined,
      { forceNotify },
    )
    void completion.catch(err => {
      this.logger.warn(`async manual flow run failed (${botId}/${flowId}): ${String(err)}`)
    })
    return {
      accepted: true,
      run: runningRecord,
      flowName: prep.flow.name,
      willNotifyOnComplete: forceNotify,
      completion,
    }
  }

  private prepareFlowRun(
    botId: string,
    flowId: string,
    triggerSource: ScenarioFlowRunRecord['triggerSource'],
  ):
    | { accepted: false; flow: ScenarioFlow; skipped: ScenarioFlowRunRecord }
    | { accepted: true; bot: BotDefinition; flow: ScenarioFlow; lockKey: string; runId: string; startedMs: number } {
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
      return { accepted: false, flow, skipped }
    }

    this.activeRuns.set(lockKey, runningCount + 1)
    return { accepted: true, bot, flow, lockKey, runId, startedMs }
  }

  async executeFlow(
    botId: string,
    flowId: string,
    triggerSource: ScenarioFlowRunRecord['triggerSource'],
    triggerContext?: FlowRunTriggerContext,
    options?: FlowExecutionOptions,
  ): Promise<ScenarioFlowRunRecord> {
    const prep = this.prepareFlowRun(botId, flowId, triggerSource)
    if (!prep.accepted) return prep.skipped
    return this.runPreparedFlow(prep.bot, prep.flow, triggerSource, prep.lockKey, prep.runId, prep.startedMs, triggerContext, options)
  }

  private async runPreparedFlow(
    bot: BotDefinition,
    flow: ScenarioFlow,
    triggerSource: ScenarioFlowRunRecord['triggerSource'],
    lockKey: string,
    runId: string,
    startedMs: number,
    triggerContext?: FlowRunTriggerContext,
    options?: FlowExecutionOptions,
  ): Promise<ScenarioFlowRunRecord> {
    const { id: botId } = bot
    const { id: flowId } = flow
    const forceNotify = options?.forceNotify === true
    const abortCtrl = new AbortController()
    this.activeControllers.add(abortCtrl)
    let timedOut = false
    const timeoutTimer = setTimeout(() => { timedOut = true; abortCtrl.abort() }, flow.guardrails.timeoutMs)
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref()
    const runnerDeps = this.stepRunnerDeps()
    const stepResults: FlowStepResult[] = []

    try {
      let preflightHeadSha: string | undefined
      if (flow.preflight !== undefined && triggerSource !== 'manual') {
        const preflightRes = await runFlowPreflight(runnerDeps, bot, flow, abortCtrl.signal)
        preflightHeadSha = preflightRes.headSha
        if (!preflightRes.pass) {
          const skipped = buildSkippedFlowRunRecord({ runId, flowId, botId, triggerSource, startedMs, finishedMs: this.now(), reason: preflightRes.reason, stepResults: [], ...(triggerContext !== undefined ? { triggerContext } : {}) })
          this.deps.store.recordRunStats(botId, flowId, { status: 'skipped', summary: preflightRes.reason, ...(preflightHeadSha !== undefined ? { headSha: preflightHeadSha } : {}), failed: false, silent: true })
          this.deps.store.appendRun(botId, skipped)
          return skipped
        }
      }

      const prevById = new Map<string, FlowStepResult>()
      const stepFindings: FlowStepFinding[] = []
      const findingParseFailures: FlowFindingParseFailure[] = []
      const collectedGuardBlocks = new Set<string>(triggerContext?.guardBlocks ?? [])
      let downgradedReason = triggerContext?.downgradedReason
      let synthesized: FlowSynthesizeResult | undefined
      let anyFailed = false

      const stepTriggerOrigin = isExternalTriggerSource(triggerSource, triggerContext) ? ('external' as const) : undefined
      for (const step of flow.steps) {
        if (abortCtrl.signal.aborted) {
          if (isGracefulDrainAbort(abortCtrl.signal, timedOut)) {
            return this.finalizeDrainAbortedRun(botId, flow, runId, triggerSource, startedMs, stepResults, triggerContext)
          }
          throw new Error(timedOut ? `flow timed out after ${flow.guardrails.timeoutMs}ms` : 'flow aborted by engine stop')
        }
        const {
          result,
          synth,
          findings,
          findingParseFailures: stepParseFailures,
          guardBlocks: stepBlocks,
          downgradedReason: stepDowngraded,
        } = await runFlowStep(runnerDeps, bot, flow, step, runId, prevById, stepResults, abortCtrl.signal, triggerContext, stepTriggerOrigin)
        if (isGracefulDrainAbort(abortCtrl.signal, timedOut)) {
          return this.finalizeDrainAbortedRun(botId, flow, runId, triggerSource, startedMs, stepResults, triggerContext)
        }
        if (timedOut) throw new Error(`flow timed out after ${flow.guardrails.timeoutMs}ms`)
        stepResults.push(result)
        prevById.set(step.id, result)
        if (result.status === 'failed') anyFailed = true
        if (synth !== undefined) synthesized = synth
        if (findings !== undefined && findings.length > 0) stepFindings.push(...findings)
        if (stepParseFailures !== undefined && stepParseFailures.length > 0) findingParseFailures.push(...stepParseFailures)
        for (const b of stepBlocks ?? []) collectedGuardBlocks.add(b)
        if (downgradedReason === undefined && stepDowngraded !== undefined) downgradedReason = stepDowngraded
      }

      const baseSynth = synthesized ?? defaultSynthesizeFlow(flow, stepResults)
      const policy = flow.approvalPolicy ?? { mode: 'manual' as const }
      const guardedFindingsRes = collectGuardedFlowFindings({
        flow,
        stepFindings,
        finalSynth: baseSynth,
        policy,
        ...(triggerContext !== undefined ? { triggerContext } : {}),
        nowIso: new Date(this.now()).toISOString(),
      })
      const allFindings = guardedFindingsRes.findings
      for (const b of guardedFindingsRes.guardBlocks) collectedGuardBlocks.add(b)
      const nonDismissedFindings = filterEffectiveFlowFindings(allFindings, policy, this.deps.findingDedupeStore)
      const finalSynth = mergeFindingSignalsIntoSynth(flow, baseSynth, nonDismissedFindings, findingParseFailures)
      const hasFindings = nonDismissedFindings.length > 0
      const gateDecision = evaluateFlowAttentionGate(this.attentionGate, {
        bot,
        flow,
        failed: anyFailed,
        anomalyDetected: finalSynth.anomalyDetected,
        hasFindings,
        severity: finalSynth.severity,
        ...(finalSynth.fingerprint !== undefined ? { fingerprint: finalSynth.fingerprint } : {}),
        nowMs: this.now(),
        forceNotify,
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

      await dispatchFlowFindings(
        {
          store: this.deps.store,
          ...(this.deps.findingDedupeStore !== undefined ? { findingDedupeStore: this.deps.findingDedupeStore } : {}),
          ...(this.deps.onFindingToPlanTask !== undefined ? { onFindingToPlanTask: this.deps.onFindingToPlanTask } : {}),
          ...(this.deps.onAutoDispatchFinding !== undefined ? { onAutoDispatchFinding: this.deps.onAutoDispatchFinding } : {}),
          ...(this.deps.findActiveAutoRepairTasks !== undefined ? { findActiveAutoRepairTasks: this.deps.findActiveAutoRepairTasks } : {}),
          logger: this.logger,
        },
        { bot, flow, record, allFindings: nonDismissedFindings, policy, triggerSource, ...(triggerContext !== undefined ? { triggerContext } : {}), collectedGuardBlocks, finishedMs },
      )

      if (gateDecision.shouldNotify && this.deps.onNotify !== undefined) {
        const extraTaskIds = await this.deps.onNotify({
          bot,
          flow,
          run: record,
          ...(finalSynth.findings !== undefined ? { findings: finalSynth.findings } : {}),
        })
        if (Array.isArray(extraTaskIds) && extraTaskIds.length > 0) {
          record.createdPlanTaskIds = [...new Set([...(record.createdPlanTaskIds ?? []), ...extraTaskIds])]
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
      if (isGracefulDrainAbort(abortCtrl.signal, timedOut)) {
        return this.finalizeDrainAbortedRun(botId, flow, runId, triggerSource, startedMs, stepResults, triggerContext)
      }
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

      const gateDecision = evaluateFlowAttentionGate(this.attentionGate, {
        bot,
        flow,
        failed: true,
        anomalyDetected: true,
        hasFindings: false,
        severity: 'high',
        nowMs: finishedMs,
        forceNotify,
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

  private async finalizeDrainAbortedRun(
    botId: string, flow: ScenarioFlow, runId: string, triggerSource: ScenarioFlowRunRecord['triggerSource'],
    startedMs: number, stepResults: FlowStepResult[], triggerContext?: FlowRunTriggerContext,
  ): Promise<ScenarioFlowRunRecord> {
    const reason = 'Broker 优雅重启/自更新中止（子任务继续后台运行）'
    const skipped = buildSkippedFlowRunRecord({ runId, flowId: flow.id, botId, triggerSource, startedMs, finishedMs: this.now(), reason, stepResults, ...(triggerContext !== undefined ? { triggerContext } : {}) })
    await this.persistRunOutcome(botId, flow, skipped, { status: 'skipped', summary: reason, failed: false, silent: true, preserveConsecutiveFailures: true })
    return skipped
  }

  private async persistRunOutcome(
    botId: string,
    flow: ScenarioFlow,
    record: ScenarioFlowRunRecord,
    opts: { status: NonNullable<ScenarioFlow['lastStatus']>; summary: string; headSha?: string; failed: boolean; silent: boolean; preserveConsecutiveFailures?: boolean },
  ): Promise<void> {
    const latest = this.deps.store.getFlow(botId, flow.id) ?? flow
    const nextFailures = opts.preserveConsecutiveFailures === true ? latest.consecutiveFailures : opts.failed ? latest.consecutiveFailures + 1 : 0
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
      ...(opts.preserveConsecutiveFailures === true ? { preserveConsecutiveFailures: true } : {}),
      ...(pausedReason !== undefined ? { pausedReason } : {}),
    })
    this.deps.store.appendRun(botId, record)
    this.deps.onRunCompleted?.({ botId, flow, run: record })
    if (pausedReason !== undefined) {
      await this.deps.store.toggleFlow(botId, flow.id, false).catch(() => undefined)
    }
  }
}
