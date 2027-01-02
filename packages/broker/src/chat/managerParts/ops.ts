import {
  chatApprovalBatchGetBodySchema,
  chatApprovalPolicyGetBodySchema,
  chatApprovalPolicySetBodySchema,
  chatApproveBatchBodySchema,
  chatChildHistoryBodySchema,
  chatCompactBodySchema,
  chatDiffBodySchema,
  chatExportBodySchema,
  chatForkBodySchema,
  chatMcpBodySchema,
  chatRevertBodySchema,
  chatRewindFilesBodySchema,
  chatStopTaskBodySchema,
  isChatModeFor,
  type ChatApprovalBatchGetResponse,
  type ChatApprovalPolicyResponse,
  type ChatApproveBatchResponse,
  type ChatBlobRef,
  type ChatCatalogMcp,
  type ChatChildHistoryResponse,
  type ChatForkResponse,
  type ChatRevertState,
  type ChatRewindFilesResponse,
  type ChatStopTaskResponse,
} from '@starhive/protocol'

import { readAgyChildHistory } from '../adapters/agy/childHistory.js'
import { readSingleSubagentDescriptorSync } from '../adapters/agy/subagentDisk.js'
import {
  buildApprovalPolicyResponse,
  readApprovalPolicySync,
  updateApprovalPolicySync,
} from '../approvalPolicy.js'
import { computeApprovalBatchDigest } from '../approvals.js'
import { ChatOpError } from '../errors.js'
import { readChatLog, withFamilyLock, type ChatMeta } from '../log.js'
import { isValidAgyConversationId } from '../shared/planEnv.js'
import {
  HOST_CAP_INTERACTIONS2,
  HOST_CAP_SESSION_OPS3,
  HOST_CAP_STOP_TASK,
  isRecord,
  type ChatHostOp,
  type ChatSetModeInput,
} from '../wire.js'
import { prepareBorrowedAccountBeforeSend } from './accountLeaseTurn.js'
import { createChatLifecycleOps } from './chatLifecycleOps.js'
import { handleMuteStallOp, handleRestartEngineOp } from './hostRuntimeDelivery.js'
import { invalidateSummaryAndNotify } from './runtimeLifecycle.js'
import { createSubtaskOpHandlers, type SubtaskOpHandlers } from './subtasks.js'
import { archiveTaskInternal } from './taskArchive.js'
import { createTaskOpHandlers } from './tasks.js'
import { handleTaskExecuteStagingDraftsOp } from './taskGovernance.js'
import { handleTaskSetIntentOp, handleTaskSetRecyclePolicyOp } from './taskIntentOps.js'
import { handleTaskPromoteWorkspaceOp } from './taskPromoteOps.js'
import { handleTaskRespondPromotionOp } from './taskPromotionResponseOp.js'
import { handleTaskReopenOp } from './taskReopenOps.js'
import { createTaskWorkspaceOpHandlers } from './taskWorkspaceOps.js'
import type { ChatManagerOpsContext, ChatRuntime } from './types.js'

const SUBTASK_READ_ONLY_MESSAGE =
  '该跨项目 Subtask 为严格只读托管任务，请回到父 Task 对话中下发调整指令'

function assertNotReadOnlySubtask(meta: ChatMeta): void {
  if (meta.parentTask !== undefined) {
    throw new ChatOpError('SUBTASK_READ_ONLY', SUBTASK_READ_ONLY_MESSAGE)
  }
}

interface SafeParseSchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false }
}

interface ForwardHostOpSpec<TBody extends { chatId: string }, TResult> {
  name: string
  hostOp: ChatHostOp
  hostCap?: string
  schema?: SafeParseSchema<TBody>
  pickKeys?: readonly string[]
  rejectReadOnlySubtask?: boolean
  idempotentOpId?: boolean
  cwdLock?: boolean
  notifyChatsChanged?: boolean
  emptyResponse?: boolean
  _resultBrand?: TResult
}

export interface ChatOpDispatcherResult {
  dispatch: (op: string, body: unknown) => Promise<unknown>
  subtaskHandlers: SubtaskOpHandlers
  cancelAllInFlightTasks: () => Promise<void>
}

