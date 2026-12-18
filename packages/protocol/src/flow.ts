import { z } from 'zod'

import { botIdSchema, type BotNotifySeverity } from './bot.js'
import {
  filePathSchema,
  nonEmptyStringSchema,
  parseLegacySourceTrust,
  sourceTrustSchema,
  timestampSchema,
} from './common.js'
import type { CronJob } from './cron.js'
import { engineNameSchema } from './engines.js'
import { taskDeliveryOverrideSchema } from './scmStatus.js'
import { taskIntentSchema } from './taskWorkspacePrimitives.js'

/**
 * Vibe Flow（Scenario Flow）跨机声明式自动化编排协议。
 *
 * 向下兼容既有单机 `CronJob`（映射为单步 `dispatch_task` Flow），
 * 并扩展支持跨设备并行扇出、零 Token 预检、`remote_check`、Bot 汇总以及 `AttentionGate` 降噪。
 */

export const WORKSPACE_BOT_FLOWS_PREFIX = 'bots.flows.'

export function botFlowsNs2Key(botId: string): string {
  return `${WORKSPACE_BOT_FLOWS_PREFIX}${botId}`
}

export const FLOW_EVENT_TRIGGERS = [
  'git_push',
  'ci_failed',
  'task_merged',
  'device_offline',
  'device_online',
  'manual',
] as const
export type FlowEventTrigger = (typeof FLOW_EVENT_TRIGGERS)[number]
export const flowEventTriggerSchema = z.enum(FLOW_EVENT_TRIGGERS)

export const GITHUB_ISSUE_EVENTS = ['opened', 'labeled', 'commented', 'assigned'] as const
export type GitHubIssueEvent = (typeof GITHUB_ISSUE_EVENTS)[number]
export const githubIssueEventSchema = z.enum(GITHUB_ISSUE_EVENTS)

export const GITHUB_WORKFLOW_RUN_CONCLUSIONS = [
  'failure',
  'cancelled',
  'timed_out',
  'startup_failure',
  'action_required',
] as const
export type GitHubWorkflowRunConclusion = (typeof GITHUB_WORKFLOW_RUN_CONCLUSIONS)[number]
export const githubWorkflowRunConclusionSchema = z.enum(GITHUB_WORKFLOW_RUN_CONCLUSIONS)

export const GITHUB_WORKFLOW_RUN_EVENTS = [
  'push',
  'workflow_dispatch',
  'schedule',
  'release',
  'pull_request',
] as const
export type GitHubWorkflowRunEvent = (typeof GITHUB_WORKFLOW_RUN_EVENTS)[number]
export const githubWorkflowRunEventSchema = z.enum(GITHUB_WORKFLOW_RUN_EVENTS)

export const githubWorkflowRunAutoRerunSchema = z
  .object({
    enabled: z.boolean().default(false),
    maxRetriesPerRun: z.number().int().min(1).max(2).default(1),
    cooldownSec: z.number().int().min(60).max(3600).default(300),
  })
  .strict()
export type GitHubWorkflowRunAutoRerun = z.infer<typeof githubWorkflowRunAutoRerunSchema>

export const githubRepoTriggerSourceSchema = z.union([
  z
    .object({
      projectPath: filePathSchema,
      deviceId: nonEmptyStringSchema.max(128).optional(),
    })
    .strict(),
  z
    .object({
      accountId: nonEmptyStringSchema.max(128),
      owner: nonEmptyStringSchema.max(128),
      repo: nonEmptyStringSchema.max(128),
    })
    .strict(),
])
export type GitHubRepoTriggerSource = z.infer<typeof githubRepoTriggerSourceSchema>
export const githubIssueTriggerSourceSchema = githubRepoTriggerSourceSchema
export type GitHubIssueTriggerSource = GitHubRepoTriggerSource

