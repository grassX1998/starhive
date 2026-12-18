import { z } from 'zod'

import { eventTurnAutonomyModeSchema, filePathSchema, nonEmptyStringSchema } from './common.js'
import {
  botMemoryBundleV2Schema,
  botMemorySnapshotSchema,
  botMemorySnapshotV1Schema,
  type BotMemoryBundleV2,
  type BotMemorySnapshot,
  type BotMemorySnapshotV1,
} from './memory.js'

/**
 * 统一 Bot 领域模型（starhive / scenario / host）与 NS2 注册表契约。
 *
 * - `starhive`：创世 Meta-Bot（全局唯一 `bot:starhive`，固定宿主于 Root）；
 * - `scenario`：跨设备/项目/标签组合的场景控制面代理（可宿主于 root / trusted / untrusted 任意节点，允许领地重叠）；
 * - `host`：单机内置 Bot（`bot:host:<deviceId>`，固定宿主于目标设备自身，兼容旧 Host Agent）。
 */

export const BOT_KINDS = ['starhive', 'scenario', 'host'] as const
export type BotKind = (typeof BOT_KINDS)[number]
export const botKindSchema = z.enum(BOT_KINDS)

export const TELEMETRY_DOMAINS = ['platform_engine', 'infra_ops', 'project_domain'] as const
export type TelemetryDomain = (typeof TELEMETRY_DOMAINS)[number]
export const telemetryDomainSchema = z.enum(TELEMETRY_DOMAINS)

export const STARHIVE_BOT_ID = 'bot:starhive'
export const HOST_BOT_ID_PREFIX = 'bot:host:'
export const SCENARIO_BOT_ID_PREFIX = 'bot:scn_'

/** Workspace NS2 键名常量（仅 Root / Trusted 可签名写入，全网只读同步）。 */
export const WORKSPACE_BOTS_REGISTRY_KEY = 'bots.registry'
export const WORKSPACE_BOTS_TAGS_KEY = 'bots.tags'
export const WORKSPACE_BOT_MEMORY_PREFIX = 'bots.memory.'

export const BOT_ID_PATTERN = /^bot:[a-zA-Z0-9._:-]{1,120}$/

export const botIdSchema = nonEmptyStringSchema
  .max(128)
  .refine(id => BOT_ID_PATTERN.test(id), 'botId must match bot:<identifier>')
export type BotId = z.infer<typeof botIdSchema>

export function hostBotIdForDevice(deviceId: string): string {
  return `${HOST_BOT_ID_PREFIX}${deviceId}`
}

export function parseHostBotDeviceId(botId: string): string | null {
  if (!botId.startsWith(HOST_BOT_ID_PREFIX)) return null
  const deviceId = botId.slice(HOST_BOT_ID_PREFIX.length).trim()
  return deviceId.length > 0 ? deviceId : null
}

export function botMemoryNs2Key(botId: string): string {
  return `${WORKSPACE_BOT_MEMORY_PREFIX}${botId}`
}

export function isValidBotId(value: string): boolean {
  return BOT_ID_PATTERN.test(value)
}

export const botTagSchema = nonEmptyStringSchema.max(64)
export type BotTag = z.infer<typeof botTagSchema>

export const botProjectRefSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128),
    projectPath: filePathSchema,
  })
  .strict()
export type BotProjectRef = z.infer<typeof botProjectRefSchema>

export const botScopeSchema = z
  .object({
    mode: z.enum(['cluster', 'host', 'scoped']),
    hostDeviceId: nonEmptyStringSchema.max(128).optional(),
    deviceIds: z.array(nonEmptyStringSchema.max(128)).max(200).optional(),
    projects: z.array(botProjectRefSchema).max(500).optional(),
    tags: z.array(botTagSchema).max(64).optional(),
    excludeProjects: z.array(botProjectRefSchema).max(200).optional(),
    /** 显式开启后才对控制面操作按 scope 执行硬拦截；默认 false/省略时 scope 仅作聚焦上下文与路由偏好提示。 */
    enforceScope: z.boolean().optional(),
  })
  .strict()
