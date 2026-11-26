import { z } from 'zod'
import { filePathSchema, nonEmptyStringSchema, opaqueIdSchema } from '../common.js'
import { MAX_APPROVAL_REQUEST_BYTES, MAX_CHAT_DELTA_CHARS, MAX_CHAT_INTERACTION_EVENT_BYTES, MAX_CHAT_TEXT_CHARS, MAX_PENDING_APPROVALS } from '../constants.js'
import { encodedJsonBytes } from '../frames.js'
import {
  chatApprovalBySchema,
  chatApprovalChoicesSchema,
  chatApprovalDecisionSchema,
  chatApprovalKindSchema,
  chatApprovalRequestIdSchema,
  chatApprovalStatusSchema,
  chatBlobRefSchema,
  chatCompactionPhaseSchema,
  chatCompactionTriggerSchema,
  chatEventSeqSchema,
  chatInteractionRequestKindSchema,
  chatMessageSchema,
  chatModeSchema,
  chatModelSnapshotSchema,
  chatModelStateSchema,
  chatPlanSnapshotSchema,
  chatPlanStateSchema,
  chatQueueSnapshotSchema,
  chatQueueStateSchema,
  chatRevertSnapshotSchema,
  chatRevertStateSchema,
  chatTodoSnapshotSchema,
  chatTodoStateSchema,
  chatToolDetailSchema,
  chatToolStatusSchema,
  chatTurnReasonSchema,
  chatTurnStateSchema,
  chatUsageSnapshotSchema,
  chatUsageStateSchema,
  downgradeImageAttachments,
  hasImageAttachment,
  validateToolCallDetail,
  type ChatApprovalDecision,
  type ChatInteractionRequestKind,
  type ChatMessage,
  type ChatSummary,
} from './primitives.js'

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

/** chat.lazy.v1：思考块开始占位信号；正文在结束时存为 blob，展开时按需拉取。 */
export const chatReasoningStartEventSchema = z
  .object({
    type: z.literal('reasoning_start'),
    blockId: opaqueIdSchema,
  })
  .strict()

