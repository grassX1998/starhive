import { z } from 'zod'

import {
  base64DataSchema,
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  sha256HexSchema,
  timestampSchema,
} from './common.js'
import {
  CHAT_ENVELOPE_RESERVE,
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_CHAT_APPROVAL_EDITED_BYTES,
  MAX_CHAT_BLOB_CHUNK_BYTES,
  MAX_CHAT_DELTA_CHARS,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  MAX_CHAT_INTERACTION_EVENT_BYTES,
  MAX_CHAT_LIST_ITEMS,
  MAX_CHAT_QUEUE_ITEMS,
  MAX_CHAT_SNAPSHOT_DRAFT_BYTES,
  MAX_CHAT_SNAPSHOT_PART_BYTES,
  MAX_CHAT_TEXT_CHARS,
  MAX_PENDING_APPROVALS,
  MAX_TEXT_FRAME_BYTES,
} from './constants.js'
import { ENGINE_NAMES, engineNameSchema, isSystemEngine, type EngineName } from './engines.js'
import { protocolError, type ProtocolError } from './errors.js'
import { encodedFrameBytes, encodedJsonBytes } from './frames.js'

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
 * - agy：ACP `session/set_mode` 原生同名（A6）；`auto` 需要 OS 终端沙箱，不公布。
 *   `bypassPermissions` 是适配层模式：引擎无原生对应，不发 `session/set_mode`，
 *   由适配器对 `session/request_permission` 直接回 allow（等价 CLI
 *   `--dangerously-skip-permissions` 的"自动批准全部工具权限请求"）。
 *
 * 默认值由用户 11-21 指定：Claude `bypassPermissions`、Codex `full-access`、OpenCode `build`；
 * agy `bypassPermissions` 由用户 11-22 指定。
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
  agy: {
    modes: ['default', 'accept-edits', 'plan', 'bypassPermissions'],
    default: 'bypassPermissions',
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

/**
 * chat.v3 交互请求的持久分类。edit/plan 是新增的审批子类型；question_res 自身没有
 * kind 字段，投影按事件类型判定，不依赖「该连接是否见过请求」。
 */
export const CHAT_INTERACTION_REQUEST_KINDS = [...CHAT_APPROVAL_KINDS, 'edit', 'plan'] as const

export const chatInteractionRequestKindSchema = z.enum(CHAT_INTERACTION_REQUEST_KINDS)

export type ChatInteractionRequestKind = z.infer<typeof chatInteractionRequestKindSchema>

/** Web 连接协商出的协议代际；gateway 转发 chat.* 时写入 clientProto。 */
export const CHAT_CLIENT_PROTOS = [2, 3] as const

export const chatClientProtoSchema = z.union([z.literal(2), z.literal(3)])

export type ChatClientProto = z.infer<typeof chatClientProtoSchema>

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
export function downgradeChatEventImages(event: ChatStreamEvent): ChatStreamEvent {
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

/**
 * chat.v3 内容 blob 引用（V3）。blobId 只能通过本对话的 blobs/index.jsonl 解析；
 * 知道 sha256 不等于有读取权限。单 blob ≤ MAX_CHAT_BLOB_BYTES，单对话 ≤
 * MAX_CHAT_BLOBS_BYTES_PER_CHAT。
 */
export const chatBlobRefSchema = z
  .object({
    blobId: opaqueIdSchema,
    bytes: z.number().int().nonnegative(),
    sha256: sha256HexSchema,
    mime: nonEmptyStringSchema.max(200),
  })
  .strict()

export type ChatBlobRef = z.infer<typeof chatBlobRefSchema>

/** 消息上可执行的破坏性动作；host 在执行前必须重新校验锚点。 */
export const CHAT_MESSAGE_ACTIONS = ['fork', 'rewindFiles', 'forkAndRewind', 'revert'] as const

export const chatMessageActionSchema = z.enum(CHAT_MESSAGE_ACTIONS)

export type ChatMessageAction = z.infer<typeof chatMessageActionSchema>

/**
 * tool_call.detail 的有界结构（V8 第一批）。
 * detail 必须与 tool_call.kind 匹配；其余 kind 不带 detail。
 */
export const CHAT_TOOL_DETAIL_KINDS = ['shell', 'edit', 'write', 'read', 'search', 'web', 'task'] as const

export const chatToolShellDetailSchema = z
  .object({
    command: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
    cwd: filePathSchema.optional(),
    exitCode: z.number().int().optional(),
  })
  .strict()

export const chatToolEditDetailSchema = z
  .object({
    path: filePathSchema,
    added: z.number().int().nonnegative().optional(),
    removed: z.number().int().nonnegative().optional(),
  })
  .strict()

export const chatToolReadDetailSchema = z.object({ path: filePathSchema }).strict()

export const chatToolSearchDetailSchema = z
  .object({
    pattern: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
    matches: z.number().int().nonnegative().optional(),
  })
  .strict()

export const chatToolWebDetailSchema = z.object({ url: nonEmptyStringSchema.max(4096) }).strict()

export const chatToolTaskDetailSchema = z
  .object({
    description: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
    subagentType: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const chatToolDetailSchema = z.union([
  chatToolShellDetailSchema,
  chatToolEditDetailSchema,
  chatToolReadDetailSchema,
  chatToolSearchDetailSchema,
  chatToolWebDetailSchema,
  chatToolTaskDetailSchema,
])

export type ChatToolDetail = z.infer<typeof chatToolDetailSchema>

const CHAT_TOOL_DETAIL_SCHEMAS: Record<
  (typeof CHAT_TOOL_DETAIL_KINDS)[number],
  z.ZodTypeAny
> = {
  shell: chatToolShellDetailSchema,
  edit: chatToolEditDetailSchema,
  write: chatToolEditDetailSchema,
  read: chatToolReadDetailSchema,
  search: chatToolSearchDetailSchema,
  web: chatToolWebDetailSchema,
  task: chatToolTaskDetailSchema,
}

export function validateToolCallDetail(
  value: { kind?: string | undefined; detail?: unknown },
  ctx: z.RefinementCtx,
): void {
  if (value.detail === undefined) return
  const kind = value.kind
  const schema =
    kind === undefined ? undefined : CHAT_TOOL_DETAIL_SCHEMAS[kind as keyof typeof CHAT_TOOL_DETAIL_SCHEMAS]
  if (schema === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['detail'],
      message: `tool_call detail is not allowed for kind ${kind ?? '<missing>'}`,
    })
    return
  }
  const parsed = schema.safeParse(value.detail)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['detail', ...issue.path],
        message: issue.message,
      })
    }
  }
}

