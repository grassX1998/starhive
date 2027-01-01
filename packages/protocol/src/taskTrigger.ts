import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  timestampSchema,
} from './common.js'
import { engineNameSchema } from './engines.js'
import { taskDeliveryOverrideSchema } from './scmStatus.js'
import {
  taskIntentSchema,
  taskPromoteTargetModeSchema,
  taskPromoteUncommittedStrategySchema,
  taskRecyclePolicySchema,
} from './task.js'
import { taskCreateWorkspaceModeSchema } from './taskWorkspace.js'

/**
 * Broker 原生 Task 实例级联动与一次性延迟调度协议（taskTrigger.v1）。
 *
 * 与周期性 Cron / ScenarioFlow 并列互补：
 * - 聚焦具体 Task 实例生命周期的一次性事件依赖（`task_event`）、多任务汇聚（`task_barrier`）与延迟定时（`timer`）；
 * - 支持确定性直接动作（0-Token）与唤醒 Bot 决策（`wake_bot`）双模式；
 * - 支持事件轮次受控链式创建（仅 `wake_bot` 且 `chainDepth <= MAX_TASK_TRIGGER_CHAIN_DEPTH`）。
 */

export const MAX_TASK_TRIGGER_CHAIN_DEPTH = 2
export const MAX_PENDING_TASK_TRIGGERS = 50
export const MAX_TASK_BARRIER_TARGETS = 10
export const MIN_TASK_TRIGGER_DELAY_SECONDS = 5
export const DEFAULT_TASK_TRIGGER_GRACE_SECONDS = 1800
export const DEFAULT_TASK_TRIGGER_EXPIRES_HOURS = 168

export const MAX_SELF_WAKEUPS_PENDING_PER_TASK = 2
export const MAX_SELF_WAKEUPS_TOTAL_PER_TASK = 6
export const MIN_SELF_WAKEUP_DELAY_SECONDS = 30
export const MAX_SELF_WAKEUP_DELAY_SECONDS = 86_400
export const MIN_NODE_VERSION_TIMEOUT_SECONDS = 60
export const DEFAULT_NODE_VERSION_TIMEOUT_SECONDS = 900
export const MAX_SUBTASK_ALERT_REARMS = 5

export const TASK_TRIGGER_CATEGORIES = [
  'host',
  'orchestrator',
  'subtask_terminal',
  'subtask_alert',
  'self_wakeup',
] as const
export const taskTriggerCategorySchema = z.enum(TASK_TRIGGER_CATEGORIES)
export type TaskTriggerCategory = z.infer<typeof taskTriggerCategorySchema>

export const TASK_TRIGGER_EVENTS = [
  'completed',
  'pr_merged',
  'ci_passed',
  'ci_failed',
  'error',
  'decision_needed',
  'delivery_paused',
  'copy_applied',
  'archived',
] as const
export const taskTriggerEventSchema = z.enum(TASK_TRIGGER_EVENTS)
export type TaskTriggerEvent = z.infer<typeof taskTriggerEventSchema>

export const TASK_TRIGGER_STATUSES = [
  'pending',
  'delayed',
  'firing',
  'fired',
  'failed',
  'cancelled',
  'expired',
] as const
export const taskTriggerStatusSchema = z.enum(TASK_TRIGGER_STATUSES)
export type TaskTriggerStatus = z.infer<typeof taskTriggerStatusSchema>

export const TASK_TRIGGER_MISFIRE_POLICIES = [
  'fire_if_within_grace',
  'fire_immediately',
  'skip_and_notify',
] as const
export const taskTriggerMisfirePolicySchema = z.enum(TASK_TRIGGER_MISFIRE_POLICIES)
export type TaskTriggerMisfirePolicy = z.infer<typeof taskTriggerMisfirePolicySchema>

export const taskTriggerTargetRefSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128).optional(),
    chatId: nonEmptyStringSchema.max(128),
  })
  .strict()
export type TaskTriggerTargetRef = z.infer<typeof taskTriggerTargetRefSchema>

export const taskTriggerBaselineSchema = z
  .object({
    lastSeq: z.number().int().min(0).optional(),
    turnState: nonEmptyStringSchema.max(32).optional(),
    prState: nonEmptyStringSchema.max(32).optional(),
    ciState: nonEmptyStringSchema.max(32).optional(),
    deliveryPhase: nonEmptyStringSchema.max(32).optional(),
    appliedCopyAt: timestampSchema.optional(),
    archived: z.boolean().optional(),
    capturedAt: timestampSchema,
  })
  .strict()
export type TaskTriggerBaseline = z.infer<typeof taskTriggerBaselineSchema>

export const taskTriggerSourceSnapshotSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128).optional(),
    chatId: nonEmptyStringSchema.max(128),
    title: nonEmptyStringSchema.max(200),
    projectPath: nonEmptyStringSchema.max(1024).optional(),
    branch: nonEmptyStringSchema.max(256).optional(),
    baseRef: nonEmptyStringSchema.max(256).optional(),
    event: taskTriggerEventSchema,
    pr: z
      .object({
        number: z.number().int().positive(),
        url: nonEmptyStringSchema.max(1024).optional(),
        state: nonEmptyStringSchema.max(32),
      })
      .strict()
      .optional(),
    ci: z
      .object({
        state: nonEmptyStringSchema.max(32),
        failedSummary: nonEmptyStringSchema.max(500).optional(),
      })
      .strict()
      .optional(),
    delivery: z
      .object({
        phase: nonEmptyStringSchema.max(32),
        pausedReason: z.string().max(400).optional(),
        conflictRounds: z.number().int().min(0).optional(),
        ciFixRounds: z.number().int().min(0).optional(),
      })
      .strict()
      .optional(),
    lastAssistantText: z.string().max(2000).optional(),
    changedFiles: z.array(nonEmptyStringSchema.max(512)).max(30).optional(),
  })
  .strict()
export type TaskTriggerSourceSnapshot = z.infer<typeof taskTriggerSourceSnapshotSchema>

export const taskTriggerBarrierHitSchema = z
  .object({
    event: taskTriggerEventSchema,
    at: timestampSchema,
    snapshot: taskTriggerSourceSnapshotSchema.optional(),
  })
  .strict()
export type TaskTriggerBarrierHit = z.infer<typeof taskTriggerBarrierHitSchema>

export const taskTriggerConditionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('timer'),
      fireAt: timestampSchema,
      misfirePolicy: taskTriggerMisfirePolicySchema.default('fire_if_within_grace'),
      graceSeconds: z.number().int().min(0).max(86_400).default(DEFAULT_TASK_TRIGGER_GRACE_SECONDS),
    })
    .strict(),
  z
    .object({
      kind: z.literal('task_event'),
      target: taskTriggerTargetRefSchema,
      on: z.array(taskTriggerEventSchema).min(1).max(TASK_TRIGGER_EVENTS.length),
      afterDelaySeconds: z.number().int().min(0).max(86_400).optional(),
      baseline: taskTriggerBaselineSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('task_barrier'),
      targets: z.array(taskTriggerTargetRefSchema).min(1).max(MAX_TASK_BARRIER_TARGETS),
      on: z.array(taskTriggerEventSchema).min(1).max(TASK_TRIGGER_EVENTS.length),
      mode: z.enum(['all', 'any']).default('all'),
      afterDelaySeconds: z.number().int().min(0).max(86_400).optional(),
      baselines: z.record(z.string(), taskTriggerBaselineSchema).optional(),
      satisfied: z.record(z.string(), taskTriggerBarrierHitSchema).default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal('node_version'),
      nodeId: nonEmptyStringSchema.max(128).optional(),
      baselineVersion: nonEmptyStringSchema.max(64),
      expectedMinVersion: nonEmptyStringSchema.max(64).optional(),
    })
    .strict(),
])
export type TaskTriggerCondition = z.infer<typeof taskTriggerConditionSchema>

