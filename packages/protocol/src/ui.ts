import { z } from 'zod'

import {
  deviceSummarySchema,
  emptyObjectSchema,
  execExitReasonSchema,
  execStreamSchema,
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  projectDeviceToolsWithoutSystemEngines,
  projectSchema,
  termClosedReasonSchema,
  updateRecordSchema,
  u32Schema,
  type DeviceSummary,
} from './common.js'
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
  chatHistoryBodySchema,
  chatHistoryResponseSchema,
  chatEventBodySchema,
  chatExportBodySchema,
  chatExportResponseSchema,
  chatForkBodySchema,
  chatForkResponseSchema,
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
  type ChatSubscribeResponse,
} from './chat.js'
import {
  enginesStatusBodySchema,
  isSystemEngine,
  projectEngineStatusMapWithoutSystemEngines,
  type EngineStatusMap,
} from './engines.js'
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
  gitBranchesBodySchema,
  gitBranchesResponseSchema,
  gitCheckoutBodySchema,
  gitCommitBodySchema,
  gitDiffBaseBodySchema,
  gitDiffBaseResponseSchema,
  gitDiscardBodySchema,
  gitStageBodySchema,
  gitStatusBodySchema,
  gitStatusResponseSchema,
  gitUnstageBodySchema,
} from './broker.js'
import { protocolErrorSchema, type ProtocolError } from './errors.js'
import {
  envelopeSchema,
  formatIssues,
  parseFailure,
  parseJson,
  responseEnvelopeSchema,
  type FrameId,
  type ParseResult,
} from './frames.js'

/** 订阅设备状态：deviceIds 省略或为空表示订阅全部设备（整体替换订阅集）。 */
export const devicesSubscribeBodySchema = z
  .object({
    deviceIds: z.array(nonEmptyStringSchema).optional(),
  })
  .strict()

export const devicesSubscribeResponseSchema = z.object({ devices: z.array(deviceSummarySchema) }).strict()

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
  chatAnswerCancelBodyObjectSchema.extend({ deviceId: nonEmptyStringSchema }).omit({ clientProto: true }),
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

/**
 * gateway→browser 的对话事件：追加 deviceId。subscriptionId 已由共享
 * chatEventBodySchema 定义（定向回放帧必带，实时帧不带）。
 * 交付顺序：订阅回执 → snapshot（如有）→ 连续回放直到 replayTo → 实时帧（seq > replayTo）。
 * 订阅窗口在收到回执前收到的实时帧按 seq 暂存，回放完成后合并。
 */
export const uiChatEventBodySchema = withDeviceId(chatEventBodySchema)

/** 对话列表有变化（新建、关闭、模式或标题改变）：提示 web 重新拉取 chat.list。 */
export const uiChatsChangedBodySchema = z
  .object({ deviceId: nonEmptyStringSchema })
  .strict()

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


export const uiDirections = ['browser->gateway', 'gateway->browser'] as const

export type UiDirection = (typeof uiDirections)[number]

export type UiOpKind = 'req' | 'evt'

export interface UiOpDef {
  kind: UiOpKind
  direction: UiDirection
  body: z.ZodTypeAny
  response?: z.ZodTypeAny
}