/**
 * todo/usage/compaction/queue/revert/model 等状态载荷（V8）。
 * snapshot 复用同一载荷并允许带 truncated 标记。
 */
export const CHAT_TODO_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const

export const chatTodoStatusSchema = z.enum(CHAT_TODO_STATUSES)

export const chatTodoItemSchema = z
  .object({
    id: opaqueIdSchema.optional(),
    text: z.string().min(1).max(4000),
    status: chatTodoStatusSchema,
  })
  .strict()

export type ChatTodoItem = z.infer<typeof chatTodoItemSchema>

export const chatTodoStateSchema = z
  .object({ items: z.array(chatTodoItemSchema).max(200) })
  .strict()

export type ChatTodoState = z.infer<typeof chatTodoStateSchema>

/** snapshot 可以带截断标记；事件体不带。 */
export const chatTodoSnapshotSchema = chatTodoStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatTodoSnapshot = z.infer<typeof chatTodoSnapshotSchema>

export const chatUsageTurnSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    thinkingTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
  })
  .strict()

export const chatUsageContextSchema = z
  .object({
    usedTokens: z.number().int().nonnegative(),
    limitTokens: z.number().int().positive().optional(),
  })
  .strict()

export const chatUsageStateSchema = z
  .object({
    turn: chatUsageTurnSchema.optional(),
    context: chatUsageContextSchema.optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    model: nonEmptyStringSchema.max(200).optional(),
  })
  .strict()

export type ChatUsageState = z.infer<typeof chatUsageStateSchema>

export const chatUsageSnapshotSchema = chatUsageStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatUsageSnapshot = z.infer<typeof chatUsageSnapshotSchema>

export const CHAT_COMPACTION_PHASES = ['started', 'completed', 'failed'] as const

export const chatCompactionPhaseSchema = z.enum(CHAT_COMPACTION_PHASES)

export const CHAT_COMPACTION_TRIGGERS = ['auto', 'manual'] as const

export const chatCompactionTriggerSchema = z.enum(CHAT_COMPACTION_TRIGGERS)

export const chatModelStateSchema = z
  .object({
    model: nonEmptyStringSchema.max(200),
    variant: nonEmptyStringSchema.max(64).optional(),
    effort: nonEmptyStringSchema.max(64).optional(),
    thinking: z.boolean().optional(),
  })
  .strict()

export type ChatModelState = z.infer<typeof chatModelStateSchema>

export const chatModelSnapshotSchema = chatModelStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatModelSnapshot = z.infer<typeof chatModelSnapshotSchema>

export const chatRevertStateSchema = z
  .object({
    staged: z.boolean(),
    version: z.number().int().nonnegative(),
    messageId: opaqueIdSchema.optional(),
    files: z.array(filePathSchema).max(1024).optional(),
  })
  .strict()

export type ChatRevertState = z.infer<typeof chatRevertStateSchema>

export const chatRevertSnapshotSchema = chatRevertStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatRevertSnapshot = z.infer<typeof chatRevertSnapshotSchema>

export const CHAT_QUEUE_STATES = ['queued', 'sending', 'delivered', 'cancelled', 'failed'] as const

export const chatQueueItemStateSchema = z.enum(CHAT_QUEUE_STATES)

export const CHAT_QUEUE_ACTIONS = ['cancel', 'steer', 'replace'] as const

export const chatQueueActionSchema = z.enum(CHAT_QUEUE_ACTIONS)

export const chatQueueItemSchema = z
  .object({
    clientMessageId: nonEmptyStringSchema.max(128),
    preview: z.string().max(500),
    delivery: z.enum(['queue', 'steer', 'interrupt', 'next']),
    state: chatQueueItemStateSchema,
    version: z.number().int().nonnegative(),
    actions: z.array(chatQueueActionSchema).max(CHAT_QUEUE_ACTIONS.length),
  })
  .strict()

