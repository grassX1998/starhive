import { z } from 'zod'

import {
  metricsSchema,
  nonEmptyStringSchema,
  tailnetInfoSchema,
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

export const hostAgentDeviceOverviewSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128),
    hostname: nonEmptyStringSchema.max(200),
    isSelf: z.boolean(),
    online: z.boolean(),
    role: z.enum(['root', 'member', 'unknown']),
    os: z.string().max(64).optional(),
    arch: z.string().max(64).optional(),
    engines: z.array(engineNameSchema).max(16).optional(),
    tailnet: tailnetInfoSchema.optional(),
    metrics: metricsSchema.optional(),
    supportsRemoteHost: z.boolean(),
    canDispatch: z.boolean(),
    /** 可选：终端守护服务就绪态（false 表示 Windows pty-host 或托管 tmux 离线；省略表示未知/旧节点/非托管模式）。 */
    terminalReady: z.boolean().optional(),
    managedProjectsCount: z.number().int().nonnegative(),
    activeTasksCount: z.number().int().nonnegative(),
    blockedDecisionsCount: z.number().int().nonnegative(),
  })
  .strict()

export type HostAgentDeviceOverview = z.infer<typeof hostAgentDeviceOverviewSchema>