/** /ws/ui op 全集。req 由浏览器发起；evt 由 gateway 推送。 */
export const uiOps = {
  'devices.subscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: devicesSubscribeBodySchema,
    response: devicesSubscribeResponseSchema,
  },
  resume: {
    kind: 'req',
    direction: 'browser->gateway',
    body: resumeBodySchema,
    response: resumeResponseSchema,
  },
  'term.open': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermOpenBodySchema,
    response: uiTermOpenResponseSchema,
  },
  'term.resize': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermResizeBodySchema,
    response: emptyObjectSchema,
  },
  'term.close': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermCloseBodySchema,
    response: emptyObjectSchema,
  },
  'device.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiDeviceStatusBodySchema,
  },
  'device.removed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiDeviceRemovedBodySchema,
  },
  'exec.output': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiExecOutputBodySchema,
  },
  'exec.exit': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiExecExitBodySchema,
  },
  'term.closed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiTermClosedBodySchema,
  },
  'update.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiUpdateStatusBodySchema,
  },
  projects: {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiProjectsBodySchema,
  },
  'fs.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsListBodySchema,
    response: uiFsListResponseSchema,
  },
  'fs.stat': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsStatBodySchema,
    response: uiFsStatResponseSchema,
  },
  'fs.read': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsReadBodySchema,
    response: uiFsReadResponseSchema,
  },
  'fs.writeBegin': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWriteBeginBodySchema,
    response: uiFsWriteBeginResponseSchema,
  },
  'fs.writeChunk': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWriteChunkBodySchema,
    response: emptyObjectSchema,
  },
  'fs.writeCommit': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWriteCommitBodySchema,
    response: uiFsWriteCommitResponseSchema,
  },
  'fs.writeAbort': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWriteAbortBodySchema,
    response: emptyObjectSchema,
  },
  'fs.mkdir': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsMkdirBodySchema,
    response: emptyObjectSchema,
  },
  'fs.rename': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsRenameBodySchema,
    response: emptyObjectSchema,
  },
  'fs.delete': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsDeleteBodySchema,
    response: emptyObjectSchema,
  },
  'fs.watch': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWatchBodySchema,
    response: uiFsWatchResponseSchema,
  },
  'fs.unwatch': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsUnwatchBodySchema,
    response: emptyObjectSchema,
  },
  'fs.changed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiFsChangedBodySchema,
  },
  'git.status': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitStatusBodySchema,
    response: uiGitStatusResponseSchema,
  },
  'git.diffBase': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitDiffBaseBodySchema,
    response: uiGitDiffBaseResponseSchema,
  },
  'git.stage': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitStageBodySchema,
    response: emptyObjectSchema,
  },
  'git.unstage': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitUnstageBodySchema,
    response: emptyObjectSchema,
  },
  'git.discard': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitDiscardBodySchema,
    response: emptyObjectSchema,
  },
  'git.commit': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitCommitBodySchema,
    response: emptyObjectSchema,
  },
  'git.branches': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitBranchesBodySchema,
    response: uiGitBranchesResponseSchema,
  },
  'git.checkout': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitCheckoutBodySchema,
    response: emptyObjectSchema,
  },
  'chat.create': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatCreateBodySchema,
    response: uiChatCreateResponseSchema,
  },
  'chat.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatListBodySchema,
    response: uiChatListResponseSchema,
  },
  'chat.send': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatSendBodySchema,
    response: emptyObjectSchema,
  },
  'chat.interrupt': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatInterruptBodySchema,
    response: emptyObjectSchema,
  },
  'chat.approve': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatApproveBodySchema,
    response: emptyObjectSchema,
  },
  'chat.answer': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatAnswerBodySchema,
    response: emptyObjectSchema,
  },
  'chat.setModel': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatSetModelBodySchema,
    response: emptyObjectSchema,
  },
  'chat.queueEdit': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatQueueEditBodySchema,
    response: emptyObjectSchema,
  },
  'chat.setMode': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatSetModeBodySchema,
    response: emptyObjectSchema,
  },
  'chat.subscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatSubscribeBodySchema,
    response: uiChatSubscribeResponseSchema,
  },
  'chat.unsubscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatUnsubscribeBodySchema,
    response: emptyObjectSchema,
  },
  'chat.close': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatCloseBodySchema,
    response: emptyObjectSchema,
  },
  'chat.catalog': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatCatalogBodySchema,
    response: uiChatCatalogResponseSchema,
  },
  'chat.blobGet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatBlobGetBodySchema,
    response: uiChatBlobGetResponseSchema,
  },
  'chat.fork': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatForkBodySchema,
    response: uiChatForkResponseSchema,
  },
  'chat.rewindFiles': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatRewindFilesBodySchema,
    response: uiChatRewindFilesResponseSchema,
  },
  'chat.revert': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatRevertBodySchema,
    response: uiChatRevertResponseSchema,
  },
  'chat.compact': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatCompactBodySchema,
    response: emptyObjectSchema,
  },
  'chat.rename': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatRenameBodySchema,
    response: emptyObjectSchema,
  },
  'chat.archive': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatArchiveBodySchema,
    response: emptyObjectSchema,
  },
  'chat.mcp': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatMcpBodySchema,
    response: uiChatMcpResponseSchema,
  },
  'chat.export': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatExportBodySchema,
    response: uiChatExportResponseSchema,
  },
  'chat.diff': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatDiffBodySchema,
    response: uiChatDiffResponseSchema,
  },
  'chat.childHistory': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatChildHistoryBodySchema,
    response: uiChatChildHistoryResponseSchema,
  },
  'chat.history': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatHistoryBodySchema,
    response: uiChatHistoryResponseSchema,
  },
  'chat.event': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiChatEventBodySchema,
  },
  'chats.changed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiChatsChangedBodySchema,
  },
  'engines.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiEnginesStatusBodySchema,
  },
  'agentConfig.changed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiAgentConfigChangedBodySchema,
  },
  'agentConfig.deviceStatus': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiAgentConfigDeviceStatusBodySchema,
  },
} as const satisfies Record<string, UiOpDef>

export type UiOp = keyof typeof uiOps

type UiEntry<T extends UiOp> = (typeof uiOps)[T]

