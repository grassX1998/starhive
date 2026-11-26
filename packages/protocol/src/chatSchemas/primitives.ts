import { z } from 'zod'
import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  sha256HexSchema,
  timestampSchema,
} from '../common.js'
import { MAX_CHAT_QUEUE_ITEMS, MAX_CHAT_TEXT_CHARS } from '../constants.js'
import { ENGINE_NAMES, engineNameSchema, type EngineName } from '../engines.js'
import { taskRemoteStatusSchema } from '../scmStatus.js'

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
    modes: ['orchestrator', 'build', 'plan'],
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

/** 会话级计划/执行进度存储（内置 starhive-plan skill 驱动：引擎原生目录优先，公共目录兜底）。 */
export const CHAT_PLAN_SOURCES = ['native', 'shared'] as const

export const chatPlanSourceSchema = z.enum(CHAT_PLAN_SOURCES)

export type ChatPlanSource = z.infer<typeof chatPlanSourceSchema>

export const chatPlanDocSchema = z
  .object({
    path: filePathSchema,
    name: nonEmptyStringSchema.max(256),
    title: nonEmptyStringSchema.max(256).optional(),
    source: chatPlanSourceSchema,
    updatedAt: timestampSchema,
    steps: z.array(z.string().min(1).max(200)).max(20).optional(),
  })
  .strict()

export type ChatPlanDoc = z.infer<typeof chatPlanDocSchema>

export const chatPlanStateSchema = z
  .object({
    planDir: filePathSchema,
    nativeDir: filePathSchema.optional(),
    docs: z.array(chatPlanDocSchema).max(20),
    tasks: z.array(chatTodoItemSchema).max(200).optional(),
    tasksFilePath: filePathSchema.optional(),
    tasksUpdatedAt: timestampSchema.optional(),
  })
  .strict()

export type ChatPlanState = z.infer<typeof chatPlanStateSchema>

export const chatPlanSnapshotSchema = chatPlanStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatPlanSnapshot = z.infer<typeof chatPlanSnapshotSchema>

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

export const CHAT_KINDS = ['session', 'task'] as const

export const chatKindSchema = z.enum(CHAT_KINDS)

export type ChatKind = z.infer<typeof chatKindSchema>

export const CHAT_ARCHIVE_REASONS = ['merged', 'abandoned'] as const

export const chatArchiveReasonSchema = z.enum(CHAT_ARCHIVE_REASONS)

export type ChatArchiveReason = z.infer<typeof chatArchiveReasonSchema>

export const chatWorktreeSchema = z
  .object({
    path: filePathSchema,
    branch: nonEmptyStringSchema,
    baseBranch: nonEmptyStringSchema,
    managed: z.boolean(),
    cleanedAt: timestampSchema.optional(),
  })
  .strict()

export type ChatWorktree = z.infer<typeof chatWorktreeSchema>

/** subtasks.v1：跨项目/跨节点全局唯一 Task 坐标。 */
export const taskRefSchema = z
  .object({
    nodeId: opaqueIdSchema,
    chatId: chatIdSchema,
    projectPath: filePathSchema,
    repoId: nonEmptyStringSchema.max(256).optional(),
  })
  .strict()

export type TaskRef = z.infer<typeof taskRefSchema>

export const SUBTASK_RELATIONS = ['subtask', 'blocks'] as const

export const subtaskRelationSchema = z.enum(SUBTASK_RELATIONS)

export type SubtaskRelation = z.infer<typeof subtaskRelationSchema>

/** subtasks.v1：子 Task 记录的父任务入边与防环祖先链。 */
export const parentTaskLinkSchema = z
  .object({
    linkId: opaqueIdSchema,
    parent: taskRefSchema,
    ancestors: z.array(taskRefSchema).max(8),
    depth: z.number().int().min(1).max(8),
    relation: subtaskRelationSchema,
    goal: z.string().min(1).max(2000),
    idempotencyKey: nonEmptyStringSchema.max(160),
    parentTitle: z.string().max(200).optional(),
    createdAt: timestampSchema,
  })
  .strict()

export type ParentTaskLink = z.infer<typeof parentTaskLinkSchema>

/** subtasks.v1：对端节点离线时在父 Task 侧保留的轻量快照。 */
export const linkedSubtaskSnapshotSchema = z
  .object({
    title: z.string().max(200).optional(),
    branch: nonEmptyStringSchema.optional(),
    baseBranch: nonEmptyStringSchema.optional(),
    archived: z.boolean().optional(),
    merged: z.boolean().optional(),
    updatedAt: timestampSchema.optional(),
  })
  .strict()

export type LinkedSubtaskSnapshot = z.infer<typeof linkedSubtaskSnapshotSchema>

/** subtasks.v1：父 Task 记录的下属跨项目 Subtask 出边。 */
export const linkedSubtaskRefSchema = z
  .object({
    linkId: opaqueIdSchema,
    target: taskRefSchema,
    relation: subtaskRelationSchema,
    goal: z.string().min(1).max(2000),
    idempotencyKey: nonEmptyStringSchema.max(160),
    createdAt: timestampSchema,
    snapshot: linkedSubtaskSnapshotSchema.optional(),
  })
  .strict()

export type LinkedSubtaskRef = z.infer<typeof linkedSubtaskRefSchema>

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
    /** 当前运行中的子 Agent 数（主回合空闲等待子代理时仍 > 0）；0 时省略。 */
    runningSubagents: z.number().int().nonnegative().optional(),
    /** 当前运行中的后台任务数（非子 Agent 的后台命令/定时器）；0 时省略。 */
    runningBgTasks: z.number().int().nonnegative().optional(),
    /** 引擎版本（锁定的制品版本）；未知时省略。 */
    engineVersion: z.string().min(1).max(64).optional(),
    /** chat.close 后写入；列表默认不返回已关闭对话。 */
    closedAt: timestampSchema.optional(),
    /** chat.v3：chat.archive 设置；仅当协商了 chat.v3 的连接在摘要中看到（旧连接由 gateway 投影剥离）。 */
    archived: z.boolean().optional(),
    /** tasks.v1：区分普通主目录会话与隔离 Worktree Task；缺省视为 session。 */
    kind: chatKindSchema.optional(),
    /** tasks.v1：主项目根目录绝对路径（用于按项目归类）。 */
    projectPath: filePathSchema.optional(),
    /** tasks.v1：Task 关联的隔离 worktree 元数据。 */
    worktree: chatWorktreeSchema.optional(),
    /** tasks.v1：Task 归档原因（正常合并回收 vs 强制废弃）。 */
    archiveReason: chatArchiveReasonSchema.optional(),
    /** scm.v1：最近一次同步的 PR/MR 与分支 CI 状态摘要。 */
    remoteStatus: taskRemoteStatusSchema.optional(),
    /** subtasks.v1：当前 Task 若为严格只读 Subtask，记录来源父任务与防环祖先链。 */
    parentTask: parentTaskLinkSchema.optional(),
    /** subtasks.v1：当前父 Task 派发的跨项目 Subtask 出边引用列表。 */
    subtasks: z.array(linkedSubtaskRefSchema).max(32).optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    /** 已写入 jsonl 的最后一条事件 seq；新对话为 0 表示尚无事件。 */
    lastSeq: chatSeqSchema,
  })
  .strict()

/** 对话列表项 / 订阅响应里的元数据；engine 与 mode 必须匹配。 */
export const chatSummarySchema = chatSummaryObjectSchema.superRefine(validateChatEngineMode)

export type ChatSummary = z.infer<typeof chatSummarySchema>