export type ChatQueueItem = z.infer<typeof chatQueueItemSchema>

export const chatQueueStateSchema = z
  .object({ items: z.array(chatQueueItemSchema).max(MAX_CHAT_QUEUE_ITEMS) })
  .strict()

export type ChatQueueState = z.infer<typeof chatQueueStateSchema>

export const chatQueueSnapshotSchema = chatQueueStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatQueueSnapshot = z.infer<typeof chatQueueSnapshotSchema>

/** 完整消息（回放与快照共用）；内容超长时由 agent-host 截断后放入摘要。 */
export const chatMessageSchema = z
  .object({
    role: chatMessageRoleSchema,
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
    at: timestampSchema,
    attachments: z.array(chatAttachmentSchema).max(32).optional(),
    /** chat.v3：host 分配、对话内唯一、跨压缩稳定。 */
    id: opaqueIdSchema.optional(),
    /** chat.v3：Web 生成的 UUID；用户消息回显时原样带回。 */
    clientMessageId: nonEmptyStringSchema.max(128).optional(),
    /** chat.v3：此刻可执行的破坏性动作；无锚点或前置条件时省略。 */
    actions: z.array(chatMessageActionSchema).max(CHAT_MESSAGE_ACTIONS.length).optional(),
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
    /** chat.v3：chat.archive 设置；仅当协商了 chat.v3 的连接在摘要中看到（旧连接由 gateway 投影剥离）。 */
    archived: z.boolean().optional(),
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
    /** chat.v3：同一思考块内的增量共用一个 blockId。 */
    blockId: opaqueIdSchema.optional(),
  })
  .strict()

/** chat.v3：一个思考块结束；durationMs 用于展示耗时。 */
export const chatReasoningEndEventSchema = z
  .object({
    type: z.literal('reasoning_end'),
    blockId: opaqueIdSchema,
    durationMs: z.number().int().nonnegative(),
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
    /** chat.v3：工具类别；detail 必须与它匹配。 */
    kind: nonEmptyStringSchema.max(64).optional(),
    /** chat.v3：子会话/嵌套工具调用的父工具 id。 */
    parentId: opaqueIdSchema.optional(),
    /** chat.v3：指向子会话的引用（chat.childHistory 用）。 */
    childRef: opaqueIdSchema.optional(),
    /** chat.v3：按 kind 的有界结构（V8）。 */
    detail: chatToolDetailSchema.optional(),
    durationMs: z.number().int().nonnegative().optional(),
    /** chat.v3：完整输出以 blob 引用，避免撑爆帧。 */
    outputRef: chatBlobRefSchema.optional(),
  })
  .strict()

/** chat.v3：工具输出续读（OpenCode 按字节 cursor；Claude 仅后台任务尾部）。 */
export const chatToolOutputEventSchema = z
  .object({
    type: z.literal('tool_output'),
    id: opaqueIdSchema,
    cursor: z.number().int().nonnegative(),
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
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
 * chat.v3 提案审阅（approval_req.kind='edit'，V4）。
 * 客户端只回 proposalId；底稿哈希与提案版本由 host 保存，避免越权改写。
 */
export const chatApprovalProposalSchema = z
  .object({
    proposalId: opaqueIdSchema,
    path: filePathSchema,
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    preview: z.string().max(MAX_CHAT_TEXT_CHARS),
    patchRef: chatBlobRefSchema.optional(),
    baseState: z.enum(['absent', 'present']),
    editable: z.boolean(),
  })
  .strict()

export type ChatApprovalProposal = z.infer<typeof chatApprovalProposalSchema>

/** chat.v3 计划审阅（approval_req.kind='plan'，V4）。正文冻结成 blob 后由 ref 引用。 */
export const chatApprovalPlanSchema = z
  .object({
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
    ref: chatBlobRefSchema.optional(),
    path: filePathSchema.optional(),
    editable: z.boolean(),
  })
  .strict()

export type ChatApprovalPlan = z.infer<typeof chatApprovalPlanSchema>

/**
 * v2 审批请求：kind 只有 command/file/tool/other。
 * chat.v3 的 edit/plan 见 chatApprovalRequestEventV3ObjectSchema；两者在事件联合里
 * 通过 z.union 合并，避免同一 type 判别值在一个 discriminatedUnion 中重复。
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

/** chat.v3 审批请求：在 v2 形状上加入 edit/plan 与提案/计划字段。 */
export const chatApprovalRequestEventV3ObjectSchema = chatApprovalRequestEventObjectSchema
  .extend({
    kind: chatInteractionRequestKindSchema,
    /** chat.v3：仅 kind='edit'。 */
    proposal: chatApprovalProposalSchema.optional(),
    /** chat.v3：仅 kind='plan'。 */
    plan: chatApprovalPlanSchema.optional(),
    /** chat.v3：原生给出的决策理由（脱敏后展示）。 */
    reason: z.string().max(4000).optional(),
    /** chat.v3：默认聚焦「拒绝」。 */
    defaultToNo: z.boolean().optional(),
  })
  .strict()

export type ChatApprovalRequestEventV3 = z.infer<typeof chatApprovalRequestEventV3ObjectSchema>

/** approval_req 的 kind 与 proposal/plan 互斥校验（联合级 superRefine 复用）。 */
export function validateApprovalRequestShape(
  value: {
    kind: ChatInteractionRequestKind
    proposal?: unknown
    plan?: unknown
  },
  ctx: z.RefinementCtx,
): void {
  if (value.kind === 'edit' && value.proposal === undefined) {
    ctx.addIssue({ code: 'custom', path: ['proposal'], message: 'edit approval requires proposal' })
  }
  if (value.kind !== 'edit' && value.proposal !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['proposal'], message: 'proposal is only allowed for kind edit' })
  }
  if (value.kind === 'plan' && value.plan === undefined) {
    ctx.addIssue({ code: 'custom', path: ['plan'], message: 'plan approval requires plan' })
  }
  if (value.kind !== 'plan' && value.plan !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['plan'], message: 'plan is only allowed for kind plan' })
  }
}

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

