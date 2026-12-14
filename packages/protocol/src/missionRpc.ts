import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  timestampSchema,
} from './common.js'
import {
  missionLedgerSchema,
  missionPhaseSchema,
  missionProgressSchema,
} from './mission.js'
import { taskTriggerRecordSchema } from './taskTrigger.js'

export const MISSION_CONTROL_ACTIONS = [
  'start',
  'pause',
  'resume',
  'cancel',
  'skip_stage',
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