export type UiReqOp = {
  [K in UiOp]: UiEntry<K> extends { kind: 'req' } ? K : never
}[UiOp]

export type UiEvtOp = {
  [K in UiOp]: UiEntry<K> extends { kind: 'evt' } ? K : never
}[UiOp]

export type UiReqBodyMap = { [K in UiReqOp]: z.infer<UiEntry<K>['body']> }

export type UiResBodyMap = { [K in UiReqOp]: z.infer<UiEntry<K>['response']> }

export type UiEvtBodyMap = { [K in UiEvtOp]: z.infer<UiEntry<K>['body']> }

export type UiReqBody<T extends UiReqOp> = UiReqBodyMap[T]

export type UiResBody<T extends UiReqOp> = UiResBodyMap[T]

export type UiEvtBody<T extends UiEvtOp> = UiEvtBodyMap[T]

export type UiRequestFrame<T extends UiReqOp = UiReqOp> = {
  [K in T]: { t: 'req'; id: FrameId; op: K; body: UiReqBodyMap[K] }
}[T]

export type UiResponseFrame<T extends UiReqOp = UiReqOp> = {
  [K in T]:
    | { t: 'res'; id: FrameId; ok: true; body: UiResBodyMap[K] }
    | { t: 'res'; id: FrameId; ok: false; error: ProtocolError }
}[T]

export type UiEventFrame<T extends UiEvtOp = UiEvtOp> = {
  [K in T]: { t: 'evt'; op: K; body: UiEvtBodyMap[K] }
}[T]

export type UiFrame = UiRequestFrame | UiResponseFrame | UiEventFrame

function lookupUiOp(op: string): UiOpDef | undefined {
  return (uiOps as Record<string, UiOpDef>)[op]
}

/**
 * 解析 /ws/ui 文本帧；语义同 parseBrokerFrame：
 * req/evt 严格按 op 校验 body，res 只能校验信封（body 用 parseUiResponse 校验）。
 */
export function parseUiFrame(text: string): ParseResult<UiFrame> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = envelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  const frame = envelope.data
  if (frame.t === 'res') {
    return { ok: true, frame: frame as UiResponseFrame }
  }
  const def = lookupUiOp(frame.op)
  if (def === undefined || def.kind !== frame.t) {
    return parseFailure(`unknown or mismatched ui ${frame.t} op: ${frame.op}`)
  }
  const body = def.body.safeParse(frame.body)
  if (!body.success) {
    return parseFailure(`${frame.op} body: ${formatIssues(body.error)}`)
  }
  if (frame.t === 'req') {
    return {
      ok: true,
      frame: {
        t: 'req',
        id: frame.id,
        op: frame.op as UiReqOp,
        body: body.data,
      } as UiRequestFrame,
    }
  }
  return {
    ok: true,
    frame: { t: 'evt', op: frame.op as UiEvtOp, body: body.data } as UiEventFrame,
  }
}

/** 调用方按 id 关联出请求 op 后，用它校验 res body。 */
export function parseUiResponse<T extends UiReqOp>(
  op: T,
  text: string,
): ParseResult<UiResponseFrame<T>> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = responseEnvelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  if (!envelope.data.ok) {
    return { ok: true, frame: envelope.data as UiResponseFrame<T> }
  }
  const body = uiOps[op].response.safeParse(envelope.data.body)
  if (!body.success) {
    return parseFailure(`${op} response body: ${formatIssues(body.error)}`)
  }
  return {
    ok: true,
    frame: {
      t: 'res',
      id: envelope.data.id,
      ok: true,
      body: body.data,
    } as UiResponseFrame<T>,
  }
}

/** 便于运行期断言：op 是否属于 /ws/ui 协议。 */
export function isUiOp(op: string): op is UiOp {
  return Object.prototype.hasOwnProperty.call(uiOps, op)
}

/** 便于运行期断言：请求是否由 origin 一侧发起 / 事件是否由 origin 一侧推送。 */
export function isUiOpFrom(op: UiOp, origin: 'browser' | 'gateway'): boolean {
  return uiOps[op].direction.startsWith(origin)
}

// ---------------------------------------------------------------------------
// 旧形状投影（B2）
// ---------------------------------------------------------------------------

export type ResumeResponse = z.infer<typeof resumeResponseSchema>

export type LegacyDeviceSummary = Omit<DeviceSummary, 'engines'>

export interface LegacyResumedChat {
  deviceId: string
  chatId: string
}

export type LegacyResumeResponse = Omit<ResumeResponse, 'devices' | 'chats'> & {
  devices: LegacyDeviceSummary[]
  chats?: LegacyResumedChat[]
}

export interface LegacyDeviceStatusBody {
  device: LegacyDeviceSummary
}

