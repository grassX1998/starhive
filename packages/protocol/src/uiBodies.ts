import { z } from 'zod'

import { agentConfigAppliedErrorSchema } from './agentConfig.js'
import { chatIdSchema, chatSeqSchema, chatSummarySchema } from './chat.js'
import {
  deviceSummarySchema,
  execExitReasonSchema,
  execStreamSchema,
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  projectSchema,
  termClosedReasonSchema,
  u32Schema,
  updateRecordSchema,
} from './common.js'
import { enginesStatusBodySchema } from './engines.js'
import { protocolErrorSchema } from './errors.js'
import { withDeviceId } from './ops/ui/helpers.js'

/** 订阅设备状态：deviceIds 省略或为空表示订阅全部设备（整体替换订阅集）。 */
export const devicesSubscribeBodySchema = z
  .object({
    deviceIds: z.array(nonEmptyStringSchema).optional(),
  })
  .strict()

export const devicesSubscribeResponseSchema = z
  .object({ devices: z.array(deviceSummarySchema) })
  .strict()

/** 一个待恢复的终端标签。 */
export const resumeTerminalSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    session: nonEmptyStringSchema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

/** 一个待恢复的 fs.watch（只带 path，watchId 由 gateway/broker 重新分配）。 */
export const resumeWatchSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    path: filePathSchema,
  })
  .strict()

export const resumedWatchSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    path: filePathSchema,
    watchId: nonEmptyStringSchema,
  })
  .strict()

export const failedWatchSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    path: filePathSchema,
    error: protocolErrorSchema,
  })
  .strict()

/** 一个待恢复的对话订阅：只回放 seq > fromSeq 的事件。 */
export const resumeChatSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    chatId: chatIdSchema,
    fromSeq: chatSeqSchema,
  })
  .strict()

/**
 * resume 的成功项：与 chat.subscribe 回执同形（订阅屏障 + 摘要）。
 * 旧 Web 拿到的是投影后的 {deviceId, chatId}（见 projectLegacyResumeResponse）。
 */
export const resumedChatSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    chatId: chatIdSchema,
    subscriptionId: opaqueIdSchema,
    summary: chatSummarySchema,
    replayTo: chatSeqSchema,
  })
  .strict()

export const failedChatSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    chatId: chatIdSchema,
    error: protocolErrorSchema,
  })
  .strict()

/**
 * /ws/ui 重连后的 resume：重新订阅设备/升级，并请求 gateway 重开终端、watch 与对话订阅。
 * watches/chats 为 v2 新增可选字段：旧 Web 不发送，gateway 也不回传对应字段
 * （旧 Web 的 strict 响应 schema 不认识这些字段）。
 */
export const resumeBodySchema = z
  .object({
    deviceIds: z.array(nonEmptyStringSchema).optional(),
    updateIds: z.array(nonEmptyStringSchema).optional(),
    terminals: z.array(resumeTerminalSchema).optional(),
    watches: z.array(resumeWatchSchema).optional(),
    chats: z.array(resumeChatSchema).optional(),
  })
  .strict()

export const resumedTerminalSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    session: nonEmptyStringSchema,
    channel: u32Schema,
  })
  .strict()

/** resume 时未能重开的终端及原因（如会话已不存在、设备离线）。 */
export const failedTerminalSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    session: nonEmptyStringSchema,
    error: protocolErrorSchema,
  })
  .strict()

export const resumeResponseSchema = z
  .object({
    devices: z.array(deviceSummarySchema),
    updates: z.array(updateRecordSchema),
    terminals: z.array(resumedTerminalSchema),
    failedTerminals: z.array(failedTerminalSchema).optional(),
    /** 仅在请求带 watches 时出现。 */
    watches: z.array(resumedWatchSchema).optional(),
    failedWatches: z.array(failedWatchSchema).optional(),
    /** 仅在请求带 chats 时出现；事件回放走 chat.event。 */
    chats: z.array(resumedChatSchema).optional(),
    failedChats: z.array(failedChatSchema).optional(),
  })
  .strict()

export const uiTermOpenBodySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    session: nonEmptyStringSchema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

export const uiTermOpenResponseSchema = z.object({ channel: u32Schema }).strict()

export const uiTermResizeBodySchema = z
  .object({
    channel: u32Schema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

export const uiTermCloseBodySchema = z.object({ channel: u32Schema }).strict()

export const uiDeviceStatusBodySchema = z.object({ device: deviceSummarySchema }).strict()

/** 设备已被移除（凭据吊销、列表删除）。 */
export const uiDeviceRemovedBodySchema = z.object({ deviceId: nonEmptyStringSchema }).strict()

export const uiExecOutputBodySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    execId: nonEmptyStringSchema,
    stream: execStreamSchema,
    data: z.string(),
    truncated: z.boolean().optional(),
  })
  .strict()

export const uiExecExitBodySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    execId: nonEmptyStringSchema,
    code: z.number().int().nullable(),
    signal: z.string().nullable(),
    reason: execExitReasonSchema,
  })
  .strict()

export const uiTermClosedBodySchema = z
  .object({
    channel: u32Schema,
    reason: termClosedReasonSchema,
  })
  .strict()

export const uiUpdateStatusBodySchema = z.object({ update: updateRecordSchema }).strict()

/** 项目列表变化：推送全量列表，供多窗口同步。 */
export const uiProjectsBodySchema = z.object({ projects: z.array(projectSchema) }).strict()

/** gateway→browser 的引擎安装状态：追加 deviceId。 */
export const uiEnginesStatusBodySchema = withDeviceId(enginesStatusBodySchema)

/** Agent 配置 rev 变化。 */
export const uiAgentConfigChangedBodySchema = z
  .object({ rev: z.number().int().nonnegative() })
  .strict()

/** 单台设备的 Agent 配置应用进度。 */
export const uiAgentConfigDeviceStatusBodySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    appliedRev: z.number().int().nonnegative().optional(),
    pendingRev: z.number().int().nonnegative().optional(),
    error: agentConfigAppliedErrorSchema.optional(),
  })
  .strict()

export type ResumeResponse = z.infer<typeof resumeResponseSchema>
