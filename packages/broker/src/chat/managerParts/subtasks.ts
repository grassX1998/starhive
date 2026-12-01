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
  validateSubtaskAncestry,
  type ChatEngine,
  type ChatMode,
  type LinkedSubtaskRef,
  type SubtaskCreateResponse,
  type SubtaskDetailResponse,
  type SubtaskDispatchResponse,
  type TaskArchiveResponse,
} from '@starhive/protocol'

import { readTaskRemoteStatus } from '../../scm/remoteStatusStore.js'
import type { EngineRuntime } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import {
  buildChatSummary,
  ensureChatDir,
  ensureOpencodeFamilyDir,
  listChatMetas,
  loadChatState,
  readChatMeta,
  removeChatFiles,
  writeChatMeta,
  type ChatMeta,
} from '../log.js'
import type { ChatManagerOpsContext, ChatManagerOptions } from './types.js'

const MAX_LAST_ASSISTANT_CHARS = 8_000

/** 为单个对话合并受限 Subtask IPC 环境变量与 AGY 内置 MCP 定义。 */
export function enrichRuntimeWithSubtaskIpc(
  result: EngineRuntime,
  meta: ChatMeta,
  subtaskRuntimeFor: ChatManagerOptions['subtaskRuntimeFor'],
): EngineRuntime {
  const extra = subtaskRuntimeFor?.(meta.chatId, meta) ?? null
  if (extra === null) return result
  return {
    ...result,
    env: { ...result.env, ...extra.env },
    ...(extra.acpMcpServer !== undefined && meta.engine === 'agy'
      ? {
          mcpServers: [
            ...(result.mcpServers ?? []).filter(item => item.name !== extra.acpMcpServer?.name),
            extra.acpMcpServer,
          ],
        }
      : {}),
  }
}

export interface SubtaskOpHandlers {
  handleSubtaskCreate(body: unknown): Promise<SubtaskCreateResponse>
  handleSubtaskDispatch(body: unknown): Promise<SubtaskDispatchResponse>
  handleSubtaskDetail(body: unknown): Promise<SubtaskDetailResponse>
  handleSubtaskArchive(
    body: unknown,
    archiveTask: (body: unknown) => Promise<TaskArchiveResponse>,
  ): Promise<TaskArchiveResponse>
  attachSubtaskLink(parentChatId: string, link: LinkedSubtaskRef): Promise<ChatMeta>
}

