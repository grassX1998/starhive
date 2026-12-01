import { randomUUID } from 'node:crypto'

import {
  CHAT_ENGINES,
  MAX_CHAT_LIST_ITEMS,
  MAX_PENDING_APPROVALS,
  chatArchiveBodySchema,
  chatBlobGetBodySchema,
  chatChildHistoryBodySchema,
  chatCompactBodySchema,
  chatDiffBodySchema,
  chatExportBodySchema,
  chatForkBodySchema,
  chatHistoryBodySchema,
  chatMcpBodySchema,
  chatRenameBodySchema,
  chatRevertBodySchema,
  chatRewindFilesBodySchema,
  chatStopTaskBodySchema,
  defaultChatModeFor,
  isChatModeFor,
  isSubagentToolCall,
  isSystemEngine,
  type ChatBlobGetResponse,
  type ChatBlobRef,
  type ChatCatalogMcp,
  type ChatCatalogResponse,
  type ChatChildHistoryResponse,
  type ChatEngine,
  type ChatForkResponse,
  type ChatHistoryResponse,
  type ChatMessage,
  type ChatMode,
  type ChatRevertState,
  type ChatRewindFilesResponse,
  type ChatStopTaskResponse,
  type ChatSummary,
} from '@starhive/protocol'

import { planRecoveryExpirations } from '../approvals.js'
import { readTaskRemoteStatus } from '../../scm/remoteStatusStore.js'
import { ChatOpError } from '../errors.js'
import {
  HISTORY_PAGE_DEFAULT_BYTES,
  HISTORY_PAGE_DEFAULT_TURNS,
  appendChatEvents,
  compactLoggedEventsForLazy,
  ensureChatDir,
  ensureOpencodeFamilyDir,
  listChatMetas,
  loadChatState,
  readChatBlobChunk,
  readChatLogPage,
  readChatMeta,
  unsupportedEventGap,
  withFamilyLock,
  writeChatMeta,
  type ChatMeta,
} from '../log.js'
import {
  HOST_CAP_INTERACTIONS2,
  HOST_CAP_SESSION_OPS3,
  HOST_CAP_STOP_TASK,
  isRecord,
  type ChatSetModeInput,
} from '../wire.js'
import { countRunningTasks } from '../storage/state-reducer.js'
import { deriveFallbackTitle } from '../storage/snapshot-store.js'
import {
  buildSummaryFromCached,
  collectSnapshot,
  listSummarySignature,
  replayFrames,
  scheduleReplay,
} from './replay.js'
import { createSubtaskOpHandlers, type SubtaskOpHandlers } from './subtasks.js'
import { createTaskOpHandlers } from './tasks.js'
import type { ChatManagerOpsContext, ChatRuntime } from './types.js'

const SUBTASK_READ_ONLY_MESSAGE =
  '该跨项目 Subtask 为严格只读托管任务，请回到父 Task 对话中下发调整指令'

function assertNotReadOnlySubtask(meta: ChatMeta): void {
  if (meta.parentTask !== undefined) {
    throw new ChatOpError('SUBTASK_READ_ONLY', SUBTASK_READ_ONLY_MESSAGE)
  }
}

export interface ChatOpDispatcherResult {
  dispatch: (op: string, body: unknown) => Promise<unknown>
  subtaskHandlers: SubtaskOpHandlers
}