export type BotScope = z.infer<typeof botScopeSchema>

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
    scope: botScopeSchema,
    /** 必填：承载该 Bot 运行态与本地持久化数据的宿主设备 ID（可为 root / trusted / untrusted）。 */
    hostDeviceId: nonEmptyStringSchema.max(128),
    modelSelection: botModelSelectionSchema.optional(),
    attentionPolicy: botAttentionPolicySchema.default(DEFAULT_BOT_ATTENTION_POLICY),
    telemetrySubscriptions: z.array(telemetryDomainSchema).max(8).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
export type BotDefinition = z.infer<typeof botDefinitionSchema>

export const botUpsertInputSchema = z
  .object({
    id: botIdSchema.optional(),
    kind: z.enum(['scenario', 'starhive', 'host']).default('scenario'),
    name: nonEmptyStringSchema.max(80),
    avatar: z.string().max(32).optional(),
    description: z.string().max(400).optional(),
    personaPrompt: z.string().max(8000).optional(),
    scope: botScopeSchema,
    hostDeviceId: nonEmptyStringSchema.max(128),
    modelSelection: botModelSelectionSchema.nullable().optional(),
    attentionPolicy: botAttentionPolicySchema.optional(),
    telemetrySubscriptions: z.array(telemetryDomainSchema).max(8).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .strict()
export type BotUpsertInput = z.infer<typeof botUpsertInputSchema>

export const botRegistryRecordSchema = z
  .object({
    version: z.literal(1),
    bots: z.record(z.string().min(1), botDefinitionSchema),
  })
  .strict()
export type BotRegistryRecord = z.infer<typeof botRegistryRecordSchema>

export const botTagsRecordSchema = z
  .object({
    version: z.literal(1),
    deviceTags: z.record(z.string().min(1), z.array(botTagSchema).max(32)).default({}),
    projectTags: z.record(z.string().min(1), z.array(botTagSchema).max(32)).default({}),
  })
  .strict()
export type BotTagsRecord = z.infer<typeof botTagsRecordSchema>

export {
  botMemoryBundleV2Schema,
  botMemorySnapshotSchema,
  botMemorySnapshotV1Schema,
  type BotMemoryBundleV2,
  type BotMemorySnapshot,
  type BotMemorySnapshotV1,
}

/**
 * 宿主在 `untrusted` 设备上的 Scenario Bot 允许发起的受控横向工作面 RPC 白名单。
 *
 * 严格排除一切 `ADMIN_ONLY_OPS`、`hostAgent.remote.delegate`、裸 `exec`/`term`/`fs`、本地 `hostAgent.*` 写操作以及 NS1/NS2 管理操作。
 */
export const BOT_LATERAL_ALLOWED_OPS: ReadonlySet<string> = new Set<string>([
  'hostAgent.remote.board',
  'hostAgent.remote.taskDetail',
  'hostAgent.remote.taskCreate',
  'hostAgent.remote.taskSend',
  'hostAgent.remote.taskPromote',
  'hostAgent.remote.taskStop',
  'hostAgent.remote.taskArchive',
  'hostAgent.remote.taskAnswer',
  'hostAgent.remote.taskConfirmation',
  'hostAgent.remote.taskResumeDelivery',
  'hostAgent.remote.taskMergeLocal',
  'hostAgent.remote.taskApplyCopy',
  'hostAgent.remote.taskDiff',
  'hostAgent.remote.taskRollback',
  'hostAgent.remote.taskReopen',
  'projects.list',
  'task.create',
  'task.archive',
  'task.reopen',
  'task.setIntent',
  'task.setRecyclePolicy',
  'task.promoteWorkspace',
  'task.cancelSetup',
  'task.mergeLocal',
  'task.applyCopy',
  'task.diff',
  'task.nonGitDiff',
  'task.rollback',
  'task.refreshRemote',
  'chat.list',
  'chat.get',
  'chat.create',
  'chat.send',
  'chat.interrupt',
  'chat.approve',
  'chat.answer',
  'chat.setModel',
  'chat.setMode',
  'subtask.create',
  'subtask.dispatch',
  'subtask.detail',
  'subtask.interrupt',
  'subtask.archive',
])

/** 规范化路径用于跨平台领地匹配（消解 `.`/`..` 与冗余斜杠，移除末尾斜杠，保留 UNC `//server/share` 前缀）。 */
export function normalizeBotProjectPath(projectPath: string): string {
  const replaced = projectPath.trim().replaceAll('\\', '/')
  if (replaced.length === 0) return ''
  const uncMatch = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(replaced)
  if (uncMatch !== null) {
    const server = uncMatch[1]!
    const share = uncMatch[2]!
    const rest = uncMatch[3] ?? ''
    const stack: string[] = []
    for (const segment of rest.split('/')) {
      if (segment === '' || segment === '.') continue
      if (segment === '..') {
        if (stack.length > 0) stack.pop()
      } else {
        stack.push(segment)
      }
    }
    return stack.length > 0 ? `//${server}/${share}/${stack.join('/')}` : `//${server}/${share}`
  }
  const driveMatch = /^([a-zA-Z]:)(.*)$/.exec(replaced)
  const drive = driveMatch?.[1] ?? ''
  const rest = driveMatch !== null ? (driveMatch[2] ?? '') : replaced
  const isAbsolute = rest.startsWith('/')
  const stack: string[] = []
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (!isAbsolute) {
        stack.push('..')
      }
    } else {
      stack.push(segment)
    }
  }
  const joined = stack.join('/')
  if (drive.length > 0) {
    if (isAbsolute) return joined.length > 0 ? `${drive}/${joined}` : `${drive}/`
    return joined.length > 0 ? `${drive}${joined}` : `${drive}.`
  }
  if (isAbsolute) return joined.length > 0 ? `/${joined}` : '/'
  return joined.length > 0 ? joined : '.'
}

