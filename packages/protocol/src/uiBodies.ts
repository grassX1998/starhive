import { z } from 'zod'

import { agentConfigAppliedErrorSchema } from './agentConfig.js'
import {
  chatAnswerAnswersBodyObjectSchema,
  chatAnswerCancelBodyObjectSchema,
  chatApproveBodySchema,
  chatApproveV3BodyObjectSchema,
  chatArchiveBodySchema,
  chatBlobGetBodySchema,
  chatBlobGetResponseSchema,
  chatCatalogBodySchema,
  chatCatalogResponseSchema,
  chatChildHistoryBodySchema,
  chatChildHistoryResponseSchema,
  chatCloseBodySchema,
  chatCompactBodySchema,
  chatCreateBodyForUiObjectSchema,
  chatCreateResponseSchema,
  chatDiffBodySchema,
  chatDiffResponseSchema,
  chatEventBodySchema,
  chatExportBodySchema,
  chatExportResponseSchema,
  chatForkBodySchema,
  chatForkResponseSchema,
  chatHistoryBodySchema,
  chatHistoryResponseSchema,
  chatIdSchema,
  chatInterruptBodySchema,
  chatListBodySchema,
  chatListResponseSchema,
  chatMcpBodyObjectSchema,
  chatMcpResponseSchema,
  chatQueueEditBodyObjectSchema,
  chatRenameBodySchema,
  chatRevertBodySchema,
  chatRevertResponseSchema,
  chatRewindFilesBodySchema,
  chatRewindFilesResponseSchema,
  chatSendBodyObjectSchema,
  chatSendV3BodySchema,
  chatSeqSchema,
  chatSetModeBodySchema,
  chatSetModelBodySchema,
  chatStopTaskBodySchema,
  chatStopTaskResponseSchema,
  chatSubscribeBodySchema,
  chatSubscribeResponseSchema,
  chatSummarySchema,
  chatUnsubscribeBodySchema,
  validateChatAnswerAnswers,
  validateChatApproveV3Body,
  validateChatEngineMode,
  validateChatMcpBody,
  validateChatQueueEditBody,
  validateChatSendBody,
} from './chat.js'
import {
  deviceSummarySchema,
  execExitReasonSchema,
  execStreamSchema,
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  projectSchema,
  termClosedReasonSchema,
  updateRecordSchema,
  u32Schema,
} from './common.js'
import { enginesStatusBodySchema } from './engines.js'
import { protocolErrorSchema } from './errors.js'
import {
  fsChangedBodySchema,
  fsDeleteBodySchema,
  fsListBodySchema,
  fsListResponseSchema,
  fsMkdirBodySchema,
  fsReadBodySchema,
  fsReadResponseSchema,
  fsRenameBodySchema,
  fsStatBodySchema,
  fsStatResponseSchema,
  fsUnwatchBodySchema,
  fsWatchBodySchema,
  fsWatchResponseSchema,
  fsWriteAbortBodySchema,
  fsWriteBeginBodySchema,
  fsWriteBeginResponseSchema,
  fsWriteChunkBodySchema,
  fsWriteCommitBodySchema,
  fsWriteCommitResponseSchema,
} from './fs.js'
import {
  gitBranchDeleteBodySchema,
  gitBranchRenameBodySchema,
  gitBranchRenameResponseSchema,
  gitBranchesBodySchema,
  gitBranchesResponseSchema,
  gitCheckoutBodySchema,
  gitCommitBodySchema,
  gitDiffBaseBodySchema,
  gitDiffBaseResponseSchema,
  gitDiffBranchBodySchema,
  gitDiffBranchResponseSchema,
  gitDiscardBodySchema,
  gitMergeCheckBodySchema,
  gitMergeCheckResponseSchema,
  gitStageBodySchema,
  gitStatusBodySchema,
  gitStatusResponseSchema,
  gitUnstageBodySchema,
  gitWorktreeCreateBodySchema,
  gitWorktreeCreateResponseSchema,
  gitWorktreeListBodySchema,
  gitWorktreeListResponseSchema,
  gitWorktreeRemoveBodySchema,
} from './git.js'
import {
  taskArchiveBodySchema,
  taskArchiveResponseSchema,
  taskCancelSetupBodySchema,
  taskCancelSetupResponseSchema,
  taskCreateBodyObjectSchema,
  taskCreateResponseSchema,
  taskSetupProgressBodySchema,
} from './task.js'
import {
  gitFetchBodySchema,
  gitPushBodySchema,
  gitPushResponseSchema,
  gitRemoteInfoBodySchema,
  gitRemoteInfoResponseSchema,
  scmAccountDeleteBodySchema,
  scmAccountListBodySchema,
  scmAccountListResponseSchema,
  scmAccountPutBodySchema,
  scmAccountPutResponseSchema,
  scmAccountTestBodySchema,
  scmAccountTestResponseSchema,
  scmPrCreateBodySchema,
  scmPrCreateResponseSchema,
  scmProjectGetBodySchema,
  scmProjectGetResponseSchema,
  scmProjectPutBodySchema,
  scmProjectPutResponseSchema,
  taskDeliveryUpdateBodySchema,
  taskDeliveryUpdateResponseSchema,
  taskFailedCheckLogBodySchema,
  taskFailedCheckLogResponseSchema,
  taskRefreshRemoteBodySchema,
  taskRefreshRemoteResponseSchema,
  taskRemoteStatusEventSchema,
} from './scm.js'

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

