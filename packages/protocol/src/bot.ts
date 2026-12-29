import { z } from 'zod'

import { eventTurnAutonomyModeSchema, nonEmptyStringSchema } from './common.js'
import { engineNameSchema } from './engines.js'
import {
  botMemoryBundleV2Schema,
  botMemorySnapshotSchema,
  botMemorySnapshotV1Schema,
  type BotMemoryBundleV2,
  type BotMemorySnapshot,
  type BotMemorySnapshotV1,
} from './memory.js'

/**
 * 统一 Bot 领域模型（starhive / scenario）与 NS2 注册表契约。
 *
 * - `starhive`：创世 Meta-Bot（全局唯一 `bot:starhive`，固定宿主于 Root）；
 * - `scenario`：全集群默认放行的场景控制面代理（可宿主于任意入域节点）。
 */

export const BOT_KINDS = ['starhive', 'scenario'] as const
export type BotKind = (typeof BOT_KINDS)[number]
export const botKindSchema = z.enum(BOT_KINDS)

export const TELEMETRY_DOMAINS = ['platform_engine', 'infra_ops', 'project_domain'] as const
export type TelemetryDomain = (typeof TELEMETRY_DOMAINS)[number]
export const telemetryDomainSchema = z.enum(TELEMETRY_DOMAINS)

export const STARHIVE_BOT_ID = 'bot:starhive'
export const SCENARIO_BOT_ID_PREFIX = 'bot:scn_'

/** Workspace NS2 键名常量（入域成员可签名写入，全网只读同步）。 */
export const WORKSPACE_BOTS_REGISTRY_KEY = 'bots.registry'
export const WORKSPACE_BOT_MEMORY_PREFIX = 'bots.memory.'

export const BOT_ID_PATTERN = /^bot:[a-zA-Z0-9._:-]{1,120}$/

export const botIdSchema = nonEmptyStringSchema
  .max(128)
  .refine(id => BOT_ID_PATTERN.test(id), 'botId must match bot:<identifier>')
export type BotId = z.infer<typeof botIdSchema>

export function botMemoryNs2Key(botId: string): string {
  return `${WORKSPACE_BOT_MEMORY_PREFIX}${botId}`
}

export function isValidBotId(value: string): boolean {
  return BOT_ID_PATTERN.test(value)
}

export const BOT_NOTIFY_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const
export type BotNotifySeverity = (typeof BOT_NOTIFY_SEVERITIES)[number]

export const botQuietHoursSchema = z
  .object({
    start: z.string().regex(/^\d{2}:\d{2}$/, 'quietHours.start must be HH:MM'),
    end: z.string().regex(/^\d{2}:\d{2}$/, 'quietHours.end must be HH:MM'),
    timezone: nonEmptyStringSchema.max(64),
  })
  .strict()

export const botAttentionPolicySchema = z
  .object({
    quietHours: botQuietHoursSchema.optional(),
    notifyMinSeverity: z.enum(BOT_NOTIFY_SEVERITIES).default('high'),
    autoHandleRoutine: z.boolean().default(true),
    /** 后台唤醒轮（event Turn）L0 只读自主处理开关：缺省即 l0，设为 off 时禁用。 */
    eventAutonomy: eventTurnAutonomyModeSchema.optional(),
  })
  .strict()
export type BotAttentionPolicy = z.infer<typeof botAttentionPolicySchema>

export const DEFAULT_BOT_ATTENTION_POLICY: BotAttentionPolicy = {
  notifyMinSeverity: 'high',
  autoHandleRoutine: true,
}

export const botModelSelectionSchema = z
  .object({
    providerId: nonEmptyStringSchema.max(128),
    modelId: nonEmptyStringSchema.max(200),
  })
  .strict()
export type BotModelSelection = z.infer<typeof botModelSelectionSchema>

