import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  timestampSchema,
} from './common.js'
import {
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_CHAT_DELTA_CHARS,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  MAX_CHAT_LIST_ITEMS,
  MAX_CHAT_TEXT_CHARS,
  MAX_PENDING_APPROVALS,
} from './constants.js'
import { ENGINE_NAMES, engineNameSchema, type EngineName } from './engines.js'
import { encodedJsonBytes } from './frames.js'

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

/** 引擎集合复用 engines.ts 的唯一来源。 */
export const CHAT_ENGINES = ENGINE_NAMES

export const chatEngineSchema = engineNameSchema

export type ChatEngine = EngineName

/**
 * 每个引擎原生支持的权限模式。协议只提供取值与默认值，界面文案在 web 的 copy.ts。
 *
 * host 映射（W3 实现参考）：
 * - claude：SDK `permissionMode` 同名；审批经 `canUseTool`。
 *   默认 `bypassPermissions` 时 SDK 需同时传 `allowDangerouslySkipPermissions: true`。
 * - codex：即 Codex 自带三个预设：
 *   `read-only` = approvalPolicy `on-request` + sandbox `read-only`
 *   `auto` = `on-request` + `workspace-write`
 *   `full-access` = `never` + `danger-full-access`
 *   approvalsReviewer 固定 `user`。
 * - opencode：OpenCode 原生 primary agent。
 *
 * 默认值由用户 11-21 指定：Claude `bypassPermissions`、Codex `full-access`、OpenCode `build`。
 */
export const CHAT_ENGINE_MODES = {
  claude: {
    modes: ['default', 'acceptEdits', 'plan', 'bypassPermissions'],
    default: 'bypassPermissions',
  },
  codex: {
    modes: ['read-only', 'auto', 'full-access'],
    default: 'full-access',
  },
  opencode: {
    modes: ['build', 'plan'],
    default: 'build',
  },
} as const satisfies Record<ChatEngine, { modes: readonly ChatMode[]; default: ChatMode }>

/**
 * 模式值。各引擎的取值不同，不再做统一三档；引擎与模式的匹配由
 * `isChatModeFor` / `chatModeSchemaFor` 与带 engine 的对象上的 superRefine 校验。
 */
export const chatModeSchema = z.string().min(1).max(64)

export type ChatMode = z.infer<typeof chatModeSchema>

/** 该模式是否属于该引擎。 */
export function isChatModeFor(engine: ChatEngine, mode: string): boolean {
  return (CHAT_ENGINE_MODES[engine].modes as readonly string[]).includes(mode)
}

/** 只接受该引擎模式的 schema（chat.setMode 等没有 engine 字段时由 broker 结合对话补校验）。 */
export function chatModeSchemaFor(engine: ChatEngine): z.ZodType<ChatMode> {
  return chatModeSchema.refine(mode => isChatModeFor(engine, mode), {
    message: `mode is not supported by ${engine}`,
  })
}

/** 新建对话未指定 mode 时使用的默认值。 */
export function defaultChatModeFor(engine: ChatEngine): ChatMode {
  return CHAT_ENGINE_MODES[engine].default
}

/** 供带 engine 与 mode 的对象复用：mode 缺省（undefined）时不校验。 */
export function validateChatEngineMode(
  value: { engine: ChatEngine; mode?: ChatMode },
  ctx: z.RefinementCtx,
): void {
  if (value.mode !== undefined && !isChatModeFor(value.engine, value.mode)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['mode'],
      message: `mode ${value.mode} is not supported by ${value.engine}`,
    })
  }
}

/** 一轮生成的状态；interrupted 表示用户中断或 host 恢复后判定旧 turn 已失效。 */
export const CHAT_TURN_STATES = ['idle', 'running', 'interrupted', 'unknown'] as const

export const chatTurnStateSchema = z.enum(CHAT_TURN_STATES)

export type ChatTurnState = z.infer<typeof chatTurnStateSchema>

/**
 * turn_state 的结束原因。rejected：OpenCode 拒绝审批会结束本轮；
 * host_restart / engine_exit / user_interrupt 分别对应 host 重启、引擎退出、用户中断；
 * user_close 表示用户关闭对话导致本轮中断。
 */