export function createChatOpDispatcher(
  ctx: ChatManagerOpsContext,
  subtaskHandlersInput?: SubtaskOpHandlers,
): ChatOpDispatcherResult {
  const { root, launcher, notifyChatsChanged, runtimes } = ctx

  async function ensureHostWithCap(
    chatId: string,
    cap?: string,
  ): Promise<{ meta: ChatMeta; runtime: ChatRuntime }> {
    const meta = await ctx.ensureHost(chatId)
    const runtime = ctx.runtimeFor(chatId)
    if (cap !== undefined && !runtime.hostCaps.includes(cap)) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '对话服务版本过旧，不支持该操作')
    }
    return { meta, runtime }
  }

  /**
   * 声明式 host 转发工厂：统一处理参数校验、Subtask 只读保护、
   * opId 幂等缓存、cwd 互斥锁、host 能力校验与请求转发，消除重复样板代码。
   */
  function forwardHostOp<TBody extends { chatId: string }, TResult = Record<string, never>>(
    spec: ForwardHostOpSpec<TBody, TResult>,
  ): (body: unknown) => Promise<TResult> {
    return async (body: unknown): Promise<TResult> => {
      if (!isRecord(body) || typeof body.chatId !== 'string') {
        throw new ChatOpError('BAD_REQUEST', `invalid ${spec.name} body`)
      }

      let forwardPayload: Record<string, unknown>
      let chatId = body.chatId
      let opId: string | undefined

      if (spec.schema !== undefined) {
        const parsed = spec.schema.safeParse(body)
        if (!parsed.success) {
          throw new ChatOpError('BAD_REQUEST', `invalid ${spec.name} body`)
        }
        chatId = parsed.data.chatId
        opId =
          spec.idempotentOpId === true &&
          'opId' in parsed.data &&
          typeof parsed.data.opId === 'string'
            ? parsed.data.opId
            : undefined
        forwardPayload = {
          ...(parsed.data as Record<string, unknown>),
          clientProto: 3,
        }
      } else {
        forwardPayload = { chatId, clientProto: 3 }
        for (const key of spec.pickKeys ?? []) {
          if (key in body) forwardPayload[key] = body[key]
        }
      }

      let meta: ChatMeta | undefined
      if (
        spec.rejectReadOnlySubtask === true ||
        spec.idempotentOpId === true ||
        spec.cwdLock === true
      ) {
        meta = await ctx.requireMeta(chatId)
        if (spec.rejectReadOnlySubtask === true) assertNotReadOnlySubtask(meta)
        if (opId !== undefined) {
          const cached = meta.opRecords?.[opId]
          if (cached !== undefined) return cached as TResult
        }
      }

      const invoke = async (): Promise<TResult> => {
        const { meta: ensuredMeta, runtime } = await ensureHostWithCap(chatId, spec.hostCap)
        forwardPayload.chatId = ensuredMeta.chatId
        const result = await ctx.requestHost(runtime, spec.hostOp, forwardPayload)
        if (spec.notifyChatsChanged === true) notifyChatsChanged()
        return (spec.emptyResponse === true ? {} : result) as TResult
      }

      return spec.cwdLock === true && meta !== undefined ? ctx.withCwdLock(meta.cwd, invoke) : invoke()
    }
  }

  const forwardSend = forwardHostOp<{ chatId: string }>({
    name: 'chat.send',
    hostOp: 'send',
    rejectReadOnlySubtask: true,
    pickKeys: [
      'text',
      'attachments',
      'clientMessageId',
      'input',
      'delivery',
      'revertVersion',
    ],
    notifyChatsChanged: true,
    emptyResponse: true,
  })

  async function handleSend(body: unknown): Promise<Record<string, never>> {
    if (isRecord(body) && typeof body.chatId === 'string') {
      const meta = await ctx.requireMeta(body.chatId).catch(() => null)
      if (meta?.taskKind === 'orchestrator') {
        throw new ChatOpError(
          'CONFLICT',
          'Mission 编排会话不支持直接发送对话指令，请在推进图控制或来源 Plan / 阶段子任务中操作',
        )
      }
      if (
        meta?.kind === 'task' &&
        meta.workspace?.mode === 'inplace' &&
        meta.workspace.readonly === true &&
        (meta.taskIntent === undefined || meta.taskIntent === 'execute')
      ) {
        throw new ChatOpError(
          'CONFLICT',
          '该原地写入任务已降级为只读状态（写锁已移交或释放），禁止继续发送写指令；如需继续修改请恢复写权限或新建任务',
        )
      }
      await prepareBorrowedAccountBeforeSend(ctx, body.chatId)
      ctx.onTurnSendStarted?.(body.chatId, body)
    }
    let res: Record<string, never>
    try {
      res = await forwardSend(body)
    } catch (error) {
      if (isRecord(body) && typeof body.chatId === 'string' && ctx.tryHandleSyncSendError !== undefined) {
        if (await ctx.tryHandleSyncSendError(body.chatId, error)) res = {}
        else throw error
      } else {
        throw error
      }
    }
    if (isRecord(body) && typeof body.chatId === 'string') {
      const cid = typeof body.clientMessageId === 'string' ? body.clientMessageId : ''
      const isInternal =
        cid.startsWith('host-send-') ||
        cid.startsWith('autopilot-') ||
        cid.startsWith('trigger-') ||
        cid.startsWith('mission-notice-')
      if (!isInternal) ctx.onUserChatSend?.(body.chatId)
    }
    return res
  }

  const handleAnswer = forwardHostOp<{ chatId: string }>({
    name: 'chat.answer',
    hostOp: 'answer',
    hostCap: HOST_CAP_INTERACTIONS2,
    pickKeys: ['requestId', 'answers', 'cancel'],
    emptyResponse: true,
  })

  const handleSetModel = forwardHostOp<{ chatId: string }>({
    name: 'chat.setModel',
    hostOp: 'setModel',
    hostCap: HOST_CAP_INTERACTIONS2,
    rejectReadOnlySubtask: true,
    pickKeys: ['model', 'variant', 'effort', 'thinking'],
    notifyChatsChanged: true,
    emptyResponse: true,
  })

  const handleQueueEdit = forwardHostOp<{ chatId: string }>({
    name: 'chat.queueEdit',
    hostOp: 'queueEdit',
    hostCap: HOST_CAP_INTERACTIONS2,
    rejectReadOnlySubtask: true,
    pickKeys: ['clientMessageId', 'version', 'op', 'text'],
    emptyResponse: true,
  })

  const handleRewindFiles = forwardHostOp<
    { chatId: string; opId: string },
    ChatRewindFilesResponse
  >({
    name: 'chat.rewindFiles',
    hostOp: 'rewindFiles',
    hostCap: HOST_CAP_SESSION_OPS3,
    schema: chatRewindFilesBodySchema,
    rejectReadOnlySubtask: true,
    idempotentOpId: true,
    cwdLock: true,
  })

  const handleRevert = forwardHostOp<{ chatId: string; opId: string }, ChatRevertState>({
    name: 'chat.revert',
    hostOp: 'revert',
    hostCap: HOST_CAP_SESSION_OPS3,
    schema: chatRevertBodySchema,
    rejectReadOnlySubtask: true,
    idempotentOpId: true,
    cwdLock: true,
  })

  const handleCompact = forwardHostOp<{ chatId: string }>({
    name: 'chat.compact',
    hostOp: 'compact',
    hostCap: HOST_CAP_SESSION_OPS3,
    schema: chatCompactBodySchema,
    rejectReadOnlySubtask: true,
    emptyResponse: true,
  })

  const handleMcp = forwardHostOp<{ chatId: string }, { servers: ChatCatalogMcp[] }>({
    name: 'chat.mcp',
    hostOp: 'mcp',
    hostCap: HOST_CAP_SESSION_OPS3,
    schema: chatMcpBodySchema,
  })

  const handleExport = forwardHostOp<{ chatId: string }, { blob: ChatBlobRef }>({
    name: 'chat.export',
    hostOp: 'export',
    hostCap: HOST_CAP_SESSION_OPS3,
    schema: chatExportBodySchema,
  })

  const handleDiff = forwardHostOp<
    { chatId: string },
    { patch: string; added: number; removed: number; truncated?: boolean }
  >({
    name: 'chat.diff',
    hostOp: 'diff',
    hostCap: HOST_CAP_SESSION_OPS3,
    schema: chatDiffBodySchema,
  })

  const forwardChildHistory = forwardHostOp<{ chatId: string }, ChatChildHistoryResponse>({
    name: 'chat.childHistory',
    hostOp: 'childHistory',
    hostCap: HOST_CAP_SESSION_OPS3,
    schema: chatChildHistoryBodySchema,
  })

  async function assertAgyChildOwnedByChat(meta: ChatMeta, childRef: string): Promise<void> {
    if (!isValidAgyConversationId(childRef)) {
      throw new ChatOpError('BAD_REQUEST', '无效的子会话引用')
    }
    if (
      meta.resumeId !== undefined &&
      readSingleSubagentDescriptorSync(meta.resumeId, childRef) !== undefined
    ) {
      return
    }
    const log = await readChatLog(root, meta.chatId)
    const owned = log.events.some(
      entry => entry.event.type === 'tool_call' && entry.event.childRef === childRef,
    )
    if (!owned) {
      throw new ChatOpError('NOT_FOUND', '未找到属于当前对话的子会话')
    }
  }

  async function handleChildHistory(body: unknown): Promise<ChatChildHistoryResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')
    }
    const parsed = chatChildHistoryBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    if (meta.engine === 'agy') {
      await assertAgyChildOwnedByChat(meta, parsed.data.childRef)
    }
    const runtime = runtimes.get(meta.chatId)
    // agy 子会话历史直接落盘在 ~/.gemini/antigravity-cli/brain/<childRef>/：
    // 已关闭对话或未拉起 host 时直接只读读取，避免被「对话已关闭」拒绝或无谓拉起进程。
    if (meta.engine === 'agy' && (meta.closedAt !== undefined || runtime?.connected !== true)) {
      const result = await readAgyChildHistory({
        childRef: parsed.data.childRef,
        ...(parsed.data.cursor !== undefined ? { cursor: parsed.data.cursor } : {}),
      })
      return {
        messages: result.messages.slice(0, 200),
        ...(result.events !== undefined ? { events: result.events.slice(0, 500) } : {}),
        ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
      }
    }
    return forwardChildHistory(body)
  }

  async function handleInterrupt(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.interrupt body')
    }
    const meta = await ctx.requireMeta(body.chatId)
    assertNotReadOnlySubtask(meta)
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
    const parsed = chatStopTaskBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.stopTask body')
    const meta = await ctx.requireMeta(parsed.data.chatId)
    assertNotReadOnlySubtask(meta)
    if (meta.closedAt !== undefined) return { stopped: false }
    let runtime = runtimes.get(meta.chatId)
    if (runtime?.connected !== true) {
      const alive = await launcher.isAlive(meta.chatId).catch(() => false)
      if (!alive) return { stopped: false }
      await ctx.ensureHost(meta.chatId)
      runtime = runtimes.get(meta.chatId)
    }
    if (runtime === undefined) return { stopped: false }
    if (!runtime.hostCaps.includes(HOST_CAP_STOP_TASK)) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '对话服务版本过旧，不支持手动停止后台任务')
    }
    const result = (await ctx.requestHost(runtime, 'stopTask', {
      ...parsed.data,
      clientProto: 3,
    })) as ChatStopTaskResponse
    if (result.stopped) invalidateSummaryAndNotify(ctx, meta.chatId)
    return result
  }

  async function handleApprove(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
    }
    const runtime = await connectLiveApprovalHost(body.chatId)
    if (runtime === null) throw new ChatOpError('APPROVAL_STALE', '审批已失效或已被处理')
    const forward: Record<string, unknown> = { chatId: body.chatId, clientProto: 3 }
    for (const key of ['requestId', 'decision', 'proposalId', 'message', 'edited', 'nextMode']) {
      if (key in body) forward[key] = body[key]
    }
    await ctx.requestHost(runtime, 'approve', forward)
    return {}
  }

  async function connectLiveApprovalHost(chatId: string): Promise<ChatRuntime | null> {
    const meta = await ctx.requireMeta(chatId)
    if (meta.closedAt !== undefined || meta.archived === true) return null
    const runtime = ctx.runtimeFor(chatId)
    if (!runtime.connected) {
      const alive = await launcher.isAlive(chatId).catch(() => false)
      if (!alive) {
        await ctx.recoverAfterHostDeath(runtime).catch(() => undefined)
        return null
      }
      await ctx.ensureServer(runtime)
      await ctx.waitForConnection(runtime)
    }
    return runtime
  }

  async function handleApprovalBatchGet(body: unknown): Promise<ChatApprovalBatchGetResponse> {
    const parsed = chatApprovalBatchGetBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approvalBatchGet body')
    const runtime = await connectLiveApprovalHost(parsed.data.chatId)
    if (runtime === null) {
      return {
        chatId: parsed.data.chatId,
        digest: computeApprovalBatchDigest([]),
        count: 0,
        requestIds: [],
        items: [],
      }
    }
    return (await ctx.requestHost(runtime, 'approvalBatch', {
      chatId: parsed.data.chatId,
    })) as ChatApprovalBatchGetResponse
  }

  async function handleApproveBatch(body: unknown): Promise<ChatApproveBatchResponse> {
    const parsed = chatApproveBatchBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approveBatch body')
    const runtime = await connectLiveApprovalHost(parsed.data.chatId)
    if (runtime === null) {
      return {
        applied: false,
        reason: 'digest_mismatch',
        expectedDigest: parsed.data.expectDigest,
        currentDigest: computeApprovalBatchDigest([]),
        pendingCount: 0,
        pendingRequestIds: [],
        decidedRequestIds: [],
        failed: [],
      }
    }
    return (await ctx.requestHost(runtime, 'approveBatch', parsed.data)) as ChatApproveBatchResponse
  }

  async function handleApprovalPolicyGet(body: unknown): Promise<ChatApprovalPolicyResponse> {
    const parsed = chatApprovalPolicyGetBodySchema.safeParse(body ?? {})
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approvalPolicyGet body')
    return buildApprovalPolicyResponse(readApprovalPolicySync(root), parsed.data.projectPath)
  }

  async function handleApprovalPolicySet(body: unknown): Promise<ChatApprovalPolicyResponse> {
    const parsed = chatApprovalPolicySetBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approvalPolicySet body')
    return updateApprovalPolicySync(root, {
      ...(parsed.data.safeReadAutoApprove !== undefined
        ? { safeReadAutoApprove: parsed.data.safeReadAutoApprove }
        : {}),
      ...(parsed.data.projectPath !== undefined ? { projectPath: parsed.data.projectPath } : {}),
      ...(parsed.data.projectSafeReadAutoApprove !== undefined
        ? { projectSafeReadAutoApprove: parsed.data.projectSafeReadAutoApprove }
        : {}),
    })
  }

  async function handleSetMode(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.setMode body')
    }
    const meta = await ctx.requireMeta(body.chatId)
    assertNotReadOnlySubtask(meta)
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
      clientProto: 3,
    })
    notifyChatsChanged()
    return {}
  }

  async function handleFork(body: unknown): Promise<ChatForkResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.fork body')
    }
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
        const { runtime } = await ensureHostWithCap(parsed.data.chatId, HOST_CAP_SESSION_OPS3)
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

  const lifecycleOps = createChatLifecycleOps(ctx)
  const subtaskHandlers =
    subtaskHandlersInput ??
    createSubtaskOpHandlers(ctx, {
      archiveTask: input =>
        archiveTaskInternal({ ctx, closeChatInternal: lifecycleOps.closeChatInternal }, input),
    })
  const archiveTaskFn = (input: Parameters<typeof archiveTaskInternal>[1]) =>
    archiveTaskInternal(
      {
        ctx,
        closeChatInternal: lifecycleOps.closeChatInternal,
        archiveSubtaskLocal: subBody => subtaskHandlers.handleSubtaskArchive(subBody),
      },
      input,
    )
  const taskHandlers = createTaskOpHandlers(ctx, archiveTaskFn)
  const taskWorkspaceHandlers = createTaskWorkspaceOpHandlers(ctx, archiveTaskFn)

  const opTable: Record<string, (body: unknown) => Promise<unknown>> = {
    'chat.create': lifecycleOps.handleCreate,
    'chat.list': lifecycleOps.handleList,
    'chat.send': handleSend,
    'chat.interrupt': handleInterrupt,
    'chat.stopTask': handleStopTask,
    'chat.muteStall': body => handleMuteStallOp(ctx, body),
    'chat.restartEngine': body => handleRestartEngineOp(ctx, body, assertNotReadOnlySubtask),
    'chat.approve': handleApprove,
    'chat.approvalBatchGet': handleApprovalBatchGet,
    'chat.approveBatch': handleApproveBatch,
    'chat.approvalPolicyGet': handleApprovalPolicyGet,
    'chat.approvalPolicySet': handleApprovalPolicySet,
    'chat.answer': handleAnswer,
    'chat.setModel': handleSetModel,
    'chat.queueEdit': handleQueueEdit,
    'chat.setMode': handleSetMode,
    'chat.subscribe': lifecycleOps.handleSubscribe,
    'chat.unsubscribe': async () => ({}),
    'chat.catalog': lifecycleOps.handleCatalog,
    'chat.blobGet': lifecycleOps.handleBlobGet,
    'chat.fork': handleFork,
    'chat.rewindFiles': handleRewindFiles,
    'chat.revert': handleRevert,
    'chat.compact': handleCompact,
    'chat.rename': lifecycleOps.handleRename,
    'chat.archive': lifecycleOps.handleArchive,
    'chat.mcp': handleMcp,
    'chat.export': handleExport,
    'chat.diff': handleDiff,
    'chat.childHistory': handleChildHistory,
    'chat.history': lifecycleOps.handleHistory,
    'chat.close': lifecycleOps.handleClose,
    'task.create': body => taskHandlers.handleTaskCreate(body),
    'task.cancelSetup': body => taskHandlers.handleTaskCancelSetup(body),
    'task.archive': body => taskHandlers.handleTaskArchive(body),
    'task.reopen': body => handleTaskReopenOp(ctx, body),
    'task.setIntent': async body => {
      const res = await handleTaskSetIntentOp(ctx, body)
      if (res.previousIntent !== res.taskIntent) ctx.onTaskIntentChanged?.(res.chatId, res.taskIntent)
      return res
    },
    'task.setRecyclePolicy': body => handleTaskSetRecyclePolicyOp(ctx, body),
    'task.promoteWorkspace': async body => {
      const res = await handleTaskPromoteWorkspaceOp(ctx, body)
      ctx.onTaskIntentChanged?.(res.chatId, 'execute')
      return res
    },
    'task.respondPromotion': body => handleTaskRespondPromotionOp(ctx, body),
    'task.executeStagingDrafts': body => handleTaskExecuteStagingDraftsOp(ctx, body),
    'project.inspect': body => taskWorkspaceHandlers.handleProjectInspect(body),
    'project.gitInit': body => taskWorkspaceHandlers.handleProjectGitInit(body),
    'task.mergeLocal': body => taskWorkspaceHandlers.handleTaskMergeLocal(body),
    'task.diff': body => taskWorkspaceHandlers.handleTaskDiff(body),
    'task.nonGitDiff': body => taskWorkspaceHandlers.handleTaskNonGitDiff(body),
    'task.rollback': body => taskWorkspaceHandlers.handleTaskRollback(body),
    'task.applyCopy': body => taskWorkspaceHandlers.handleTaskApplyCopy(body),
    'subtask.create': body => subtaskHandlers.handleSubtaskCreate(body),
    'subtask.dispatch': body => subtaskHandlers.handleSubtaskDispatch(body),
    'subtask.detail': body => subtaskHandlers.handleSubtaskDetail(body),
    'subtask.interrupt': body => subtaskHandlers.handleSubtaskInterrupt(body),
    'subtask.archive': body => subtaskHandlers.handleSubtaskArchive(body),
  }

  async function dispatch(op: string, body: unknown): Promise<unknown> {
    const handler = opTable[op]
    if (handler === undefined) throw new ChatOpError('BAD_REQUEST', `unsupported chat op: ${op}`)
    return handler(body)
  }

  return { dispatch, subtaskHandlers, cancelAllInFlightTasks: taskHandlers.cancelAllInFlight }
}