export const flowTriggerSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('schedule'),
      /** 标准 5 段 cron 表达式（分 时 日 月 周）。 */
      expr: nonEmptyStringSchema.max(128),
      timezone: nonEmptyStringSchema.max(64).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('event'),
      on: flowEventTriggerSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('metric_threshold'),
      metric: z.enum(['cpu', 'mem', 'disk']),
      op: z.enum(['>', '>=']),
      value: z.number().min(0).max(100),
      durationSec: z.number().int().min(10).max(86_400),
    })
    .strict(),
  z
    .object({
      kind: z.literal('github_issue'),
      source: githubRepoTriggerSourceSchema,
      events: z.array(githubIssueEventSchema).min(1).max(4),
      labelFilter: z.array(nonEmptyStringSchema.max(64)).max(32).optional(),
      requireMaintainerLabel: z.boolean().optional(),
      includeComments: z.boolean().optional(),
      pollIntervalSec: z.number().int().min(60).max(3600).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('github_workflow_run'),
      source: githubRepoTriggerSourceSchema,
      branches: z.array(nonEmptyStringSchema.max(128)).min(1).max(16).default(['master', 'main']),
      workflows: z.array(nonEmptyStringSchema.max(256)).max(32).optional(),
      conclusions: z
        .array(githubWorkflowRunConclusionSchema)
        .min(1)
        .max(5)
        .default(['failure', 'timed_out']),
      events: z
        .array(githubWorkflowRunEventSchema)
        .min(1)
        .max(5)
        .default(['push', 'workflow_dispatch', 'schedule']),
      pollIntervalSec: z.number().int().min(60).max(3600).default(180),
      includeFailedJobLogs: z.boolean().default(true),
      maxFailedJobs: z.number().int().min(1).max(5).default(3),
      autoRerunTransient: githubWorkflowRunAutoRerunSchema.optional(),
    })
    .strict(),
])
export type FlowTrigger = z.infer<typeof flowTriggerSchema>

export const flowPreflightTargetSchema = z.union([
  z.literal('all_devices'),
  z.literal('any_device'),
  z.literal('all_scoped_devices').transform(() => 'all_devices' as const),
  z.literal('any_scoped_device').transform(() => 'any_device' as const),
  z.object({ deviceId: nonEmptyStringSchema.max(128) }).strict(),
])
export type FlowPreflightTarget = z.infer<typeof flowPreflightTargetSchema>

export const flowPreflightGateSchema = z.object({
  target: flowPreflightTargetSchema.default('any_device'),
  requireGitChangesSinceLastRun: z.boolean().optional(),
  requireDirChangesSinceLastRun: z.boolean().optional(),
  command: nonEmptyStringSchema.max(1024).optional(),
  commandTriggerOn: z.enum(['non_zero', 'zero']).optional(),
  timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
})
export type FlowPreflightGate = z.infer<typeof flowPreflightGateSchema>

export const flowInputGuardSchema = z
  .object({
    maxInputChars: z.number().int().min(500).max(64_000).optional(),
    /** 硬性防绕过：禁止对外部不可信内容自动写入或自动批准。 */
    allowAutoWriteOnUntrusted: z.literal(false).optional(),
  })
  .strict()
export type FlowInputGuard = z.infer<typeof flowInputGuardSchema>

export const FLOW_APPROVAL_MODES = ['report_only', 'manual', 'auto_if_trusted'] as const
export type FlowApprovalMode = (typeof FLOW_APPROVAL_MODES)[number]
export const flowApprovalModeSchema = z.enum(FLOW_APPROVAL_MODES)

export const FLOW_PUBLIC_WRITE_MODES = ['disabled', 'draft_for_approval'] as const
export type FlowPublicWriteMode = (typeof FLOW_PUBLIC_WRITE_MODES)[number]

export const STAGING_DRAFT_KINDS = ['comment', 'add_labels', 'remove_labels', 'close_issue'] as const
export type StagingDraftKind = (typeof STAGING_DRAFT_KINDS)[number]

export const STAGING_DRAFT_STATUSES = ['staged', 'approved_sent', 'discarded'] as const
export type StagingDraftStatus = (typeof STAGING_DRAFT_STATUSES)[number]

/** Magpie 风格公开写回草稿：禁止自动外发，统一沉淀为草稿等待人工勾选确认后由 Broker 确定性发出。 */
export const flowStagingDraftSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    kind: z.enum(STAGING_DRAFT_KINDS),
    platform: z.enum(['github', 'gitlab']).default('github'),
    targetRef: nonEmptyStringSchema.max(256),
    body: z.string().max(8000).optional(),
    labels: z.array(nonEmptyStringSchema.max(64)).max(20).optional(),
    status: z.enum(STAGING_DRAFT_STATUSES).default('staged'),
    createdAt: timestampSchema.optional(),
    approvedAt: timestampSchema.optional(),
  })
  .strict()
export type FlowStagingDraft = z.infer<typeof flowStagingDraftSchema>

