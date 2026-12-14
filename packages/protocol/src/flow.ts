import { z } from 'zod'

import { botIdSchema, botTagSchema, type BotNotifySeverity } from './bot.js'
import { filePathSchema, nonEmptyStringSchema, timestampSchema } from './common.js'
import type { CronJob } from './cron.js'
import { engineNameSchema } from './engines.js'
import { taskDeliveryOverrideSchema } from './scmStatus.js'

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

export const githubIssueTriggerSourceSchema = z.union([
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
export type GitHubIssueTriggerSource = z.infer<typeof githubIssueTriggerSourceSchema>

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
      source: githubIssueTriggerSourceSchema,
      events: z.array(githubIssueEventSchema).min(1).max(4),
      labelFilter: z.array(nonEmptyStringSchema.max(64)).max(32).optional(),
      requireMaintainerLabel: z.boolean().optional(),
      includeComments: z.boolean().optional(),
      pollIntervalSec: z.number().int().min(60).max(3600).optional(),
    })
    .strict(),
])
export type FlowTrigger = z.infer<typeof flowTriggerSchema>

export const flowPreflightTargetSchema = z.union([
  z.literal('all_scoped_devices'),
  z.literal('any_scoped_device'),
  z.object({ deviceId: nonEmptyStringSchema.max(128) }).strict(),
])
export type FlowPreflightTarget = z.infer<typeof flowPreflightTargetSchema>

export const flowPreflightGateSchema = z
  .object({
    target: flowPreflightTargetSchema.default('any_scoped_device'),
    requireGitChangesSinceLastRun: z.boolean().optional(),
    requireDirChangesSinceLastRun: z.boolean().optional(),
    sessionReview: z.boolean().optional(),
    command: nonEmptyStringSchema.max(1024).optional(),
    commandTriggerOn: z.enum(['non_zero', 'zero']).optional(),
    timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
  })
  .strict()
export type FlowPreflightGate = z.infer<typeof flowPreflightGateSchema>

export const FLOW_MIN_AUTHOR_TIERS = [
  'maintainer_only',
  'contributor_or_above',
  'any_with_taint',
] as const
export type FlowMinAuthorTier = (typeof FLOW_MIN_AUTHOR_TIERS)[number]
export const flowMinAuthorTierSchema = z.enum(FLOW_MIN_AUTHOR_TIERS)

export const FLOW_TRUST_TIERS = ['T0', 'T1', 'T2'] as const
export type FlowTrustTier = (typeof FLOW_TRUST_TIERS)[number]
export const flowTrustTierSchema = z.enum(FLOW_TRUST_TIERS)