export const CHAT_TURN_REASONS = [
  'rejected',
  'host_restart',
  'engine_exit',
  'user_interrupt',
  'user_close',
] as const

export const chatTurnReasonSchema = z.enum(CHAT_TURN_REASONS)

export type ChatTurnReason = z.infer<typeof chatTurnReasonSchema>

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

/** 审批请求类型（Web 据此选择展示形态）。 */
export const CHAT_APPROVAL_KINDS = ['command', 'file', 'tool', 'other'] as const

export const chatApprovalKindSchema = z.enum(CHAT_APPROVAL_KINDS)

export type ChatApprovalKind = z.infer<typeof chatApprovalKindSchema>

/** 审批结果状态；expired 表示请求已失效（不是拒绝，界面显示「已失效」）。 */
export const CHAT_APPROVAL_STATUSES = ['decided', 'expired'] as const

export const chatApprovalStatusSchema = z.enum(CHAT_APPROVAL_STATUSES)

/**
 * 审批请求 id：host 生成，**同一对话内唯一**，跨对方实例不复用。
 *
 * host 实例 ID 为 8 位 base36 随机数，每次 host 进程启动重新生成；
 * 启动时先扫描该对话日志里已用过的实例前缀，若新生成的 ID 与历史前缀冲突则重抽。
 * requestId 格式 `<hostInstance>-<自增>`。
 */
export const chatApprovalRequestIdSchema = z
  .string()
  .regex(/^[0-9a-z]{8}-[0-9]+$/, 'requestId must be <8 base36 chars>-<digits>')

/** 只列该请求真实支持的选项；非空且不重复。 */
export const chatApprovalChoicesSchema = z
  .array(chatApprovalDecisionSchema)
  .min(1)
  .max(CHAT_APPROVAL_DECISIONS.length)
  .refine(choices => new Set(choices).size === choices.length, 'choices must not repeat')

/**
 * 附件类型。`image` 需双方协商 `chat.images.v1`：未协商的对端只认识 file/selection，
 * 发送端须用 downgradeChatEventImages 降级后再发。
 */
export const CHAT_ATTACHMENT_KINDS = ['file', 'selection', 'image'] as const

export const chatAttachmentKindSchema = z.enum(CHAT_ATTACHMENT_KINDS)

/** 图片附件允许的 MIME（四个引擎的公共子集）。 */
export const CHAT_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

export const chatImageMimeTypeSchema = z.enum(CHAT_IMAGE_MIME_TYPES)

export type ChatImageMimeType = z.infer<typeof chatImageMimeTypeSchema>

export const CHAT_MESSAGE_ROLES = ['user', 'assistant'] as const

export const chatMessageRoleSchema = z.enum(CHAT_MESSAGE_ROLES)

/**
 * 随消息附带的上下文引用（文件、代码选区或图片）。
 *
 * 图片不内联：Web 先经 fs.write* 把字节上传到设备，再以 `{kind:'image', path, mimeType}`
 * 引用，避免 base64 撑爆 1 MiB 帧、jsonl 日志与快照。path 为设备上的绝对路径或 `~/` 开头。
 */
export const chatAttachmentSchema = z
  .object({
    kind: chatAttachmentKindSchema,
    path: filePathSchema,
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
    /** 选区或文件内容摘要；完整内容由 agent-host 按 path 自行读取。 */
    text: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    /** 仅 image：图片 MIME。 */
    mimeType: chatImageMimeTypeSchema.optional(),
  })
  .strict()
  .superRefine((attachment, ctx) => {
    if (attachment.kind === 'image') {
      if (attachment.mimeType === undefined) {
        ctx.addIssue({ code: 'custom', path: ['mimeType'], message: 'image attachment requires mimeType' })
      }
      if (!attachment.path.startsWith('/') && !attachment.path.startsWith('~/')) {
        ctx.addIssue({ code: 'custom', path: ['path'], message: 'image path must be absolute or start with ~/' })
      }
      if (
        attachment.startLine !== undefined ||
        attachment.endLine !== undefined ||
        attachment.text !== undefined
      ) {
        ctx.addIssue({ code: 'custom', message: 'image attachment must not carry lines or text' })
      }
    } else if (attachment.mimeType !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['mimeType'], message: 'mimeType is only allowed on image attachments' })
    }
  })