/** 人工编辑后的 Staging Draft 覆写项（仅允许修改正文与标签，禁止篡改目标与类型）。 */
export const stagingDraftEditSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    body: z.string().max(8000).optional(),
    labels: z.array(nonEmptyStringSchema.max(64)).max(20).optional(),
  })
  .strict()
export type StagingDraftEdit = z.infer<typeof stagingDraftEditSchema>

export const flowAutoRepairGuardrailsSchema = z
  .object({
    maxConsecutiveAutoRepairs: z.number().int().min(1).max(10).optional(),
    signatureCooldownHours: z.number().int().min(0).max(168).optional(),
    maxActivePerRepo: z.number().int().min(1).max(10).optional(),
  })
  .strict()
export type FlowAutoRepairGuardrails = z.infer<typeof flowAutoRepairGuardrailsSchema>

export const DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS: Required<FlowAutoRepairGuardrails> = {
  maxConsecutiveAutoRepairs: 2,
  signatureCooldownHours: 24,
  maxActivePerRepo: 1,
}

export const flowApprovalPolicySchema = z
  .object({
    mode: flowApprovalModeSchema.default('manual'),
    maxAutoDispatchesPerDay: z.number().int().min(1).max(100).optional(),
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    publicWriteMode: z.enum(FLOW_PUBLIC_WRITE_MODES).optional(),
    autoRepairGuardrails: flowAutoRepairGuardrailsSchema.optional(),
  })
  .strict()
export type FlowApprovalPolicy = z.infer<typeof flowApprovalPolicySchema>

export const flowTargetSelectorSchema = z.union([
  z.literal('all_devices'),
  z.literal('any_device'),
  z.literal('all_scoped_devices').transform(() => 'all_devices' as const),
  z.literal('any_scoped_device').transform(() => 'any_device' as const),
  z
    .object({
      deviceId: nonEmptyStringSchema.max(128),
      projectPath: filePathSchema.optional(),
    })
    .strict(),
  z
    .object({ tag: nonEmptyStringSchema.max(64) })
    .strict()
    .transform(() => 'all_devices' as const),
])
export type FlowTargetSelector = z.infer<typeof flowTargetSelectorSchema>

export const flowStepDispatchTaskSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    kind: z.literal('dispatch_task'),
    target: flowTargetSelectorSchema,
    mode: z.enum(['readonly_scout', 'worktree_task']).default('readonly_scout'),
    taskIntent: taskIntentSchema.optional(),
    engine: engineNameSchema,
    model: nonEmptyStringSchema.max(200).optional(),
    promptTemplate: nonEmptyStringSchema.max(16_000),
    parallel: z.boolean().optional(),
    awaitCompletion: z.boolean().optional(),
    autoRecycleWorktree: z.boolean().optional(),
  })
  .strict()

export const flowStepRemoteCheckSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    kind: z.literal('remote_check'),
    target: z.union([
      flowPreflightTargetSchema,
      z
        .object({ tag: nonEmptyStringSchema.max(64) })
        .strict()
        .transform(() => 'all_devices' as const),
    ]),
    command: nonEmptyStringSchema.max(1024),
    timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
  })
  .strict()

export const flowStepBotSynthesizeSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    kind: z.literal('bot_synthesize'),
    promptTemplate: nonEmptyStringSchema.max(16_000),
    outputSchema: z.enum(['report', 'findings', 'decision_request']).default('report'),
  })
  .strict()

export const flowStepSchema = z.discriminatedUnion('kind', [
  flowStepDispatchTaskSchema,
  flowStepRemoteCheckSchema,
  flowStepBotSynthesizeSchema,
])
export type FlowStep = z.infer<typeof flowStepSchema>

export const FLOW_NOTIFY_WHEN = [
  'always',
  'on_anomaly_or_finding',
  'on_failure_only',
  'never_silent_log',
] as const
export type FlowNotifyWhen = (typeof FLOW_NOTIFY_WHEN)[number]

export const FLOW_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const
export type FlowSeverity = (typeof FLOW_SEVERITIES)[number]

export const flowAttentionGateSchema = z
  .object({
    notifyWhen: z.enum(FLOW_NOTIFY_WHEN).default('on_anomaly_or_finding'),
    minSeverity: z.enum(FLOW_SEVERITIES).optional(),
    dedupeCooldownMinutes: z.number().int().min(0).max(10_080).optional(),
    recordDigestOnSilent: z.boolean().optional(),
  })
  .strict()
