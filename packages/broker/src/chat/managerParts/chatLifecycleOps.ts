import { randomUUID } from 'node:crypto'

import {
  CHAT_ENGINES,
  MAX_CHAT_LIST_ITEMS,
  MAX_PENDING_APPROVALS,
  buildMissionProgress,
  chatArchiveBodySchema,
  chatBlobGetBodySchema,
  chatHistoryBodySchema,
  chatRenameBodySchema,
  defaultChatModeFor,
  isChatModeFor,
  isSubagentToolCall,
  type ChatArchiveReason,
  type ChatBlobGetResponse,
  type ChatCatalogResponse,
  type ChatEngine,
  type ChatHistoryResponse,
  type ChatMode,
  type ChatSummary,
} from '@starhive/protocol'

import { readTaskRemoteStatus } from '../../scm/remoteStatusStore.js'
import { enrichAgySubagentEvents } from '../adapters/agy/subagentDisk.js'
import { planRecoveryExpirations } from '../approvals.js'
import { cleanupScopeAttachments } from '../attachmentGc.js'
import { ChatOpError } from '../errors.js'
import {
  HISTORY_PAGE_DEFAULT_BYTES,
  HISTORY_PAGE_DEFAULT_TURNS,
  appendChatEvents,
  compactLoggedEventsForLazy,
  ensureChatDir,
  listChatMetas,
  loadChatState,
  readChatBlobChunk,
  readChatLog,
  readChatLogPage,
  readChatMeta,
  readMissionLedger,
  unsupportedEventGap,
  withChatMetaLock,
  type ChatMeta,
} from '../log.js'
import { deriveFallbackTitle } from '../storage/snapshot-store.js'
import { countRunningTasks } from '../storage/state-reducer.js'
import { HOST_CAP_SESSION_OPS3, isRecord } from '../wire.js'
import {
  buildSummaryFromCached,
  collectSnapshot,
  listSummarySignature,
  replayFrames,
  scheduleReplay,
} from './replay.js'
import {
  disposeChatRuntimeFromContext,
  invalidateSummaryAndNotify,
  patchChatMetaAndInvalidate,
  writeChatMetaAndInvalidate,
} from './runtimeLifecycle.js'
import {
  archiveLinkedSubtasks,
  archiveTaskInternal,
  persistArchivedSubtaskSnapshots,
} from './taskArchive.js'
import { runWithChatLifecycleLock } from './taskLifecycleGuard.js'
import type { ChatManagerOpsContext } from './types.js'

const CLOSE_HOST_TIMEOUT_MS = 4_000

export interface ChatLifecycleOps {
  handleCreate(body: unknown): Promise<{ chatId: string }>
  handleList(body: unknown): Promise<{ chats: ChatSummary[]; nextCursor?: string }>
  handleRename(body: unknown): Promise<Record<string, never>>
  handleArchive(body: unknown): Promise<Record<string, never>>
  handleHistory(body: unknown): Promise<ChatHistoryResponse>
  handleSubscribe(body: unknown): Promise<{
    subscriptionId: string
    summary: ChatSummary
    replayTo: number
  }>
  handleCatalog(body: unknown): Promise<ChatCatalogResponse>
  handleBlobGet(body: unknown): Promise<ChatBlobGetResponse>
  closeChatInternal(chatId: string): Promise<void>
  handleClose(body: unknown): Promise<Record<string, never>>
}

