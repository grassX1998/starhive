import { readFile, truncate } from 'node:fs/promises'

import {
  MAX_CHAT_TEXT_CHARS,
  MAX_PENDING_APPROVALS,
  buildChatSnapshotEvent,
  chatApprovalRequestEventAnySchema,
  chatMessageSchema,
  chatModeSchema,
  chatModelSnapshotSchema,
  chatPlanSnapshotSchema,
  chatQuestionRequestEventSchema,
  chatQueueSnapshotSchema,
  chatRevertSnapshotSchema,
  chatStreamEventSchema,
  chatTodoSnapshotSchema,
  chatToolCallEventSchema,
  chatTurnStateSchema,
  chatUsageSnapshotSchema,
  chatWorkspacePromotionRequestEventSchema,
  defaultChatModeFor,
  deriveTaskDeliveryMode,
  isChatModeFor,
  type ChatMessage,
  type ChatStreamEvent,
  type ChatSummary,
} from '@starhive/protocol'

import { readChatLog, type ChatLogReadResult, type ReadChatLogOptions } from './event-log.js'
import { patchChatMeta, writeChatMeta } from './meta-store.js'
import {
  CHAT_SNAPSHOT_MAX_MESSAGES,
  chatPaths,
  ensureChatDir,
  writeJsonAtomic,
  type ChatApprovalRequestEvent,
  type ChatMeta,
  type ChatQuestionRequestEvent,
  type ChatSnapshotEvent,
  type ChatWorkspacePromotionRequestLogEvent,
} from './paths.js'
import { countRunningTasks, reconstructChat, type ReconstructedChat } from './state-reducer.js'

export interface ChatSnapshotRead {
  snapshot: ChatSnapshotEvent | null
  /** snapshot.json 存在但严格解析失败，已用宽松解析恢复；此时禁止压缩。 */
  unknownFormat: boolean
}

function parseDraftLoose(
  value: unknown,
): { turnId: string; text: string; truncated: boolean } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.turnId !== 'string' || record.turnId.length === 0 || record.turnId.length > 128) {
    return undefined
  }
  if (typeof record.text !== 'string') return undefined
  return {
    turnId: record.turnId,
    text: record.text.slice(0, MAX_CHAT_TEXT_CHARS),
    truncated: record.truncated === true,
  }
}

/**
 * 宽松解析：逐条用 chatMessageSchema / approval_req schema 过滤，turnState/mode 回退到
 * 合理值，保留 baseSeq。读不出的条目宁可丢弃也不让整份快照失效。
 */
function parseSnapshotLoose(value: unknown): ChatSnapshotEvent | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const baseSeq = record.baseSeq
  if (typeof baseSeq !== 'number' || !Number.isSafeInteger(baseSeq) || baseSeq <= 0) return null

  const messages: ChatMessage[] = []
  let filtered = false
  if (Array.isArray(record.messages)) {
    for (const item of record.messages) {
      const parsed = chatMessageSchema.safeParse(item)
      if (parsed.success) {
        if (messages.length < 200) messages.push(parsed.data)
        else filtered = true
      } else {
        filtered = true
      }
    }
  } else {
    filtered = true
  }

  const pending: ChatApprovalRequestEvent[] = []
  if (Array.isArray(record.pending)) {
    for (const item of record.pending) {
      const parsed = chatApprovalRequestEventAnySchema.safeParse(item)
      if (parsed.success) {
        if (pending.length < MAX_PENDING_APPROVALS) pending.push(parsed.data)
        else filtered = true
      } else {
        filtered = true
      }
    }
  } else {
    filtered = true
  }

  const questions: ChatQuestionRequestEvent[] = []
  if (Array.isArray(record.questions)) {
    for (const item of record.questions) {
      const parsed = chatQuestionRequestEventSchema.safeParse(item)
      if (parsed.success) {
        if (questions.length < MAX_PENDING_APPROVALS) questions.push(parsed.data)
        else filtered = true
      } else {
        filtered = true
      }
    }
  }

  const promotions: ChatWorkspacePromotionRequestLogEvent[] = []
  if (Array.isArray(record.promotions)) {
    for (const item of record.promotions) {
      const parsed = chatWorkspacePromotionRequestEventSchema.safeParse(item)
      if (parsed.success) {
        if (promotions.length < MAX_PENDING_APPROVALS) promotions.push(parsed.data)
        else filtered = true
      } else {
        filtered = true
      }
    }
  }

  const turnState = chatTurnStateSchema.safeParse(record.turnState)
  const mode = chatModeSchema.safeParse(record.mode)
  const snapshot: ChatSnapshotEvent = {
    type: 'snapshot',
    baseSeq,
    messages,
    pending,
    turnState: turnState.success ? turnState.data : 'unknown',
    mode: mode.success ? mode.data : 'default',
    truncated: typeof record.truncated === 'boolean' ? record.truncated || filtered : filtered,
  }
  if (questions.length > 0) snapshot.questions = questions
  if (promotions.length > 0) snapshot.promotions = promotions
  const draft = parseDraftLoose(record.draft)
  if (draft !== undefined) snapshot.draft = draft
  const todo = chatTodoSnapshotSchema.safeParse(record.todo)
  if (todo.success) snapshot.todo = todo.data
  const usage = chatUsageSnapshotSchema.safeParse(record.usage)
  if (usage.success) snapshot.usage = usage.data
  const queue = chatQueueSnapshotSchema.safeParse(record.queue)
  if (queue.success) snapshot.queue = queue.data
  const model = chatModelSnapshotSchema.safeParse(record.model)
  if (model.success) snapshot.model = model.data
  const revert = chatRevertSnapshotSchema.safeParse(record.revert)
  if (revert.success) snapshot.revert = revert.data
  const plan = chatPlanSnapshotSchema.safeParse(record.plan)
  if (plan.success) snapshot.plan = plan.data
  if (Array.isArray(record.runningTools)) {
    const runningTools: Extract<ChatStreamEvent, { type: 'tool_call' }>[] = []
    for (const item of record.runningTools) {
      const parsed = chatToolCallEventSchema.safeParse(item)
      if (
        parsed.success &&
        (parsed.data.status === 'started' || parsed.data.status === 'running') &&
        runningTools.length < 64
      ) {
        runningTools.push(parsed.data)
      }
    }
    if (runningTools.length > 0) snapshot.runningTools = runningTools
  }
  return snapshot
}

