import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  timestampSchema,
} from './common.js'
import { MAX_CHAT_DELTA_CHARS, MAX_CHAT_TEXT_CHARS } from './constants.js'

/**
 * broker ⇄ agent-host 私有的 socket 握手版本。
 * agent-host 作为 broker 制品 `main.mjs agent-host` 子命令拉起，经 unix socket 与 broker 通信。
 */
export const HOST_PROTO = 1

/**
 * 对话 id：固定 12 字符 base36（[0-9a-z]）。
 * 用于 `<root>/state/chats/<id>.jsonl` 与 socket 文件名，保证 macOS unix socket 路径 <= 104 字节。
 */
export const chatIdSchema = z.string().regex(/^[0-9a-z]{12}$/, 'chatId must be 12 lowercase base36 chars')

/** 对话事件序号：单调递增、从 1 开始；回放以 fromSeq 为准（0 表示从头回放）。 */
export const chatSeqSchema = z.number().int().nonnegative()

/** 实际事件的 seq：必须 >= 1，0 只用于「尚无事件 / 从头回放」。 */
export const chatEventSeqSchema = z.number().int().positive()

export const CHAT_ENGINES = ['claude', 'codex', 'opencode'] as const

export const chatEngineSchema = z.enum(CHAT_ENGINES)

export type ChatEngine = z.infer<typeof chatEngineSchema>

/**
 * 权限模式（去技术化三档）：
 * - ask：修改文件和运行命令前都询问（默认）
 * - autoEdit：自动应用文件修改，运行命令前仍询问
 * - readOnly：只读分析，不修改文件也不运行命令
 */
export const CHAT_MODES = ['ask', 'autoEdit', 'readOnly'] as const

export const chatModeSchema = z.enum(CHAT_MODES)

export type ChatMode = z.infer<typeof chatModeSchema>

/** 一轮生成的状态；interrupted 表示用户中断或 host 恢复后判定旧 turn 已失效。 */
export const CHAT_TURN_STATES = ['idle', 'running', 'interrupted', 'unknown'] as const

export const chatTurnStateSchema = z.enum(CHAT_TURN_STATES)

export type ChatTurnState = z.infer<typeof chatTurnStateSchema>

export const CHAT_TOOL_STATUSES = ['started', 'running', 'succeeded', 'failed'] as const

export const chatToolStatusSchema = z.enum(CHAT_TOOL_STATUSES)

export type ChatToolStatus = z.infer<typeof chatToolStatusSchema>

/** 审批决策：允许一次 / 本对话都允许 / 拒绝。 */
export const CHAT_APPROVAL_DECISIONS = ['once', 'session', 'reject'] as const

export const chatApprovalDecisionSchema = z.enum(CHAT_APPROVAL_DECISIONS)

export type ChatApprovalDecision = z.infer<typeof chatApprovalDecisionSchema>

/** 决策来源：user 为 Web 用户，host 为 agent-host 自己的受限规则（如本对话都允许）。 */
export const CHAT_APPROVAL_BY = ['user', 'host'] as const

export const chatApprovalBySchema = z.enum(CHAT_APPROVAL_BY)

export const CHAT_ATTACHMENT_KINDS = ['file', 'selection'] as const

export const chatAttachmentKindSchema = z.enum(CHAT_ATTACHMENT_KINDS)

export const CHAT_MESSAGE_ROLES = ['user', 'assistant'] as const

export const chatMessageRoleSchema = z.enum(CHAT_MESSAGE_ROLES)

