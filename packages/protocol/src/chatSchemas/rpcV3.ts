import { z } from 'zod'
import { filePathSchema, nonEmptyStringSchema, opaqueIdSchema } from '../common.js'
import { MAX_CHAT_APPROVAL_EDITED_BYTES, MAX_CHAT_TEXT_CHARS } from '../constants.js'
import { encodedJsonBytes } from '../frames.js'
import {
  chatApprovalDecisionSchema,
  chatApprovalRequestIdSchema,
  chatAttachmentSchema,
  chatBlobRefSchema,
  chatClientProtoSchema,
  chatEventSeqSchema,
  chatIdSchema,
  chatMessageSchema,
  chatModeSchema,
  chatRevertStateSchema,
} from './primitives.js'
import {
  chatStreamEventSchema,
  type ChatStreamEvent,
} from './events.js'
import {
  chatApproveBodySchema,
  chatCatalogMcpSchema,
  chatSendBodySchema,
  validateChatSendBody,
} from './rpcCore.js'

// ---------------------------------------------------------------------------
// chat.v3 第二批/第三批预留 schema（只定义 + 测试，不接线）
// ---------------------------------------------------------------------------

export const CHAT_SEND_DELIVERIES = ['queue', 'steer', 'interrupt', 'next'] as const

export const chatSendDeliverySchema = z.enum(CHAT_SEND_DELIVERIES)

export type ChatSendDelivery = z.infer<typeof chatSendDeliverySchema>

/** v3 提及：文本引擎以 `@path[#Lx-y]` 发出；OpenCode 走原生 file part。 */
export const chatMentionSchema = z
  .object({
    path: filePathSchema,
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  })
  .strict()

export type ChatMention = z.infer<typeof chatMentionSchema>

export const chatSendV3PromptInputSchema = z
  .object({
    kind: z.literal('prompt'),
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
    attachments: z.array(chatAttachmentSchema).max(32).optional(),
    mentions: z.array(chatMentionSchema).max(64).optional(),
  })
  .strict()
  .superRefine(validateChatSendBody)