export const taskTriggerActionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('send_to_task'),
      target: taskTriggerTargetRefSchema,
      text: nonEmptyStringSchema.max(16_000),
      delivery: z.enum(['queue', 'steer']).default('queue'),
      includeSourceContext: z.boolean().default(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal('create_task'),
      deviceId: nonEmptyStringSchema.max(128).optional(),
      projectPath: filePathSchema,
      title: nonEmptyStringSchema.max(200),
      prompt: nonEmptyStringSchema.max(16_000),
      baseRef: nonEmptyStringSchema.max(256).optional(),
      branch: nonEmptyStringSchema.max(256).optional(),
      engine: engineNameSchema.optional(),
      model: nonEmptyStringSchema.max(200).optional(),
      workspaceMode: taskCreateWorkspaceModeSchema.optional(),
      taskIntent: taskIntentSchema.optional(),
      notifyOn: z.enum(['terminal', 'every_turn', 'silent']).optional(),
      deliveryOverride: taskDeliveryOverrideSchema.optional(),
      recyclePolicy: taskRecyclePolicySchema.optional(),
      ideaId: nonEmptyStringSchema.max(128).optional(),
      includeSourceContext: z.boolean().default(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal('stop_task'),
      target: taskTriggerTargetRefSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('restart_task'),
      target: taskTriggerTargetRefSchema,
      prompt: nonEmptyStringSchema.max(16_000).optional(),
      delivery: z.enum(['queue', 'steer']).default('queue'),
      includeSourceContext: z.boolean().default(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal('archive_task'),
      target: taskTriggerTargetRefSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('apply_copy'),
      target: taskTriggerTargetRefSchema,
      overwriteConflicts: z.boolean().optional(),
      paths: z.array(nonEmptyStringSchema.max(512)).max(200).optional(),
      autoArchive: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('promote_task'),
      target: taskTriggerTargetRefSchema,
      targetMode: taskPromoteTargetModeSchema.optional(),
      baseRef: nonEmptyStringSchema.max(256).optional(),
      branch: nonEmptyStringSchema.max(256).optional(),
      fetchRemote: z.boolean().default(true),
      deliveryOverride: taskDeliveryOverrideSchema.optional(),
      notifyOn: z.enum(['terminal', 'every_turn', 'silent']).optional(),
      carryUncommitted: z.union([taskPromoteUncommittedStrategySchema, z.literal('drop')]).optional(),
      handoffNotes: nonEmptyStringSchema.max(16_000).optional(),
      message: nonEmptyStringSchema.max(16_000).optional(),
      includeSourceContext: z.boolean().default(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal('wake_bot'),
      instruction: nonEmptyStringSchema.max(16_000),
      includeSourceContext: z.boolean().default(true),
      severity: z.enum(['low', 'medium', 'high']).default('medium'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('wake_orchestrator'),
      orchestratorChatId: nonEmptyStringSchema.max(128),
      orchestratorDeviceId: nonEmptyStringSchema.max(128).optional(),
      instruction: nonEmptyStringSchema.max(16_000),
      includeSourceContext: z.boolean().default(true),
      severity: z.enum(['low', 'medium', 'high']).default('medium'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('wake_mission'),
      missionChatId: nonEmptyStringSchema.max(128),
      stageId: nonEmptyStringSchema.max(64),
      reason: z.string().max(400).optional(),
    })
    .strict(),
])
export type TaskTriggerAction = z.infer<typeof taskTriggerActionSchema>

export const taskTriggerRecordSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    name: nonEmptyStringSchema.max(160),
    status: taskTriggerStatusSchema,
    when: taskTriggerConditionSchema,
    then: taskTriggerActionSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    expiresAt: timestampSchema.optional(),
    onExpire: z.enum(['silent', 'wake_bot', 'send_to_task']).default('wake_bot'),
    delayedUntil: timestampSchema.optional(),
    delayedSnapshots: z.array(taskTriggerSourceSnapshotSchema).optional(),
    retryCount: z.number().int().min(0).max(10).optional(),
    idempotencyKey: nonEmptyStringSchema.max(128).optional(),
    ownerChatId: nonEmptyStringSchema.max(128).optional(),
    category: taskTriggerCategorySchema.optional(),
    subtaskLinkId: nonEmptyStringSchema.max(128).optional(),
    chainId: nonEmptyStringSchema.max(128),
    chainDepth: z.number().int().min(0).max(MAX_TASK_TRIGGER_CHAIN_DEPTH).default(0),
    createdOrigin: z.enum(['user', 'event']).default('user'),
    taintSources: z.array(nonEmptyStringSchema.max(256)).max(50).optional(),
    autoChainDepth: z.number().int().min(0).max(10).optional(),
    firedAt: timestampSchema.optional(),
    cancelReason: z.string().max(400).optional(),
    lastError: z.string().max(1000).optional(),
  })
  .strict()
export type TaskTriggerRecord = z.infer<typeof taskTriggerRecordSchema>

export const taskTriggerRunRecordSchema = z
  .object({
    runId: nonEmptyStringSchema.max(128),
    triggerId: nonEmptyStringSchema.max(128),
    triggerName: nonEmptyStringSchema.max(160),
    outcome: z.enum(['fired', 'failed', 'expired', 'cancelled']),
    at: timestampSchema,
    actionKind: z.enum([
      'send_to_task',
      'create_task',
      'stop_task',
      'restart_task',
      'archive_task',
      'apply_copy',
      'promote_task',
      'wake_bot',
      'wake_orchestrator',
      'wake_mission',
    ]),
    summary: z.string().max(1000),
    affectedChatId: nonEmptyStringSchema.max(128).optional(),
    ownerChatId: nonEmptyStringSchema.max(128).optional(),
    category: taskTriggerCategorySchema.optional(),
    error: z.string().max(1000).optional(),
    chainId: nonEmptyStringSchema.max(128),
    chainDepth: z.number().int().min(0).max(MAX_TASK_TRIGGER_CHAIN_DEPTH),
  })
  .strict()
export type TaskTriggerRunRecord = z.infer<typeof taskTriggerRunRecordSchema>

export function taskTriggerTargetKey(target: TaskTriggerTargetRef): string {
  return target.deviceId !== undefined && target.deviceId.length > 0
    ? `${target.deviceId}:${target.chatId}`
    : target.chatId
}