/**
 * 单个 approval_req 编码后不超过 8 KiB；同对话待审批请求上限 MAX_PENDING_APPROVALS。
 * 超过上限时 host 直接以 reject 拒绝新请求（by: 'host'，note 写「待确认请求过多」），
 * 从而保证 snapshot.pending 有界且永不截断。
 */
export const chatApprovalRequestEventSchema = chatApprovalRequestEventObjectSchema.superRefine(
  validateApprovalRequestSize,
)

export const chatApprovalRequestEventV3Schema =
  chatApprovalRequestEventV3ObjectSchema.superRefine((value, ctx) => {
    validateApprovalRequestSize(value, ctx)
    validateApprovalRequestShape(value, ctx)
  })

/** 快照 pending 同时接受 v2 普通审批与 v3 edit/plan。 */
export const chatApprovalRequestEventAnySchema = z.union([
  chatApprovalRequestEventSchema,
  chatApprovalRequestEventV3Schema,
])

export type ChatApprovalRequestEventAny = z.infer<typeof chatApprovalRequestEventAnySchema>

export const chatApprovalResponseEventObjectSchema = z
  .object({
    type: z.literal('approval_res'),
    requestId: chatApprovalRequestIdSchema,
    status: chatApprovalStatusSchema,
    /** 仅 status = decided 时出现。 */
    decision: chatApprovalDecisionSchema.optional(),
    by: chatApprovalBySchema,
    note: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    /**
     * chat.v3：结果自带持久分类，投影不依赖「该连接是否见过 req」。
     * edit/plan 的结果投影为 gap；普通审批结果照常下发。
     */
    requestKind: chatInteractionRequestKindSchema.optional(),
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

/**
 * chat.v3：单个问题请求（V4）。questions ≤4，每个问题 options ≤8；
 * 整个事件编码后 ≤ MAX_CHAT_INTERACTION_EVENT_BYTES。
 */
export const chatQuestionOptionSchema = z
  .object({
    value: z.string().min(1).max(4000),
    label: z.string().min(1).max(4000),
    description: z.string().max(4000).optional(),
  })
  .strict()

export const chatQuestionSchema = z
  .object({
    key: nonEmptyStringSchema.max(128),
    header: z.string().max(200).optional(),
    question: z.string().min(1).max(4000),
    multiSelect: z.boolean(),
    allowOther: z.boolean(),
    required: z.boolean(),
    options: z.array(chatQuestionOptionSchema).max(8),
  })
  .strict()

export type ChatQuestion = z.infer<typeof chatQuestionSchema>

export const chatQuestionRequestEventObjectSchema = z
  .object({
    type: z.literal('question_req'),
    requestId: chatApprovalRequestIdSchema,
    /** 交互请求归属的 session（子会话下钻时用于路由回所属 session）。 */
    ownerRef: opaqueIdSchema,
    questions: z.array(chatQuestionSchema).min(1).max(4),
  })
  .strict()

export type ChatQuestionRequestEvent = z.infer<typeof chatQuestionRequestEventObjectSchema>

export function validateInteractionEventSize(value: unknown, ctx: z.RefinementCtx): void {
  if (encodedJsonBytes(value) > MAX_CHAT_INTERACTION_EVENT_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [],
      message: `interaction event must not exceed ${MAX_CHAT_INTERACTION_EVENT_BYTES} bytes`,
    })
  }
}

export const chatQuestionRequestEventSchema = chatQuestionRequestEventObjectSchema.superRefine(
  validateInteractionEventSize,
)

export const CHAT_QUESTION_STATUSES = ['answered', 'cancelled', 'expired'] as const

export const chatQuestionStatusSchema = z.enum(CHAT_QUESTION_STATUSES)

export type ChatQuestionStatus = z.infer<typeof chatQuestionStatusSchema>