export function botProjectTagKey(deviceId: string, projectPath: string): string {
  return `${deviceId}:${normalizeBotProjectPath(projectPath)}`
}

function hasTagIntersection(
  wanted: readonly string[] | undefined,
  candidate: readonly string[] | undefined,
): boolean {
  if (wanted === undefined || wanted.length === 0) return false
  if (candidate === undefined || candidate.length === 0) return false
  const set = new Set(candidate)
  return wanted.some(tag => set.has(tag))
}

/**
 * 校验目标 `(deviceId, projectPath?)` 是否命中 `bot.scope` 声明的领地。
 * - `cluster`：全集群设备与项目均命中；
 * - `host`：仅命中 `scope.hostDeviceId ?? bot.hostDeviceId` 对应设备；
 * - `scoped`：先校验 `excludeProjects`，再取 `deviceIds` / `projects` / `tags` 并集。
 */
export function isTargetInBotScope(
  bot: Pick<BotDefinition, 'hostDeviceId' | 'scope'>,
  target: { deviceId: string; projectPath?: string },
  tags?: Pick<BotTagsRecord, 'deviceTags' | 'projectTags'>,
): boolean {
  const { scope } = bot
  if (scope.mode === 'cluster') return true

  if (scope.mode === 'host') {
    const targetHost = scope.hostDeviceId ?? bot.hostDeviceId
    return target.deviceId === targetHost
  }

  const normTargetPath =
    target.projectPath !== undefined ? normalizeBotProjectPath(target.projectPath) : undefined

  if (normTargetPath !== undefined && scope.excludeProjects !== undefined) {
    const excluded = scope.excludeProjects.some(
      p => p.deviceId === target.deviceId && normalizeBotProjectPath(p.projectPath) === normTargetPath,
    )
    if (excluded) return false
  }

  if (scope.deviceIds?.includes(target.deviceId) === true) {
    return true
  }

  if (scope.projects !== undefined && scope.projects.length > 0) {
    if (normTargetPath !== undefined) {
      const exact = scope.projects.some(
        p => p.deviceId === target.deviceId && normalizeBotProjectPath(p.projectPath) === normTargetPath,
      )
      if (exact) return true
    } else {
      // 设备级只读发现（如 projects.list / hostAgent.remote.board 未指定 projectPath）：
      // 若领地内声明了该设备上的任意项目，则允许查询该设备级概览（细粒度项目仍由响应过滤）。
      if (scope.projects.some(p => p.deviceId === target.deviceId)) {
        return true
      }
    }
  }

  if (scope.tags !== undefined && scope.tags.length > 0 && tags !== undefined) {
    if (hasTagIntersection(scope.tags, tags.deviceTags[target.deviceId])) {
      return true
    }
    if (normTargetPath !== undefined) {
      const key = `${target.deviceId}:${normTargetPath}`
      if (hasTagIntersection(scope.tags, tags.projectTags[key])) {
        return true
      }
    } else {
      const prefix = `${target.deviceId}:`
      for (const [key, projectTagList] of Object.entries(tags.projectTags)) {
        if (key.startsWith(prefix) && hasTagIntersection(scope.tags, projectTagList)) {
          return true
        }
      }
    }
  }

  return false
}

