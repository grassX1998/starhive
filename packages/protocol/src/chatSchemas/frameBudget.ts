import { z } from 'zod'
import { CHAT_ENVELOPE_RESERVE, MAX_CHAT_INTERACTION_EVENT_BYTES, MAX_CHAT_SNAPSHOT_DRAFT_BYTES, MAX_CHAT_SNAPSHOT_PART_BYTES, MAX_PENDING_APPROVALS, MAX_TEXT_FRAME_BYTES } from '../constants.js'
import { protocolError, type ProtocolError } from '../errors.js'
import { encodedFrameBytes, encodedJsonBytes } from '../frames.js'
import {
  chatEngineSchema,
  chatIdSchema,
  chatSeqSchema,
  type ChatMessage,
  type ChatMode,
  type ChatModelSnapshot,
  type ChatPlanSnapshot,
  type ChatQueueSnapshot,
  type ChatRevertSnapshot,
  type ChatTodoSnapshot,
  type ChatTurnState,
  type ChatUsageSnapshot,
} from './primitives.js'
import {
  chatApprovalRequestEventAnySchema,
  chatQuestionRequestEventSchema,
  chatStreamEventSchema,
  chatWorkspacePromotionRequestEventSchema,
  type ChatQuestionRequestEvent,
  type ChatSnapshotEventV3,
  type ChatStreamEvent,
  type ChatWorkspacePromotionRequestEvent,
} from './events.js'
import {
  chatEventBodySchema,
  type ChatApprovalRequestEvent,
  type ChatEventBody,
} from './rpcV3.js'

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
  'chat.stopTask',
  'chat.muteStall',
  'chat.restartEngine',
  'chat.approvalBatchGet',
  'chat.approveBatch',
  'chat.approvalPolicyGet',
  'chat.approvalPolicySet',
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
  plan?: ChatPlanSnapshot
  usage?: ChatUsageSnapshot
  queue?: ChatQueueSnapshot
  model?: ChatModelSnapshot
  revert?: ChatRevertSnapshot
  questions?: readonly ChatQuestionRequestEvent[]
  promotions?: readonly ChatWorkspacePromotionRequestEvent[]
  runningTools?: readonly Extract<ChatStreamEvent, { type: 'tool_call' }>[]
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
    (input.questions?.length ?? 0) > MAX_PENDING_APPROVALS ||
    (input.promotions?.length ?? 0) > MAX_PENDING_APPROVALS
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
  for (const promotion of input.promotions ?? []) {
    const parsed = chatWorkspacePromotionRequestEventSchema.safeParse(promotion)
    if (!parsed.success) {
      return {
        ok: false,
        error: protocolError('BAD_REQUEST', `promotion request is invalid: ${formatChatIssues(parsed.error)}`),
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
    ...(input.promotions === undefined ? {} : { promotions: [...input.promotions] }),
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
  if (input.plan !== undefined) {
    if (partFits(input.plan)) {
      snapshot.plan = input.plan
      if (input.plan.truncated === true) frameTruncated = true
    } else {
      let tasks = input.plan.tasks ? [...input.plan.tasks] : undefined
      let docs = [...input.plan.docs]
      let truncated = true
      const buildCandidate = (): ChatPlanSnapshot => ({
        ...input.plan!,
        docs,
        ...(tasks === undefined ? {} : { tasks }),
        truncated,
      })
      while (tasks !== undefined && tasks.length > 0 && !partFits(buildCandidate())) {
        tasks = tasks.slice(0, -1)
      }
      while (docs.length > 0 && !partFits(buildCandidate())) {
        docs = docs.slice(0, -1)
      }
      const candidate = buildCandidate()
      if (partFits(candidate)) {
        snapshot.plan = candidate
        frameTruncated = true
      } else {
        frameTruncated = true
      }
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
  if (input.runningTools !== undefined && input.runningTools.length > 0) {
    const compactTool = (
      tool: Extract<ChatStreamEvent, { type: 'tool_call' }>,
      stripPayloads: boolean,
    ): Extract<ChatStreamEvent, { type: 'tool_call' }> => {
      if (!stripPayloads) return tool
      const { input: _in, output: _out, ...rest } = tool
      return rest
    }
    const baseList = input.runningTools.slice(0, 64)
    let kept = baseList
    if (!partFits(kept)) {
      kept = baseList.map(tool => compactTool(tool, true))
    }
    while (kept.length > 0 && !partFits(kept)) {
      kept = kept.slice(0, -1)
    }
    if (kept.length > 0) {
      snapshot.runningTools = kept
    }
    if (kept.length < input.runningTools.length) frameTruncated = true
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