/** chat.v3：问题结果；summary 是有界答案摘要，供重连后恢复「已回答」状态。 */
export const chatQuestionResponseEventSchema = z
  .object({
    type: z.literal('question_res'),
    requestId: chatApprovalRequestIdSchema,
    status: chatQuestionStatusSchema,
    by: chatApprovalBySchema,
    summary: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

/** chat.v3：每次全量替换的待发送队列（V5）。 */
export const chatQueueEventSchema = z
  .object({ type: z.literal('queue') })
  .extend(chatQueueStateSchema.shape)
  .strict()

/** chat.v3：待办列表；来自 Claude TodoWrite 或 OpenCode todowrite。 */
export const chatTodoEventSchema = z
  .object({ type: z.literal('todo') })
  .extend(chatTodoStateSchema.shape)
  .strict()

/** chat.v3：用量（单轮/累计/上下文）与费用。 */
export const chatUsageEventSchema = z
  .object({ type: z.literal('usage') })
  .extend(chatUsageStateSchema.shape)
  .strict()

/** chat.v3：上下文压缩。 */
export const chatCompactionEventSchema = z
  .object({
    type: z.literal('compaction'),
    phase: chatCompactionPhaseSchema,
    trigger: chatCompactionTriggerSchema,
    preTokens: z.number().int().nonnegative().optional(),
  })
  .strict()

/** chat.v3：catalog 已变化，Web 应重新拉取 chat.catalog。 */
export const chatCatalogChangedEventSchema = z
  .object({ type: z.literal('catalog_changed') })
  .strict()

/** chat.v3：暂存回退状态；version 在 stage 时递增。 */
export const chatRevertStateEventSchema = z
  .object({ type: z.literal('revert_state') })
  .extend(chatRevertStateSchema.shape)
  .strict()

export const CHAT_NOTICE_LEVELS = ['info', 'warn', 'error'] as const

export const chatNoticeLevelSchema = z.enum(CHAT_NOTICE_LEVELS)

/** chat.v3：有界的面向人提示（不替代 error 事件）。 */
export const chatNoticeEventSchema = z
  .object({
    type: z.literal('notice'),
    level: chatNoticeLevelSchema,
    code: nonEmptyStringSchema.max(128),
    message: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

/** chat.v3：当前模型/变体/力度/思考开关变化。 */
export const chatModelChangedEventSchema = z
  .object({ type: z.literal('model_changed') })
  .extend(chatModelStateSchema.shape)
  .strict()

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
 * v2 快照：fromSeq < baseSeq（jsonl 已截断）时下发。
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

/** chat.v3 快照：pending 接受 edit/plan，并带 todo/usage/queue/model/revert/questions。 */
export const chatSnapshotEventV3Schema = chatSnapshotEventSchema
  .extend({
    pending: z.array(chatApprovalRequestEventAnySchema).max(MAX_PENDING_APPROVALS),
    todo: chatTodoSnapshotSchema.optional(),
    usage: chatUsageSnapshotSchema.optional(),
    queue: chatQueueSnapshotSchema.optional(),
    model: chatModelSnapshotSchema.optional(),
    revert: chatRevertSnapshotSchema.optional(),
    questions: z.array(chatQuestionRequestEventSchema).max(MAX_PENDING_APPROVALS).optional(),
  })
  .strict()

export type ChatSnapshotEventV3 = z.infer<typeof chatSnapshotEventV3Schema>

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
/**
 * v2 事件联合：Web 当前使用的类型面（ChatEvent）。approval_req 的 kind 不含 edit/plan，
 * 因此旧 UI 的审批分类映射与 switch 仍然穷尽。v3 独有事件不会进入这个联合。
 */
export const chatEventSchemaV2 = z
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
    if (event.type === 'tool_call') validateToolCallDetail(event, ctx)
  })

/** chat.v3 独有事件（判别值与 v2 不重叠，可单独判别）。 */
export const chatEventSchemaV3 = z
  .discriminatedUnion('type', [
    chatReasoningEndEventSchema,
    chatToolOutputEventSchema,
    chatApprovalRequestEventV3ObjectSchema,
    chatQuestionRequestEventObjectSchema,
    chatQuestionResponseEventSchema,
    chatQueueEventSchema,
    chatTodoEventSchema,
    chatUsageEventSchema,
    chatCompactionEventSchema,
    chatCatalogChangedEventSchema,
    chatRevertStateEventSchema,
    chatNoticeEventSchema,
    chatModelChangedEventSchema,
    chatSnapshotEventV3Schema,
  ])
  .superRefine((event, ctx) => {
    if (event.type === 'approval_req') {
      validateApprovalRequestSize(event, ctx)
      validateApprovalRequestShape(event, ctx)
    }
    if (event.type === 'question_req') validateInteractionEventSize(event, ctx)
  })

/**
 * 运行期接受 v2 + v3 的完整事件联合（broker/gateway 解析用）。
 * 旧 Web 使用 ChatEvent（= chatEventSchemaV2 的推断类型），不会被 v3 事件类型打破穷尽。
 */
export const chatStreamEventSchema = z.union([chatEventSchemaV2, chatEventSchemaV3])

/** v2 事件类型：当前 Web 的穷尽 switch 与审批分类只认识这些。 */
export type ChatEvent = z.infer<typeof chatEventSchemaV2>

/** chat.v3 完整事件类型（broker 车道、投影与预算构建使用）。 */
export type ChatStreamEvent = z.infer<typeof chatStreamEventSchema>

/**
 * 旧调用方的解析入口：运行期接受 v2 + v3，类型面暂时保持 v2。
 * broker 车道迁移到 chatStreamEventSchema 后再收窄这里。
 */
export const chatEventSchema = chatStreamEventSchema as unknown as z.ZodType<ChatEvent>

// ---------------------------------------------------------------------------
// chat.v3 → v2 下行投影（V1）
// ---------------------------------------------------------------------------

/** 投影输入/输出：与 chat.event body 的事件部分同形（chatId/deviceId 由调用方补回）。 */
export interface ChatFramePayload {
  seq: number
  event: ChatStreamEvent
  subscriptionId?: string
}

function unsupportedEventGap(seq: number): ChatStreamEvent {
  return { type: 'gap', fromSeq: seq, toSeq: seq, reason: 'unsupported_event' }
}

function projectMessageToV2(message: ChatMessage): ChatMessage {
  const {
    id: _id,
    clientMessageId: _clientMessageId,
    actions: _actions,
    ...rest
  } = message
  return rest
}

/** 把 ChatSummary 投影成 v2 形状（剥离 archived 等 v3 新增可选字段）。 */
export function projectChatSummaryToV2(summary: ChatSummary): ChatSummary {
  if (summary.archived === undefined) return summary
  const { archived: _archived, ...rest } = summary
  return rest
}

function projectApprovalRequestToV2(
  event: ChatApprovalRequestEventV3,
): Extract<ChatStreamEvent, { type: 'approval_req' }> {
  const {
    proposal: _proposal,
    plan: _plan,
    reason: _reason,
    defaultToNo: _defaultToNo,
    ...rest
  } = event
  return rest
}

function projectSnapshotToV2(event: ChatSnapshotEventV3): ChatStreamEvent {
  const {
    todo: _todo,
    usage: _usage,
    queue: _queue,
    model: _model,
    revert: _revert,
    questions: _questions,
    pending,
    messages,
    ...rest
  } = event
  return {
    ...rest,
    messages: messages.map(projectMessageToV2),
    pending: pending
      .filter(request => request.kind !== 'edit' && request.kind !== 'plan')
      .map(projectApprovalRequestToV2),
  }
}

/**
 * 把一个 chat.v3 事件帧投影成 v2 合法帧（V1）。
 *
 * - 每个不受支持的事件恰好产出一个同 seq 的 `gap{reason:'unsupported_event'}`；
 *   `subscriptionId` 原样保留。
 * - message / tool_call / 普通 approval_req 去掉 v3 字段后照常下发。
 * - edit/plan 审批、question 请求与对应结果投影为 gap；结果按自带持久分类判定，
 *   不依赖该连接是否见过 req。
 * - snapshot 递归投影：messages 去 v3 字段、pending 只留普通审批、新字段删除。
 *
 * 纯函数：不修改输入，返回新对象。
 */
export function projectChatFrameToV2(frame: ChatFramePayload): ChatFramePayload {
  const { seq, event } = frame
  const projected = projectChatEventToV2(seq, event)
  return {
    seq,
    event: projected,
    ...(frame.subscriptionId === undefined ? {} : { subscriptionId: frame.subscriptionId }),
  }
}

function projectChatEventToV2(seq: number, event: ChatStreamEvent): ChatStreamEvent {
  switch (event.type) {
    case 'message':
      return { ...event, message: projectMessageToV2(event.message) }
    case 'tool_call': {
      const {
        kind: _kind,
        parentId: _parentId,
        childRef: _childRef,
        detail: _detail,
        durationMs: _durationMs,
        outputRef: _outputRef,
        ...rest
      } = event
      return rest
    }
    case 'reasoning_delta': {
      const { blockId: _blockId, ...rest } = event
      return rest
    }
    case 'approval_req':
      if (event.kind === 'edit' || event.kind === 'plan') return unsupportedEventGap(seq)
      return projectApprovalRequestToV2(event)
    case 'approval_res': {
      if (event.requestKind === 'edit' || event.requestKind === 'plan') {
        return unsupportedEventGap(seq)
      }
      const { requestKind: _requestKind, ...rest } = event
      return rest
    }
    case 'snapshot':
      return projectSnapshotToV2(event)
    case 'text_delta':
    case 'file_diff':
    case 'turn_state':
    case 'mode_changed':
    case 'gap':
    case 'error':
      return event
    // chat.v3 新增事件：v2 端不认识，逐个投影为 gap。
    case 'reasoning_end':
    case 'tool_output':
    case 'question_req':
    case 'question_res':
    case 'queue':
    case 'todo':
    case 'usage':
    case 'compaction':
    case 'catalog_changed':
    case 'revert_state':
    case 'notice':
    case 'model_changed':
      return unsupportedEventGap(seq)
  }
}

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

// ---------------------------------------------------------------------------
// chat.v3 第二批/第三批预留 schema（只定义 + 测试，不接线）
// ---------------------------------------------------------------------------

export const CHAT_SEND_DELIVERIES = ['queue', 'steer', 'interrupt', 'next'] as const

export const chatSendDeliverySchema = z.enum(CHAT_SEND_DELIVERIES)

export type ChatSendDelivery = z.infer<typeof chatSendDeliverySchema>

/** v3 提及：Claude 以 `@path[#Lx-y]` 文本发出；OpenCode 走原生 file part。 */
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
    nextCursor: nonEmptyStringSchema.max(256).optional(),
  })
  .strict()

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