export async function readChatSnapshot(
  root: string,
  chatId: string,
): Promise<ChatSnapshotRead> {
  let rawText: string
  try {
    rawText = await readFile(chatPaths(root, chatId).snapshotPath, 'utf8')
  } catch {
    return { snapshot: null, unknownFormat: false }
  }
  let raw: unknown
  try {
    raw = JSON.parse(rawText) as unknown
  } catch {
    // 文件在但读不出：保留原文件、不覆盖，只标记格式未知。
    return { snapshot: null, unknownFormat: true }
  }
  const strict = chatStreamEventSchema.safeParse(raw)
  if (strict.success && strict.data.type === 'snapshot') {
    return { snapshot: strict.data as ChatSnapshotEvent, unknownFormat: false }
  }
  return { snapshot: parseSnapshotLoose(raw), unknownFormat: true }
}

export async function writeChatSnapshot(
  root: string,
  chatId: string,
  snapshot: ChatSnapshotEvent,
): Promise<void> {
  const paths = await ensureChatDir(root, chatId)
  await writeJsonAtomic(paths.snapshotPath, snapshot)
}

/**
 * 统一读取入口：快照基底 + 尾日志。所有 reconstruct 调用点都应走这里，
 * 保证 lastSeq 不低于压缩点、且不会把快照已覆盖的事件重复应用。
 */
export async function loadChatState(
  root: string,
  meta: ChatMeta,
  options: ReadChatLogOptions = {},
): Promise<{
  state: ReconstructedChat
  log: ChatLogReadResult
  base: ChatSnapshotRead
  /** 实际生效的压缩点 max(meta.baseSeq, 可用快照的 baseSeq)。 */
  baseSeq: number
}> {
  const log = await readChatLog(root, meta.chatId, options)
  const base = await readChatSnapshot(root, meta.chatId)
  // 快照领先于 meta（压缩中途崩溃）时以快照为准；快照落后于 meta 则说明快照不可用。
  let snapshot =
    base.snapshot !== null && base.snapshot.baseSeq >= meta.baseSeq ? base.snapshot : null
  if (snapshot !== null && !isChatModeFor(meta.engine, snapshot.mode)) {
    // 未来版本可能新增引擎模式；旧版本回落后摘要 schema 只接受本引擎已知模式。
    const mode = isChatModeFor(meta.engine, meta.mode) ? meta.mode : defaultChatModeFor(meta.engine)
    snapshot = { ...snapshot, mode }
  }
  const baseSeq = Math.max(meta.baseSeq, snapshot?.baseSeq ?? 0)
  const state = reconstructChat(meta, log.events, {
    snapshot,
    unknownFormat: log.unknownCount > 0 || base.unknownFormat,
  })
  if (meta.engine === 'dsh' && !isChatModeFor('dsh', state.mode)) {
    state.mode = 'default'
  } else if (!isChatModeFor(meta.engine, state.mode)) {
    state.mode = defaultChatModeFor(meta.engine)
  }
  state.lastSeq = Math.max(state.lastSeq, baseSeq)
  return { state, log, base, baseSeq }
}