// ---------------------------------------------------------------------------
// fs / git / chat（浏览器侧：body 在 broker 侧 schema 上追加 deviceId）
// ---------------------------------------------------------------------------

const withDeviceId = <T extends z.ZodObject<z.ZodRawShape>>(schema: T) =>
  schema.extend({ deviceId: nonEmptyStringSchema })

/** UI 侧不允许浏览器自带 clientProto：gateway 按本连接的协商结果填写。 */
const withDeviceIdChat = <T extends z.ZodObject<z.ZodRawShape>>(schema: T) =>
  withDeviceId(schema).omit({ clientProto: true })

export const uiFsListBodySchema = withDeviceId(fsListBodySchema)
export const uiFsListResponseSchema = fsListResponseSchema

export const uiFsStatBodySchema = withDeviceId(fsStatBodySchema)
export const uiFsStatResponseSchema = fsStatResponseSchema

export const uiFsReadBodySchema = withDeviceId(fsReadBodySchema)
export const uiFsReadResponseSchema = fsReadResponseSchema

export const uiFsWriteBeginBodySchema = withDeviceId(fsWriteBeginBodySchema)
export const uiFsWriteBeginResponseSchema = fsWriteBeginResponseSchema

export const uiFsWriteChunkBodySchema = withDeviceId(fsWriteChunkBodySchema)
export const uiFsWriteCommitBodySchema = withDeviceId(fsWriteCommitBodySchema)
export const uiFsWriteCommitResponseSchema = fsWriteCommitResponseSchema
export const uiFsWriteAbortBodySchema = withDeviceId(fsWriteAbortBodySchema)

export const uiFsMkdirBodySchema = withDeviceId(fsMkdirBodySchema)
export const uiFsRenameBodySchema = withDeviceId(fsRenameBodySchema)
export const uiFsDeleteBodySchema = withDeviceId(fsDeleteBodySchema)

export const uiFsWatchBodySchema = withDeviceId(fsWatchBodySchema)
export const uiFsWatchResponseSchema = fsWatchResponseSchema
export const uiFsUnwatchBodySchema = withDeviceId(fsUnwatchBodySchema)

/** gateway→browser 的文件变化事件：追加 deviceId 便于多设备路由。 */
export const uiFsChangedBodySchema = withDeviceId(fsChangedBodySchema)

export const uiGitStatusBodySchema = withDeviceId(gitStatusBodySchema)
export const uiGitStatusResponseSchema = gitStatusResponseSchema

export const uiGitDiffBaseBodySchema = withDeviceId(gitDiffBaseBodySchema)
export const uiGitDiffBaseResponseSchema = gitDiffBaseResponseSchema

export const uiGitStageBodySchema = withDeviceId(gitStageBodySchema)
export const uiGitUnstageBodySchema = withDeviceId(gitUnstageBodySchema)
export const uiGitDiscardBodySchema = withDeviceId(gitDiscardBodySchema)
export const uiGitCommitBodySchema = withDeviceId(gitCommitBodySchema)

export const uiGitBranchesBodySchema = withDeviceId(gitBranchesBodySchema)
export const uiGitBranchesResponseSchema = gitBranchesResponseSchema

export const uiGitCheckoutBodySchema = withDeviceId(gitCheckoutBodySchema)

export const uiGitWorktreeListBodySchema = withDeviceId(gitWorktreeListBodySchema)
export const uiGitWorktreeListResponseSchema = gitWorktreeListResponseSchema

export const uiGitWorktreeCreateBodySchema = withDeviceId(gitWorktreeCreateBodySchema)
export const uiGitWorktreeCreateResponseSchema = gitWorktreeCreateResponseSchema

export const uiGitWorktreeRemoveBodySchema = withDeviceId(gitWorktreeRemoveBodySchema)

export const uiGitBranchRenameBodySchema = withDeviceId(gitBranchRenameBodySchema)
export const uiGitBranchRenameResponseSchema = gitBranchRenameResponseSchema

export const uiGitBranchDeleteBodySchema = withDeviceId(gitBranchDeleteBodySchema)