export type ChatAttachment = z.infer<typeof chatAttachmentSchema>

/** 是否含图片附件。 */
export function hasImageAttachment(attachments: readonly ChatAttachment[] | undefined): boolean {
  return attachments?.some(attachment => attachment.kind === 'image') ?? false
}

/** 把图片附件降级成旧端认识的 `{kind:'file', path}`；无图片时原样返回同一数组。 */
export function downgradeImageAttachments(attachments: ChatAttachment[]): ChatAttachment[] {
  if (!hasImageAttachment(attachments)) return attachments
  return attachments.map(attachment =>
    attachment.kind === 'image' ? { kind: 'file', path: attachment.path } : attachment,
  )
}

function downgradeMessageImages(message: ChatMessage): ChatMessage {
  if (message.attachments === undefined || !hasImageAttachment(message.attachments)) return message
  return { ...message, attachments: downgradeImageAttachments(message.attachments) }
}

/**
 * 给未协商 `chat.images.v1` 的对端（旧 gateway / 旧 Web）降级事件：message 与 snapshot
 * 里的图片附件改为 file 附件。无图片时原样返回同一对象。
 */
export function downgradeChatEventImages(event: ChatEvent): ChatEvent {
  if (event.type === 'message') {
    const message = downgradeMessageImages(event.message)
    return message === event.message ? event : { ...event, message }
  }
  if (event.type === 'snapshot') {
    let changed = false
    const messages = event.messages.map(message => {
      const next = downgradeMessageImages(message)
      if (next !== message) changed = true
      return next
    })
    return changed ? { ...event, messages } : event
  }
  return event
}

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

const chatSummaryObjectSchema = z
  .object({
    chatId: chatIdSchema,
    engine: chatEngineSchema,
    cwd: filePathSchema,
    mode: chatModeSchema,
    title: z.string().max(200).optional(),
    turnState: chatTurnStateSchema,
    /** 当前待审批请求数；界面用于提示，不替代事件流。 */
    pendingApprovals: z.number().int().nonnegative(),
    /** 引擎版本（锁定的制品版本）；未知时省略。 */
    engineVersion: z.string().min(1).max(64).optional(),
    /** chat.close 后写入；列表默认不返回已关闭对话。 */
    closedAt: timestampSchema.optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    /** 已写入 jsonl 的最后一条事件 seq；新对话为 0 表示尚无事件。 */
    lastSeq: chatSeqSchema,
  })
  .strict()

/** 对话列表项 / 订阅响应里的元数据；engine 与 mode 必须匹配。 */
export const chatSummarySchema = chatSummaryObjectSchema.superRefine(validateChatEngineMode)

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

/**
 * 单个 approval_req 编码后不超过 8 KiB；同对话待审批请求上限 MAX_PENDING_APPROVALS。
 * 超过上限时 host 直接以 reject 拒绝新请求（by: 'host'，note 写「待确认请求过多」），
 * 从而保证 snapshot.pending 有界且永不截断。
 */
export const chatApprovalRequestEventObjectSchema = z
  .object({
    type: z.literal('approval_req'),
    requestId: chatApprovalRequestIdSchema,
    kind: chatApprovalKindSchema,
    /** 原生工具名。 */
    tool: nonEmptyStringSchema.max(128),
    summary: z.string().min(1).max(500),
    /** 文件路径或目录。 */
    target: filePathSchema.optional(),
    /** 原样命令文本。 */
    command: z.string().min(1).max(4000).optional(),
    choices: chatApprovalChoicesSchema,
  })
  .strict()

export function validateApprovalRequestSize(
  value: unknown,
  ctx: z.RefinementCtx,
): void {
  if (encodedJsonBytes(value) > MAX_APPROVAL_REQUEST_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [],
      message: `approval_req must not exceed ${MAX_APPROVAL_REQUEST_BYTES} bytes`,
    })
  }
}