/**
 * 构造 v3 快照事件，帧预算交给 protocol 的 `buildChatSnapshotEvent`。
 */
export function buildChatSnapshot(
  meta: ChatMeta,
  state: ReconstructedChat,
  options: {
    budgetBytes?: number
    baseSeq?: number
    omitMessages?: boolean
    excludeToolIds?: ReadonlySet<string>
  } = {},
): ChatSnapshotEvent {
  let messages = options.omitMessages === true ? [] : state.messages.slice(-CHAT_SNAPSHOT_MAX_MESSAGES)
  let preTrimmed = options.omitMessages === true ? false : messages.length < state.messages.length
  if (options.omitMessages !== true && options.budgetBytes !== undefined) {
    const kept: ChatMessage[] = []
    let used = 0
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message === undefined) continue
      const bytes = Buffer.byteLength(JSON.stringify(message), 'utf8')
      if (used + bytes > options.budgetBytes) break
      used += bytes
      kept.unshift(message)
    }
    preTrimmed = preTrimmed || kept.length < messages.length
    messages = kept
  }

  const excludeToolIds = options.excludeToolIds
  const runningTools = [...state.runningTools.values()]
    .filter(tool => excludeToolIds === undefined || !excludeToolIds.has(tool.id))
    .sort((left, right) => {
    const leftTop = left.parentId === undefined ? 0 : 1
    const rightTop = right.parentId === undefined ? 0 : 1
    if (leftTop !== rightTop) return leftTop - rightTop
    const leftSub = left.childRef !== undefined ? 0 : 1
    const rightSub = right.childRef !== undefined ? 0 : 1
    return leftSub - rightSub
  })
  const baseSeq = options.baseSeq ?? meta.baseSeq
  const result = buildChatSnapshotEvent({
    chatId: meta.chatId,
    baseSeq: baseSeq > 0 ? baseSeq : state.lastSeq > 0 ? state.lastSeq : 1,
    messages,
    pending: [...state.pending.values()],
    turnState: state.turnState,
    mode: state.mode,
    ...(state.turnState === 'running' && state.turnId !== undefined
      ? {
          draft: {
            turnId: state.turnId,
            text: state.draftText.slice(0, MAX_CHAT_TEXT_CHARS),
            truncated: state.draftTruncated || state.draftText.length > MAX_CHAT_TEXT_CHARS,
          },
        }
      : {}),
    ...(state.todo !== undefined ? { todo: state.todo } : {}),
    ...(state.usage !== undefined ? { usage: state.usage } : {}),
    ...(state.queue !== undefined ? { queue: state.queue } : {}),
    ...(state.model !== undefined ? { model: state.model } : {}),
    ...(state.revert !== undefined ? { revert: state.revert } : {}),
    ...(state.plan !== undefined ? { plan: state.plan } : {}),
    ...(state.questions.size > 0 ? { questions: [...state.questions.values()] } : {}),
    ...(state.promotions.size > 0 ? { promotions: [...state.promotions.values()] } : {}),
    ...(runningTools.length > 0 ? { runningTools } : {}),
  })
  if (!result.ok) throw new Error(`build chat snapshot failed: ${result.error.message}`)
  const event = result.frame.event as ChatSnapshotEvent
  return preTrimmed && !event.truncated ? { ...event, truncated: true } : event
}

