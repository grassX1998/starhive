import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'

import {
  CHAT_ENGINES,
  MAX_SUBTASK_DEPTH,
  MAX_SUBTASKS_PER_TASK,
  defaultChatModeFor,
  isChatModeFor,
  isSystemEngine,
  subtaskArchiveBodySchema,
  subtaskCreateBodySchema,
  subtaskDetailBodySchema,
  subtaskDispatchBodySchema,
  subtaskInterruptBodySchema,
  validateSubtaskAncestry,
  type ChatEngine,
  type ChatMode,
  type LinkedSubtaskRef,
  type SubtaskArchiveResponse,
  type SubtaskCreateResponse,
  type SubtaskDetailResponse,
  type SubtaskDispatchDelivery,
  type SubtaskDispatchResponse,
  type SubtaskInterruptResponse,
} from '@starhive/protocol'

import { readTaskRemoteStatus } from '../../scm/remoteStatusStore.js'
import { ChatOpError } from '../errors.js'
import {
  buildChatSummary,
  ensureChatDir,
  ensureOpencodeFamilyDir,
  listChatMetas,
  loadChatState,
  patchChatMeta,
  readChatMeta,
  removeChatFiles,
  withChatMetaLock,
  writeChatMeta,
  type ChatMeta,
} from '../log.js'
import {
  enrichRuntimeWithSubtaskIpc,
  resolveDefaultSubtaskBaseRef,
} from './subtaskHelpers.js'
import type { ChatManagerOpsContext } from './types.js'

const MAX_LAST_ASSISTANT_CHARS = 8_000

export { enrichRuntimeWithSubtaskIpc, withChatMetaLock }

export interface SubtaskOpHandlers {
  handleSubtaskCreate(body: unknown): Promise<SubtaskCreateResponse>
  handleSubtaskDispatch(body: unknown): Promise<SubtaskDispatchResponse>
  handleSubtaskDetail(body: unknown): Promise<SubtaskDetailResponse>
  handleSubtaskInterrupt(body: unknown): Promise<SubtaskInterruptResponse>
  handleSubtaskArchive(
    body: unknown,
    archiveTaskOverride?: (body: unknown) => Promise<SubtaskArchiveResponse>,
  ): Promise<SubtaskArchiveResponse>
  attachSubtaskLink(parentChatId: string, link: LinkedSubtaskRef): Promise<ChatMeta>
  updateSubtaskLinkSnapshot(
    parentChatId: string,
    linkId: string,
    patch: Partial<NonNullable<LinkedSubtaskRef['snapshot']>>,
  ): Promise<void>
}

export interface SubtaskOpDeps {
  archiveTask?: (input: {
    chatId: string
    force?: boolean
    archiveSubtasks?: boolean
    forceSubtasks?: boolean
  }) => Promise<SubtaskArchiveResponse>
}