/** chat.v3：一个思考块结束；durationMs 用于展示耗时；textRef 供展开时按需拉取完整思考正文。 */
export const chatReasoningEndEventSchema = z
  .object({
    type: z.literal('reasoning_end'),
    blockId: opaqueIdSchema,
    durationMs: z.number().int().nonnegative(),
    /** chat.lazy.v1：思考正文 blob 引用；省略 inline delta 逐字上行/回放开销。 */
    textRef: chatBlobRefSchema.optional(),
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
    /** chat.lazy.v1：完整入参以 blob 引用，避免 edit/长入参随事件流全量下发。 */
    inputRef: chatBlobRefSchema.optional(),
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
    /** 精简 patch；过大时省略，Web/Monaco 按 path 走 git.diffBase 或 patchRef 取全文。 */
    patch: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    /** chat.lazy.v1：完整 patch 存为 blob；前端展开折叠时经 chat.blobGet 按需加载。 */
    patchRef: chatBlobRefSchema.optional(),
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

/** chat.v3：会话计划文档与任务清单快照（内置 starhive-plan skill 聚合原生目录与会话公共目录）。 */
export const chatPlanStateEventSchema = z
  .object({ type: z.literal('plan_state') })
  .extend(chatPlanStateSchema.shape)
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

/** chat.v3 快照：pending 接受 edit/plan，并带 todo/usage/queue/model/revert/questions/runningTools。 */
export const chatSnapshotEventV3Schema = chatSnapshotEventSchema
  .extend({
    pending: z.array(chatApprovalRequestEventAnySchema).max(MAX_PENDING_APPROVALS),
    todo: chatTodoSnapshotSchema.optional(),
    plan: chatPlanSnapshotSchema.optional(),
    usage: chatUsageSnapshotSchema.optional(),
    queue: chatQueueSnapshotSchema.optional(),
    model: chatModelSnapshotSchema.optional(),
    revert: chatRevertSnapshotSchema.optional(),
    questions: z.array(chatQuestionRequestEventSchema).max(MAX_PENDING_APPROVALS).optional(),
    /** 当前仍在运行的工具（子代理 / 后台任务等），用于长对话尾页回放或重连后立即恢复状态。 */
    runningTools: z.array(chatToolCallEventSchema).max(64).optional(),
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
    chatReasoningStartEventSchema,
    chatReasoningEndEventSchema,
    chatToolOutputEventSchema,
    chatApprovalRequestEventV3ObjectSchema,
    chatQuestionRequestEventObjectSchema,
    chatQuestionResponseEventSchema,
    chatQueueEventSchema,
    chatTodoEventSchema,
    chatPlanStateEventSchema,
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
    if (event.type === 'snapshot' && event.runningTools !== undefined) {
      for (const tool of event.runningTools) validateToolCallDetail(tool, ctx)
    }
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

/** 把 ChatSummary 投影成 v2 形状（剥离 v3、tasks.v1 与 scm.v1 新增可选字段）。 */
export function projectChatSummaryToV2(summary: ChatSummary): ChatSummary {
  if (
    summary.archived === undefined &&
    summary.runningSubagents === undefined &&
    summary.runningBgTasks === undefined &&
    summary.kind === undefined &&
    summary.projectPath === undefined &&
    summary.worktree === undefined &&
    summary.archiveReason === undefined &&
    summary.remoteStatus === undefined &&
    summary.parentTask === undefined &&
    summary.subtasks === undefined
  ) {
    return summary
  }
  const {
    archived: _archived,
    runningSubagents: _runningSubagents,
    runningBgTasks: _runningBgTasks,
    kind: _kind,
    projectPath: _projectPath,
    worktree: _worktree,
    archiveReason: _archiveReason,
    remoteStatus: _remoteStatus,
    parentTask: _parentTask,
    subtasks: _subtasks,
    ...rest
  } = summary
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
    plan: _plan,
    usage: _usage,
    queue: _queue,
    model: _model,
    revert: _revert,
    questions: _questions,
    runningTools: _runningTools,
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
        inputRef: _inputRef,
        outputRef: _outputRef,
        ...rest
      } = event
      return rest
    }
    case 'reasoning_delta': {
      const { blockId: _blockId, ...rest } = event
      return rest
    }
    case 'file_diff': {
      if (event.patchRef === undefined) return event
      const { patchRef: _patchRef, ...rest } = event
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
    case 'turn_state':
    case 'mode_changed':
    case 'gap':
    case 'error':
      return event
    // chat.v3 / chat.lazy.v1 新增事件：v2 端不认识，逐个投影为 gap。
    case 'reasoning_start':
    case 'reasoning_end':
    case 'tool_output':
    case 'question_req':
    case 'question_res':
    case 'queue':
    case 'todo':
    case 'plan_state':
    case 'usage':
    case 'compaction':
    case 'catalog_changed':
    case 'revert_state':
    case 'notice':
    case 'model_changed':
      return unsupportedEventGap(seq)
  }
}

/**
 * 未协商 `chat.lazy.v1`（但已协商 `chat.v3`）的对端投影：
 * 去掉 `reasoning_end.textRef`、`file_diff.patchRef`、`tool_call.inputRef`，
 * `reasoning_start` 转为同 seq 的 `gap{reason:'unsupported_event'}`。
 */
export function projectChatEventWithoutLazy(seq: number, event: ChatStreamEvent): ChatStreamEvent {
  switch (event.type) {
    case 'reasoning_start':
      return unsupportedEventGap(seq)
    case 'reasoning_end': {
      if (event.textRef === undefined) return event
      const { textRef: _textRef, ...rest } = event
      return rest
    }
    case 'file_diff': {
      if (event.patchRef === undefined) return event
      const { patchRef: _patchRef, ...rest } = event
      return rest
    }
    case 'tool_call': {
      if (event.inputRef === undefined) return event
      const { inputRef: _inputRef, ...rest } = event
      return rest
    }
    case 'snapshot': {
      const v3 = event as ChatSnapshotEventV3
      if (v3.runningTools === undefined || !v3.runningTools.some(tool => tool.inputRef !== undefined)) {
        return event
      }
      return {
        ...v3,
        runningTools: v3.runningTools.map(tool => {
          if (tool.inputRef === undefined) return tool
          const { inputRef: _inputRef, ...rest } = tool
          return rest
        }),
      }
    }
    default:
      return event
  }
}

/** 未协商 `chat.lazy.v1` 的帧级投影，保留 `seq` 与可选 `subscriptionId`。 */
export function projectChatFrameWithoutLazy(frame: ChatFramePayload): ChatFramePayload {
  const projected = projectChatEventWithoutLazy(frame.seq, frame.event)
  if (projected === frame.event) return frame
  return {
    seq: frame.seq,
    event: projected,
    ...(frame.subscriptionId === undefined ? {} : { subscriptionId: frame.subscriptionId }),
  }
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