/** 当尚未由用户或引擎命名时，从首条非空用户消息提取展示标题（不写死 meta.title，保留引擎自动命名能力）。 */
export function deriveFallbackTitle(messages: readonly ChatMessage[]): string | undefined {
  for (const message of messages) {
    if (message.role !== 'user') continue
    const line = (message.text.split('\n')[0]?.trim() ?? '').replace(/^#+\s*/, '').trim()
    if (line.length === 0) continue
    return line.length > 32 ? `${line.slice(0, 32)}…` : line
  }
  return undefined
}

export function resolveSummaryTitle(
  meta: Pick<ChatMeta, 'title'>,
  fallbackTitle: string | undefined,
): string | undefined {
  return meta.title ?? fallbackTitle
}

export function buildChatSummary(
  meta: ChatMeta,
  state: ReconstructedChat,
  options: { hostAlive: boolean; ownerPlanChatId?: string } = { hostAlive: true },
): ChatSummary {
  const turnState =
    !options.hostAlive && meta.closedAt === undefined ? 'unknown' : state.turnState
  // 未来版本可能写入本版本不认识的模式；摘要 schema 要求 mode 与 engine 匹配。
  const mode = isChatModeFor(meta.engine, state.mode)
    ? state.mode
    : isChatModeFor(meta.engine, meta.mode)
      ? meta.mode
      : defaultChatModeFor(meta.engine)
  const summary: ChatSummary = {
    chatId: meta.chatId,
    engine: meta.engine,
    ...(meta.retiredEngine !== undefined ? { retiredEngine: meta.retiredEngine } : {}),
    cwd: meta.cwd,
    mode,
    turnState: meta.retiredEngine !== undefined ? 'idle' : turnState,
    pendingApprovals: Math.min(MAX_PENDING_APPROVALS, state.pending.size + state.questions.size),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    lastSeq: state.lastSeq,
  }
  const resolvedTitle = resolveSummaryTitle(meta, deriveFallbackTitle(state.messages))
  if (resolvedTitle !== undefined) summary.title = resolvedTitle
  if (meta.engineVersion !== undefined) summary.engineVersion = meta.engineVersion
  if (meta.closedAt !== undefined) summary.closedAt = meta.closedAt
  if (meta.archived !== undefined) summary.archived = meta.archived
  if (meta.kind !== undefined) summary.kind = meta.kind
  if (meta.taskKind !== undefined) summary.taskKind = meta.taskKind
  if (meta.taskIntent !== undefined) summary.taskIntent = meta.taskIntent
  if (meta.recyclePolicy !== undefined) summary.recyclePolicy = meta.recyclePolicy
  if (meta.kind === 'task') {
    summary.deliveryMode = deriveTaskDeliveryMode({
      ...(meta.taskIntent !== undefined ? { taskIntent: meta.taskIntent } : {}),
      workspaceMode: meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace'),
      vcsKind: meta.workspace?.vcsKind ?? (meta.worktree !== undefined ? 'git-remote' : 'non-git'),
    })
  }
  if (meta.projectPath !== undefined) summary.projectPath = meta.projectPath
  if (meta.worktree !== undefined) summary.worktree = meta.worktree
  if (meta.workspace !== undefined) summary.workspace = meta.workspace
  if (meta.archiveReason !== undefined) summary.archiveReason = meta.archiveReason
  if (meta.parentTask !== undefined) summary.parentTask = meta.parentTask
  if (meta.subtasks !== undefined && meta.subtasks.length > 0) summary.subtasks = meta.subtasks
  if (meta.orchestrator !== undefined) summary.orchestrator = meta.orchestrator
  if (meta.managedMissionId !== undefined) summary.managedMissionId = meta.managedMissionId
  if (options.ownerPlanChatId !== undefined) summary.ownerPlanChatId = options.ownerPlanChatId
  if (meta.missionId !== undefined) summary.missionId = meta.missionId
  if (meta.findingMeta !== undefined) summary.findingMeta = meta.findingMeta
  if (meta.sourceTrust !== undefined) summary.sourceTrust = meta.sourceTrust
  if (meta.taintSources !== undefined && meta.taintSources.length > 0) summary.taintSources = meta.taintSources
  if (meta.stagingDrafts !== undefined && meta.stagingDrafts.length > 0) summary.stagingDrafts = meta.stagingDrafts
  if (options.hostAlive && meta.closedAt === undefined) {
    const { runningSubagents, runningBgTasks } = countRunningTasks(state.runningTools, turnState)
    if (runningSubagents > 0) summary.runningSubagents = runningSubagents
    if (runningBgTasks > 0) summary.runningBgTasks = runningBgTasks
  }
  return summary
}

/**
 * 已完成轮次边界压缩日志：把当前状态写成 snapshot.json，推进 meta.baseSeq，再清空 jsonl。
 * 顺序刻意是「快照 → meta → 截断」，每个崩溃窗口都可被 `loadChatState` 覆盖。
 */
export async function compactChatLog(
  root: string,
  meta: ChatMeta,
  state: ReconstructedChat,
): Promise<ChatMeta> {
  if (state.unknownFormat) return meta
  const baseSeq = Math.max(meta.baseSeq, state.lastSeq)
  if (baseSeq <= 0) return meta
  const snapshot = buildChatSnapshot(meta, state, { baseSeq })
  await writeChatSnapshot(root, meta.chatId, snapshot)
  const updatedAt = new Date().toISOString()
  const patched = await patchChatMeta(root, meta.chatId, { baseSeq, updatedAt })
  const nextMeta: ChatMeta = patched ?? { ...meta, baseSeq, updatedAt }
  if (patched === null) {
    await writeChatMeta(root, nextMeta)
  }
  const paths = await ensureChatDir(root, meta.chatId)
  await truncate(paths.eventsPath, 0)
  return nextMeta
}
