import { z } from 'zod'

import {
  nonEmptyStringSchema,
  timestampSchema,
} from './common.js'
import { engineNameSchema } from './engines.js'

/**
 * Host Agent 跨设备调度共享元模型（hostAgent.remote.v1，零业务循环依赖，仅依赖 zod / common / engines）。
 */

export const taskOrchestratorRefSchema = z
  .object({
    /** 发起并主控该任务的设备 ID（由目标节点根据 mTLS peerDeviceId 写入，防伪造）。 */
    deviceId: nonEmptyStringSchema.max(128),
    /** 发起方 Host Agent ID（通常为 device:self 或 bot:*）。 */
    hostId: nonEmptyStringSchema.max(128),
    /** 发起并归属该任务的统一 Bot ID（如 bot:starhive / bot:scn_* / bot:host:*）。 */
    botId: nonEmptyStringSchema.max(128).optional(),
    /** 发起方 Bot 名称快照（用于 UI 卡片与并发锁冲突提示）。 */
    botName: nonEmptyStringSchema.max(200).optional(),
    /** 若经跨 Bot 委托（delegate_to_bot）创建，记录上游委托方 Bot ID。 */
    delegatedFromBotId: nonEmptyStringSchema.max(128).optional(),
    /** 上游委托方 Bot 名称快照（用于 UI 展示）。 */
    delegatedFromBotName: nonEmptyStringSchema.max(200).optional(),
    /** 上游委托方设备 ID（由目标节点根据 mTLS peerDeviceId 写入，防伪造）。 */
    delegatedFromDeviceId: nonEmptyStringSchema.max(128).optional(),
    /** 关联的跨 Bot 委托编号（dlg_*）。 */
    delegationId: nonEmptyStringSchema.max(128).optional(),
    /** 若由 Scenario Flow 触发，记录对应的 Flow Run ID。 */
    flowRunId: nonEmptyStringSchema.max(128).optional(),
    /** 若由 L2 Orchestrator Task 派发，记录父编排任务 chatId。 */
    parentTaskId: nonEmptyStringSchema.max(128).optional(),
    /** 若由跨设备 L2 Orchestrator Task 派发，记录父编排任务所在设备 ID。 */
    parentDeviceId: nonEmptyStringSchema.max(128).optional(),
    /** 父编排任务标题快照（用于 UI 展示与待决策透传）。 */
    parentTaskTitle: nonEmptyStringSchema.max(200).optional(),
    /** 关联父编排任务的阶段/里程碑 ID。 */
    milestoneId: nonEmptyStringSchema.max(64).optional(),
    /** 发起方设备名快照（仅用于 UI 兜底展示）。 */
    hostname: nonEmptyStringSchema.max(200).optional(),
    /** 建立归属时间 ISO8601。 */
    boundAt: timestampSchema,
  })
  .strict()

export type TaskOrchestratorRef = z.infer<typeof taskOrchestratorRefSchema>

/** 任务级委托授权默认有效期（7 天）。 */
export const DELEGATION_TASK_GRANT_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** 任务级委托授权 V1 严格只读允许操作白名单。 */
export const DELEGATION_GRANT_READONLY_OPS: ReadonlySet<string> = new Set<string>([
  'hostAgent.remote.taskDetail',
  'hostAgent.remote.board',
  'chat.get',
])

export const delegationTaskGrantScopeSchema = z.enum(['readonly'])
export type DelegationTaskGrantScope = z.infer<typeof delegationTaskGrantScopeSchema>

/**
 * 任务级跨 Bot 委托授权（V1 严格只读）：
 * 只能由执行方 Broker 在 `isRemoteDelegatedTurn` 上下文中依据 mTLS 认证身份确定性写入 `ChatMeta.delegationGrant`。
 */
export const delegationTaskGrantSchema = z
  .object({
    /** 关联的跨 Bot 委托编号（dlg_*）。 */
    delegationId: nonEmptyStringSchema.max(128),
    /** 被授权调用方设备 ID（严格取自 mTLS peerDeviceId）。 */
    granteeDeviceId: nonEmptyStringSchema.max(128),
    /** 被授权调用方 Bot ID（经执行方核验的 callerBotId）。 */
    granteeBotId: nonEmptyStringSchema.max(128),
    /** 授权范围（V1 仅支持 readonly）。 */
    scope: delegationTaskGrantScopeSchema,
    /** 签发时间 ISO8601。 */
    grantedAt: timestampSchema,
    /** 过期时间 ISO8601（默认 grantedAt + 7 天）。 */
    expiresAt: timestampSchema,
  })
  .strict()

export type DelegationTaskGrant = z.infer<typeof delegationTaskGrantSchema>

export interface DelegationTaskGrantCheckInput {
  grant?: DelegationTaskGrant
  archived?: boolean
  closedAt?: string
  peerDeviceId: string
  callerBotId?: string
  op: string
  nowMs?: number
}

/** 校验任务级委托授权是否对当前调用方与请求操作有效（未归档/未关闭、设备+Bot 精确匹配、未过期、且 op 属于 V1 只读白名单）。 */
export function isDelegationTaskGrantValid(input: DelegationTaskGrantCheckInput): boolean {
  const { grant, archived, closedAt, peerDeviceId, callerBotId, op } = input
  if (grant === undefined) return false
  if (archived === true || (typeof closedAt === 'string' && closedAt.trim().length > 0)) {
    return false
  }
  if (grant.scope !== 'readonly') return false
  if (!DELEGATION_GRANT_READONLY_OPS.has(op)) return false
  if (grant.granteeDeviceId !== peerDeviceId) return false
  const trimmedBotId = callerBotId?.trim()
  if (trimmedBotId === undefined || trimmedBotId.length === 0 || grant.granteeBotId !== trimmedBotId) {
    return false
  }
  const expiresMs = Date.parse(grant.expiresAt)
  if (!Number.isFinite(expiresMs)) return false
  const nowMs = input.nowMs ?? Date.now()
  return nowMs < expiresMs
}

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
    supportsRemoteHost: z.boolean(),
    canDispatch: z.boolean(),
    managedProjectsCount: z.number().int().nonnegative(),
    activeTasksCount: z.number().int().nonnegative(),
    blockedDecisionsCount: z.number().int().nonnegative(),
  })
  .strict()

export type HostAgentDeviceOverview = z.infer<typeof hostAgentDeviceOverviewSchema>
