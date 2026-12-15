import {
  DEFAULT_ENGINE,
  cronJobToScenarioFlow,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type HostAgentScope,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'

import { assertCronOwnedByScope, type HostCronBridge } from '../hostAgent/rpcDispatch.js'
import { DEVICE_HOST_SCOPE, normalizeProjectPath } from '../hostAgent/storeHelpers.js'
import type { ScenarioFlowEngine } from './engine.js'
import type { ScenarioFlowStore } from './store.js'

/**
 * 3 天版本兼容窗口退场标记（PR 2 -> PR 5 收敛后直接移除）：
 * 将遗留 `cron.{list,upsert,toggle,delete,runNow}` 与 `hostAgent.cron.*` RPC
 * 薄转发至 Unified Flow（`UnifiedFlowStore` + `UnifiedFlowEngine`），
 * 彻底消除 `CronScheduler` 双写与双跑冲突。
 *
 * @deprecated 3-day compatibility window (expires after Web UI converges to flow.* in PR 5).
 */
export const CRON_COMPAT_WINDOW_NOTE = '3-day-compat-bridge-to-unified-flow'

function extractJobScope(flow: ScenarioFlow): HostAgentScope {
  const firstDispatch = flow.steps.find(s => s.kind === 'dispatch_task')
  if (
    firstDispatch !== undefined &&
    firstDispatch.kind === 'dispatch_task' &&
    'deviceId' in firstDispatch.target &&
    firstDispatch.target.projectPath !== undefined
  ) {
    return { kind: 'project', projectPath: normalizeProjectPath(firstDispatch.target.projectPath) }
  }
  return DEVICE_HOST_SCOPE
}

function mapFlowStatusToCronStatus(
  status: ScenarioFlow['lastStatus'] | ScenarioFlowRunRecord['status'],
): CronRunRecord['status'] | undefined {
  if (status === undefined) return undefined
  if (status === 'notified' || status === 'silent') return 'completed'
  return status
}

/** 将兼容的 Unified Flow 投影为旧版 `CronJob` 只读视图；非 schedule/ci_failed/task_merged 触发返回 null。 */
export function flowToLegacyCronJob(flow: ScenarioFlow): CronJob | null {
  let trigger: CronJob['trigger']
  if (flow.trigger.kind === 'schedule') {
    trigger = {
      kind: 'schedule',
      expr: flow.trigger.expr,
      ...(flow.trigger.timezone !== undefined ? { timezone: flow.trigger.timezone } : {}),
    }
  } else if (
    flow.trigger.kind === 'event' &&
    (flow.trigger.on === 'ci_failed' || flow.trigger.on === 'task_merged')
  ) {
    trigger = { kind: 'event', on: flow.trigger.on }
  } else {
    return null
  }

  const firstDispatch = flow.steps.find(s => s.kind === 'dispatch_task')
  const mode: CronJob['action']['mode'] =
    flow.approvalPolicy?.mode === 'report_only'
      ? 'report_only'
      : firstDispatch?.kind === 'dispatch_task' && firstDispatch.mode === 'worktree_task'
        ? 'task'
        : 'proposal'

  const updatedIso = new Date(flow.updatedAt).toISOString()
  const mappedStatus = mapFlowStatusToCronStatus(flow.lastStatus)

  return {
    id: flow.id,
    botId: flow.botId,
    scope: extractJobScope(flow),
    name: flow.name,
    ...(flow.description.length > 0 ? { description: flow.description } : {}),
    enabled: flow.enabled,
    trigger,
    ...(flow.preflight !== undefined
      ? {
          gate: {
            ...(flow.preflight.requireGitChangesSinceLastRun !== undefined
              ? { requireGitChangesSinceLastRun: flow.preflight.requireGitChangesSinceLastRun }
              : {}),
            ...(flow.preflight.requireDirChangesSinceLastRun !== undefined
              ? { requireDirChangesSinceLastRun: flow.preflight.requireDirChangesSinceLastRun }
              : {}),
            ...(flow.preflight.sessionReview !== undefined
              ? { sessionReview: flow.preflight.sessionReview }
              : {}),
            ...(flow.preflight.command !== undefined ? { command: flow.preflight.command } : {}),
            ...(flow.preflight.commandTriggerOn !== undefined
              ? { commandTriggerOn: flow.preflight.commandTriggerOn }
              : {}),
            ...(flow.preflight.timeoutMs !== undefined ? { timeoutMs: flow.preflight.timeoutMs } : {}),
          },
        }
      : {}),
    action: {
      mode,
      engine: firstDispatch?.kind === 'dispatch_task' ? firstDispatch.engine : DEFAULT_ENGINE,
      ...(firstDispatch?.kind === 'dispatch_task' && firstDispatch.model !== undefined
        ? { model: firstDispatch.model }
        : {}),
      promptTemplate:
        firstDispatch?.kind === 'dispatch_task' ? firstDispatch.promptTemplate : flow.name,
    },
    guardrails: {
      maxConcurrent: 1,
      maxConsecutiveFailures: flow.guardrails.maxConsecutiveFailures,
      timeoutMs: flow.guardrails.timeoutMs,
    },
    createdAt: updatedIso,
    updatedAt: updatedIso,
    ...(flow.lastRunAt !== undefined ? { lastRunAt: new Date(flow.lastRunAt).toISOString() } : {}),
    ...(mappedStatus !== undefined ? { lastStatus: mappedStatus } : {}),
    ...(flow.lastSummary !== undefined ? { lastSummary: flow.lastSummary } : {}),
    ...(flow.lastHeadSha !== undefined ? { lastHeadSha: flow.lastHeadSha } : {}),
    consecutiveFailures: flow.consecutiveFailures,
    ...(flow.pausedReason !== undefined ? { pausedReason: flow.pausedReason } : {}),
  }
}

/** 将 `ScenarioFlowRunRecord` 投影为旧版 `CronRunRecord`。 */
export function flowRunToLegacyCronRun(
  run: ScenarioFlowRunRecord,
  scope: HostAgentScope,
): CronRunRecord {
  return {
    runId: run.runId,
    jobId: run.flowId,
    botId: run.botId,
    scope,
    triggerSource:
      run.triggerSource === 'schedule' || run.triggerSource === 'event'
        ? run.triggerSource
        : 'manual',
    status: mapFlowStatusToCronStatus(run.status) ?? 'completed',
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    ...(run.durationMs !== undefined ? { durationMs: run.durationMs } : {}),
    ...(run.preflightReason !== undefined ? { gateReason: run.preflightReason } : {}),
    ...(run.proposalIds !== undefined ? { proposalIds: run.proposalIds } : {}),
    ...(run.summary !== undefined ? { summary: run.summary } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
  }
}

export interface CreateFlowCronCompatBridgeInput {
  botId: string
  selfDeviceId: string
  store: ScenarioFlowStore
  engine: ScenarioFlowEngine
  now?: () => Date
}

/**
 * 构建 3 天兼容窗口期薄转发桥：所有 `cron.*` RPC 直接读写并触发 `UnifiedFlowStore`/`UnifiedFlowEngine`。
 */
export function createFlowCronCompatBridge(
  input: CreateFlowCronCompatBridgeInput,
): HostCronBridge {
  const { botId, selfDeviceId, store, engine } = input
  const now = input.now ?? (() => new Date())

  const resolveFlowId = (jobId: string): string => {
    if (store.getFlow(botId, jobId) !== undefined) return jobId
    const prefixed = `cron_${jobId}`
    if (store.getFlow(botId, prefixed) !== undefined) return prefixed
    return jobId
  }

  const scopeMatches = (jobScope: HostAgentScope, filterScope?: HostAgentScope): boolean => {
    if (filterScope === undefined || filterScope.kind === 'device') return true
    return (
      jobScope.kind === 'project' &&
      normalizeProjectPath(jobScope.projectPath) === normalizeProjectPath(filterScope.projectPath)
    )
  }

  const list = (scope?: HostAgentScope): { jobs: CronJob[]; recentRuns: CronRunRecord[] } => {
    const flows = store.listFlows(botId)
    const jobs: CronJob[] = []
    const scopeById = new Map<string, HostAgentScope>()
    for (const f of flows) {
      const job = flowToLegacyCronJob(f)
      if (job === null) continue
      if (!scopeMatches(job.scope, scope)) continue
      jobs.push(job)
      scopeById.set(job.id, job.scope)
    }
    const recentRuns = store
      .listRecentRuns(botId, 30)
      .filter(r => scopeById.has(r.flowId))
      .map(r => flowRunToLegacyCronRun(r, scopeById.get(r.flowId)!))
    return { jobs, recentRuns }
  }

  return {
    list,
    upsert: async (upsertInput: CronJobUpsertInput, callerScope?: HostAgentScope) => {
      assertCronOwnedByScope(upsertInput.scope, callerScope)
      const nowIso = now().toISOString()
      const resolvedId = upsertInput.id !== undefined ? resolveFlowId(upsertInput.id) : undefined
      const syntheticJob: CronJob = {
        id: resolvedId ?? 'tmp',
        botId,
        scope: upsertInput.scope,
        name: upsertInput.name,
        ...(upsertInput.description !== undefined ? { description: upsertInput.description } : {}),
        enabled: upsertInput.enabled ?? true,
        trigger: upsertInput.trigger,
        ...(upsertInput.gate !== undefined ? { gate: upsertInput.gate } : {}),
        action: upsertInput.action,
        guardrails: upsertInput.guardrails ?? {
          maxConcurrent: 1,
          maxConsecutiveFailures: 3,
          timeoutMs: 15 * 60 * 1000,
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        consecutiveFailures: 0,
      }
      const mapped = cronJobToScenarioFlow(syntheticJob, botId, selfDeviceId)
      const flowUpsert: ScenarioFlowUpsertInput = {
        ...(resolvedId !== undefined ? { id: resolvedId } : {}),
        name: mapped.name,
        description: mapped.description,
        enabled: mapped.enabled,
        trigger: mapped.trigger,
        ...(mapped.preflight !== undefined ? { preflight: mapped.preflight } : {}),
        steps: mapped.steps,
        ...(mapped.approvalPolicy !== undefined ? { approvalPolicy: mapped.approvalPolicy } : {}),
        attentionGate: mapped.attentionGate,
        guardrails: mapped.guardrails,
        createdBy: 'user',
      }
      const saved = await store.upsertFlow(botId, flowUpsert)
      return flowToLegacyCronJob(saved) ?? syntheticJob
    },
    toggle: async (jobId: string, enabled: boolean, callerScope?: HostAgentScope) => {
      const flowId = resolveFlowId(jobId)
      const existing = store.getFlow(botId, flowId)
      if (existing !== undefined) {
        assertCronOwnedByScope(extractJobScope(existing), callerScope)
      }
      const saved = await store.toggleFlow(botId, flowId, enabled)
      const job = flowToLegacyCronJob(saved)
      if (job === null) throw new Error(`Flow "${flowId}" 不是兼容的 Cron 触发类型`)
      return job
    },
    delete: async (jobId: string, callerScope?: HostAgentScope) => {
      const flowId = resolveFlowId(jobId)
      const existing = store.getFlow(botId, flowId)
      if (existing === undefined) return null
      const jobScope = extractJobScope(existing)
      assertCronOwnedByScope(jobScope, callerScope)
      const deleted = await store.deleteFlow(botId, flowId)
      return deleted ? jobScope : null
    },
    runNow: async (jobId: string, callerScope?: HostAgentScope) => {
      const flowId = resolveFlowId(jobId)
      const existing = store.getFlow(botId, flowId)
      if (existing !== undefined) {
        assertCronOwnedByScope(extractJobScope(existing), callerScope)
      }
      const run = await engine.runFlowNow(botId, flowId)
      const scope = existing !== undefined ? extractJobScope(existing) : DEVICE_HOST_SCOPE
      return flowRunToLegacyCronRun(run, scope)
    },
    startNow: (jobId: string, callerScope?: HostAgentScope) => {
      const flowId = resolveFlowId(jobId)
      const existing = store.getFlow(botId, flowId)
      if (existing !== undefined) {
        assertCronOwnedByScope(extractJobScope(existing), callerScope)
      }
      const started = engine.startFlowNow(botId, flowId, { forceNotify: true })
      const scope = existing !== undefined ? extractJobScope(existing) : DEVICE_HOST_SCOPE
      return flowRunToLegacyCronRun(started.run, scope)
    },
    countEnabled: (scope?: HostAgentScope) => list(scope).jobs.filter(j => j.enabled).length,
  }
}
