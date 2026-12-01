import { z } from 'zod'
import { base64DataSchema, filePathSchema, nonEmptyStringSchema, opaqueIdSchema } from '../common.js'
import { MAX_CHAT_BLOB_CHUNK_BYTES, MAX_CHAT_IMAGES_PER_MESSAGE, MAX_CHAT_LIST_ITEMS, MAX_CHAT_TEXT_CHARS } from '../constants.js'
import { isSystemEngine } from '../engines.js'
import {
  chatApprovalDecisionSchema,
  chatApprovalRequestIdSchema,
  chatAttachmentSchema,
  chatClientProtoSchema,
  chatEngineSchema,
  chatIdSchema,
  chatModeSchema,
  chatSeqSchema,
  chatSummarySchema,
  defaultChatModeFor,
  validateChatEngineMode,
  type ChatAttachment,
  type ChatSummary,
} from './primitives.js'

// ---------------------------------------------------------------------------
// chat.* op body / response（broker 侧；UI 侧在 ui.ts 里追加 deviceId）
// ---------------------------------------------------------------------------

const chatCreateBodyObjectSchema = z
  .object({
    engine: chatEngineSchema,
    cwd: filePathSchema,
    /** 省略时取该引擎默认模式（defaultChatModeFor）。 */
    mode: chatModeSchema.optional(),
    /** gateway 按 Web 连接的 chat.v3 协商结果填入（broker 只读）。 */
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatCreateBodySchema = chatCreateBodyObjectSchema.superRefine(validateChatEngineMode)

export type ChatCreateBody = z.infer<typeof chatCreateBodySchema>

/** UI 侧在 chat.create 上追加 deviceId 后复用同一 engine/mode 校验。 */
export const chatCreateBodyForUiObjectSchema = chatCreateBodyObjectSchema

export const chatCreateResponseSchema = z.object({ chatId: chatIdSchema }).strict()

/** chat.list：默认不含已关闭对话；cursor 为上一页返回的 nextCursor。 */
export const chatListBodySchema = z
  .object({
    includeClosed: z.boolean().optional(),
    includeArchived: z.boolean().optional(),
    cursor: nonEmptyStringSchema.max(256).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatListResponseSchema = z
  .object({
    chats: z.array(chatSummarySchema).max(MAX_CHAT_LIST_ITEMS),
    nextCursor: nonEmptyStringSchema.max(256).optional(),
  })
  .strict()

export type ChatListResponse = z.infer<typeof chatListResponseSchema>

/**
 * 未协商 `engines.v2` 的对端（A4）：chat.list 过滤系统引擎（agy）对话。
 * nextCursor 原样保留（本页条数可能少于上限，翻页语义不变）；返回新对象，不修改输入。
 */
export function projectChatListResponseWithoutSystemEngines(
  response: ChatListResponse,
): ChatListResponse {
  if (!response.chats.some(chat => isSystemEngine(chat.engine))) return response
  return { ...response, chats: response.chats.filter(chat => !isSystemEngine(chat.engine)) }
}

/** 不含联合级校验的对象形状，供 UI 侧 extend deviceId 后再套 validateChatSendBody。 */
export const chatSendBodyObjectSchema = z
  .object({
    chatId: chatIdSchema,
    /** 可为空串，但此时必须至少带一张图片（纯图片消息）。 */
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
    attachments: z.array(chatAttachmentSchema).max(32).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export function validateChatSendBody(
  body: { text: string; attachments?: ChatAttachment[] | undefined },
  ctx: z.RefinementCtx,
): void {
  const images = body.attachments?.filter(attachment => attachment.kind === 'image').length ?? 0
  if (body.text.length === 0 && images === 0) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: 'text must not be empty without images' })
  }
  if (images > MAX_CHAT_IMAGES_PER_MESSAGE) {
    ctx.addIssue({
      code: 'custom',
      path: ['attachments'],
      message: `at most ${MAX_CHAT_IMAGES_PER_MESSAGE} images per message`,
    })
  }
}

export const chatSendBodySchema = chatSendBodyObjectSchema.superRefine(validateChatSendBody)

export const chatInterruptBodySchema = z
  .object({ chatId: chatIdSchema, clientProto: chatClientProtoSchema.optional() })
  .strict()

export const chatApproveBodySchema = z
  .object({
    chatId: chatIdSchema,
    requestId: chatApprovalRequestIdSchema,
    decision: chatApprovalDecisionSchema,
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

/** 只允许在 turnState 为 idle 时调用，否则 broker 返回 CHAT_BUSY（v2 端）。 */
export const chatSetModeBodySchema = z
  .object({
    chatId: chatIdSchema,
    mode: chatModeSchema,
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

/** fromSeq：只回放 seq > fromSeq 的事件；fromSeq 小于 baseSeq 时 host 先下发 snapshot。 */
export const chatSubscribeBodySchema = z
  .object({
    chatId: chatIdSchema,
    fromSeq: chatSeqSchema,
    /**
     * gateway 为本窗口分配的回放屏障 id。broker 的回放帧必须原样带上；
     * 实时帧（seq > replayTo）不带。可选是为了兼容旧 gateway。
     */
    subscriptionId: opaqueIdSchema.optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

/**
 * chat.subscribe 响应。
 *
 * 交付顺序（host 保证）：订阅回执 → snapshot（如有）→ 连续回放直到 replayTo
 * → 实时帧（seq > replayTo）。若 fromSeq < baseSeq：先发 snapshot，再从 baseSeq + 1 开始回放。
 * 同一窗口再次订阅时，用新的 fromSeq 重新取屏障，不直接返回空。
 */
export const chatSubscribeResponseSchema = z
  .object({
    subscriptionId: opaqueIdSchema,
    summary: chatSummarySchema,
    replayTo: chatSeqSchema,
  })
  .strict()

export type ChatSubscribeResponse = z.infer<typeof chatSubscribeResponseSchema>

/** 只停止推送，不影响 host；再次订阅可继续。 */
export const chatUnsubscribeBodySchema = z
  .object({ chatId: chatIdSchema, clientProto: chatClientProtoSchema.optional() })
  .strict()

/**
 * chat.close：运行中的轮次视为中断（reason user_close），所有 pending 置为 expired，
 * 然后停止 host。日志保留，ChatSummary.closedAt 记录关闭时间；重复调用幂等。
 */
export const chatCloseBodySchema = z
  .object({ chatId: chatIdSchema, clientProto: chatClientProtoSchema.optional() })
  .strict()

// ---------------------------------------------------------------------------
// chat.v3 第一批：只读 catalog 与 blob（V3 / V6）
// ---------------------------------------------------------------------------

export const chatCatalogBodySchema = z
  .object({ chatId: chatIdSchema, clientProto: chatClientProtoSchema.optional() })
  .strict()

export const CHAT_CATALOG_COMMAND_SOURCES = [
  'builtin',
  'project',
  'skill',
  'server',
  'client',
] as const

export const chatCatalogCommandSchema = z
  .object({
    name: nonEmptyStringSchema.max(128),
    description: z.string().max(2000).optional(),
    source: z.enum(CHAT_CATALOG_COMMAND_SOURCES).optional(),
    args: z.string().max(2000).optional(),
  })
  .strict()

export type ChatCatalogCommand = z.infer<typeof chatCatalogCommandSchema>

export const chatCatalogModelSchema = z
  .object({
    id: nonEmptyStringSchema.max(200),
    label: z.string().max(200).optional(),
    note: z.string().max(2000).optional(),
    thinking: z.boolean().optional(),
    efforts: z.array(nonEmptyStringSchema.max(64)).max(16).optional(),
    variants: z.array(nonEmptyStringSchema.max(64)).max(32).optional(),
    contextWindow: z.number().int().positive().optional(),
    default: z.boolean().optional(),
  })
  .strict()

export type ChatCatalogModel = z.infer<typeof chatCatalogModelSchema>

export const chatCatalogCurrentSchema = z
  .object({
    model: nonEmptyStringSchema.max(200),
    variant: nonEmptyStringSchema.max(64).optional(),
    effort: nonEmptyStringSchema.max(64).optional(),
    thinking: z.boolean().optional(),
    agent: nonEmptyStringSchema.max(128).optional(),
    mode: chatModeSchema.optional(),
  })
  .strict()

export type ChatCatalogCurrent = z.infer<typeof chatCatalogCurrentSchema>

export const chatCatalogAgentSchema = z
  .object({
    name: nonEmptyStringSchema.max(128),
    description: z.string().max(2000).optional(),
    mode: chatModeSchema.optional(),
  })
  .strict()

export type ChatCatalogAgent = z.infer<typeof chatCatalogAgentSchema>

export const chatCatalogSkillSchema = z
  .object({
    name: nonEmptyStringSchema.max(128),
    description: z.string().max(2000).optional(),
    source: z.enum(['global', 'device']).optional(),
  })
  .strict()

export type ChatCatalogSkill = z.infer<typeof chatCatalogSkillSchema>

/** needs-auth 不公布（不做 OAuth）：适配器映射为 failed 并在 error 里说明。 */
export const CHAT_MCP_STATES = ['connected', 'pending', 'failed', 'disabled'] as const

export const chatMcpStateSchema = z.enum(CHAT_MCP_STATES)

export const chatCatalogMcpSchema = z
  .object({
    name: nonEmptyStringSchema.max(128),
    state: chatMcpStateSchema,
    tools: z.number().int().nonnegative().optional(),
    error: z.string().max(4000).optional(),
  })
  .strict()

export type ChatCatalogMcp = z.infer<typeof chatCatalogMcpSchema>

/**
 * catalog.features 的已知取值。Web 按此逐项门控（不按引擎名推断）；schema 仍接受任意字符串，
 * 未来新增能力不会让旧 Web 解析失败。第一批：usage/todo/compaction/toolOutput/reasoningEnd/
 * subagents/mcpStatus/skills；之后批次按 V11 逐项公布。
 */
export const CHAT_CATALOG_FEATURES = [
  'usage',
  'todo',
  'compaction',
  'toolOutput',
  'reasoningEnd',
  'subagents',
  'mcpStatus',
  'skills',
  'question',
  'proposalReview',
  'proposalEdit',
  'planReview',
  'queue',
  'queueCancel',
  'steer',
  'interrupt',
  'setModel',
  'commands',
  'shell',
  'mentions',
  'fork',
  'rewindFiles',
  'revert',
  'compact',
  'export',
  'mcpControl',
  'childHistory',
  'stopTask',
] as const

export type ChatCatalogFeature = (typeof CHAT_CATALOG_FEATURES)[number]

/** chat.catalog 响应（V6）。每项都按 r1 的公开字段裁剪；只公布锁定版本验证过的组合。 */
export const chatCatalogResponseSchema = z
  .object({
    configRev: z.number().int().nonnegative(),
    features: z.array(nonEmptyStringSchema.max(64)).max(64),
    commands: z.array(chatCatalogCommandSchema).max(256),
    models: z.array(chatCatalogModelSchema).max(256),
    current: chatCatalogCurrentSchema,
    agents: z.array(chatCatalogAgentSchema).max(256),
    skills: z.array(chatCatalogSkillSchema).max(256),
    mcp: z.array(chatCatalogMcpSchema).max(256),
  })
  .strict()

export type ChatCatalogResponse = z.infer<typeof chatCatalogResponseSchema>

/** chat.blobGet：只接受本对话 index 内的 blobId；单块原始数据 ≤ MAX_CHAT_BLOB_CHUNK_BYTES。 */
export const chatBlobGetBodySchema = z
  .object({
    chatId: chatIdSchema,
    blobId: opaqueIdSchema,
    offset: z.number().int().nonnegative(),
    length: z.number().int().positive().max(MAX_CHAT_BLOB_CHUNK_BYTES),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const chatBlobGetResponseSchema = z
  .object({
    data: base64DataSchema,
    eof: z.boolean(),
  })
  .strict()

export type ChatBlobGetResponse = z.infer<typeof chatBlobGetResponseSchema>