// ---------------------------------------------------------------------------
// chat.v3 帧预算构建（V3）
// ---------------------------------------------------------------------------

/** 单帧可用预算：1 MiB 减去给下游两跳信封预留的 CHAT_ENVELOPE_RESERVE。 */
export const CHAT_FRAME_BUDGET_BYTES = MAX_TEXT_FRAME_BYTES - CHAT_ENVELOPE_RESERVE

export type ChatFrameBuildResult<T> =
  | { ok: true; frame: T }
  | { ok: false; error: ProtocolError }

export interface ChatEventBuildInput {
  chatId: string
  seq: number
  event: ChatStreamEvent
  subscriptionId?: string
}

function encodedChatEventFrameBytes(body: ChatEventBody): number {
  return encodedFrameBytes({ t: 'evt', op: 'chat.event', body })
}

/** approval_req / question_req 自身编码是否 ≤ MAX_CHAT_INTERACTION_EVENT_BYTES。 */
export function chatInteractionEventFitsBytes(event: ChatStreamEvent): boolean {
  if (event.type !== 'approval_req' && event.type !== 'question_req') return true
  return encodedJsonBytes(event) <= MAX_CHAT_INTERACTION_EVENT_BYTES
}

/**
 * 仅在协商 `chat.v3` 后才可发送/转发的 chat.* 操作集合（全仓单一事实源）。
 * gateway（uiHub / brokerHub）与 broker（client）统一引用此处，避免手写副本漂移。
 */
