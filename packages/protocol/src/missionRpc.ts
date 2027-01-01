import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  timestampSchema,
} from './common.js'
import {
  MAX_MISSION_ACCEPTANCE_CRITERIA,
  MAX_MISSION_STAGES,
  missionAcceptanceCriterionSchema,
  missionBudgetInputSchema,
  missionLedgerSchema,
  missionPhaseSchema,
  missionProgressSchema,
  missionStageInputSchema,
  missionVerificationPolicySchema,
} from './mission.js'
import { taskDeliveryOverrideSchema } from './scmStatus.js'
import { taskTriggerRecordSchema } from './taskTrigger.js'

export const MISSION_CONTROL_ACTIONS = [
  'start',
  'pause',
  'resume',
  'cancel',
  'skip_stage',
  'rerun_verify',
] as const

export const missionControlActionSchema = z.enum(MISSION_CONTROL_ACTIONS)

export type MissionControlAction = z.infer<typeof missionControlActionSchema>

export const missionListItemSchema = z
  .object({
    chatId: opaqueIdSchema,
    title: z.string().max(200),
    projectPath: filePathSchema,
    goal: z.string().max(4000),
    phase: missionPhaseSchema,
    progress: missionProgressSchema,
    ownerBotId: nonEmptyStringSchema.max(128).optional(),
    ownerPlanChatId: opaqueIdSchema.optional(),
    pausedReason: z.string().max(1000).optional(),
    updatedAt: timestampSchema,
  })
  .strict()

export type MissionListItem = z.infer<typeof missionListItemSchema>

export const missionGetBodySchema = z
  .object({
    chatId: opaqueIdSchema,
  })
  .strict()

export type MissionGetBody = z.infer<typeof missionGetBodySchema>

export const missionGetResponseSchema = z
  .object({
    chatId: opaqueIdSchema,
    title: z.string().max(200).optional(),
    projectPath: filePathSchema.optional(),
    ledger: missionLedgerSchema,
    progress: missionProgressSchema,
    triggers: z.array(taskTriggerRecordSchema).max(200).optional(),
  })
  .strict()

export type MissionGetResponse = z.infer<typeof missionGetResponseSchema>

export const missionListBodySchema = z
  .object({
    phase: z.union([missionPhaseSchema, z.enum(['active', 'all'])]).optional(),
    ownerBotId: nonEmptyStringSchema.max(128).optional(),
    ownerPlanChatId: opaqueIdSchema.optional(),
    projectPath: filePathSchema.optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict()

export type MissionListBody = z.infer<typeof missionListBodySchema>

export const missionListResponseSchema = z
  .object({
    missions: z.array(missionListItemSchema).max(200),
  })
  .strict()

export type MissionListResponse = z.infer<typeof missionListResponseSchema>

export const missionControlBodySchema = z
  .object({
    chatId: opaqueIdSchema,
    action: missionControlActionSchema,
    reason: z.string().max(1000).optional(),
    stageId: nonEmptyStringSchema.max(64).optional(),
    retryFailedStages: z.boolean().optional(),
    maxChildTasks: z.number().int().min(1).max(64).optional(),
  })
  .strict()

export type MissionControlBody = z.infer<typeof missionControlBodySchema>

export const missionControlResponseSchema = z
  .object({
    chatId: opaqueIdSchema,
    ledger: missionLedgerSchema,
    progress: missionProgressSchema,
  })
  .strict()

export type MissionControlResponse = z.infer<typeof missionControlResponseSchema>

/** 受控创建多阶段 Mission（默认 Draft-First：`phase: 'planning'`，不自动启动）。 */
export const missionCreateBodySchema = z
  .object({
    goal: z.string().min(1).max(4000),
    title: z.string().max(200).optional(),
    projectPath: filePathSchema.optional(),
    stages: z.array(missionStageInputSchema).min(1).max(MAX_MISSION_STAGES),
    acceptanceCriteria: z
      .array(missionAcceptanceCriterionSchema)
      .max(MAX_MISSION_ACCEPTANCE_CRITERIA)
      .optional(),
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    autoApplyCopy: z.boolean().optional(),
    verificationPolicy: missionVerificationPolicySchema.optional(),
    maxStageFailures: z.number().int().min(1).max(10).optional(),
    budget: missionBudgetInputSchema.optional(),
    ownerPlanChatId: opaqueIdSchema.optional(),
    /** 是否来自人工显式操作；对携带外部 Taint 的 ownerPlanChatId 仅 true 时放行，缺省或 false 一律拒绝。 */
    humanConfirmed: z.boolean().optional(),
    autoStart: z.boolean().optional(),
  })
  .strict()

export type MissionCreateBody = z.infer<typeof missionCreateBodySchema>

export const missionCreateResponseSchema = z
  .object({
    chatId: opaqueIdSchema,
    ledger: missionLedgerSchema,
    progress: missionProgressSchema,
    warnings: z.array(z.string()).optional(),
  })
  .strict()

export type MissionCreateResponse = z.infer<typeof missionCreateResponseSchema>

/** 受控更新多阶段 Mission DAG（仅允许在 planning / paused 态修改 pending / failed 阶段，严禁篡改已运行/已合并阶段）。 */
export const missionUpdateStagesBodySchema = z
  .object({
    chatId: opaqueIdSchema,
    stages: z.array(missionStageInputSchema).min(1).max(MAX_MISSION_STAGES),
    acceptanceCriteria: z
      .array(missionAcceptanceCriterionSchema)
      .max(MAX_MISSION_ACCEPTANCE_CRITERIA)
      .optional(),
    reason: z.string().max(1000).optional(),
  })
  .strict()

export type MissionUpdateStagesBody = z.infer<typeof missionUpdateStagesBodySchema>

export const missionUpdateStagesResponseSchema = z
  .object({
    chatId: opaqueIdSchema,
    ledger: missionLedgerSchema,
    progress: missionProgressSchema,
    updatedStageIds: z.array(nonEmptyStringSchema.max(64)).max(MAX_MISSION_STAGES),
    addedStageIds: z.array(nonEmptyStringSchema.max(64)).max(MAX_MISSION_STAGES),
    removedStageIds: z.array(nonEmptyStringSchema.max(64)).max(MAX_MISSION_STAGES),
  })
  .strict()

export type MissionUpdateStagesResponse = z.infer<typeof missionUpdateStagesResponseSchema>