export type FlowAttentionGate = z.infer<typeof flowAttentionGateSchema>

export const DEFAULT_FLOW_ATTENTION_GATE: FlowAttentionGate = {
  notifyWhen: 'on_anomaly_or_finding',
  minSeverity: 'medium',
  dedupeCooldownMinutes: 60,
  recordDigestOnSilent: true,
}

export const flowGuardrailsSchema = z
  .object({
    maxConcurrent: z.number().int().min(1).max(4).default(1),
    maxConsecutiveFailures: z.number().int().min(1).max(10).default(3),
    timeoutMs: z.number().int().min(10_000).max(3_600_000).default(900_000),
  })
  .strict()
export type FlowGuardrails = z.infer<typeof flowGuardrailsSchema>

export const DEFAULT_FLOW_GUARDRAILS: FlowGuardrails = {
  maxConcurrent: 1,
  maxConsecutiveFailures: 3,
  timeoutMs: 900_000,
}

export const FLOW_CREATED_BY = ['user', 'bot_conversation', 'cron_migration'] as const
export type FlowCreatedBy = (typeof FLOW_CREATED_BY)[number]

export const scenarioFlowSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    botId: botIdSchema,
    name: nonEmptyStringSchema.max(120),
    description: z.string().max(1000).default(''),
    enabled: z.boolean(),
    sourceTrust: sourceTrustSchema.default('trusted'),
    trigger: flowTriggerSchema,
    preflight: flowPreflightGateSchema.optional(),
    inputGuard: flowInputGuardSchema.optional(),
    steps: z.array(flowStepSchema).min(1).max(16),
    approvalPolicy: flowApprovalPolicySchema.optional(),
    attentionGate: flowAttentionGateSchema.default(DEFAULT_FLOW_ATTENTION_GATE),
    guardrails: flowGuardrailsSchema.default(DEFAULT_FLOW_GUARDRAILS),
    createdBy: z.enum(FLOW_CREATED_BY).default('user'),
    version: z.number().int().min(1).default(1),
    updatedAt: z.number().int().nonnegative(),
    /** 运行态统计字段（本地持久化，可选同步） */
    lastRunAt: z.number().int().nonnegative().optional(),
    lastHeadSha: nonEmptyStringSchema.max(128).optional(),
    lastStatus: z.enum(['completed', 'silent', 'skipped', 'notified', 'failed', 'timed_out']).optional(),
    lastSummary: z.string().max(1000).optional(),
    consecutiveFailures: z.number().int().nonnegative().default(0),
    pausedReason: z.string().max(500).optional(),
    silentCount: z.number().int().nonnegative().default(0),
  })
  .strict()
export type ScenarioFlow = z.infer<typeof scenarioFlowSchema>
export type UnifiedFlow = ScenarioFlow

export const scenarioFlowUpsertInputSchema = z
  .object({
    id: nonEmptyStringSchema.max(64).optional(),
    name: nonEmptyStringSchema.max(120),
    description: z.string().max(1000).optional(),
    enabled: z.boolean().default(true),
    sourceTrust: sourceTrustSchema.default('trusted'),
    trigger: flowTriggerSchema,
    preflight: flowPreflightGateSchema.optional(),
    inputGuard: flowInputGuardSchema.optional(),
    steps: z.array(flowStepSchema).min(1).max(16),
    approvalPolicy: flowApprovalPolicySchema.optional(),
    attentionGate: flowAttentionGateSchema.optional(),
    guardrails: flowGuardrailsSchema.optional(),
    createdBy: z.enum(FLOW_CREATED_BY).optional(),
  })
  .strict()
export type ScenarioFlowUpsertInput = z.infer<typeof scenarioFlowUpsertInputSchema>
export type UnifiedFlowUpsertInput = ScenarioFlowUpsertInput