export function createSubtaskOpHandlers(
  ctx: ChatManagerOpsContext,
  deps: SubtaskOpDeps = {},
): SubtaskOpHandlers {
  const { root, now, notifyChatsChanged, listSummaryCache } = ctx
  const inFlightCreates = new Map<string, Promise<SubtaskCreateResponse>>()

  function assertSubtaskOwner(meta: ChatMeta, parentNodeId: string, parentChatId: string): void {
    if (meta.parentTask === undefined) {
      throw new ChatOpError('BAD_REQUEST', '目标对话不是托管 Subtask')
    }
    if (
      meta.parentTask.parent.nodeId !== parentNodeId ||
      meta.parentTask.parent.chatId !== parentChatId
    ) {
      throw new ChatOpError('UNAUTHORIZED', '仅允许来源父 Task 管理该 Subtask')
    }
  }

  const resolveDefaultBaseRef = (projectPath: string, explicit?: string) =>
    resolveDefaultSubtaskBaseRef(ctx.git, projectPath, explicit)

  async function handleSubtaskCreate(body: unknown): Promise<SubtaskCreateResponse> {
    const parsed = subtaskCreateBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `invalid subtask.create body: ${parsed.error.message}`)
    }
    const input = parsed.data
    if (!(CHAT_ENGINES as readonly string[]).includes(input.engine)) {
      throw new ChatOpError('BAD_REQUEST', 'invalid subtask.create engine')
    }
    if (isSystemEngine(input.engine) && !ctx.systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${input.engine} 需要协商 engines.v2`)
    }
    if (ctx.git === undefined && input.workspaceMode === 'worktree') {
      throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用')
    }

    const projectPath = await ctx.resolveChatCwd(input.projectPath)
    const selfNodeId = ctx.selfNodeId ?? 'local'
    const ancestryCheck = validateSubtaskAncestry({
      parent: input.parent,
      ancestors: input.ancestors,
      depth: input.depth,
      targetNodeId: selfNodeId,
      targetProjectPath: projectPath,
      maxDepth: MAX_SUBTASK_DEPTH,
    })
    if (!ancestryCheck.ok) {
      throw new ChatOpError('BAD_REQUEST', ancestryCheck.reason)
    }

    const dedupeKey = `${input.parent.nodeId}\u0000${input.parent.chatId}\u0000${input.idempotencyKey}`
    const pendingCreate = inFlightCreates.get(dedupeKey)
    if (pendingCreate !== undefined) {
      const created = await pendingCreate
      return { ...created, reused: true }
    }

    const runCreate = async (): Promise<SubtaskCreateResponse> => {
      // 幂等去重：严格按 (parent.nodeId, parent.chatId, idempotencyKey) 作用域隔离，防跨父任务劫持。
      const existingMetas = await listChatMetas(root)
      const existing = existingMetas.find(
        meta =>
          meta.archived !== true &&
          meta.parentTask?.parent.nodeId === input.parent.nodeId &&
          meta.parentTask?.parent.chatId === input.parent.chatId &&
          meta.parentTask?.idempotencyKey === input.idempotencyKey &&
          (meta.worktree !== undefined || meta.workspace !== undefined),
      )
      if (existing !== undefined) {
        return {
          linkId: existing.parentTask?.linkId ?? input.linkId,
          chatId: existing.chatId,
          ...(existing.worktree !== undefined
            ? {
                worktree: {
                  path: existing.worktree.path,
                  branch: existing.worktree.branch,
                  baseBranch: existing.worktree.baseBranch,
                },
              }
            : {}),
          ...(existing.workspace !== undefined ? { workspace: existing.workspace } : {}),
          ...(existing.title !== undefined ? { title: existing.title } : {}),
          reused: true,
        }
      }

      const mode: ChatMode = input.mode ?? defaultChatModeFor(input.engine as ChatEngine)
      if (!isChatModeFor(input.engine, mode)) {
        throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${input.engine}`)
      }

      const projectDefaults = await ctx.getProjectTaskDefaults?.(projectPath).catch(() => null)
      const inspected =
        ctx.git?.inspectDirectory !== undefined
          ? await ctx.git.inspectDirectory(projectPath)
          : null
      const useInplace =
        input.workspaceMode === 'inplace' ||
        ctx.git === undefined ||
        (inspected !== null && (!inspected.isGitRepo || !inspected.hasCommits))
      const vcsKind = inspected?.vcsKind ?? (useInplace ? 'non-git' : 'git-remote')

      let createdWorktree: { path: string; branch: string; baseBranch: string } | null = null
      let createdChatId: string | null = null

      try {
        let taskCwd = projectPath
        if (!useInplace) {
          const baseRef = await resolveDefaultBaseRef(projectPath, input.baseRef)
          const wt = await ctx.git!.worktreeCreate({
            root: projectPath,
            baseRef,
            ...(input.branch !== undefined ? { branch: input.branch } : {}),
            ...(vcsKind === 'git-local'
              ? { fetchRemote: false }
              : input.fetchRemote !== undefined
                ? { fetchRemote: input.fetchRemote }
                : {}),
            ...(projectDefaults?.copyPatterns !== undefined
              ? { copyPatterns: projectDefaults.copyPatterns }
              : {}),
          })
          createdWorktree = { path: wt.path, branch: wt.branch, baseBranch: wt.baseBranch }
          taskCwd = wt.path
        }

        const chatId = await ctx.allocateChatId()
        createdChatId = chatId
        const stamp = now().toISOString()
        const workspace = useInplace
          ? {
              mode: 'inplace' as const,
              rootPath: projectPath,
              vcsKind,
              readonly: input.readonly ?? true,
              ...(input.allowSharedInplace === true ? { sharedInplace: true } : {}),
            }
          : {
              mode: 'worktree' as const,
              rootPath: taskCwd,
              vcsKind,
            }
        const meta: ChatMeta = {
          chatId,
          engine: input.engine,
          cwd: taskCwd,
          mode,
          title: input.title,
          kind: 'task',
          projectPath,
          ...(createdWorktree !== null
            ? {
                worktree: {
                  path: createdWorktree.path,
                  branch: createdWorktree.branch,
                  baseBranch: createdWorktree.baseBranch,
                  managed: true,
                },
              }
            : {}),
          workspace,
          parentTask: {
            linkId: input.linkId,
            parent: input.parent,
            ancestors: input.ancestors,
            depth: input.depth,
            relation: input.relation ?? 'subtask',
            goal: input.goal,
            idempotencyKey: input.idempotencyKey,
            ...(input.parentTitle !== undefined ? { parentTitle: input.parentTitle } : {}),
            createdAt: stamp,
          },
          createdAt: stamp,
          updatedAt: stamp,
          configRev: 0,
          baseSeq: 0,
          hostInstances: [],
          pendingNativeConfirms: [],
          ...(input.engine === 'opencode' ? { familyRoot: chatId } : {}),
        }

        await ensureChatDir(root, chatId)
        if (input.engine === 'opencode') {
          await ensureOpencodeFamilyDir(root, chatId)
        }
        await writeChatMeta(root, meta)
        await ctx.ensureHost(chatId)

        const subtaskNotice =
          '[Starhive Subtask 约束] 当前为跨项目只读 Subtask（STARHIVE_SUBTASK_PARENT 已设置），禁止递归派发下级 Subtask 或反问终端用户；遇契约缺失或歧义直接在本轮输出待决问题与建议方案并结束本轮，由父 Task 裁决后通过 send_to_subtask 下达指令。'
        const runtime = ctx.runtimeFor(chatId)
        await ctx.requestHost(runtime, 'send', {
          chatId,
          clientMessageId: `subtask-init-${randomUUID()}`,
          input: {
            kind: 'prompt',
            text: `${subtaskNotice}\n\n${input.prompt}`,
          },
          clientProto: 3,
        })

        listSummaryCache.delete(chatId)
        notifyChatsChanged()

        return {
          linkId: input.linkId,
          chatId,
          ...(createdWorktree !== null ? { worktree: createdWorktree } : {}),
          workspace,
          title: input.title,
          reused: false,
        }
      } catch (error) {
        if (createdChatId !== null) {
          const runtime = ctx.runtimes.get(createdChatId)
          if (runtime !== undefined) runtime.stopping = true
          await ctx.launcher.stop(createdChatId).catch(() => undefined)
          if (runtime !== undefined) {
            await ctx.closeServer(runtime, true).catch(() => undefined)
            ctx.runtimes.delete(createdChatId)
          }
          await removeChatFiles(root, createdChatId).catch(() => undefined)
          listSummaryCache.delete(createdChatId)
          notifyChatsChanged()
        }
        if (createdWorktree !== null) {
          await ctx.git!
            .worktreeRemove({ root: projectPath, path: createdWorktree.path, force: true })
            .catch(() => undefined)
          await rm(createdWorktree.path, { recursive: true, force: true }).catch(() => undefined)
          await ctx.git!
            .branchDelete({ root: projectPath, branch: createdWorktree.branch, force: true })
            .catch(() => undefined)
        }
        throw error
      }
    }

    const createPromise = runCreate()
    inFlightCreates.set(dedupeKey, createPromise)
    try {
      return await createPromise
    } finally {
      if (inFlightCreates.get(dedupeKey) === createPromise) inFlightCreates.delete(dedupeKey)
    }
  }

  async function handleSubtaskDispatch(body: unknown): Promise<SubtaskDispatchResponse> {
    const parsed = subtaskDispatchBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `invalid subtask.dispatch body: ${parsed.error.message}`)
    }
    const input = parsed.data
    const existingMeta = await ctx.requireMeta(input.chatId)
    assertSubtaskOwner(existingMeta, input.parentNodeId, input.parentChatId)
    if (existingMeta.archived === true) {
      throw new ChatOpError('BAD_REQUEST', '该 Subtask 已归档，无法继续发送指令')
    }
    if (existingMeta.closedAt !== undefined) {
      throw new ChatOpError('BAD_REQUEST', '该 Subtask 对话已关闭，无法继续发送指令')
    }
    const meta = await ctx.ensureHost(input.chatId)
    const runtime = ctx.runtimeFor(meta.chatId)
    const { state } = await loadChatState(root, meta)
    let runningDuringSend = state.turnState === 'running'
    let effectiveDelivery: SubtaskDispatchDelivery | undefined =
      input.delivery !== undefined ? input.delivery : runningDuringSend ? 'queue' : undefined

    const sendToHost = async (
      delivery?: SubtaskDispatchDelivery,
    ): Promise<{ delivery?: SubtaskDispatchDelivery; queued?: boolean } | null> => {
      const res = await ctx.requestHost(runtime, 'send', {
        chatId: meta.chatId,
        clientMessageId: `subtask-cmd-${randomUUID()}`,
        input: {
          kind: 'prompt',
          text: input.instruction,
        },
        ...(delivery !== undefined ? { delivery } : {}),
        clientProto: 3,
      })
      if (typeof res === 'object' && res !== null && ('queued' in res || 'delivery' in res)) {
        return res as { delivery?: SubtaskDispatchDelivery; queued?: boolean }
      }
      return null
    }

    let sendRes: { delivery?: SubtaskDispatchDelivery; queued?: boolean } | null = null
    try {
      sendRes = await sendToHost(effectiveDelivery)
    } catch (error) {
      if (
        effectiveDelivery === undefined &&
        error instanceof ChatOpError &&
        error.code === 'CHAT_BUSY'
      ) {
        // 状态读取与发送之间恰好进入 running 时自动降级为 queue，避免误报「对话正在生成中」。
        runningDuringSend = true
        effectiveDelivery = 'queue'
        sendRes = await sendToHost(effectiveDelivery)
      } else if (
        effectiveDelivery === 'steer' &&
        error instanceof ChatOpError &&
        error.code === 'UNSUPPORTED_BY_DEVICE'
      ) {
        // 不支持 steer 的引擎（如 Claude）自动回退为 queue，并在返回体明确告知实际投递策略。
        effectiveDelivery = 'queue'
        sendRes = await sendToHost(effectiveDelivery)
      } else {
        throw error
      }
    }

    listSummaryCache.delete(meta.chatId)
    notifyChatsChanged()
    const finalDelivery = sendRes?.delivery ?? effectiveDelivery
    if (finalDelivery === undefined) {
      return { dispatched: true }
    }
    return {
      dispatched: true,
      delivery: finalDelivery,
      queued: sendRes?.queued ?? (runningDuringSend && finalDelivery === 'queue'),
    }
  }

  async function handleSubtaskInterrupt(body: unknown): Promise<SubtaskInterruptResponse> {
    const parsed = subtaskInterruptBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `invalid subtask.interrupt body: ${parsed.error.message}`)
    }
    const input = parsed.data
    const meta = await ctx.requireMeta(input.chatId)
    assertSubtaskOwner(meta, input.parentNodeId, input.parentChatId)
    if (meta.archived === true || meta.closedAt !== undefined) {
      return {
        interrupted: false,
        wasRunning: false,
        turnState: 'idle',
      }
    }

    const { state } = await loadChatState(root, meta)
    const wasRunning = state.turnState === 'running'
    let runtime = ctx.runtimes.get(meta.chatId)
    if (runtime?.connected !== true && wasRunning) {
      const alive = await ctx.launcher.isAlive(meta.chatId).catch(() => false)
      if (alive) {
        await ctx.ensureHost(meta.chatId)
        runtime = ctx.runtimes.get(meta.chatId)
      } else {
        await ctx.recoverAfterHostDeath(ctx.runtimeFor(meta.chatId))
      }
    }
    if (runtime?.connected === true) {
      await ctx.requestHost(runtime, 'interrupt', { chatId: meta.chatId })
    }
    await ctx.onChatInterrupt?.(meta.chatId)
    listSummaryCache.delete(meta.chatId)
    notifyChatsChanged()

    const { state: afterState } = await loadChatState(root, meta)
    return {
      interrupted: wasRunning,
      wasRunning,
      turnState: afterState.turnState,
    }
  }

  async function handleSubtaskArchive(
    body: unknown,
    archiveTaskOverride?: (body: unknown) => Promise<SubtaskArchiveResponse>,
  ): Promise<SubtaskArchiveResponse> {
    const parsed = subtaskArchiveBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `invalid subtask.archive body: ${parsed.error.message}`)
    }
    const input = parsed.data
    const meta = await ctx.requireMeta(input.chatId)
    assertSubtaskOwner(meta, input.parentNodeId, input.parentChatId)
    if (meta.archived === true) {
      const cleaned = meta.worktree?.cleanedAt !== undefined
      return {
        archived: true,
        reason: meta.archiveReason ?? 'merged',
        cleanup: {
          worktreeRemoved: cleaned,
          branchDeleted: cleaned,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      }
    }
    if (input.force !== true) {
      const { state } = await loadChatState(root, meta)
      if (state.turnState === 'running') {
        throw new ChatOpError(
          'CHAT_BUSY',
          '子任务仍在运行中，请先调用 stop_subtask 停止，或传 force=true 强制停止并归档',
        )
      }
    } else {
      await ctx.onChatInterrupt?.(meta.chatId)
    }
    if (archiveTaskOverride !== undefined) {
      return archiveTaskOverride({
        chatId: input.chatId,
        ...(input.force === true ? { force: true } : {}),
        archiveSubtasks: false,
        clientProto: 3,
      })
    }
    if (deps.archiveTask === undefined) {
      throw new ChatOpError('INTERNAL', 'subtask archive handler is not configured')
    }
    return deps.archiveTask({
      chatId: input.chatId,
      ...(input.force !== undefined ? { force: input.force } : {}),
      archiveSubtasks: false,
    })
  }

  async function handleSubtaskDetail(body: unknown): Promise<SubtaskDetailResponse> {
    const parsed = subtaskDetailBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid subtask.detail body')
    }
    const meta = await ctx.requireMeta(parsed.data.chatId)
    assertSubtaskOwner(meta, parsed.data.parentNodeId, parsed.data.parentChatId)
    const [{ state }, remoteStatus] = await Promise.all([
      loadChatState(root, meta),
      readTaskRemoteStatus(root, meta.chatId).catch(() => null),
    ])
    const hostAlive = ctx.runtimes.get(meta.chatId)?.connected ?? false
    const summary = buildChatSummary(meta, state, { hostAlive })
    if (remoteStatus !== null) summary.remoteStatus = remoteStatus

    let lastAssistantText: string | undefined
    if (state.turnState === 'running' && state.draftText.trim().length > 0) {
      lastAssistantText = state.draftText.slice(-MAX_LAST_ASSISTANT_CHARS)
    } else {
      for (let i = state.messages.length - 1; i >= 0; i -= 1) {
        const msg = state.messages[i]
        if (msg?.role === 'assistant' && msg.text.trim().length > 0) {
          lastAssistantText = msg.text.slice(-MAX_LAST_ASSISTANT_CHARS)
          break
        }
      }
    }

    const planTasks = (state.plan?.tasks ?? state.todo?.items)?.slice(0, 50)
    let changedFiles: string[] | undefined
    if (ctx.git !== undefined) {
      try {
        const gitStatus = await ctx.git.status({ root: meta.cwd })
        if (gitStatus.changes.length > 0) {
          changedFiles = gitStatus.changes.slice(0, 200).map(item => item.path)
        }
      } catch {
        // 忽略目录已清理等情况
      }
    }
    const failedChecks = remoteStatus?.ci.checks
      .filter(check => check.conclusion === 'failure')
      .map(check => check.name)
      .slice(0, 32)

    return {
      summary,
      ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
      ...(planTasks !== undefined && planTasks.length > 0 ? { planTasks } : {}),
      ...(changedFiles !== undefined && changedFiles.length > 0 ? { changedFiles } : {}),
      ...(failedChecks !== undefined && failedChecks.length > 0 ? { failedChecks } : {}),
      updatedAt: meta.updatedAt,
    }
  }

  function attachSubtaskLink(parentChatId: string, link: LinkedSubtaskRef): Promise<ChatMeta> {
    return withChatMetaLock(root, parentChatId, async () => {
      const parent = await readChatMeta(root, parentChatId)
      if (parent === null) {
        throw new ChatOpError('NOT_FOUND', `parent chat not found: ${parentChatId}`)
      }
      const current = parent.subtasks ?? []
      const existingIdx = current.findIndex(
        item =>
          item.linkId === link.linkId ||
          item.idempotencyKey === link.idempotencyKey ||
          (item.target.nodeId === link.target.nodeId && item.target.chatId === link.target.chatId),
      )
      let nextSubtasks: LinkedSubtaskRef[]
      if (existingIdx >= 0) {
        nextSubtasks = current.map((item, idx) => (idx === existingIdx ? link : item))
      } else {
        if (current.length >= MAX_SUBTASKS_PER_TASK) {
          throw new ChatOpError(
            'BAD_REQUEST',
            `单个父 Task 最多关联 ${MAX_SUBTASKS_PER_TASK} 个跨项目 Subtask`,
          )
        }
        nextSubtasks = [...current, link]
      }
      const updatedAt = now().toISOString()
      const updated =
        (await patchChatMeta(root, parentChatId, {
          subtasks: nextSubtasks,
          updatedAt,
        })) ?? {
          ...parent,
          subtasks: nextSubtasks,
          updatedAt,
        }
      listSummaryCache.delete(parentChatId)
      notifyChatsChanged()
      return updated
    })
  }

  function updateSubtaskLinkSnapshot(
    parentChatId: string,
    linkId: string,
    patch: Partial<NonNullable<LinkedSubtaskRef['snapshot']>>,
  ): Promise<void> {
    return withChatMetaLock(root, parentChatId, async () => {
      const parent = await readChatMeta(root, parentChatId)
      if (parent?.subtasks === undefined || parent.subtasks.length === 0) return
      let changed = false
      const stamp = now().toISOString()
      const nextSubtasks = parent.subtasks.map(item => {
        if (item.linkId !== linkId) return item
        changed = true
        return {
          ...item,
          snapshot: {
            ...item.snapshot,
            ...patch,
            updatedAt: patch.updatedAt ?? stamp,
          },
        }
      })
      if (!changed) return
      await patchChatMeta(root, parentChatId, {
        subtasks: nextSubtasks,
        updatedAt: stamp,
      })
      listSummaryCache.delete(parentChatId)
      notifyChatsChanged()
    })
  }

  return {
    handleSubtaskCreate,
    handleSubtaskDispatch,
    handleSubtaskDetail,
    handleSubtaskInterrupt,
    handleSubtaskArchive,
    attachSubtaskLink,
    updateSubtaskLinkSnapshot,
  }
}