/**
 * 判断 Bot 是否显式开启了领地硬拦截（`scope.enforceScope === true`）。
 * 默认关闭：所有 Scenario Bot 默认拥有完整控制面权限，`scope` 仅作为聚焦上下文与路由偏好提示。
 */
export function isBotScopeEnforced(bot: Pick<BotDefinition, 'scope'>): boolean {
  return bot.scope.enforceScope === true
}

/**
 * 权限校验用：判断 Bot 是否允许操作目标 `(deviceId, projectPath?)`。
 * - 默认（`scope.enforceScope !== true`）放行全集群设备与托管项目；
 * - 仅当显式配置 `scope.enforceScope === true` 时，按 `isTargetInBotScope` 执行硬拦截。
 */
export function isTargetAllowedForBot(
  bot: Pick<BotDefinition, 'hostDeviceId' | 'scope'>,
  target: { deviceId: string; projectPath?: string },
  tags?: Pick<BotTagsRecord, 'deviceTags' | 'projectTags'>,
): boolean {
  if (!isBotScopeEnforced(bot)) return true
  return isTargetInBotScope(bot, target, tags)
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
    scope: { mode: 'cluster' },
    hostDeviceId: rootDeviceId,
    attentionPolicy: { ...DEFAULT_BOT_ATTENTION_POLICY },
    pinned: true,
    createdAt: nowMs,
    updatedAt: nowMs,
  }
}

/** 为单台入域设备生成内置单机 `Host Bot` 定义（宿主即该设备自身）。 */
export function createBuiltinHostBot(
  deviceId: string,
  hostname?: string,
  nowMs = Date.now(),
): BotDefinition {
  const displayName = hostname !== undefined && hostname.trim().length > 0 ? hostname.trim() : deviceId
  return {
    id: hostBotIdForDevice(deviceId),
    kind: 'host',
    name: displayName,
    description: `单机控制面代理（${displayName}）`,
    personaPrompt: '',
    scope: { mode: 'host', hostDeviceId: deviceId },
    hostDeviceId: deviceId,
    attentionPolicy: { ...DEFAULT_BOT_ATTENTION_POLICY },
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

/** REST `/api/bots` 列表响应。 */
export const botListResponseSchema = z
  .object({
    bots: z.array(botDefinitionSchema),
    tags: botTagsRecordSchema,
  })
  .strict()
export type BotListResponse = z.infer<typeof botListResponseSchema>

/** REST `POST /api/bots` 创建/更新响应。 */
export const botUpsertResponseSchema = z
  .object({
    bot: botDefinitionSchema,
  })
  .strict()
export type BotUpsertResponse = z.infer<typeof botUpsertResponseSchema>

/** REST `DELETE /api/bots/:botId` 归档响应。 */
export const botArchiveResponseSchema = z
  .object({
    bot: botDefinitionSchema,
  })
  .strict()
export type BotArchiveResponse = z.infer<typeof botArchiveResponseSchema>

/** REST `PUT /api/bots/tags` 更新设备或项目标签请求。 */
export const botTagsPutRequestSchema = z.discriminatedUnion('target', [
  z
    .object({
      target: z.literal('device'),
      deviceId: nonEmptyStringSchema.max(128),
      tags: z.array(botTagSchema).max(32),
    })
    .strict(),
  z
    .object({
      target: z.literal('project'),
      deviceId: nonEmptyStringSchema.max(128),
      projectPath: filePathSchema,
      tags: z.array(botTagSchema).max(32),
    })
    .strict(),
])
export type BotTagsPutRequest = z.infer<typeof botTagsPutRequestSchema>

/** REST `PUT /api/bots/tags` 响应。 */
export const botTagsPutResponseSchema = z
  .object({
    tags: botTagsRecordSchema,
  })
  .strict()
export type BotTagsPutResponse = z.infer<typeof botTagsPutResponseSchema>