/** 去掉 DeviceSummary 上 Phase C 新增的 engines 字段，并剥离 engines.v2 的 tools.agy。 */
export function projectLegacyDeviceSummary(device: DeviceSummary): LegacyDeviceSummary {
  const { engines: _engines, ...legacy } = device
  if (legacy.tools?.agy !== undefined) {
    return { ...legacy, tools: projectDeviceToolsWithoutSystemEngines(legacy.tools) }
  }
  return legacy
}

/** 把 resume 响应投影成旧 Web 认识的形状：devices 去 engines，chats 只剩 deviceId/chatId。 */
export function projectLegacyResumeResponse(response: ResumeResponse): LegacyResumeResponse {
  const { devices, chats, ...rest } = response
  return {
    ...rest,
    devices: devices.map(projectLegacyDeviceSummary),
    ...(chats === undefined
      ? {}
      : { chats: chats.map(chat => ({ deviceId: chat.deviceId, chatId: chat.chatId })) }),
  }
}

/** 未协商的 UI 连接收到的 chat.subscribe 回执仍是旧的空对象。 */
export function projectLegacyChatSubscribeResponse(
  _response?: ChatSubscribeResponse,
): Record<string, never> {
  return {}
}

export function projectLegacyDeviceStatusBody(body: {
  device: DeviceSummary
}): LegacyDeviceStatusBody {
  return { device: projectLegacyDeviceSummary(body.device) }
}

/**
 * 未协商（未带 `?features=` 或未含 chat.v2）的 /ws/ui 连接统一走此投影：
 * 新事件直接丢弃（返回 null/undefined），已知新字段剥离。
 * 调用方遇到 null/undefined 不得发送该帧。
 */
export function projectLegacyUiEventBody(op: string, body: unknown): unknown | null | undefined {
  // 未协商 chat.v2 的连接不建立 v2 聊天订阅，也不接收 chat.event（含定向回放帧）。
  if (op === 'chat.event') return null
  if (op === 'chats.changed' || op === 'engines.status') return undefined
  if (op === 'agentConfig.changed' || op === 'agentConfig.deviceStatus') return undefined
  if (op === 'device.status') {
    return projectLegacyDeviceStatusBody(body as { device: DeviceSummary })
  }
  return body
}

// ---------------------------------------------------------------------------
// 系统引擎投影（A4，engines.v2 轴；独立于上面的 chat.v2/engines.v1 旧形状投影）
// ---------------------------------------------------------------------------

/** 未协商 engines.v2 的 Web：设备摘要的 engines 与 tools 去掉系统引擎键。 */
export function projectDeviceSummaryWithoutSystemEngines(device: DeviceSummary): DeviceSummary {
  const engines =
    device.engines === undefined
      ? undefined
      : projectEngineStatusMapWithoutSystemEngines(device.engines)
  const tools =
    device.tools === undefined
      ? undefined
      : projectDeviceToolsWithoutSystemEngines(device.tools)
  if (engines === device.engines && tools === device.tools) return device
  return {
    ...device,
    ...(engines === undefined ? {} : { engines }),
    ...(tools === undefined ? {} : { tools }),
  }
}

/** 未协商 engines.v2 的 Web：`engines.status` 事件去掉系统引擎键。 */
export function projectUiEnginesStatusBodyWithoutSystemEngines(body: {
  deviceId: string
  engines: EngineStatusMap
}): { deviceId: string; engines: EngineStatusMap } {
  return { ...body, engines: projectEngineStatusMapWithoutSystemEngines(body.engines) }
}

/**
 * 未协商 engines.v2 的 Web：resume 回执的设备去掉系统引擎键；系统引擎对话不静默丢弃，
 * 改列入 `failedChats{code:'PROTOCOL_UNSUPPORTED'}`（gateway 另需向 broker 退订）。
 */
export function projectResumeResponseWithoutSystemEngines(response: ResumeResponse): ResumeResponse {
  const devices = response.devices.map(projectDeviceSummaryWithoutSystemEngines)
  if (response.chats === undefined) return { ...response, devices }
  const chats: NonNullable<ResumeResponse['chats']> = []
  const failedChats: NonNullable<ResumeResponse['failedChats']> = [...(response.failedChats ?? [])]
  for (const chat of response.chats) {
    if (isSystemEngine(chat.summary.engine)) {
      failedChats.push({
        deviceId: chat.deviceId,
        chatId: chat.chatId,
        error: {
          code: 'PROTOCOL_UNSUPPORTED',
          message: `UI did not negotiate engines.v2 (chat engine ${chat.summary.engine})`,
        },
      })
    } else {
      chats.push(chat)
    }
  }
  return { ...response, devices, chats, ...(failedChats.length > 0 ? { failedChats } : {}) }
}