export const chatApprovalRequestEventSchema = chatApprovalRequestEventObjectSchema.refine(
  value => encodedJsonBytes(value) <= MAX_APPROVAL_REQUEST_BYTES,
  { message: `approval_req must not exceed ${MAX_APPROVAL_REQUEST_BYTES} bytes` },
)

export const chatApprovalResponseEventObjectSchema = z
  .object({
    type: z.literal('approval_res'),
    requestId: chatApprovalRequestIdSchema,
    status: chatApprovalStatusSchema,
    /** 仅 status = decided 时出现。 */
    decision: chatApprovalDecisionSchema.optional(),
    by: chatApprovalBySchema,
    note: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

/**
 * 审批决定规则（单写者）：
 * - 非法的 choice 返回 BAD_REQUEST，不消费该请求。
 * - 第一个有效决定原子地消费该请求；之后再来的返回 APPROVAL_STALE。
 * - 传输断线时请求保持挂起。
 * - host 或引擎死亡时请求失效，表现为 approval_res{status:'expired'}，不重发任何决定。
 * - 决定已写入日志但原生调用未确认时崩溃：恢复后记 expired，note 写「结果未知」。
 *
 * session 决策的原生映射：
 * - Claude：SDK 给了 session 作用域 suggestions 时回 updatedPermissions。
 * - Codex：回 acceptForSession。
 * - OpenCode：host 内存规则，之后匹配到的请求都回 once，绝不回 always。
 */
export function validateApprovalResponse(
  value: { status: 'decided' | 'expired'; decision?: ChatApprovalDecision },
  ctx: z.RefinementCtx,
): void {
  if (value.status === 'decided' && value.decision === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['decision'],
      message: 'decision is required when status is decided',
    })
  }
  if (value.status === 'expired' && value.decision !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['decision'],
      message: 'decision must be omitted when status is expired',
    })
  }
}

export const chatApprovalResponseEventSchema =
  chatApprovalResponseEventObjectSchema.superRefine(validateApprovalResponse)

export const chatTurnStateEventSchema = z
  .object({
    type: z.literal('turn_state'),
    state: chatTurnStateSchema,
    reason: chatTurnReasonSchema.optional(),
    /** 本轮 id；同一对话同时最多一个活跃 turn。 */
    turnId: opaqueIdSchema.optional(),
  })
  .strict()

