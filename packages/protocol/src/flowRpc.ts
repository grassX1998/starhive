import { z } from 'zod'

import { nonEmptyStringSchema } from './common.js'
import { scenarioFlowUpsertInputSchema, type ScenarioFlowUpsertInput } from './flow.js'

/** `bot.rpc` `flow.*` 控制面动作入参 Schema。 */
export const botFlowListPayloadSchema = z.object({}).strict()

export const botFlowGetPayloadSchema = z
  .object({
    flowId: nonEmptyStringSchema.max(64),
  })
  .strict()

export const botFlowRunsPayloadSchema = z
  .object({
    flowId: nonEmptyStringSchema.max(64).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict()

export const botFlowUpsertPayloadSchema: z.ZodType<ScenarioFlowUpsertInput, z.ZodTypeDef, unknown> =
  z.union([
    z
      .object({
        flow: scenarioFlowUpsertInputSchema,
      })
      .strict()
      .transform(v => v.flow),
    scenarioFlowUpsertInputSchema,
  ])

export const botFlowTogglePayloadSchema = z
  .object({
    flowId: nonEmptyStringSchema.max(64),
    enabled: z.boolean(),
  })
  .strict()

export const botFlowDeletePayloadSchema = z
  .object({
    flowId: nonEmptyStringSchema.max(64),
  })
  .strict()

export const botFlowRunNowPayloadSchema = z
  .object({
    flowId: nonEmptyStringSchema.max(64),
    wait: z.boolean().optional(),
  })
  .strict()