/** 随消息附带的上下文引用（文件或代码选区）。 */
export const chatAttachmentSchema = z
  .object({
    kind: chatAttachmentKindSchema,
    path: filePathSchema,
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
    /** 选区或文件内容摘要；完整内容由 agent-host 按 path 自行读取。 */
    text: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export type ChatAttachment = z.infer<typeof chatAttachmentSchema>

/** 完整消息（回放与快照共用）；内容超长时由 agent-host 截断后放入摘要。 */
export const chatMessageSchema = z
  .object({
    role: chatMessageRoleSchema,
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
    at: timestampSchema,
    attachments: z.array(chatAttachmentSchema).max(32).optional(),
  })
  .strict()

export type ChatMessage = z.infer<typeof chatMessageSchema>

/** 对话列表项 / 订阅响应里的元数据。 */
export const chatSummarySchema = z
  .object({
    chatId: chatIdSchema,
    engine: chatEngineSchema,
    cwd: filePathSchema,
    mode: chatModeSchema,
    title: z.string().max(200).optional(),
    turnState: chatTurnStateSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    /** 已写入 jsonl 的最后一条事件 seq；新对话为 0 表示尚无事件。 */
    lastSeq: chatSeqSchema,
  })
  .strict()

export type ChatSummary = z.infer<typeof chatSummarySchema>

// ---------------------------------------------------------------------------
// chat.event 判别联合（type 为判别字段）
// ---------------------------------------------------------------------------

export const chatTextDeltaEventSchema = z
  .object({
    type: z.literal('text_delta'),
    text: z.string().min(1).max(MAX_CHAT_DELTA_CHARS),
  })
  .strict()

export const chatReasoningDeltaEventSchema = z
  .object({
    type: z.literal('reasoning_delta'),
    text: z.string().min(1).max(MAX_CHAT_DELTA_CHARS),
  })
  .strict()

export const chatToolCallEventSchema = z
  .object({
    type: z.literal('tool_call'),
    id: opaqueIdSchema,
    name: nonEmptyStringSchema.max(128),
    status: chatToolStatusSchema,
    /** 去技术化人话摘要（如「运行命令 pnpm test」）。 */
    summary: z.string().max(MAX_CHAT_TEXT_CHARS),
    /** 参数与输出以文本形式携带，Web 端等宽展示。 */
    input: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    output: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export const chatFileDiffEventSchema = z
  .object({
    type: z.literal('file_diff'),
    path: filePathSchema,
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    /** 精简 patch；过大时省略，Web/Monaco 按 path 走 git.diffBase 取全文。 */
    patch: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export const chatApprovalRequestEventSchema = z
  .object({
    type: z.literal('approval_req'),
    requestId: opaqueIdSchema,
    summary: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
    /** 操作类型（工具名），Web 映射为「运行命令 / 修改文件」等人话。 */
    tool: nonEmptyStringSchema.max(128),
    /** 命令 / 目标路径等预览内容。 */
    target: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export const chatApprovalResponseEventSchema = z
  .object({
    type: z.literal('approval_res'),
    requestId: opaqueIdSchema,
    decision: chatApprovalDecisionSchema,
    by: chatApprovalBySchema,
  })
  .strict()

export const chatTurnStateEventSchema = z
  .object({
    type: z.literal('turn_state'),
    state: chatTurnStateSchema,
    reason: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

/**
 * 事件缺口：fromSeq..toSeq（含端点）之间的 seq 未收到。
 * OpenCode 的 /api/event 是易失流，断线后会丢增量；host 用 gap 提示 Web 对账/重拉。
 */
export const chatGapEventSchema = z
  .object({
    type: z.literal('gap'),
    fromSeq: chatEventSeqSchema,
    toSeq: chatEventSeqSchema,
    reason: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

/**
 * 快照：fromSeq < baseSeq（jsonl 已截断）时下发，messages 为消息摘要，
 * 每条内容可能已截断；总数与总字节由 host 控制在帧预算内。
 */
export const chatSnapshotEventSchema = z
  .object({
    type: z.literal('snapshot'),
    baseSeq: chatEventSeqSchema,
    messages: z.array(chatMessageSchema).max(200),
  })
  .strict()

/** 完整消息事件：用于按 seq 回放，Web 直接渲染而不必自己拼增量。 */
export const chatMessageEventSchema = z
  .object({
    type: z.literal('message'),
    message: chatMessageSchema,
  })
  .strict()

/** 可读错误（人话），不替代 res 帧错误码。 */
export const chatErrorEventSchema = z
  .object({
    type: z.literal('error'),
    message: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

export const chatEventSchema = z.discriminatedUnion('type', [
  chatTextDeltaEventSchema,
  chatReasoningDeltaEventSchema,
  chatToolCallEventSchema,
  chatFileDiffEventSchema,
  chatApprovalRequestEventSchema,
  chatApprovalResponseEventSchema,
  chatTurnStateEventSchema,
  chatGapEventSchema,
  chatSnapshotEventSchema,
  chatMessageEventSchema,
  chatErrorEventSchema,
])

export type ChatEvent = z.infer<typeof chatEventSchema>

// ---------------------------------------------------------------------------
// chat.* op body / response（broker 侧；UI 侧在 ui.ts 里追加 deviceId）
// ---------------------------------------------------------------------------

export const chatCreateBodySchema = z
  .object({
    engine: chatEngineSchema,
    cwd: filePathSchema,
    mode: chatModeSchema,
  })
  .strict()

export type ChatCreateBody = z.infer<typeof chatCreateBodySchema>

export const chatCreateResponseSchema = z.object({ chatId: chatIdSchema }).strict()

export const chatListBodySchema = z.object({}).strict()

export const chatListResponseSchema = z.object({ chats: z.array(chatSummarySchema) }).strict()

export const chatSendBodySchema = z
  .object({
    chatId: chatIdSchema,
    text: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
    attachments: z.array(chatAttachmentSchema).max(32).optional(),
  })
  .strict()

export const chatInterruptBodySchema = z.object({ chatId: chatIdSchema }).strict()

export const chatApproveBodySchema = z
  .object({
    chatId: chatIdSchema,
    requestId: opaqueIdSchema,
    decision: chatApprovalDecisionSchema,
  })
  .strict()

export const chatSetModeBodySchema = z
  .object({
    chatId: chatIdSchema,
    mode: chatModeSchema,
  })
  .strict()

/** fromSeq：只回放 seq > fromSeq 的事件；fromSeq 小于 baseSeq 时 host 先下发 snapshot。 */
export const chatSubscribeBodySchema = z
  .object({
    chatId: chatIdSchema,
    fromSeq: chatSeqSchema,
  })
  .strict()

export const chatUnsubscribeBodySchema = z.object({ chatId: chatIdSchema }).strict()

export const chatCloseBodySchema = z.object({ chatId: chatIdSchema }).strict()

/** broker→gateway 的 chat.event；gateway 转发给 Web 时在 ui.ts 里追加 deviceId。 */
export const chatEventBodySchema = z
  .object({
    chatId: chatIdSchema,
    seq: chatEventSeqSchema,
    event: chatEventSchema,
  })
  .strict()

export type ChatEventBody = z.infer<typeof chatEventBodySchema>

/**
 * broker↔agent-host 的 socket 握手。
 * hostProto 用于 broker/host 版本对齐；lastSeq 为 host 已写入 jsonl 的最后事件 seq，
 * broker 重启后按它 + fromSeq 只回放事件，不重发操作。
 */
export const hostHelloSchema = z
  .object({
    hostProto: z.number().int().positive(),
    chatId: chatIdSchema,
    engine: chatEngineSchema,
    lastSeq: chatSeqSchema,
  })
  .strict()

export type HostHello = z.infer<typeof hostHelloSchema>

/** 供实现方按路径长度做断言：12 字符 id 的 socket 文件名固定为 `<id>.sock`。 */
export const CHAT_SOCKET_FILE_CHARS = 12 + '.sock'.length