export function createSubtaskOpHandlers(ctx: ChatManagerOpsContext): SubtaskOpHandlers {
  const { root, now, notifyChatsChanged, listSummaryCache } = ctx

  async function resolveDefaultBaseRef(projectPath: string, explicit?: string): Promise<string> {
    if (explicit !== undefined && explicit.trim().length > 0) return explicit.trim()
    if (ctx.git === undefined) return 'main'
    try {
      if (typeof ctx.git.remoteInfo === 'function') {
        const info = await ctx.git.remoteInfo({ root: projectPath }).catch(() => null)
        const detected = info?.defaultBranch?.trim()
        if (detected !== undefined && detected.length > 0) return detected
      }
      const branches = await ctx.git.branches({ root: projectPath })
      const local = branches.branches.filter(b => b.remote !== true)
      const preferred =
        local.find(b => b.name === 'main') ??
        local.find(b => b.name === 'master') ??
        branches.branches.find(b => b.current) ??
        branches.branches[0]
      if (preferred !== undefined) return preferred.name
    } catch {
      // 忽略探测异常，回退 main
    }
    return 'main'
  }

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
    if (ctx.git === undefined) {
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

    // 幂等去重：相同 idempotencyKey 直接返回已有 Subtask，避免重复建 worktree。
    const existingMetas = await listChatMetas(root)
    const existing = existingMetas.find(
      meta =>
        meta.archived !== true &&
        meta.parentTask?.idempotencyKey === input.idempotencyKey &&
        meta.worktree !== undefined,
    )
    if (existing !== undefined && existing.worktree !== undefined) {
      return {
        linkId: existing.parentTask?.linkId ?? input.linkId,
        chatId: existing.chatId,
        worktree: {
          path: existing.worktree.path,
          branch: existing.worktree.branch,
          baseBranch: existing.worktree.baseBranch,
        },
        ...(existing.title !== undefined ? { title: existing.title } : {}),
        reused: true,
      }
    }

    const mode: ChatMode = input.mode ?? defaultChatModeFor(input.engine as ChatEngine)
    if (!isChatModeFor(input.engine, mode)) {
      throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${input.engine}`)
    }

    const projectDefaults = await ctx.getProjectTaskDefaults?.(projectPath).catch(() => null)
    const baseRef = await resolveDefaultBaseRef(projectPath, input.baseRef)
    let createdWorktree: { path: string; branch: string; baseBranch: string } | null = null
    let createdChatId: string | null = null

    try {
      const wt = await ctx.git.worktreeCreate({
        root: projectPath,
        baseRef,
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
        ...(input.fetchRemote !== undefined ? { fetchRemote: input.fetchRemote } : {}),
        ...(projectDefaults?.copyPatterns !== undefined
          ? { copyPatterns: projectDefaults.copyPatterns }
          : {}),
      })
      createdWorktree = { path: wt.path, branch: wt.branch, baseBranch: wt.baseBranch }

      const chatId = await ctx.allocateChatId()
      createdChatId = chatId
      const stamp = now().toISOString()
      const meta: ChatMeta = {
        chatId,
        engine: input.engine,
        cwd: wt.path,
        mode,
        title: input.title,
        kind: 'task',
        projectPath,
        worktree: {
          path: wt.path,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
          managed: true,
        },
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

      const runtime = ctx.runtimeFor(chatId)
      await ctx.requestHost(runtime, 'send', {
        chatId,
        clientMessageId: `subtask-init-${randomUUID()}`,
        input: {
          kind: 'prompt',
          text: input.prompt,
        },
        clientProto: 3,
      })

      listSummaryCache.delete(chatId)
      notifyChatsChanged()

      return {
        linkId: input.linkId,
        chatId,
        worktree: {
          path: wt.path,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
        },
        title: input.title,
        reused: false,
      }
    } catch (error) {
      if (createdChatId !== null) {
        await ctx.launcher.stop(createdChatId).catch(() => undefined)
        await ctx.closeServer(ctx.runtimeFor(createdChatId), true).catch(() => undefined)
        await removeChatFiles(root, createdChatId).catch(() => undefined)
      }
      if (createdWorktree !== null) {
        await ctx.git
          .worktreeRemove({ root: projectPath, path: createdWorktree.path, force: true })
          .catch(() => undefined)
        await rm(createdWorktree.path, { recursive: true, force: true }).catch(() => undefined)
        await ctx.git
          .branchDelete({ root: projectPath, branch: createdWorktree.branch, force: true })
          .catch(() => undefined)
      }
      throw error
    }
  }

  async function handleSubtaskDispatch(body: unknown): Promise<SubtaskDispatchResponse> {
    const parsed = subtaskDispatchBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `invalid subtask.dispatch body: ${parsed.error.message}`)
    }
    const input = parsed.data
    const meta = await ctx.ensureHost(input.chatId)
    if (meta.parentTask === undefined) {
      throw new ChatOpError('BAD_REQUEST', '目标对话不是托管 Subtask')
    }
    if (
      meta.parentTask.parent.nodeId !== input.parentNodeId ||
      meta.parentTask.parent.chatId !== input.parentChatId
    ) {
      throw new ChatOpError('UNAUTHORIZED', '仅允许来源父 Task 向该 Subtask 下发指令')
    }
    const runtime = ctx.runtimeFor(meta.chatId)
    await ctx.requestHost(runtime, 'send', {
      chatId: meta.chatId,
      clientMessageId: `subtask-cmd-${randomUUID()}`,
      input: {
        kind: 'prompt',
        text: input.instruction,
      },
      clientProto: 3,
    })
    notifyChatsChanged()
    return { dispatched: true }
  }

  async function handleSubtaskDetail(body: unknown): Promise<SubtaskDetailResponse> {
    const parsed = subtaskDetailBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid subtask.detail body')
    }
    const meta = await ctx.requireMeta(parsed.data.chatId)
    const [{ state }, remoteStatus] = await Promise.all([
      loadChatState(root, meta),
      readTaskRemoteStatus(root, meta.chatId).catch(() => null),
    ])
    const hostAlive = ctx.runtimes.get(meta.chatId)?.connected ?? false
    const summary = buildChatSummary(meta, state, { hostAlive })
    if (remoteStatus !== null) summary.remoteStatus = remoteStatus

    let lastAssistantText: string | undefined
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      const msg = state.messages[i]
      if (msg?.role === 'assistant' && msg.text.trim().length > 0) {
        lastAssistantText = msg.text.slice(-MAX_LAST_ASSISTANT_CHARS)
        break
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

  async function attachSubtaskLink(parentChatId: string, link: LinkedSubtaskRef): Promise<ChatMeta> {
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
    const updated: ChatMeta = {
      ...parent,
      subtasks: nextSubtasks,
      updatedAt: now().toISOString(),
    }
    await writeChatMeta(root, updated)
    listSummaryCache.delete(parentChatId)
    notifyChatsChanged()
    return updated
  }

  async function handleSubtaskArchive(
    body: unknown,
    archiveTask: (body: unknown) => Promise<TaskArchiveResponse>,
  ): Promise<TaskArchiveResponse> {
    const parsed = subtaskArchiveBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `invalid subtask.archive body: ${parsed.error.message}`)
    }
    const input = parsed.data
    const meta = await ctx.requireMeta(input.chatId)
    if (meta.parentTask === undefined) {
      throw new ChatOpError('BAD_REQUEST', '目标对话不是托管 Subtask')
    }
    if (
      meta.parentTask.parent.nodeId !== input.parentNodeId ||
      meta.parentTask.parent.chatId !== input.parentChatId
    ) {
      throw new ChatOpError('UNAUTHORIZED', '仅允许来源父 Task 自动归档回收该 Subtask')
    }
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
    return archiveTask({
      chatId: input.chatId,
      ...(input.force === true ? { force: true } : {}),
      archiveSubtasks: false,
      clientProto: 3,
    })
  }

  return {
    handleSubtaskCreate,
    handleSubtaskDispatch,
    handleSubtaskDetail,
    handleSubtaskArchive,
    attachSubtaskLink,
  }
}