export function createChatOpDispatcher(
  ctx: ChatManagerOpsContext,
  subtaskHandlersInput?: SubtaskOpHandlers,
): ChatOpDispatcherResult {
  const {
    root,
    logger,
    now,
    launcher,
    systemEnginesAllowed,
    lazyEventsAllowed,
    notifyChatsChanged,
    runtimes,
    listSummaryCache,
  } = ctx

  function requireV3Client(body: Record<string, unknown>): void {
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '该操作需要协商 chat.v3')
    }
  }

  async function ensureInteractionsHost(chatId: string): Promise<ChatRuntime> {
    await ctx.ensureHost(chatId)
    const runtime = ctx.runtimeFor(chatId)
    if (!runtime.hostCaps.includes(HOST_CAP_INTERACTIONS2)) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '对话服务版本过旧，不支持该操作')
    }
    return runtime
  }

  async function ensureSessionOps3Host(
    chatId: string,
  ): Promise<{ meta: ChatMeta; runtime: ChatRuntime }> {
    const meta = await ctx.ensureHost(chatId)
    const runtime = ctx.runtimeFor(chatId)
    if (!runtime.hostCaps.includes(HOST_CAP_SESSION_OPS3)) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '对话服务版本过旧，不支持该操作')
    }
    return { meta, runtime }
  }

  async function handleCreate(body: unknown): Promise<{ chatId: string }> {
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.create body')
    const engine = body.engine as ChatEngine
    if (!(CHAT_ENGINES as readonly string[]).includes(engine)) {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.create engine')
    }
    if (isSystemEngine(engine) && !systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${engine} 需要协商 engines.v2`)
    }
    const cwdRaw = typeof body.cwd === 'string' ? body.cwd : ''
    if (cwdRaw.length === 0) throw new ChatOpError('BAD_REQUEST', 'invalid chat.create cwd')
    const mode: ChatMode =
      typeof body.mode === 'string' ? body.mode : defaultChatModeFor(engine)
    if (!isChatModeFor(engine, mode)) {
      throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${engine}`)
    }
    const cwd = await ctx.resolveChatCwd(cwdRaw)
    const chatId = await ctx.allocateChatId()
    const stamp = now().toISOString()
    const meta: ChatMeta = {
      chatId,
      engine,
      cwd,
      mode,
      createdAt: stamp,
      updatedAt: stamp,
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      ...(engine === 'opencode' ? { familyRoot: chatId } : {}),
    }
    await ensureChatDir(root, chatId)
    if (engine === 'opencode') {
      await ensureOpencodeFamilyDir(root, chatId)
    }
    await writeChatMeta(root, meta)
    await ctx.ensureHost(chatId)
    notifyChatsChanged()
    return { chatId }
  }

  async function handleList(body: unknown): Promise<{ chats: ChatSummary[]; nextCursor?: string }> {
    const includeClosed = isRecord(body) && body.includeClosed === true
    const includeArchived = isRecord(body) && body.includeArchived === true
    if (includeArchived && (!isRecord(body) || body.clientProto !== 3)) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'includeArchived 需要协商 chat.v3')
    }
    const cursor = isRecord(body) && typeof body.cursor === 'string' ? body.cursor : undefined
    const metas = await listChatMetas(root)
    const entries: ChatSummary[] = []
    const hideSystemEngines = !systemEnginesAllowed()
    for (const meta of metas) {
      if (hideSystemEngines && isSystemEngine(meta.engine)) continue
      if (meta.archived === true) {
        if (!includeArchived) continue
      } else if (!includeClosed && meta.closedAt !== undefined) {
        continue
      }
      const sig = await listSummarySignature(root, meta)
      let cached = listSummaryCache.get(meta.chatId)
      if (cached === undefined || cached.sig !== sig) {
        const [{ state }, remoteStatus] = await Promise.all([
          loadChatState(root, meta),
          meta.kind === 'task' ? readTaskRemoteStatus(root, meta.chatId) : Promise.resolve(null),
        ])
        const { runningSubagents, runningBgTasks } = countRunningTasks(
          state.runningTools,
          state.turnState,
        )
        const fallbackTitle = deriveFallbackTitle(state.messages)
        cached = {
          sig,
          turnState: state.turnState,
          mode: state.mode,
          pendingApprovals: Math.min(
            MAX_PENDING_APPROVALS,
            state.pending.size + state.questions.size,
          ),
          runningSubagents,
          runningBgTasks,
          lastSeq: state.lastSeq,
          ...(fallbackTitle !== undefined ? { fallbackTitle } : {}),
          ...(remoteStatus !== null ? { remoteStatus } : {}),
        }
        listSummaryCache.set(meta.chatId, cached)
      }
      const hostAlive = runtimes.get(meta.chatId)?.connected ?? false
      entries.push(buildSummaryFromCached(meta, cached, hostAlive))
    }
    entries.sort((left, right) => {
      if (left.updatedAt === right.updatedAt) return left.chatId.localeCompare(right.chatId)
      return right.updatedAt.localeCompare(left.updatedAt)
    })
    let start = 0
    if (cursor !== undefined) {
      const index = entries.findIndex(entry => entry.chatId === cursor)
      if (index >= 0) start = index + 1
    }
    const page = entries.slice(start, start + MAX_CHAT_LIST_ITEMS)
    const hasMore = start + page.length < entries.length
    const last = page[page.length - 1]
    return hasMore && last !== undefined ? { chats: page, nextCursor: last.chatId } : { chats: page }
  }

  async function handleSend(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.send body')
    }
    const chatId = body.chatId
    const existingMeta = await ctx.requireMeta(chatId)
    assertNotReadOnlySubtask(existingMeta)
    const meta = await ctx.ensureHost(chatId)
    const runtime = ctx.runtimeFor(chatId)
    const forward: Record<string, unknown> = { chatId: meta.chatId }
    for (const key of [
      'text',
      'attachments',
      'clientMessageId',
      'input',
      'delivery',
      'revertVersion',
      'clientProto',
    ]) {
      if (key in body) forward[key] = body[key]
    }
    await ctx.requestHost(runtime, 'send', forward)
    notifyChatsChanged()
    return {}
  }

  async function handleInterrupt(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.interrupt body')
    }
    await ctx.requireMeta(body.chatId)
    const runtime = runtimes.get(body.chatId)
    if (runtime?.connected === true) {
      await ctx.requestHost(runtime, 'interrupt', { chatId: body.chatId })
    }
    await ctx.onChatInterrupt?.(body.chatId)
    return {}
  }

  async function handleStopTask(body: unknown): Promise<ChatStopTaskResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.stopTask body')
    }
    requireV3Client(body)
    const parsed = chatStopTaskBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.stopTask body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    assertNotReadOnlySubtask(meta)
    if (meta.closedAt !== undefined) return { stopped: false }
    const runtime = ctx.runtimeFor(meta.chatId)
    if (!runtime.connected) {
      const alive = await launcher.isAlive(meta.chatId).catch(() => false)
      if (!alive) return { stopped: false }
      await ctx.ensureHost(meta.chatId)
    }
    if (!runtime.hostCaps.includes(HOST_CAP_STOP_TASK)) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '对话服务版本过旧，不支持手动停止后台任务')
    }
    const result = (await ctx.requestHost(runtime, 'stopTask', {
      ...parsed.data,
      clientProto: 3,
    })) as ChatStopTaskResponse
    if (result.stopped) {
      listSummaryCache.delete(meta.chatId)
      notifyChatsChanged()
    }
    return result
  }

  async function handleApprove(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
    }
    await ctx.requireMeta(body.chatId)
    const runtime = ctx.runtimeFor(body.chatId)
    if (!runtime.connected) {
      const alive = await launcher.isAlive(body.chatId).catch(() => false)
      if (!alive) {
        await ctx.recoverAfterHostDeath(runtime).catch(() => undefined)
        throw new ChatOpError('APPROVAL_STALE', '审批已失效或已被处理')
      }
      await ctx.ensureServer(runtime)
      await ctx.waitForConnection(runtime)
    }
    const forward: Record<string, unknown> = { chatId: body.chatId }
    for (const key of [
      'requestId',
      'decision',
      'proposalId',
      'message',
      'edited',
      'nextMode',
      'clientProto',
    ]) {
      if (key in body) forward[key] = body[key]
    }
    await ctx.requestHost(runtime, 'approve', forward)
    return {}
  }

  async function handleAnswer(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.answer body')
    }
    requireV3Client(body)
    const runtime = await ensureInteractionsHost(body.chatId)
    const forward: Record<string, unknown> = { chatId: body.chatId }
    for (const key of ['requestId', 'answers', 'cancel', 'clientProto']) {
      if (key in body) forward[key] = body[key]
    }
    await ctx.requestHost(runtime, 'answer', forward)
    return {}
  }

  async function handleSetModel(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.setModel body')
    }
    requireV3Client(body)
    const runtime = await ensureInteractionsHost(body.chatId)
    const forward: Record<string, unknown> = { chatId: body.chatId }
    for (const key of ['model', 'variant', 'effort', 'thinking', 'clientProto']) {
      if (key in body) forward[key] = body[key]
    }
    await ctx.requestHost(runtime, 'setModel', forward)
    notifyChatsChanged()
    return {}
  }

  async function handleQueueEdit(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.queueEdit body')
    }
    requireV3Client(body)
    const runtime = await ensureInteractionsHost(body.chatId)
    const forward: Record<string, unknown> = { chatId: body.chatId }
    for (const key of ['clientMessageId', 'version', 'op', 'text', 'clientProto']) {
      if (key in body) forward[key] = body[key]
    }
    await ctx.requestHost(runtime, 'queueEdit', forward)
    return {}
  }

  async function handleSetMode(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.setMode body')
    }
    const meta = await ctx.requireMeta(body.chatId)
    const mode = typeof body.mode === 'string' ? body.mode : ''
    if (!isChatModeFor(meta.engine, mode)) {
      throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${meta.engine}`)
    }
    const ensured = await ctx.ensureHost(body.chatId)
    const runtime = ctx.runtimeFor(body.chatId)
    const input: ChatSetModeInput = { mode }
    await ctx.requestHost(runtime, 'setMode', {
      chatId: ensured.chatId,
      ...input,
      ...(body.clientProto === 3 ? { clientProto: 3 } : {}),
    })
    notifyChatsChanged()
    return {}
  }

  async function handleFork(body: unknown): Promise<ChatForkResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.fork body')
    }
    requireV3Client(body)
    const parsed = chatForkBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.fork body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    assertNotReadOnlySubtask(meta)
    const cached = meta.opRecords?.[parsed.data.opId]
    if (cached !== undefined) return cached as ChatForkResponse

    const familyRoot = meta.familyRoot ?? meta.chatId
    const execute = async (): Promise<ChatForkResponse> =>
      withFamilyLock(root, familyRoot, async () => {
        const latest = await ctx.requireMeta(parsed.data.chatId)
        const latestCached = latest.opRecords?.[parsed.data.opId]
        if (latestCached !== undefined) return latestCached as ChatForkResponse
        const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
        const childChatId = await ctx.allocateChatId()
        const response = (await ctx.requestHost(runtime, 'fork', {
          ...parsed.data,
          childChatId,
          clientProto: 3,
        })) as ChatForkResponse
        notifyChatsChanged()
        return response
      })

    return parsed.data.files === true ? ctx.withCwdLock(meta.cwd, execute) : execute()
  }

  async function handleRewindFiles(body: unknown): Promise<ChatRewindFilesResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.rewindFiles body')
    }
    requireV3Client(body)
    const parsed = chatRewindFilesBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rewindFiles body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    assertNotReadOnlySubtask(meta)
    const cached = meta.opRecords?.[parsed.data.opId]
    if (cached !== undefined) return cached as ChatRewindFilesResponse

    return ctx.withCwdLock(meta.cwd, async () => {
      const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
      return (await ctx.requestHost(runtime, 'rewindFiles', {
        ...parsed.data,
        clientProto: 3,
      })) as ChatRewindFilesResponse
    })
  }

  async function handleRevert(body: unknown): Promise<ChatRevertState> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.revert body')
    }
    requireV3Client(body)
    const parsed = chatRevertBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.revert body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    assertNotReadOnlySubtask(meta)
    const cached = meta.opRecords?.[parsed.data.opId]
    if (cached !== undefined) return cached as ChatRevertState

    return ctx.withCwdLock(meta.cwd, async () => {
      const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
      return (await ctx.requestHost(runtime, 'revert', {
        ...parsed.data,
        clientProto: 3,
      })) as ChatRevertState
    })
  }

  async function handleCompact(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.compact body')
    }
    requireV3Client(body)
    const parsed = chatCompactBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.compact body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    await ctx.requestHost(runtime, 'compact', { ...parsed.data, clientProto: 3 })
    return {}
  }

  async function handleRename(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    }
    requireV3Client(body)
    const parsed = chatRenameBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    meta.title = parsed.data.title
    meta.updatedAt = now().toISOString()
    await writeChatMeta(root, meta)
    const runtime = runtimes.get(parsed.data.chatId)
    if (runtime?.connected === true && runtime.hostCaps.includes(HOST_CAP_SESSION_OPS3)) {
      await ctx.requestHost(runtime, 'rename', { ...parsed.data, clientProto: 3 }).catch(() => undefined)
    }
    notifyChatsChanged()
    return {}
  }

  async function handleArchive(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.archive body')
    }
    requireV3Client(body)
    const parsed = chatArchiveBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.archive body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    if (meta.kind === 'task') {
      throw new ChatOpError('BAD_REQUEST', 'Task 对话请使用 task.archive 归档并回收工作区')
    }
    if (meta.closedAt === undefined) {
      throw new ChatOpError('BAD_REQUEST', '须先结束对话才能归档')
    }
    meta.archived = parsed.data.archived
    meta.updatedAt = now().toISOString()
    await writeChatMeta(root, meta)
    listSummaryCache.delete(meta.chatId)
    notifyChatsChanged()
    return {}
  }

  async function handleMcp(body: unknown): Promise<{ servers: ChatCatalogMcp[] }> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.mcp body')
    }
    requireV3Client(body)
    const parsed = chatMcpBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.mcp body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    return (await ctx.requestHost(runtime, 'mcp', {
      ...parsed.data,
      clientProto: 3,
    })) as { servers: ChatCatalogMcp[] }
  }

  async function handleExport(body: unknown): Promise<{ blob: ChatBlobRef }> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.export body')
    }
    requireV3Client(body)
    const parsed = chatExportBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.export body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    return (await ctx.requestHost(runtime, 'export', {
      ...parsed.data,
      clientProto: 3,
    })) as { blob: ChatBlobRef }
  }

  async function handleDiff(body: unknown): Promise<{
    patch: string
    added: number
    removed: number
    truncated?: boolean
  }> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.diff body')
    }
    requireV3Client(body)
    const parsed = chatDiffBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.diff body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    return (await ctx.requestHost(runtime, 'diff', {
      ...parsed.data,
      clientProto: 3,
    })) as { patch: string; added: number; removed: number; truncated?: boolean }
  }

  async function handleChildHistory(body: unknown): Promise<ChatChildHistoryResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')
    }
    requireV3Client(body)
    const parsed = chatChildHistoryBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    return (await ctx.requestHost(runtime, 'childHistory', {
      ...parsed.data,
      clientProto: 3,
    })) as ChatChildHistoryResponse
  }

  async function handleHistory(body: unknown): Promise<ChatHistoryResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.history body')
    }
    requireV3Client(body)
    const parsed = chatHistoryBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.history body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    if (isSystemEngine(meta.engine) && !systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${meta.engine} 对话需要协商 engines.v2`)
    }
    const page = await readChatLogPage(root, meta.chatId, {
      beforeSeq: parsed.data.beforeSeq,
      minSeq: meta.baseSeq + 1,
      maxTurns: parsed.data.limitTurns ?? HISTORY_PAGE_DEFAULT_TURNS,
      maxBytes: HISTORY_PAGE_DEFAULT_BYTES,
      lazyMode: lazyEventsAllowed(),
    })
    const events: ChatHistoryResponse['events'] = [
      ...page.events,
      ...page.unknownSeqs.map(seq => ({ seq, event: unsupportedEventGap(seq) })),
    ]
    events.sort((left, right) => left.seq - right.seq)
    return {
      events,
      hasMore: page.hasMore,
      ...(page.hasMore && page.oldestSeq !== undefined ? { nextBeforeSeq: page.oldestSeq } : {}),
    }
  }

  async function handleSubscribe(body: unknown): Promise<{
    subscriptionId: string
    summary: ChatSummary
    replayTo: number
  }> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.subscribe body')
    }
    const meta = await ctx.requireMeta(body.chatId)
    if (isSystemEngine(meta.engine) && !systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${meta.engine} 对话需要协商 engines.v2`)
    }
    const fromSeq = typeof body.fromSeq === 'number' && body.fromSeq >= 0 ? body.fromSeq : 0
    const subscriptionId =
      typeof body.subscriptionId === 'string' && body.subscriptionId.length > 0
        ? body.subscriptionId
        : randomUUID()
    const runtime = ctx.runtimeFor(body.chatId)
    const result = await collectSnapshot(
      { root, logger, requestHost: ctx.requestHost, waitForAttach: ctx.waitForAttach },
      runtime,
      meta,
      fromSeq,
    )
    const rawFrames = replayFrames(fromSeq, result)
    const frames =
      lazyEventsAllowed() && rawFrames.length > 0
        ? await compactLoggedEventsForLazy(root, meta.chatId, rawFrames)
        : rawFrames
    scheduleReplay(
      runtime,
      subscriptionId,
      frames,
      result.replayTo,
      ctx.emit,
      (seq, event) => ctx.handleLiveEvent(runtime, seq, event),
      ctx.isStopping,
    )
    return {
      subscriptionId,
      summary: result.summary,
      replayTo: result.replayTo,
    }
  }

  async function handleCatalog(body: unknown): Promise<ChatCatalogResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.catalog body')
    }
    requireV3Client(body)
    const meta = await ctx.ensureHost(body.chatId)
    const runtime = ctx.runtimeFor(meta.chatId)
    await ctx.recycleIfStale(runtime)
    if (!runtime.hostCaps.includes('catalog')) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '对话服务版本过旧，不支持目录')
    }
    return (await ctx.requestHost(runtime, 'catalog', {})) as ChatCatalogResponse
  }

  async function handleBlobGet(body: unknown): Promise<ChatBlobGetResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.blobGet body')
    }
    requireV3Client(body)
    await ctx.requireMeta(body.chatId)
    const parsed = chatBlobGetBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.blobGet body')
    const chunk = await readChatBlobChunk(
      root,
      body.chatId,
      parsed.data.blobId,
      parsed.data.offset,
      parsed.data.length,
    )
    return { data: chunk.data.toString('base64'), eof: chunk.eof }
  }

  const CLOSE_HOST_TIMEOUT_MS = 4_000

  async function closeChatInternal(chatId: string): Promise<void> {
    const meta = await ctx.requireMeta(chatId)
    if (meta.closedAt !== undefined) {
      await ctx.closeServer(ctx.runtimeFor(chatId), true)
      return
    }
    const runtime = ctx.runtimeFor(chatId)
    runtime.stopping = true
    try {
      if (runtime.connected) {
        try {
          await ctx.requestHost(runtime, 'close', { chatId }, CLOSE_HOST_TIMEOUT_MS)
        } catch (error) {
          logger.warn(`chat.close host call failed: ${(error as Error).message}`)
        }
      } else {
        const { state } = await loadChatState(root, meta)
        const plan = planRecoveryExpirations({
          startSeq: state.lastSeq,
          pending: state.pending,
          pendingNativeConfirms: meta.pendingNativeConfirms,
          note: '对话已关闭',
        })
        const closingEntries = [...plan.entries]
        let nextSeq =
          closingEntries.length > 0
            ? closingEntries[closingEntries.length - 1]!.seq
            : state.lastSeq
        for (const tool of state.runningTools.values()) {
          nextSeq += 1
          closingEntries.push({
            seq: nextSeq,
            event: {
              type: 'tool_call',
              id: tool.id,
              name: tool.name,
              status: 'failed',
              summary: tool.summary,
              output: isSubagentToolCall(tool)
                ? '对话已关闭，子代理已停止'
                : '对话已关闭，后台任务已停止',
              ...(tool.kind !== undefined ? { kind: tool.kind } : {}),
              ...(tool.detail !== undefined ? { detail: tool.detail } : {}),
              ...(tool.parentId !== undefined ? { parentId: tool.parentId } : {}),
              ...(tool.childRef !== undefined ? { childRef: tool.childRef } : {}),
            },
          })
        }
        if (closingEntries.length > 0) {
          await appendChatEvents(root, chatId, closingEntries)
          for (const entry of closingEntries) ctx.emit(chatId, entry.seq, entry.event)
        }
        meta.pendingNativeConfirms = plan.pendingNativeConfirms
      }
      await launcher.stop(chatId).catch(error => {
        logger.warn(`failed to stop agent-host: ${(error as Error).message}`)
      })
      await ctx.closeServer(runtime, true)
    } finally {
      runtime.stopping = false
    }
    const latest = await readChatMeta(root, chatId)
    if (latest !== null && latest.closedAt === undefined) {
      latest.closedAt = now().toISOString()
      latest.updatedAt = latest.closedAt
      latest.pendingNativeConfirms = []
      await writeChatMeta(root, latest)
    }
    listSummaryCache.delete(chatId)
    ctx.onChatClosed?.(chatId)
    notifyChatsChanged()
  }

  async function handleClose(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.close body')
    }
    await closeChatInternal(body.chatId)
    return {}
  }

  const taskHandlers = createTaskOpHandlers(ctx, closeChatInternal, subBody =>
    subtaskHandlers.handleSubtaskArchive(subBody),
  )
  const subtaskHandlers =
    subtaskHandlersInput ??
    createSubtaskOpHandlers(ctx, {
      archiveTask: input => taskHandlers.archiveTaskInternal(input),
    })

  async function dispatch(op: string, body: unknown): Promise<unknown> {
    switch (op) {
      case 'chat.create':
        return handleCreate(body)
      case 'chat.list':
        return handleList(body)
      case 'chat.send':
        return handleSend(body)
      case 'chat.interrupt':
        return handleInterrupt(body)
      case 'chat.stopTask':
        return handleStopTask(body)
      case 'chat.approve':
        return handleApprove(body)
      case 'chat.answer':
        return handleAnswer(body)
      case 'chat.setModel':
        return handleSetModel(body)
      case 'chat.queueEdit':
        return handleQueueEdit(body)
      case 'chat.setMode':
        return handleSetMode(body)
      case 'chat.subscribe':
        return handleSubscribe(body)
      case 'chat.unsubscribe':
        return {}
      case 'chat.catalog':
        return handleCatalog(body)
      case 'chat.blobGet':
        return handleBlobGet(body)
      case 'chat.fork':
        return handleFork(body)
      case 'chat.rewindFiles':
        return handleRewindFiles(body)
      case 'chat.revert':
        return handleRevert(body)
      case 'chat.compact':
        return handleCompact(body)
      case 'chat.rename':
        return handleRename(body)
      case 'chat.archive':
        return handleArchive(body)
      case 'chat.mcp':
        return handleMcp(body)
      case 'chat.export':
        return handleExport(body)
      case 'chat.diff':
        return handleDiff(body)
      case 'chat.childHistory':
        return handleChildHistory(body)
      case 'chat.history':
        return handleHistory(body)
      case 'chat.close':
        return handleClose(body)
      case 'task.create':
        return taskHandlers.handleTaskCreate(body)
      case 'task.cancelSetup':
        return taskHandlers.handleTaskCancelSetup(body)
      case 'task.archive':
        return taskHandlers.handleTaskArchive(body)
      case 'subtask.create':
        return subtaskHandlers.handleSubtaskCreate(body)
      case 'subtask.dispatch':
        return subtaskHandlers.handleSubtaskDispatch(body)
      case 'subtask.detail':
        return subtaskHandlers.handleSubtaskDetail(body)
      case 'subtask.interrupt':
        return subtaskHandlers.handleSubtaskInterrupt(body)
      case 'subtask.archive':
        return subtaskHandlers.handleSubtaskArchive(body)
      default:
        throw new ChatOpError('BAD_REQUEST', `unsupported chat op: ${op}`)
    }
  }

  return { dispatch, subtaskHandlers }
}