export const flowInputGuardSchema = z
  .object({
    minAuthorTier: flowMinAuthorTierSchema.default('maintainer_only'),
    trustedAuthors: z.array(nonEmptyStringSchema.max(64)).max(100).optional(),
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

export const FLOW_PUBLIC_WRITE_ACTIONS = [
  'issue_comment',
  'add_labels',
  'remove_labels',
  'close_issue',
] as const
export type FlowPublicWriteAction = (typeof FLOW_PUBLIC_WRITE_ACTIONS)[number]
export const flowPublicWriteActionSchema = z.enum(FLOW_PUBLIC_WRITE_ACTIONS)

export const FLOW_PUBLIC_WRITE_DRAFT_STATUSES = [
  'staged',
  'approved',
  'published',
  'discarded',
  'blocked',
] as const
export type FlowPublicWriteDraftStatus = (typeof FLOW_PUBLIC_WRITE_DRAFT_STATUSES)[number]
export const flowPublicWriteDraftStatusSchema = z.enum(FLOW_PUBLIC_WRITE_DRAFT_STATUSES)

export const flowPublicWriteTargetSchema = z
  .object({
    owner: nonEmptyStringSchema.max(128),
    repo: nonEmptyStringSchema.max(128),
    issueNumber: z.number().int().positive(),
    accountId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()
export type FlowPublicWriteTarget = z.infer<typeof flowPublicWriteTargetSchema>

/**
 * Magpie 风格 Staging Draft 公开写回草稿契约：
 * 禁止 Flow 自动向外部平台发评论/贴标/关单，统一沉淀为草稿附着在 Proposal / 确认卡中，
 * 仅在人工显式确认后由 Broker 确定性发出。
 */
export const flowPublicWriteDraftSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    platform: z.literal('github'),
    action: flowPublicWriteActionSchema,
    target: flowPublicWriteTargetSchema,
    body: z.string().max(16_000).optional(),
    labels: z.array(nonEmptyStringSchema.max(64)).max(20).optional(),
    status: flowPublicWriteDraftStatusSchema,
    createdAt: timestampSchema,
    approvedAt: timestampSchema.optional(),
    approvedBy: nonEmptyStringSchema.max(128).optional(),
    publishedAt: timestampSchema.optional(),
    publishedUrl: z.string().max(512).optional(),
    blockedReason: z.string().max(500).optional(),
    sourceFlowId: nonEmptyStringSchema.max(64).optional(),
    sourceRunId: nonEmptyStringSchema.max(64).optional(),
    sourceProposalId: nonEmptyStringSchema.max(64).optional(),
  })
  .strict()
export type FlowPublicWriteDraft = z.infer<typeof flowPublicWriteDraftSchema>

export const flowApprovalPolicySchema = z
  .object({
    mode: flowApprovalModeSchema.default('manual'),
    maxAutoDispatchesPerDay: z.number().int().min(1).max(100).optional(),
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    publicWriteMode: z.enum(FLOW_PUBLIC_WRITE_MODES).optional(),
  })
  .strict()
export type FlowApprovalPolicy = z.infer<typeof flowApprovalPolicySchema>

export const flowTargetDeviceOrTagSchema = z.union([
  z
    .object({
      deviceId: nonEmptyStringSchema.max(128),
      projectPath: filePathSchema.optional(),
    })
    .strict(),
  z
    .object({
      tag: botTagSchema,
    })
    .strict(),
])
export type FlowTargetSelector = z.infer<typeof flowTargetDeviceOrTagSchema>

export const flowStepDispatchTaskSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    kind: z.literal('dispatch_task'),
    target: flowTargetDeviceOrTagSchema,
    mode: z.enum(['readonly_scout', 'worktree_task']).default('readonly_scout'),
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
      z.object({ deviceId: nonEmptyStringSchema.max(128) }).strict(),
      z.object({ tag: botTagSchema }).strict(),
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
    outputSchema: z.enum(['report', 'proposals', 'decision_request']).default('report'),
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
  'on_anomaly_or_proposal',
  'on_failure_only',
  'never_silent_log',
] as const
export type FlowNotifyWhen = (typeof FLOW_NOTIFY_WHEN)[number]

export const FLOW_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const
export type FlowSeverity = (typeof FLOW_SEVERITIES)[number]

export const flowAttentionGateSchema = z
  .object({
    notifyWhen: z.enum(FLOW_NOTIFY_WHEN).default('on_anomaly_or_proposal'),
    minSeverity: z.enum(FLOW_SEVERITIES).optional(),
    dedupeCooldownMinutes: z.number().int().min(0).max(10_080).optional(),
    recordDigestOnSilent: z.boolean().optional(),
  })
  .strict()
export type FlowAttentionGate = z.infer<typeof flowAttentionGateSchema>

export const DEFAULT_FLOW_ATTENTION_GATE: FlowAttentionGate = {
  notifyWhen: 'on_anomaly_or_proposal',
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

export const FLOW_CREATED_BY = ['user', 'bot_conversation', 'session_review', 'cron_migration'] as const
export type FlowCreatedBy = (typeof FLOW_CREATED_BY)[number]

export const scenarioFlowSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    botId: botIdSchema,
    name: nonEmptyStringSchema.max(120),
    description: z.string().max(1000).default(''),
    enabled: z.boolean(),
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

export const scenarioFlowRunRecordSchema = z
  .object({
    runId: nonEmptyStringSchema.max(64),
    flowId: nonEmptyStringSchema.max(64),
    botId: botIdSchema,
    triggerSource: z.enum(['schedule', 'event', 'metric', 'manual', 'github_issue']),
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
    proposalIds: z.array(nonEmptyStringSchema.max(64)).max(50).optional(),
    autoDispatchedProposalIds: z.array(nonEmptyStringSchema.max(64)).max(50).optional(),
    trustTier: flowTrustTierSchema.optional(),
    taintSources: z.array(nonEmptyStringSchema.max(128)).max(50).optional(),
    guardBlocks: z.array(nonEmptyStringSchema.max(256)).max(50).optional(),
    downgradedReason: z.string().max(500).optional(),
    summary: z.string().max(2000).optional(),
    error: z.string().max(2000).optional(),
  })
  .strict()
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

export const sessionReviewSuggestionStatusSchema = z.enum(['pending', 'applied', 'dismissed'])
export type SessionReviewSuggestionStatus = z.infer<typeof sessionReviewSuggestionStatusSchema>

const sessionReviewPersistenceFields = {
  status: sessionReviewSuggestionStatusSchema.optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  resolvedAt: z.string().optional(),
  source: z.enum(['idle', 'manual']).optional(),
}

export const sessionReviewSuggestionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('memory_update'),
      title: nonEmptyStringSchema.max(120),
      rationale: nonEmptyStringSchema.max(1000),
      memoryAddition: nonEmptyStringSchema.max(2000),
      fingerprint: nonEmptyStringSchema.max(128),
      ...sessionReviewPersistenceFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('flow_proposal'),
      title: nonEmptyStringSchema.max(120),
      rationale: nonEmptyStringSchema.max(1000),
      draftFlow: scenarioFlowUpsertInputSchema,
      fingerprint: nonEmptyStringSchema.max(128),
      ...sessionReviewPersistenceFields,
    })
    .strict(),
])
export type SessionReviewSuggestion = z.infer<typeof sessionReviewSuggestionSchema>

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
          ...(job.gate.sessionReview !== undefined
            ? { sessionReview: job.gate.sessionReview }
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
      : job.action.mode === 'proposal'
        ? 'on_anomaly_or_proposal'
        : 'on_failure_only'

  const updatedMs = Date.parse(job.updatedAt)
  const lastRunMs = job.lastRunAt !== undefined ? Date.parse(job.lastRunAt) : undefined

  return {
    id: `cron_${job.id}`,
    botId,
    name: job.name,
    description: job.description ?? '',
    enabled: job.enabled,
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