export const botFlowsRecordSchema = z
  .object({
    version: z.literal(1),
    botId: botIdSchema,
    flows: z.array(scenarioFlowSchema).max(100),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
export type BotFlowsRecord = z.infer<typeof botFlowsRecordSchema>

export const flowStepResultSchema = z
  .object({
    stepId: nonEmptyStringSchema.max(64),
    kind: z.enum(['dispatch_task', 'remote_check', 'bot_synthesize']),
    status: z.enum(['ok', 'failed', 'skipped']),
    summary: z.string().max(4000),
    outputs: z
      .array(
        z
          .object({
            deviceId: nonEmptyStringSchema.max(128).optional(),
            projectPath: filePathSchema.optional(),
            exitCode: z.number().int().optional(),
            chatId: nonEmptyStringSchema.max(64).optional(),
            stdout: z.string().max(8000).optional(),
            stderr: z.string().max(4000).optional(),
            error: z.string().max(2000).optional(),
          })
          .strict(),
      )
      .optional(),
    durationMs: z.number().int().nonnegative(),
  })
  .strict()
export type FlowStepResult = z.infer<typeof flowStepResultSchema>

export const FLOW_ATTENTION_OUTCOMES = [
  'notify',
  'silent',
  'suppressed_cooldown',
  'deferred_quiet_hours',
] as const
export type FlowAttentionOutcome = (typeof FLOW_ATTENTION_OUTCOMES)[number]

const scenarioFlowRunRecordObjectSchema = z
  .object({
    runId: nonEmptyStringSchema.max(64),
    flowId: nonEmptyStringSchema.max(64),
    botId: botIdSchema,
    triggerSource: z.enum(['schedule', 'event', 'metric', 'manual', 'github_issue', 'github_workflow_run']),
    status: z.enum(['running', 'completed', 'silent', 'skipped', 'notified', 'failed', 'timed_out']),
    startedAt: timestampSchema,
    finishedAt: timestampSchema.optional(),
    durationMs: z.number().int().nonnegative().optional(),
    preflightReason: z.string().max(500).optional(),
    stepResults: z.array(flowStepResultSchema).default([]),
    severity: z.enum(FLOW_SEVERITIES).optional(),
    anomalyDetected: z.boolean().optional(),
    fingerprint: z.string().max(128).optional(),
    attentionOutcome: z.enum(FLOW_ATTENTION_OUTCOMES).optional(),
    createdPlanTaskIds: z.array(nonEmptyStringSchema.max(64)).max(50).optional(),
    autoDispatchedTaskIds: z.array(nonEmptyStringSchema.max(64)).max(50).optional(),
    sourceTrust: sourceTrustSchema.optional(),
    taintSources: z.array(nonEmptyStringSchema.max(128)).max(50).optional(),
    guardBlocks: z.array(nonEmptyStringSchema.max(256)).max(50).optional(),
    downgradedReason: z.string().max(500).optional(),
    summary: z.string().max(2000).optional(),
    error: z.string().max(2000).optional(),
  })
  .strict()

export const scenarioFlowRunRecordSchema = z.preprocess(raw => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw
  const record = raw as Record<string, unknown>
  if (!('trustTier' in record)) return raw
  const { trustTier, ...rest } = record
  if (rest['sourceTrust'] !== undefined) return rest
  const migrated = parseLegacySourceTrust(trustTier)
  return migrated !== undefined ? { ...rest, sourceTrust: migrated } : raw
}, scenarioFlowRunRecordObjectSchema)
export type ScenarioFlowRunRecord = z.infer<typeof scenarioFlowRunRecordSchema>
export type UnifiedFlowRunRecord = ScenarioFlowRunRecord

export const flowRemoteCheckBodySchema = z
  .object({
    command: nonEmptyStringSchema.max(1024),
    cwd: filePathSchema.optional(),
    timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
    callerBotId: botIdSchema.optional(),
  })
  .strict()
export type FlowRemoteCheckBody = z.infer<typeof flowRemoteCheckBodySchema>

export const flowRemoteCheckResponseSchema = z
  .object({
    exitCode: z.number().int(),
    stdout: z.string(),
    stderr: z.string(),
    durationMs: z.number().int().nonnegative(),
  })
  .strict()
export type FlowRemoteCheckResponse = z.infer<typeof flowRemoteCheckResponseSchema>

/** 严重度排序权重，便于 AttentionGate 比较。 */
export function flowSeverityRank(severity: FlowSeverity | BotNotifySeverity): number {
  switch (severity) {
    case 'low':
      return 1
    case 'medium':
      return 2
    case 'high':
      return 3
    case 'critical':
      return 4
  }
}

/** 检测 Flow 定义中是否包含自定义 Shell 命令（用于审批与 Origin Gate 门禁）。 */
export function flowContainsShellCommand(
  flow: Pick<ScenarioFlowUpsertInput, 'preflight' | 'steps'>,
): boolean {
  if (flow.preflight?.command !== undefined && flow.preflight.command.trim().length > 0) {
    return true
  }
  return flow.steps.some(step => step.kind === 'remote_check')
}

/**
 * 将既有单机 `CronJob` 无损映射为对应 `bot:host:<deviceId>` 的单步 `ScenarioFlow`。
 */
export function cronJobToScenarioFlow(
  job: CronJob,
  botId: string,
  hostDeviceId: string,
): ScenarioFlow {
  const trigger: FlowTrigger =
    job.trigger.kind === 'schedule'
      ? {
          kind: 'schedule',
          expr: job.trigger.expr,
          ...(job.trigger.timezone !== undefined ? { timezone: job.trigger.timezone } : {}),
        }
      : {
          kind: 'event',
          on: job.trigger.on,
        }

  const preflight: FlowPreflightGate | undefined =
    job.gate !== undefined
      ? {
          target: { deviceId: hostDeviceId },
          ...(job.gate.requireGitChangesSinceLastRun !== undefined
            ? { requireGitChangesSinceLastRun: job.gate.requireGitChangesSinceLastRun }
            : {}),
          ...(job.gate.requireDirChangesSinceLastRun !== undefined
            ? { requireDirChangesSinceLastRun: job.gate.requireDirChangesSinceLastRun }
            : {}),
          ...(job.gate.command !== undefined ? { command: job.gate.command } : {}),
          ...(job.gate.commandTriggerOn !== undefined
            ? { commandTriggerOn: job.gate.commandTriggerOn }
            : {}),
          ...(job.gate.timeoutMs !== undefined ? { timeoutMs: job.gate.timeoutMs } : {}),
        }
      : undefined

  const isWorktreeTask = job.action.mode === 'task'
  const step: FlowStep = {
    id: 'step-1',
    kind: 'dispatch_task',
    target: {
      deviceId: hostDeviceId,
      ...(job.scope.kind === 'project' ? { projectPath: job.scope.projectPath } : {}),
    },
    mode: isWorktreeTask ? 'worktree_task' : 'readonly_scout',
    engine: job.action.engine,
    ...(job.action.model !== undefined ? { model: job.action.model } : {}),
    promptTemplate: job.action.promptTemplate,
    awaitCompletion: true,
    ...(!isWorktreeTask ? { autoRecycleWorktree: true } : {}),
  }

  const approvalPolicy: FlowApprovalPolicy = {
    mode:
      job.action.mode === 'report_only'
        ? 'report_only'
        : job.action.mode === 'task'
          ? 'auto_if_trusted'
          : 'manual',
  }

  const notifyWhen: FlowNotifyWhen =
    job.action.mode === 'report_only'
      ? 'always'
      : job.action.mode === 'plan'
        ? 'on_anomaly_or_finding'
        : 'on_failure_only'

  const updatedMs = Date.parse(job.updatedAt)
  const lastRunMs = job.lastRunAt !== undefined ? Date.parse(job.lastRunAt) : undefined

  return {
    id: `cron_${job.id}`,
    botId,
    name: job.name,
    description: job.description ?? '',
    enabled: job.enabled,
    sourceTrust: 'trusted',
    trigger,
    ...(preflight !== undefined ? { preflight } : {}),
    steps: [step],
    approvalPolicy,
    attentionGate: {
      notifyWhen,
      minSeverity: 'medium',
      dedupeCooldownMinutes: 60,
      recordDigestOnSilent: true,
    },
    guardrails: {
      maxConcurrent: job.guardrails.maxConcurrent,
      maxConsecutiveFailures: job.guardrails.maxConsecutiveFailures,
      timeoutMs: job.guardrails.timeoutMs,
    },
    createdBy: 'cron_migration',
    version: 1,
    updatedAt: Number.isFinite(updatedMs) ? updatedMs : Date.now(),
    ...(lastRunMs !== undefined && Number.isFinite(lastRunMs) ? { lastRunAt: lastRunMs } : {}),
    ...(job.lastHeadSha !== undefined ? { lastHeadSha: job.lastHeadSha } : {}),
    ...(job.lastSummary !== undefined ? { lastSummary: job.lastSummary } : {}),
    consecutiveFailures: job.consecutiveFailures ?? 0,
    ...(job.pausedReason !== undefined ? { pausedReason: job.pausedReason } : {}),
    silentCount: 0,
  }
}