export const uiGitDiffBranchBodySchema = withDeviceId(gitDiffBranchBodySchema)
export const uiGitDiffBranchResponseSchema = gitDiffBranchResponseSchema

export const uiGitMergeCheckBodySchema = withDeviceId(gitMergeCheckBodySchema)
export const uiGitMergeCheckResponseSchema = gitMergeCheckResponseSchema

export const uiGitRemoteInfoBodySchema = withDeviceId(gitRemoteInfoBodySchema)
export const uiGitRemoteInfoResponseSchema = gitRemoteInfoResponseSchema

export const uiGitFetchBodySchema = withDeviceId(gitFetchBodySchema)

export const uiGitPushBodySchema = withDeviceId(gitPushBodySchema)
export const uiGitPushResponseSchema = gitPushResponseSchema

export const uiScmAccountListBodySchema = withDeviceId(scmAccountListBodySchema)
export const uiScmAccountListResponseSchema = scmAccountListResponseSchema

export const uiScmAccountPutBodySchema = withDeviceId(scmAccountPutBodySchema)
export const uiScmAccountPutResponseSchema = scmAccountPutResponseSchema

export const uiScmAccountDeleteBodySchema = withDeviceId(scmAccountDeleteBodySchema)

export const uiScmAccountTestBodySchema = withDeviceId(scmAccountTestBodySchema)
export const uiScmAccountTestResponseSchema = scmAccountTestResponseSchema

export const uiScmProjectGetBodySchema = withDeviceId(scmProjectGetBodySchema)
export const uiScmProjectGetResponseSchema = scmProjectGetResponseSchema

export const uiScmProjectPutBodySchema = withDeviceId(scmProjectPutBodySchema)
export const uiScmProjectPutResponseSchema = scmProjectPutResponseSchema

export const uiScmPrCreateBodySchema = withDeviceIdChat(scmPrCreateBodySchema)
export const uiScmPrCreateResponseSchema = scmPrCreateResponseSchema

export const uiTaskCreateBodySchema = taskCreateBodyObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .omit({ clientProto: true })
  .superRefine(validateChatEngineMode)
export const uiTaskCreateResponseSchema = taskCreateResponseSchema

export const uiTaskCancelSetupBodySchema = withDeviceId(taskCancelSetupBodySchema)
export const uiTaskCancelSetupResponseSchema = taskCancelSetupResponseSchema

export const uiTaskArchiveBodySchema = withDeviceIdChat(taskArchiveBodySchema)
export const uiTaskArchiveResponseSchema = taskArchiveResponseSchema

export const uiTaskSetupProgressBodySchema = withDeviceId(taskSetupProgressBodySchema)

export const uiTaskRefreshRemoteBodySchema = taskRefreshRemoteBodySchema.extend({
  deviceId: nonEmptyStringSchema,
})
export const uiTaskRefreshRemoteResponseSchema = taskRefreshRemoteResponseSchema

export const uiTaskFailedCheckLogBodySchema = taskFailedCheckLogBodySchema.extend({
  deviceId: nonEmptyStringSchema,
})
export const uiTaskFailedCheckLogResponseSchema = taskFailedCheckLogResponseSchema

export const uiTaskDeliveryUpdateBodySchema = taskDeliveryUpdateBodySchema.extend({
  deviceId: nonEmptyStringSchema,
})
export const uiTaskDeliveryUpdateResponseSchema = taskDeliveryUpdateResponseSchema

export const uiTaskRemoteStatusBodySchema = taskRemoteStatusEventSchema.extend({
  deviceId: nonEmptyStringSchema,
})

export const uiChatCreateBodySchema = chatCreateBodyForUiObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .omit({ clientProto: true })
  .superRefine(validateChatEngineMode)
export const uiChatCreateResponseSchema = chatCreateResponseSchema

export const uiChatListBodySchema = withDeviceIdChat(chatListBodySchema)
export const uiChatListResponseSchema = chatListResponseSchema

/**
 * chat.send / chat.approve 的 UI 联合：v2 形状原样接受，v3 形状由 gateway 按
 * 本连接的 chat.v3 协商结果附 clientProto 后转发。浏览器不得自带 clientProto。
 */