export const CHAT_V3_ONLY_OPS = [
  'chat.catalog',
  'chat.blobGet',
  'chat.answer',
  'chat.setModel',
  'chat.queueEdit',
  'chat.fork',
  'chat.rewindFiles',
  'chat.revert',
  'chat.compact',
  'chat.rename',
  'chat.archive',
  'chat.mcp',
  'chat.export',
  'chat.diff',
  'chat.childHistory',
  'chat.history',
] as const

const CHAT_V3_ONLY_OP_SET: ReadonlySet<string> = new Set(CHAT_V3_ONLY_OPS)

export function isChatV3OnlyOp(op: string): boolean {
  return CHAT_V3_ONLY_OP_SET.has(op)
}

/**
 * 构建一个完整的 broker→gateway chat.event 帧（V3）。
 * 完整信封加 CHAT_ENVELOPE_RESERVE 超过 1 MiB 时返回错误，绝不产出超限帧。
 */
export function buildChatEventFrame(input: ChatEventBuildInput): ChatFrameBuildResult<ChatEventBody> {
  const parsed = chatStreamEventSchema.safeParse(input.event)
  if (!parsed.success) {
    return {
      ok: false,
      error: protocolError('BAD_REQUEST', `chat event is invalid: ${formatChatIssues(parsed.error)}`),
    }
  }
  const event = parsed.data
  if (!chatInteractionEventFitsBytes(event)) {
    return {
      ok: false,
      error: protocolError(
        'BAD_REQUEST',
        `${event.type} must not exceed ${MAX_CHAT_INTERACTION_EVENT_BYTES} bytes`,
      ),
    }
  }
  const body: ChatEventBody = {
    chatId: input.chatId,
    seq: input.seq,
    event,
    ...(input.subscriptionId === undefined ? {} : { subscriptionId: input.subscriptionId }),
  }
  if (encodedChatEventFrameBytes(body) > CHAT_FRAME_BUDGET_BYTES) {
    return {
      ok: false,
      error: protocolError('BAD_REQUEST', `chat.event frame exceeds ${CHAT_FRAME_BUDGET_BYTES} bytes`),
    }
  }
  return { ok: true, frame: body }
}

function formatChatIssues(error: z.ZodError): string {
  return error.issues
    .map(issue => `${issue.path.length > 0 ? issue.path.join('.') : '<root>'}: ${issue.message}`)
    .join('; ')
}

function truncateTextToFit(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(text.slice(0, mid))) low = mid
    else high = mid - 1
  }
  return text.slice(0, low)
}

function fitArrayPart<T>(
  items: readonly T[],
  truncated: boolean | undefined,
  fits: (candidate: { items: T[]; truncated: boolean }) => boolean,
): { items: T[]; truncated: boolean } | undefined {
  let kept = [...items]
  if (fits({ items: kept, truncated: truncated ?? false })) {
    return { items: kept, truncated: truncated ?? false }
  }
  while (kept.length > 0) {
    kept = kept.slice(0, -1)
    if (fits({ items: kept, truncated: true })) return { items: kept, truncated: true }
  }
  return fits({ items: [], truncated: true }) ? { items: [], truncated: true } : undefined
}

export interface ChatSnapshotBuildInput {
  chatId: string
  baseSeq: number
  messages: readonly ChatMessage[]
  pending: readonly ChatApprovalRequestEvent[]
  turnState: ChatTurnState
  mode: ChatMode
  draft?: { turnId: string; text: string; truncated: boolean }
  todo?: ChatTodoSnapshot
  usage?: ChatUsageSnapshot
  queue?: ChatQueueSnapshot
  model?: ChatModelSnapshot
  revert?: ChatRevertSnapshot
  questions?: readonly ChatQuestionRequestEvent[]
  subscriptionId?: string
}