/** 权限模式变化（用户或 host 切换）；web 据此更新模式标签。 */
export const chatModeChangedEventSchema = z
  .object({
    type: z.literal('mode_changed'),
    mode: chatModeSchema,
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
 * 快照：fromSeq < baseSeq（jsonl 已截断）时下发。
 *
 * - messages 按编码后的字节预算截断，最多 200 条；truncated 标出是否截断过。
 * - pending 为待审批请求（approval_req 事件体），最多 MAX_PENDING_APPROVALS 条，**不得截断**。
 * - draft 为进行中那一轮已累积的草稿；host 只在已完成轮次边界推进压缩点，draft 用于兜底。
 */
export const chatSnapshotEventSchema = z
  .object({
    type: z.literal('snapshot'),
    baseSeq: chatEventSeqSchema,
    messages: z.array(chatMessageSchema).max(200),
    pending: z.array(chatApprovalRequestEventSchema).max(MAX_PENDING_APPROVALS),
    turnState: chatTurnStateSchema,
    mode: chatModeSchema,
    truncated: z.boolean(),
    draft: z
      .object({
        turnId: opaqueIdSchema,
        text: z.string().max(MAX_CHAT_TEXT_CHARS),
        truncated: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict()

/** 完整消息事件：用于按 seq 回放，Web 直接渲染而不必自己拼增量。 */
export const chatMessageEventSchema = z
  .object({
    type: z.literal('message'),
    /**
     * assistant 的 message 表示本轮最终全文：web 用它**替换**之前累积的
     * text_delta 草稿，而不是追加。
     */
    message: chatMessageSchema,
  })
  .strict()

export const CHAT_ERROR_KINDS = ['auth', 'network', 'engine', 'unsupported', 'internal'] as const

export const chatErrorKindSchema = z.enum(CHAT_ERROR_KINDS)

export type ChatErrorKind = z.infer<typeof chatErrorKindSchema>

/**
 * 可读错误，不替代 res 帧错误码。
 * - auth：magpie 凭据无效
 * - network：模型服务不可达
 * - engine：引擎进程异常
 * - unsupported：当前引擎/平台不支持该能力
 * - internal：其余内部错误
 */
export const chatErrorEventSchema = z
  .object({
    type: z.literal('error'),
    kind: chatErrorKindSchema,
    message: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

/**
 * 事件联合恢复为 discriminatedUnion：approval_res 的条件校验在基础对象之外
 * 用联合级 superRefine 统一处理（同时保留单独导出的 approval_res schema）。
 */
export const chatEventSchema = z
  .discriminatedUnion('type', [
    chatTextDeltaEventSchema,
    chatReasoningDeltaEventSchema,
    chatToolCallEventSchema,
    chatFileDiffEventSchema,
    chatApprovalRequestEventObjectSchema,
    chatApprovalResponseEventObjectSchema,
    chatTurnStateEventSchema,
    chatModeChangedEventSchema,
    chatGapEventSchema,
    chatSnapshotEventSchema,
    chatMessageEventSchema,
    chatErrorEventSchema,
  ])
  .superRefine((event, ctx) => {
    if (event.type === 'approval_req') validateApprovalRequestSize(event, ctx)
    if (event.type === 'approval_res') validateApprovalResponse(event, ctx)
  })

export type ChatEvent = z.infer<typeof chatEventSchema>

// ---------------------------------------------------------------------------
// chat.* op body / response（broker 侧；UI 侧在 ui.ts 里追加 deviceId）
// ---------------------------------------------------------------------------

const chatCreateBodyObjectSchema = z
  .object({
    engine: chatEngineSchema,
    cwd: filePathSchema,
    /** 省略时取该引擎默认模式（defaultChatModeFor）。 */
    mode: chatModeSchema.optional(),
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
    cursor: nonEmptyStringSchema.max(256).optional(),
  })
  .strict()

export const chatListResponseSchema = z
  .object({
    chats: z.array(chatSummarySchema).max(MAX_CHAT_LIST_ITEMS),
    nextCursor: nonEmptyStringSchema.max(256).optional(),
  })
  .strict()

/** 不含联合级校验的对象形状，供 UI 侧 extend deviceId 后再套 validateChatSendBody。 */
export const chatSendBodyObjectSchema = z
  .object({
    chatId: chatIdSchema,
    /** 可为空串，但此时必须至少带一张图片（纯图片消息）。 */
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
    attachments: z.array(chatAttachmentSchema).max(32).optional(),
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

export const chatInterruptBodySchema = z.object({ chatId: chatIdSchema }).strict()

export const chatApproveBodySchema = z
  .object({
    chatId: chatIdSchema,
    requestId: chatApprovalRequestIdSchema,
    decision: chatApprovalDecisionSchema,
  })
  .strict()

/** 只允许在 turnState 为 idle 时调用，否则 broker 返回 CHAT_BUSY。 */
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
    /**
     * gateway 为本窗口分配的回放屏障 id。broker 的回放帧必须原样带上；
     * 实时帧（seq > replayTo）不带。可选是为了兼容旧 gateway。
     */
    subscriptionId: opaqueIdSchema.optional(),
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
export const chatUnsubscribeBodySchema = z.object({ chatId: chatIdSchema }).strict()

/**
 * chat.close：运行中的轮次视为中断（reason user_close），所有 pending 置为 expired，
 * 然后停止 host。日志保留，ChatSummary.closedAt 记录关闭时间；重复调用幂等。
 */
export const chatCloseBodySchema = z.object({ chatId: chatIdSchema }).strict()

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
    event: chatEventSchema,
    /**
     * 定向回放帧：gateway 在 chat.subscribe 里下发，broker 回放（seq <= replayTo）
     * 必须原样带上；实时帧不带。gateway→UI 时用于路由到发起订阅的那个窗口。
     */
    subscriptionId: opaqueIdSchema.optional(),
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