export const botDefinitionSchema = z
  .object({
    id: botIdSchema,
    kind: botKindSchema,
    name: nonEmptyStringSchema.max(80),
    avatar: z.string().max(32).optional(),
    description: z.string().max(400).default(''),
    personaPrompt: z.string().max(8000).default(''),
    /** 必填：承载该 Bot 运行态与本地持久化数据的宿主设备 ID。 */
    hostDeviceId: nonEmptyStringSchema.max(128),
    defaultEngine: engineNameSchema.optional(),
    modelSelection: botModelSelectionSchema.optional(),
    attentionPolicy: botAttentionPolicySchema.default(DEFAULT_BOT_ATTENTION_POLICY),
    telemetrySubscriptions: z.array(telemetryDomainSchema).max(8).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strip()
export type BotDefinition = z.infer<typeof botDefinitionSchema>

export const botUpsertInputSchema = z
  .object({
    id: botIdSchema.optional(),
    kind: z.enum(['scenario', 'starhive']).default('scenario'),
    name: nonEmptyStringSchema.max(80),
    avatar: z.string().max(32).optional(),
    description: z.string().max(400).optional(),
    personaPrompt: z.string().max(8000).optional(),
    hostDeviceId: nonEmptyStringSchema.max(128),
    defaultEngine: engineNameSchema.nullable().optional(),
    modelSelection: botModelSelectionSchema.nullable().optional(),
    attentionPolicy: botAttentionPolicySchema.optional(),
    telemetrySubscriptions: z.array(telemetryDomainSchema).max(8).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .strip()
export type BotUpsertInput = z.infer<typeof botUpsertInputSchema>

export const botRegistryRecordSchema = z
  .object({
    version: z.literal(1),
    bots: z.record(z.string().min(1), botDefinitionSchema),
  })
  .strict()
export type BotRegistryRecord = z.infer<typeof botRegistryRecordSchema>

export {
  botMemoryBundleV2Schema,
  botMemorySnapshotSchema,
  botMemorySnapshotV1Schema,
  type BotMemoryBundleV2,
  type BotMemorySnapshot,
  type BotMemorySnapshotV1,
}

/** 创建集群初始化时的创世总控 `Starhive Bot`（固定宿主于 Root 节点）。 */
export function createGenesisStarhiveBot(rootDeviceId: string, nowMs = Date.now()): BotDefinition {
  return {
    id: STARHIVE_BOT_ID,
    kind: 'starhive',
    name: 'Starhive',
    avatar: '✦',
    description: '集群创世总控代理：负责设备纳管、场景 Bot 孵化与全局治理',
    personaPrompt: '',
    hostDeviceId: rootDeviceId,
    attentionPolicy: { ...DEFAULT_BOT_ATTENTION_POLICY },
    pinned: true,
    createdAt: nowMs,
    updatedAt: nowMs,
  }
}

/** Bot 控制面 RPC 动作枚举（由 web-server 透明路由至 `bot.hostDeviceId` 执行）。 */
export const BOT_RPC_ACTIONS = [
  'get',
  'configure',
  'subscribe',
  'unsubscribe',
  'history',
  'send',
  'queueEdit',
  'abort',
  'retry',
  'compress',
  'clear',
  'confirmations.dismiss',
  'cron.list',
  'cron.upsert',
  'cron.toggle',
  'cron.delete',
  'cron.runNow',
  'flow.list',
  'flow.get',
  'flow.upsert',
  'flow.toggle',
  'flow.delete',
  'flow.runNow',
  'flow.runs',
  'triggers.list',
  'triggers.cancel',
  'delegate',
  'delegationCallback',
  'ui.listPages',
  'ui.readPageBundle',
  'ui.readData',
  'ui.listProjectFiles',
  'ui.readProjectFile',
  'ui.history',
  'ui.rollback',
  'ui.deletePage',
  'ideas.list',
  'ideas.upsert',
  'ideas.delete',
  'ideas.promoteToTask',
  'telemetry.list',
  'telemetry.promoteToPlan',
  'telemetry.dismiss',
] as const
export type BotRpcAction = (typeof BOT_RPC_ACTIONS)[number]
export const botRpcActionSchema = z.enum(BOT_RPC_ACTIONS)

/** `bot.rpc` `unsubscribe` 动作入参 Schema（前端可传空对象 `{}`，兼容可选 `hostId`）。 */
export const botUnsubscribePayloadSchema = z
  .object({
    hostId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

/** REST `/api/bots` 列表响应。 */
export const botListResponseSchema = z.object({
  bots: z.array(botDefinitionSchema),
})
export type BotListResponse = z.infer<typeof botListResponseSchema>

/** REST `POST /api/bots` 创建/更新响应。 */
export const botUpsertResponseSchema = z.object({
  bot: botDefinitionSchema,
})
export type BotUpsertResponse = z.infer<typeof botUpsertResponseSchema>

/** REST `DELETE /api/bots/:botId` 归档响应。 */
export const botArchiveResponseSchema = z.object({
  bot: botDefinitionSchema,
})
export type BotArchiveResponse = z.infer<typeof botArchiveResponseSchema>

/** UI RPC `bot.setDefaultEngine` 请求体（支持 `bot:starhive` 与所有 `scenario` Bot；`null` 恢复跟随全局默认）。 */
export const botSetDefaultEngineBodySchema = z
  .object({
    botId: botIdSchema,
    defaultEngine: engineNameSchema.nullable(),
  })
  .strict()
export type BotSetDefaultEngineBody = z.infer<typeof botSetDefaultEngineBodySchema>

/** UI RPC `bot.setDefaultEngine` 响应体。 */
export const botSetDefaultEngineResponseSchema = z
  .object({
    bot: botDefinitionSchema,
  })
  .strict()
export type BotSetDefaultEngineResponse = z.infer<typeof botSetDefaultEngineResponseSchema>