/**
 * 构建 snapshot 事件并按 V3 顺序分配预算：
 * pending（审批 + 问题，永不截断）→ draft ≤64 KiB → todo/queue/usage/model/revert 各 ≤16 KiB
 * → messages 用剩余空间（旧→新丢弃）。整体帧（含预留）超限时返回错误。
 */
export function buildChatSnapshotEvent(
  input: ChatSnapshotBuildInput,
): ChatFrameBuildResult<ChatEventBody> {
  if (
    input.pending.length > MAX_PENDING_APPROVALS ||
    (input.questions?.length ?? 0) > MAX_PENDING_APPROVALS
  ) {
    return {
      ok: false,
      error: protocolError('BAD_REQUEST', `pending exceeds ${MAX_PENDING_APPROVALS} items`),
    }
  }
  for (const request of input.pending) {
    const parsed = chatApprovalRequestEventAnySchema.safeParse(request)
    if (!parsed.success) {
      return {
        ok: false,
        error: protocolError('BAD_REQUEST', `pending request is invalid: ${formatChatIssues(parsed.error)}`),
      }
    }
  }
  for (const question of input.questions ?? []) {
    const parsed = chatQuestionRequestEventSchema.safeParse(question)
    if (!parsed.success) {
      return {
        ok: false,
        error: protocolError('BAD_REQUEST', `question request is invalid: ${formatChatIssues(parsed.error)}`),
      }
    }
  }

  let frameTruncated = false
  const snapshot: ChatSnapshotEventV3 = {
    type: 'snapshot',
    baseSeq: input.baseSeq,
    messages: [],
    pending: [...input.pending],
    turnState: input.turnState,
    mode: input.mode,
    truncated: false,
    ...(input.questions === undefined ? {} : { questions: [...input.questions] }),
  }

  if (input.draft !== undefined) {
    const draftInput = input.draft
    const draftFits = (candidate: string): boolean =>
      encodedJsonBytes({ turnId: draftInput.turnId, text: candidate, truncated: true }) <=
      MAX_CHAT_SNAPSHOT_DRAFT_BYTES
    if (draftFits(draftInput.text)) {
      snapshot.draft = { ...draftInput }
      if (draftInput.truncated) frameTruncated = true
    } else {
      snapshot.draft = {
        turnId: draftInput.turnId,
        text: truncateTextToFit(draftInput.text, draftFits),
        truncated: true,
      }
      frameTruncated = true
    }
  }

  const partFits = (value: unknown): boolean =>
    encodedJsonBytes(value) <= MAX_CHAT_SNAPSHOT_PART_BYTES

  if (input.todo !== undefined) {
    const fitted = fitArrayPart(input.todo.items, input.todo.truncated, candidate =>
      partFits({ ...input.todo, items: candidate.items, truncated: candidate.truncated }),
    )
    if (fitted === undefined) frameTruncated = true
    else {
      snapshot.todo = { ...input.todo, ...fitted }
      if (fitted.truncated) frameTruncated = true
    }
  }
  if (input.queue !== undefined) {
    const fitted = fitArrayPart(input.queue.items, input.queue.truncated, candidate =>
      partFits({ ...input.queue, items: candidate.items, truncated: candidate.truncated }),
    )
    if (fitted === undefined) frameTruncated = true
    else {
      snapshot.queue = { ...input.queue, ...fitted }
      if (fitted.truncated) frameTruncated = true
    }
  }
  if (input.usage !== undefined) {
    if (partFits(input.usage)) snapshot.usage = input.usage
    else frameTruncated = true
  }
  if (input.model !== undefined) {
    if (partFits(input.model)) snapshot.model = input.model
    else frameTruncated = true
  }
  if (input.revert !== undefined) {
    if (partFits(input.revert)) snapshot.revert = input.revert
    else frameTruncated = true
  }

  const messages = input.messages.slice(-200)
  frameTruncated = frameTruncated || messages.length !== input.messages.length
  let keptMessages = messages
  const buildBody = (candidateMessages: readonly ChatMessage[]): ChatEventBody => ({
    chatId: input.chatId,
    seq: input.baseSeq,
    event: { ...snapshot, messages: [...candidateMessages], truncated: frameTruncated },
    ...(input.subscriptionId === undefined ? {} : { subscriptionId: input.subscriptionId }),
  })

  while (keptMessages.length > 0 && encodedChatEventFrameBytes(buildBody(keptMessages)) > CHAT_FRAME_BUDGET_BYTES) {
    keptMessages = keptMessages.slice(1)
    frameTruncated = true
  }
  const body = buildBody(keptMessages)
  const parsed = chatEventBodySchema.safeParse(body)
  if (!parsed.success) {
    return {
      ok: false,
      error: protocolError('BAD_REQUEST', `snapshot frame is invalid: ${formatChatIssues(parsed.error)}`),
    }
  }
  if (encodedChatEventFrameBytes(parsed.data) > CHAT_FRAME_BUDGET_BYTES) {
    return {
      ok: false,
      error: protocolError('BAD_REQUEST', `snapshot frame exceeds ${CHAT_FRAME_BUDGET_BYTES} bytes`),
    }
  }
  return { ok: true, frame: parsed.data }
}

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
