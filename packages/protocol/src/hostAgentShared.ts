import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  timestampSchema,
} from './common.js'
import { engineNameSchema } from './engines.js'

/**
 * Host Agent 跨设备调度共享元模型（hostAgent.v2，零业务循环依赖，仅依赖 zod / common / engines）。
 */

export const TASK_CONFIRMATION_STATES = [
  'none',
  'awaiting_user_review',
  'user_confirmed',
  'auto_delivery_paused',
] as const

export const taskConfirmationStateSchema = z.enum(TASK_CONFIRMATION_STATES)
export type TaskConfirmationState = z.infer<typeof taskConfirmationStateSchema>

export const taskOrchestratorRefSchema = z
  .object({
    /** 发起并主控该任务的设备 ID（由目标节点根据 mTLS peerDeviceId 写入，防伪造）。 */
    deviceId: nonEmptyStringSchema.max(128),
    /** 发起方 Host Agent ID（通常为 device:self）。 */
    hostId: nonEmptyStringSchema.max(128),
    /** 发起方设备名快照（仅用于 UI 兜底展示）。 */
    hostname: nonEmptyStringSchema.max(200).optional(),
    /** 建立归属时间 ISO8601。 */
    boundAt: timestampSchema,
  })
  .strict()

export type TaskOrchestratorRef = z.infer<typeof taskOrchestratorRefSchema>

export const hostAgentQuoteRefSchema = z
  .object({
    kind: z.enum(['task', 'decision']),
    deviceId: nonEmptyStringSchema.max(128).optional(),
    deviceHostname: nonEmptyStringSchema.max(200).optional(),
    chatId: nonEmptyStringSchema.max(64),
    projectPath: filePathSchema.optional(),
    title: z.string().max(200).optional(),
    requestId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export type HostAgentQuoteRef = z.infer<typeof hostAgentQuoteRefSchema>

export const hostAgentDeviceOverviewSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128),
    hostname: nonEmptyStringSchema.max(200),
    isSelf: z.boolean(),
    online: z.boolean(),
    role: z.enum(['root', 'trusted', 'untrusted', 'unknown']),
    os: z.string().max(64).optional(),
    arch: z.string().max(64).optional(),
    engines: z.array(engineNameSchema).max(16).optional(),
    supportsHostV2: z.boolean(),
    canDispatch: z.boolean(),
    managedProjectsCount: z.number().int().nonnegative(),
    activeTasksCount: z.number().int().nonnegative(),
    blockedDecisionsCount: z.number().int().nonnegative(),
  })
  .strict()

export type HostAgentDeviceOverview = z.infer<typeof hostAgentDeviceOverviewSchema>