/** 对话创建、列表、回放订阅、历史分页、目录/Blob 读取、重命名、归档与关闭操作。 */
export function createChatLifecycleOps(ctx: ChatManagerOpsContext): ChatLifecycleOps {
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

  async function handleCreate(body: unknown): Promise<{ chatId: string }> {
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.create body')
    const engine = body.engine as ChatEngine
    if (!(CHAT_ENGINES as readonly string[]).includes(engine)) {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.create engine')
    }
    if (engine === 'agy' && !systemEnginesAllowed()) {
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
      ...(body.cronScout === true ? { cronScout: true } : {}),
    }
    await ensureChatDir(root, chatId)
    await writeChatMetaAndInvalidate(ctx, meta)
    await ctx.ensureHost(chatId)
    notifyChatsChanged()
    return { chatId }
  }

  async function handleList(body: unknown): Promise<{ chats: ChatSummary[]; nextCursor?: string }> {
    const includeClosed = isRecord(body) && body.includeClosed === true
    const includeArchived = isRecord(body) && body.includeArchived === true
    const cursor = isRecord(body) && typeof body.cursor === 'string' ? body.cursor : undefined
    const metas = await listChatMetas(root)
    const entries: ChatSummary[] = []
    const hideSystemEngines = !systemEnginesAllowed()
    for (const meta of metas) {
      if (hideSystemEngines && meta.engine === 'agy') continue
      if (meta.archived === true) {
        if (!includeArchived) continue
      } else if (!includeClosed && meta.closedAt !== undefined) {
        continue
      }
      const sig = await listSummarySignature(root, meta)
      let cached = listSummaryCache.get(meta.chatId)
      if (cached === undefined || cached.sig !== sig) {
        const [{ state }, remoteStatus, missionLedger] = await Promise.all([
          loadChatState(root, meta),
          meta.kind === 'task' ? readTaskRemoteStatus(root, meta.chatId) : Promise.resolve(null),
          meta.taskKind === 'orchestrator' ? readMissionLedger(root, meta.chatId) : Promise.resolve(null),
        ])
        const { runningSubagents, runningBgTasks } = countRunningTasks(
          state.runningTools,
          state.turnState,
        )
        const fallbackTitle = deriveFallbackTitle(state.messages)
        const activeStages = (missionLedger?.stages ?? []).filter(
          s =>
            (s.status === 'running' || s.status === 'pr_open') &&
            !(s.kind === 'time_gate' && !s.chatId),
        ).length
        const missionProgress =
          missionLedger !== null ? buildMissionProgress(missionLedger, activeStages) : undefined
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
          ...(missionProgress !== undefined ? { missionProgress } : {}),
          ...(missionLedger?.ownerPlanChatId !== undefined
            ? { ownerPlanChatId: missionLedger.ownerPlanChatId }
            : {}),
        }
        listSummaryCache.set(meta.chatId, cached)
      }
      const runtime = runtimes.get(meta.chatId)
      const hostAlive = runtime?.connected ?? false
      const autoRecycleAt = ctx.getTaskAutoRecycleAt?.(meta.chatId)
      entries.push(
        buildSummaryFromCached(meta, cached, hostAlive, {
          ...(autoRecycleAt !== undefined ? { autoRecycleAt } : {}),
          nowMs: ctx.now().getTime(),
          ...(runtime !== undefined ? { runtime } : {}),
        }),
      )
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

  async function handleRename(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    }
    const parsed = chatRenameBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    await ctx.requireMeta(parsed.data.chatId)
    const runtime = runtimes.get(parsed.data.chatId)
    if (runtime?.connected === true && runtime.hostCaps.includes(HOST_CAP_SESSION_OPS3)) {
      try {
        await ctx.requestHost(runtime, 'rename', { ...parsed.data, clientProto: 3 })
        invalidateSummaryAndNotify(ctx, parsed.data.chatId)
        return {}
      } catch {
        await patchChatMetaAndInvalidate(ctx, parsed.data.chatId, {
          title: parsed.data.title,
          updatedAt: now().toISOString(),
        })
      }
    } else {
      await patchChatMetaAndInvalidate(ctx, parsed.data.chatId, {
        title: parsed.data.title,
        updatedAt: now().toISOString(),
      })
    }
    notifyChatsChanged()
    return {}
  }

  async function handleArchive(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.archive body')
    }
    const parsed = chatArchiveBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.archive body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    if (meta.kind === 'task') {
      throw new ChatOpError('BAD_REQUEST', 'Task 对话请使用 task.archive 归档并回收工作区')
    }
    if (meta.closedAt === undefined) {
      throw new ChatOpError('BAD_REQUEST', '须先结束对话才能归档')
    }
    let archivedSubtaskReasons = new Map<string, ChatArchiveReason>()
    if (parsed.data.archived === true) {
      const allMetas = await listChatMetas(root)
      const hasLinked =
        (meta.subtasks?.some(edge => edge.snapshot?.archived !== true) ?? false) ||
        allMetas.some(
          other =>
            other.chatId !== meta.chatId &&
            other.archived !== true &&
            other.parentTask?.parent.nodeId === (ctx.selfNodeId ?? 'local') &&
            other.parentTask?.parent.chatId === meta.chatId,
        )
      if (hasLinked) {
        const cascade = await archiveLinkedSubtasks(
          {
            ctx,
            closeChatInternal,
            archiveSubtaskLocal: async subBody => {
              const subChatId =
                isRecord(subBody) && typeof subBody.chatId === 'string' ? subBody.chatId : ''
              const subForce = isRecord(subBody) && subBody.force === true
              if (!subForce) {
                const subMeta = await ctx.requireMeta(subChatId)
                const { state: subState } = await loadChatState(root, subMeta)
                if (subState.turnState === 'running') {
                  throw new ChatOpError(
                    'CHAT_BUSY',
                    '关联子任务仍在运行中，请先停止后再归档主会话',
                  )
                }
              } else {
                await ctx.onChatInterrupt?.(subChatId)
              }
              return archiveTaskInternal(
                { ctx, closeChatInternal },
                { chatId: subChatId, force: subForce, archiveSubtasks: false },
              )
            },
          },
          meta,
          allMetas,
          false,
        )
        archivedSubtaskReasons = cascade.archivedReasons
        if (cascade.failedSubtasks.length > 0) {
          const summary = cascade.failedSubtasks
            .map(f => `${f.nodeId}:${f.chatId}(${f.error})`)
            .join(', ')
          logger.warn(
            `chat.archive ${meta.chatId}: ${cascade.failedSubtasks.length} linked subtask(s) failed to archive: ${summary}`,
          )
          if (archivedSubtaskReasons.size > 0) {
            await persistArchivedSubtaskSnapshots(
              ctx,
              meta.chatId,
              archivedSubtaskReasons,
              now().toISOString(),
            ).catch(() => undefined)
            notifyChatsChanged()
          }
          throw new ChatOpError(
            'CONFLICT',
            `关联子任务存在未合并改动、仍在运行或归档失败，主会话暂未归档：${summary}`,
          )
        }
      }
    }
    await withChatMetaLock(root, meta.chatId, async () => {
      const latest = (await readChatMeta(root, meta.chatId)) ?? meta
      const stamp = now().toISOString()
      const patch: Partial<Omit<ChatMeta, 'chatId' | 'engine'>> = {
        archived: parsed.data.archived,
        updatedAt: stamp,
      }
      if (
        archivedSubtaskReasons.size > 0 &&
        latest.subtasks !== undefined &&
        latest.subtasks.length > 0
      ) {
        patch.subtasks = latest.subtasks.map(edge => {
          const subReason = archivedSubtaskReasons.get(
            `${edge.target.nodeId}\u0000${edge.target.chatId}`,
          )
          if (subReason === undefined) return edge
          return {
            ...edge,
            snapshot: {
              ...edge.snapshot,
              archived: true,
              ...(subReason === 'merged' ? { merged: true } : {}),
              updatedAt: stamp,
            },
          }
        })
      }
      await patchChatMetaAndInvalidate(ctx, meta.chatId, patch)
    })
    if (parsed.data.archived === true) {
      await disposeChatRuntimeFromContext(ctx, meta.chatId, true)
    }
    notifyChatsChanged()
    if (parsed.data.archived === true) ctx.onChatArchived?.(meta.chatId)
    return {}
  }

  async function handleHistory(body: unknown): Promise<ChatHistoryResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.history body')
    }
    const parsed = chatHistoryBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.history body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    if (meta.engine === 'agy' && !systemEnginesAllowed()) {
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
    let enrichedEvents = events
    if (
      meta.engine === 'agy' &&
      meta.resumeId !== undefined &&
      events.some(
        item =>
          item.event.type === 'tool_call' &&
          item.event.name === 'invoke_subagent' &&
          item.event.childRef === undefined,
      )
    ) {
      const isPartialPage = page.hasMore || parsed.data.beforeSeq !== undefined
      const globalEntries = isPartialPage
        ? (await readChatLog(root, meta.chatId)).events
        : undefined
      enrichedEvents = enrichAgySubagentEvents(
        meta.resumeId,
        events,
        globalEntries !== undefined ? { globalEntries } : {},
      )
    }
    return {
      events: enrichedEvents,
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
    if (meta.engine === 'agy' && !systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${meta.engine} 对话需要协商 engines.v2`)
    }
    const fromSeq = typeof body.fromSeq === 'number' && body.fromSeq >= 0 ? body.fromSeq : 0
    const subscriptionId =
      typeof body.subscriptionId === 'string' && body.subscriptionId.length > 0
        ? body.subscriptionId
        : randomUUID()
    const isTerminal = meta.closedAt !== undefined || meta.archived === true
    const runtime = isTerminal ? runtimes.get(body.chatId) : ctx.runtimeFor(body.chatId)
    const result = await collectSnapshot(
      { root, logger, requestHost: ctx.requestHost, waitForAttach: ctx.waitForAttach },
      runtime,
      meta,
      fromSeq,
    )
    const rawFramesBase = replayFrames(fromSeq, result)
    let rawFrames = rawFramesBase
    if (
      meta.engine === 'agy' &&
      meta.resumeId !== undefined &&
      rawFramesBase.some(
        item =>
          item.event.type === 'tool_call' &&
          item.event.name === 'invoke_subagent' &&
          item.event.childRef === undefined,
      )
    ) {
      const isPartialReplay = fromSeq > 0 || result.snapshot !== undefined
      const globalEntries = isPartialReplay
        ? (await readChatLog(root, meta.chatId)).events
        : undefined
      rawFrames = enrichAgySubagentEvents(
        meta.resumeId,
        rawFramesBase,
        globalEntries !== undefined ? { globalEntries } : {},
      )
    }
    const frames =
      lazyEventsAllowed() && rawFrames.length > 0
        ? await compactLoggedEventsForLazy(root, meta.chatId, rawFrames)
        : rawFrames
    scheduleReplay(
      runtime ?? { chatId: meta.chatId },
      subscriptionId,
      frames,
      result.replayTo,
      ctx.emit,
      runtime !== undefined ? (seq, event) => ctx.handleLiveEvent(runtime, seq, event) : undefined,
      ctx.isStopping,
    )
    return { subscriptionId, summary: result.summary, replayTo: result.replayTo }
  }

  async function handleCatalog(body: unknown): Promise<ChatCatalogResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.catalog body')
    }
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

  async function closeChatInternal(chatId: string): Promise<void> {
    return runWithChatLifecycleLock(ctx, chatId, async () => {
      const meta = await ctx.requireMeta(chatId)
      if (meta.closedAt !== undefined) {
        await disposeChatRuntimeFromContext(ctx, chatId, true)
        return
      }
      const runtime = runtimes.get(chatId)
      if (runtime !== undefined) runtime.stopping = true
      try {
        if (runtime?.connected === true) {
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
            questions: state.questions,
            runningTools: state.runningTools,
            turnState: state.turnState,
            turnStateReason: 'user_close',
            note: '对话已关闭',
            toolOutput: tool =>
              isSubagentToolCall(tool)
                ? '对话已关闭，子代理已停止'
                : '对话已关闭，后台任务已停止',
          })
          if (plan.entries.length > 0) {
            await appendChatEvents(root, chatId, plan.entries)
            for (const entry of plan.entries) ctx.emit(chatId, entry.seq, entry.event)
          }
          meta.pendingNativeConfirms = plan.pendingNativeConfirms
        }
        await launcher.stop(chatId).catch(error => {
          logger.warn(`failed to stop agent-host: ${(error as Error).message}`)
        })
      } finally {
        await disposeChatRuntimeFromContext(ctx, chatId, true)
      }
      await withChatMetaLock(root, chatId, async () => {
        const latest = await readChatMeta(root, chatId)
        if (latest !== null && latest.closedAt === undefined) {
          const closedAt = now().toISOString()
          await patchChatMetaAndInvalidate(ctx, chatId, {
            closedAt,
            updatedAt: closedAt,
            pendingNativeConfirms: [],
          })
        }
      })
      void cleanupScopeAttachments(chatId, {
        ...(ctx.home !== undefined ? { home: ctx.home } : {}),
        logger,
      }).catch(error => {
        logger.warn(`cleanupScopeAttachments failed for ${chatId}: ${(error as Error).message}`)
      })
      ctx.onChatClosed?.(chatId)
      notifyChatsChanged()
    })
  }

  async function handleClose(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.close body')
    }
    await closeChatInternal(body.chatId)
    return {}
  }

  return {
    handleCreate,
    handleList,
    handleRename,
    handleArchive,
    handleHistory,
    handleSubscribe,
    handleCatalog,
    handleBlobGet,
    closeChatInternal,
    handleClose,
  }
}