export const uiChatSendBodySchema = z.union([
  chatSendBodyObjectSchema
    .extend({ deviceId: nonEmptyStringSchema })
    .omit({ clientProto: true })
    .superRefine(validateChatSendBody),
  chatSendV3BodySchema.extend({ deviceId: nonEmptyStringSchema }).omit({ clientProto: true }),
])
export const uiChatInterruptBodySchema = withDeviceIdChat(chatInterruptBodySchema)
export const uiChatApproveBodySchema = z.union([
  chatApproveBodySchema.extend({ deviceId: nonEmptyStringSchema }).omit({ clientProto: true }),
  chatApproveV3BodyObjectSchema
    .extend({ deviceId: nonEmptyStringSchema })
    .omit({ clientProto: true })
    .superRefine(validateChatApproveV3Body),
])
export const uiChatSetModeBodySchema = withDeviceIdChat(chatSetModeBodySchema)
export const uiChatSubscribeBodySchema = withDeviceIdChat(chatSubscribeBodySchema)
export const uiChatSubscribeResponseSchema = chatSubscribeResponseSchema
export const uiChatUnsubscribeBodySchema = withDeviceIdChat(chatUnsubscribeBodySchema)
export const uiChatCloseBodySchema = withDeviceIdChat(chatCloseBodySchema)

/** chat.v3 第二批：问题回答、模型切换、队列编辑。浏览器必须协商 chat.v3。 */
export const uiChatAnswerBodySchema = z.union([
  chatAnswerAnswersBodyObjectSchema
    .extend({ deviceId: nonEmptyStringSchema })
    .omit({ clientProto: true })
    .superRefine(validateChatAnswerAnswers),
  chatAnswerCancelBodyObjectSchema
    .extend({ deviceId: nonEmptyStringSchema })
    .omit({ clientProto: true }),
])
export const uiChatSetModelBodySchema = withDeviceIdChat(chatSetModelBodySchema)
export const uiChatQueueEditBodySchema = chatQueueEditBodyObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .omit({ clientProto: true })
  .superRefine(validateChatQueueEditBody)

/**
 * chat.v3 第一批：只读目录与 blob 读取。浏览器必须协商 chat.v3；
 * gateway 在转发前按连接协商结果校验并附 clientProto。
 */
export const uiChatCatalogBodySchema = withDeviceIdChat(chatCatalogBodySchema)
export const uiChatCatalogResponseSchema = chatCatalogResponseSchema
export const uiChatBlobGetBodySchema = withDeviceIdChat(chatBlobGetBodySchema)
export const uiChatBlobGetResponseSchema = chatBlobGetResponseSchema

/** chat.v3 第三批：会话操作、MCP 控制、导出、diff 与子会话历史。浏览器必须协商 chat.v3。 */
export const uiChatForkBodySchema = withDeviceIdChat(chatForkBodySchema)
export const uiChatForkResponseSchema = chatForkResponseSchema
export const uiChatRewindFilesBodySchema = withDeviceIdChat(chatRewindFilesBodySchema)
export const uiChatRewindFilesResponseSchema = chatRewindFilesResponseSchema
export const uiChatRevertBodySchema = withDeviceIdChat(chatRevertBodySchema)
export const uiChatRevertResponseSchema = chatRevertResponseSchema
export const uiChatCompactBodySchema = withDeviceIdChat(chatCompactBodySchema)
export const uiChatRenameBodySchema = withDeviceIdChat(chatRenameBodySchema)
export const uiChatArchiveBodySchema = withDeviceIdChat(chatArchiveBodySchema)
export const uiChatMcpBodySchema = chatMcpBodyObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .omit({ clientProto: true })
  .superRefine(validateChatMcpBody)
export const uiChatMcpResponseSchema = chatMcpResponseSchema
export const uiChatExportBodySchema = withDeviceIdChat(chatExportBodySchema)
export const uiChatExportResponseSchema = chatExportResponseSchema
export const uiChatDiffBodySchema = withDeviceIdChat(chatDiffBodySchema)
export const uiChatDiffResponseSchema = chatDiffResponseSchema
export const uiChatChildHistoryBodySchema = withDeviceIdChat(chatChildHistoryBodySchema)
export const uiChatChildHistoryResponseSchema = chatChildHistoryResponseSchema
export const uiChatHistoryBodySchema = withDeviceIdChat(chatHistoryBodySchema)
export const uiChatHistoryResponseSchema = chatHistoryResponseSchema
export const uiChatStopTaskBodySchema = withDeviceIdChat(chatStopTaskBodySchema)
export const uiChatStopTaskResponseSchema = chatStopTaskResponseSchema

/**
 * gateway→browser 的对话事件：追加 deviceId。subscriptionId 已由共享
 * chatEventBodySchema 定义（定向回放帧必带，实时帧不带）。
 * 交付顺序：订阅回执 → snapshot（如有）→ 连续回放直到 replayTo → 实时帧（seq > replayTo）。
 * 订阅窗口在收到回执前收到的实时帧按 seq 暂存，回放完成后合并。
 */
export const uiChatEventBodySchema = withDeviceId(chatEventBodySchema)

/** 对话列表有变化（新建、关闭、模式或标题改变）：提示 web 重新拉取 chat.list。 */
export const uiChatsChangedBodySchema = z.object({ deviceId: nonEmptyStringSchema }).strict()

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