export const chatSendV3CommandInputSchema = z
  .object({
    kind: z.literal('command'),
    name: nonEmptyStringSchema.max(128),
    args: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export const chatSendV3ShellInputSchema = z
  .object({
    kind: z.literal('shell'),
    command: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

/** `chat.send.input` 严格互斥联合（V5）。 */
export const chatSendV3InputSchema = z.union([
  chatSendV3PromptInputSchema,
  chatSendV3CommandInputSchema,
  chatSendV3ShellInputSchema,
])

export type ChatSendV3Input = z.infer<typeof chatSendV3InputSchema>

/**
 * v3 chat.send（V5）。v2 形状 `{chatId,text,attachments?}` 继续由
 * chatSendBodySchema 接受；broker 车道接线时两者取并集。
 */
export const chatSendV3BodySchema = z
  .object({
    chatId: chatIdSchema,
    clientMessageId: nonEmptyStringSchema.max(128),
    input: chatSendV3InputSchema,
    delivery: chatSendDeliverySchema.optional(),
    /** OpenCode 有暂存回退时必须等于当前 revert_state.version。 */
    revertVersion: z.number().int().nonnegative().optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type ChatSendV3Body = z.infer<typeof chatSendV3BodySchema>

/** 该 chat.send body 是否为 v3 形状（含 input 或 clientMessageId）。 */
export function isChatSendV3Body(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    ('input' in body || 'clientMessageId' in body)
  )
}

/**
 * brokerOps / uiOps 的 chat.send 联合（V5）：v2 `{chatId,text,attachments?}` 继续接受，
 * v3 形状走 clientMessageId + input。两者互斥（strict 多余字段）。
 */
export const chatSendAnyBodySchema = z.union([chatSendBodySchema, chatSendV3BodySchema])

export type ChatSendAnyBody = z.infer<typeof chatSendAnyBodySchema>

/** v3 chat.approve：message 用于拒绝批注；edited 仅改允许字段；nextMode 用于计划批准。 */
export const chatApproveEditedSchema = z
  .object({
    proposalId: opaqueIdSchema,
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

export const chatApproveV3BodyObjectSchema = z
  .object({
    chatId: chatIdSchema,
    requestId: chatApprovalRequestIdSchema,
    decision: chatApprovalDecisionSchema,
    /** 审批本身不重复回传提案哈希；客户端只回 proposalId（V4）。 */
    proposalId: opaqueIdSchema.optional(),
    message: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    edited: chatApproveEditedSchema.optional(),
    nextMode: chatModeSchema.optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export function validateChatApproveV3Body(
  value: { edited?: { text: string } | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.edited !== undefined && encodedJsonBytes(value.edited.text) > MAX_CHAT_APPROVAL_EDITED_BYTES) {
    ctx.addIssue({
      code: 'custom',
      path: ['edited', 'text'],
      message: `edited text must not exceed ${MAX_CHAT_APPROVAL_EDITED_BYTES} bytes`,
    })
  }
}

export const chatApproveV3BodySchema = chatApproveV3BodyObjectSchema.superRefine(
  validateChatApproveV3Body,
)

export type ChatApproveV3Body = z.infer<typeof chatApproveV3BodySchema>

/** 该 chat.approve body 是否使用了 v3 专属字段（v2 形状是 v3 的子集）。 */
export function isChatApproveV3Body(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    ('edited' in body || 'message' in body || 'proposalId' in body || 'nextMode' in body)
  )
}

/** brokerOps / uiOps 的 chat.approve 联合：v2 原样接受，v3 字段只在协商后放行。 */
export const chatApproveAnyBodySchema = z.union([chatApproveBodySchema, chatApproveV3BodySchema])

export type ChatApproveAnyBody = z.infer<typeof chatApproveAnyBodySchema>

export const chatAnswerValuesSchema = z
  .array(z.string().min(1).max(4000))
  .max(8)

export const chatAnswerAnswersBodyObjectSchema = z
  .object({
    chatId: chatIdSchema,
    requestId: chatApprovalRequestIdSchema,
    answers: z.record(nonEmptyStringSchema.max(128), chatAnswerValuesSchema),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export function validateChatAnswerAnswers(
  value: { answers: Record<string, unknown> },
  ctx: z.RefinementCtx,
): void {
  if (Object.keys(value.answers).length > 4) {
    ctx.addIssue({ code: 'custom', path: ['answers'], message: 'answers must have at most 4 keys' })
  }
}

export const chatAnswerAnswersBodySchema = chatAnswerAnswersBodyObjectSchema.superRefine(
  validateChatAnswerAnswers,
)

export const chatAnswerCancelBodyObjectSchema = z
  .object({
    chatId: chatIdSchema,
    requestId: chatApprovalRequestIdSchema,
    cancel: z.literal(true),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

/** chat.answer 严格互斥联合（V4）：逐题回答或取消，不允许同时出现。 */
export const chatAnswerBodySchema = z.union([
  chatAnswerAnswersBodySchema,
  chatAnswerCancelBodyObjectSchema,
])

export type ChatAnswerBody = z.infer<typeof chatAnswerBodySchema>

/** chat.queueEdit（V5）。replace 必须带新文本，其余 op 不得带。 */
export const CHAT_QUEUE_EDIT_OPS = ['cancel', 'steer', 'replace'] as const

export const chatQueueEditOpSchema = z.enum(CHAT_QUEUE_EDIT_OPS)

export const chatQueueEditBodyObjectSchema = z
  .object({
    chatId: chatIdSchema,
    clientMessageId: nonEmptyStringSchema.max(128),
    version: z.number().int().nonnegative(),
    op: chatQueueEditOpSchema,
    text: z.string().min(1).max(MAX_CHAT_TEXT_CHARS).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export function validateChatQueueEditBody(
  value: { op: 'cancel' | 'steer' | 'replace'; text?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.op === 'replace' && value.text === undefined) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: 'replace requires text' })
  }
  if (value.op !== 'replace' && value.text !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: 'text is only allowed for replace' })
  }
}

export const chatQueueEditBodySchema = chatQueueEditBodyObjectSchema.superRefine(
  validateChatQueueEditBody,
)

export type ChatQueueEditBody = z.infer<typeof chatQueueEditBodySchema>

/** chat.setModel（V6）：失败时不改 current；运行中提交的下一轮起生效。 */
export const chatSetModelBodySchema = z
  .object({
    chatId: chatIdSchema,
    model: nonEmptyStringSchema.max(200),
    variant: nonEmptyStringSchema.max(64).optional(),
    effort: nonEmptyStringSchema.max(64).optional(),
    thinking: z.boolean().optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const CHAT_REWIND_STATUSES = ['skipped', 'ok', 'partial', 'unknown', 'failed'] as const

export const chatRewindStatusSchema = z.enum(CHAT_REWIND_STATUSES)

/** chat.fork（V9）：分阶段结果；files 缺失表示未请求文件回退。 */
export const chatForkBodySchema = z
  .object({
    chatId: chatIdSchema,
    opId: opaqueIdSchema,
    messageId: opaqueIdSchema,
    files: z.boolean().optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatForkFilesResultSchema = z
  .object({
    status: chatRewindStatusSchema,
    failed: z.array(filePathSchema).max(1024).optional(),
  })
  .strict()

export const chatForkResponseSchema = z
  .object({
    child: z.object({ chatId: chatIdSchema }).strict().optional(),
    files: chatForkFilesResultSchema.optional(),
    restoredInput: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    error: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export type ChatForkResponse = z.infer<typeof chatForkResponseSchema>

export const chatRewindFilesBodySchema = z
  .object({
    chatId: chatIdSchema,
    opId: opaqueIdSchema,
    messageId: opaqueIdSchema,
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatRewindFilesResponseSchema = z
  .object({
    status: chatRewindStatusSchema,
    filesChanged: z.array(filePathSchema).max(1024).optional(),
    failed: z.array(filePathSchema).max(1024).optional(),
    error: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export type ChatRewindFilesResponse = z.infer<typeof chatRewindFilesResponseSchema>

export const CHAT_REVERT_OPS = ['stage', 'clear', 'commit'] as const

export const chatRevertOpSchema = z.enum(CHAT_REVERT_OPS)

export const chatRevertBodySchema = z
  .object({
    chatId: chatIdSchema,
    opId: opaqueIdSchema,
    op: chatRevertOpSchema,
    messageId: opaqueIdSchema.optional(),
    version: z.number().int().nonnegative().optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatRevertResponseSchema = chatRevertStateSchema

export const chatCompactBodySchema = z
  .object({ chatId: chatIdSchema, clientProto: chatClientProtoSchema.optional() })
  .strict()

export const chatRenameBodySchema = z
  .object({
    chatId: chatIdSchema,
    title: z.string().min(1).max(200),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatArchiveBodySchema = z
  .object({
    chatId: chatIdSchema,
    archived: z.boolean(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const CHAT_MCP_OPS = ['status', 'toggle', 'reconnect'] as const

export const chatMcpOpSchema = z.enum(CHAT_MCP_OPS)

export const chatMcpBodyObjectSchema = z
  .object({
    chatId: chatIdSchema,
    op: chatMcpOpSchema,
    name: nonEmptyStringSchema.max(128).optional(),
    enabled: z.boolean().optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export function validateChatMcpBody(
  value: { op: 'status' | 'toggle' | 'reconnect'; name?: string | undefined; enabled?: boolean | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.op === 'toggle' && (value.name === undefined || value.enabled === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['name'], message: 'toggle requires name and enabled' })
  }
  if (value.op === 'reconnect' && value.name === undefined) {
    ctx.addIssue({ code: 'custom', path: ['name'], message: 'reconnect requires name' })
  }
}

export const chatMcpBodySchema = chatMcpBodyObjectSchema.superRefine(validateChatMcpBody)

export const chatMcpResponseSchema = z
  .object({ servers: z.array(chatCatalogMcpSchema).max(256) })
  .strict()

export const CHAT_EXPORT_FORMATS = ['markdown', 'json'] as const

export const chatExportBodySchema = z
  .object({
    chatId: chatIdSchema,
    format: z.enum(CHAT_EXPORT_FORMATS).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatExportResponseSchema = z.object({ blob: chatBlobRefSchema }).strict()

export const CHAT_DIFF_SCOPES = ['turn', 'chat'] as const

export const chatDiffBodySchema = z
  .object({
    chatId: chatIdSchema,
    scope: z.enum(CHAT_DIFF_SCOPES),
    messageId: opaqueIdSchema.optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatDiffResponseSchema = z
  .object({
    patch: z.string().max(MAX_CHAT_TEXT_CHARS),
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    truncated: z.boolean().optional(),
  })
  .strict()

export const chatChildHistoryBodySchema = z
  .object({
    chatId: chatIdSchema,
    childRef: opaqueIdSchema,
    cursor: nonEmptyStringSchema.max(256).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatChildHistoryResponseSchema = z
  .object({
    messages: z.array(chatMessageSchema).max(200),
    /** chat.childEvents.v1：结构化子会话事件流（思考、工具调用、改动与消息），用于对齐主对话渲染。 */
    events: z.array(chatStreamEventSchema).max(500).optional(),
    nextCursor: nonEmptyStringSchema.max(256).optional(),
  })
  .strict()

export type ChatChildHistoryResponse = z.infer<typeof chatChildHistoryResponseSchema>

/** chat.v3：按 seq 向前分页加载更早的完整事件流（用于大对话渐进式回溯，不丢工具卡与改动）。 */
export const chatHistoryBodySchema = z
  .object({
    chatId: chatIdSchema,
    beforeSeq: chatEventSeqSchema,
    limitTurns: z.number().int().min(1).max(50).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatHistoryEntrySchema = z
  .object({
    seq: chatEventSeqSchema,
    event: chatStreamEventSchema,
  })
  .strict()

export const chatHistoryResponseSchema = z
  .object({
    events: z.array(chatHistoryEntrySchema),
    hasMore: z.boolean(),
    nextBeforeSeq: chatEventSeqSchema.optional(),
  })
  .strict()

export type ChatHistoryBody = z.infer<typeof chatHistoryBodySchema>
export type ChatHistoryResponse = z.infer<typeof chatHistoryResponseSchema>

/** chat.v3：手动停止运行中的后台任务或子代理（按 toolId / 可选 childRef 定位）。 */
export const chatStopTaskBodySchema = z
  .object({
    chatId: chatIdSchema,
    toolId: nonEmptyStringSchema.max(256),
    childRef: nonEmptyStringSchema.max(256).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatStopTaskResponseSchema = z
  .object({
    stopped: z.boolean(),
  })
  .strict()

export type ChatStopTaskBody = z.infer<typeof chatStopTaskBodySchema>
export type ChatStopTaskResponse = z.infer<typeof chatStopTaskResponseSchema>

/** chat.v3：标记当前运行轮次静音（本轮不再重复触发卡死告警）。 */
export const chatMuteStallBodySchema = z
  .object({
    chatId: chatIdSchema,
    turnId: nonEmptyStringSchema.max(128).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatMuteStallResponseSchema = z
  .object({
    muted: z.boolean(),
    turnId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export type ChatMuteStallBody = z.infer<typeof chatMuteStallBodySchema>
export type ChatMuteStallResponse = z.infer<typeof chatMuteStallResponseSchema>

/** chat.v3：安全中断并回收重启当前对话的 agent-host 进程（供卡死解卡续跑）。 */
export const chatRestartEngineBodySchema = z
  .object({
    chatId: chatIdSchema,
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatRestartEngineResponseSchema = z
  .object({
    restarted: z.boolean(),
  })
  .strict()

export type ChatRestartEngineBody = z.infer<typeof chatRestartEngineBodySchema>
export type ChatRestartEngineResponse = z.infer<typeof chatRestartEngineResponseSchema>

/**
 * broker→gateway 的 chat.event；gateway 转发给 Web 时在 ui.ts 里追加 deviceId
 * 与可选 subscriptionId。
 *
 * 游标归窗口所有：gateway 不保存聊天游标。设备重新上线或 UI 重连后，由窗口用自己
 * 「已连续应用」的 seq 通过 resume.chats 重新订阅。
 */
export const chatEventBodySchema = z
  .object({
    chatId: chatIdSchema,
    seq: chatEventSeqSchema,
    event: chatStreamEventSchema,
    /**
     * 定向回放帧：gateway 在 chat.subscribe 里下发，broker 回放（seq <= replayTo）
     * 必须原样带上；实时帧不带。gateway→UI 时用于路由到发起订阅的那个窗口。
     */
    subscriptionId: opaqueIdSchema.optional(),
  })
  .strict()

export type ChatEventBody = z.infer<typeof chatEventBodySchema>

export type ChatApprovalRequestEvent = Extract<ChatStreamEvent, { type: 'approval_req' }>

