import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'

import {
  CHAT_ENGINES,
  defaultChatModeFor,
  isChatModeFor,
  isSystemEngine,
  taskArchiveBodySchema,
  taskCancelSetupBodySchema,
  taskCreateBodySchema,
  type BrokerEvtBody,
  type ChatEngine,
  type ChatMode,
  type TaskArchiveResponse,
  type TaskCreateResponse,
} from '@starhive/protocol'

import { isPathWithin } from '../../git/worktree.js'
import type { Logger } from '../../log.js'
import type { EngineRuntime, EngineRuntimeUnavailable } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import {
  ensureChatDir,
  ensureOpencodeFamilyDir,
  listChatMetas,
  loadChatState,
  patchChatMeta,
  removeChatFiles,
  writeChatMeta,
  type ChatMeta,
} from '../log.js'
import { isRecord } from '../wire.js'
import type { TaskArchiveInternalInput } from './taskArchive.js'
import {
  killChildGroup,
  makeInitialStages,
  runSetupScript,
  updateStageList,
  type InFlightCreate,
} from './taskSetupRunner.js'
import type { ChatManagerOpsContext, ChatManagerOptions } from './types.js'

export type { TaskArchiveInternalInput }

const MAX_COMPLETED_OPS = 200

export interface TaskOpHandlers {
  handleTaskCreate(body: unknown): Promise<TaskCreateResponse>
  handleTaskCancelSetup(body: unknown): Promise<{ cancelled: boolean }>
  handleTaskArchive(body: unknown): Promise<TaskArchiveResponse>
}

export function createTaskOpHandlers(
  ctx: ChatManagerOpsContext,
  archiveTask: (input: TaskArchiveInternalInput) => Promise<TaskArchiveResponse>,
): TaskOpHandlers {
  const { root, logger, now, notifyChatsChanged, listSummaryCache } = ctx
  const completedCreates = new Map<string, TaskCreateResponse>()
  const inFlightCreates = new Map<string, InFlightCreate>()

  function rememberCompleted(opId: string, result: TaskCreateResponse): void {
    completedCreates.set(opId, result)
    if (completedCreates.size > MAX_COMPLETED_OPS) {
      const oldest = completedCreates.keys().next().value
      if (oldest !== undefined) completedCreates.delete(oldest)
    }
  }

  function emitProgress(payload: BrokerEvtBody<'task.setupProgress'>): void {
    try {
      ctx.sink.sendTaskSetupProgress?.(payload)
    } catch (error) {
      logger.warn(`failed to emit task.setupProgress: ${(error as Error).message}`)
    }
  }

  async function handleTaskCreate(body: unknown): Promise<TaskCreateResponse> {
    if (!ctx.tasksAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.create 需要协商 tasks.v1')
    }
    const parsed = taskCreateBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid task.create body')
    }
    const input = parsed.data
    if (!(CHAT_ENGINES as readonly string[]).includes(input.engine)) {
      throw new ChatOpError('BAD_REQUEST', 'invalid task.create engine')
    }
    if (isSystemEngine(input.engine) && !ctx.systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${input.engine} 需要协商 engines.v2`)
    }
    if (ctx.git === undefined) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用')
    }

    const completed = completedCreates.get(input.opId)
    if (completed !== undefined) return completed
    const existing = inFlightCreates.get(input.opId)
    if (existing !== undefined) return existing.promise

    const git = ctx.git
    const controller = new AbortController()
    const entry: InFlightCreate = {
      promise: Promise.resolve() as unknown as Promise<TaskCreateResponse>,
      controller,
      cancelRequested: false,
      child: null,
    }

    const run = (async (): Promise<TaskCreateResponse> => {
      const projectPath = await ctx.resolveChatCwd(input.projectPath)
      const projectDefaults = await ctx.getProjectTaskDefaults?.(projectPath).catch(() => null)
      const setupCommand =
        input.setupCommand !== undefined
          ? input.setupCommand.trim()
          : (projectDefaults?.setupCommand?.trim() ?? '')
      const copyPatterns = input.copyPatterns ?? projectDefaults?.copyPatterns
      const mode: ChatMode = input.mode ?? defaultChatModeFor(input.engine as ChatEngine)
      if (!isChatModeFor(input.engine, mode)) {
        throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${input.engine}`)
      }

      let stages = makeInitialStages(setupCommand.length > 0)
      let currentBranch = input.branch
      let currentWorktreePath: string | undefined
      let createdWorktree: { path: string; branch: string; baseBranch: string } | null = null
      let createdChatId: string | null = null

      const pushProgress = (
        phase: BrokerEvtBody<'task.setupProgress'>['phase'],
        error?: string,
      ): void => {
        emitProgress({
          opId: input.opId,
          ...(createdChatId !== null ? { chatId: createdChatId } : {}),
          phase,
          stages,
          ...(currentBranch !== undefined ? { branch: currentBranch } : {}),
          ...(currentWorktreePath !== undefined ? { worktreePath: currentWorktreePath } : {}),
          ...(error !== undefined ? { error } : {}),
        })
      }

      pushProgress('running')

      try {
        const wt = await git.worktreeCreate(
          {
            root: projectPath,
            baseRef: input.baseRef,
            ...(input.branch !== undefined ? { branch: input.branch } : {}),
            ...(input.fetchRemote !== undefined ? { fetchRemote: input.fetchRemote } : {}),
            ...(copyPatterns !== undefined ? { copyPatterns } : {}),
          },
          {
            signal: controller.signal,
            onStage: (id, status, detail) => {
              if (id === 'checkout' && detail !== undefined) currentBranch = detail
              stages = updateStageList(stages, id, status, detail === undefined ? {} : { detail })
              pushProgress('running')
            },
          },
        )
        createdWorktree = { path: wt.path, branch: wt.branch, baseBranch: wt.baseBranch }
        currentBranch = wt.branch
        currentWorktreePath = wt.path

        if (setupCommand.length > 0) {
          if (controller.signal.aborted) {
            throw new ChatOpError('BAD_REQUEST', '已取消创建 Task')
          }
          stages = updateStageList(stages, 'setup-script', 'running', { detail: setupCommand })
          pushProgress('running')
          const scriptResult = await runSetupScript({
            command: setupCommand,
            cwd: wt.path,
            env: ctx.env,
            timeoutMs: ctx.setupScriptTimeoutMs,
            signal: controller.signal,
            onChild: child => {
              entry.child = child
            },
            onTail: tail => {
              stages = updateStageList(stages, 'setup-script', 'running', {
                detail: setupCommand,
                tail,
              })
              pushProgress('running')
            },
          })
          if (scriptResult.aborted || controller.signal.aborted) {
            throw new ChatOpError('BAD_REQUEST', '已取消创建 Task')
          }
          if (scriptResult.ok) {
            stages = updateStageList(stages, 'setup-script', 'done', {
              detail: setupCommand,
              tail: scriptResult.tail,
            })
          } else {
            const detail = scriptResult.timedOut
              ? '初始化脚本超时，已跳过继续启动 Agent'
              : `退出码 ${String(scriptResult.code)}，已跳过继续启动 Agent`
            stages = updateStageList(stages, 'setup-script', 'warning', {
              detail,
              tail: scriptResult.tail,
            })
          }
          pushProgress('running')
        }

        if (controller.signal.aborted) {
          throw new ChatOpError('BAD_REQUEST', '已取消创建 Task')
        }

        stages = updateStageList(stages, 'agent', 'running')
        pushProgress('running')

        const chatId = await ctx.allocateChatId()
        createdChatId = chatId
        const stamp = now().toISOString()
        const meta: ChatMeta = {
          chatId,
          engine: input.engine,
          cwd: wt.path,
          mode,
          kind: 'task',
          projectPath,
          worktree: {
            path: wt.path,
            branch: wt.branch,
            baseBranch: wt.baseBranch,
            managed: true,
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

        if (controller.signal.aborted) {
          throw new ChatOpError('BAD_REQUEST', '已取消创建 Task')
        }

        if (input.initialInput !== undefined) {
          const runtime = ctx.runtimeFor(chatId)
          await ctx.requestHost(runtime, 'send', {
            chatId,
            clientMessageId: input.initialInput.clientMessageId,
            input: {
              kind: 'prompt',
              text: input.initialInput.text,
              ...(input.initialInput.attachments !== undefined &&
              input.initialInput.attachments.length > 0
                ? { attachments: input.initialInput.attachments }
                : {}),
              ...(input.initialInput.mentions !== undefined &&
              input.initialInput.mentions.length > 0
                ? { mentions: input.initialInput.mentions }
                : {}),
            },
            clientProto: 3,
          })
        }

        stages = updateStageList(stages, 'agent', 'done')
        pushProgress('done')
        listSummaryCache.delete(chatId)
        notifyChatsChanged()

        const result: TaskCreateResponse = {
          chatId,
          worktree: {
            path: wt.path,
            branch: wt.branch,
            baseBranch: wt.baseBranch,
          },
        }
        rememberCompleted(input.opId, result)
        return result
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
          createdChatId = null
        }
        if (createdWorktree !== null) {
          await git
            .worktreeRemove({ root: projectPath, path: createdWorktree.path, force: true })
            .catch(() => undefined)
          await rm(createdWorktree.path, { recursive: true, force: true }).catch(() => undefined)
          await git
            .branchDelete({ root: projectPath, branch: createdWorktree.branch, force: true })
            .catch(() => undefined)
        }
        stages = stages.map(stage =>
          stage.status === 'running' ? { ...stage, status: 'failed' } : stage,
        )
        const cancelled = entry.cancelRequested || controller.signal.aborted
        const msg = error instanceof Error ? error.message : String(error)
        emitProgress({
          opId: input.opId,
          phase: cancelled ? 'cancelled' : 'failed',
          stages,
          ...(currentBranch !== undefined ? { branch: currentBranch } : {}),
          ...(currentWorktreePath !== undefined ? { worktreePath: currentWorktreePath } : {}),
          error: cancelled ? '已取消创建并回滚 Worktree' : msg,
        })
        throw error
      } finally {
        inFlightCreates.delete(input.opId)
      }
    })()

    entry.promise = run
    inFlightCreates.set(input.opId, entry)
    return run
  }

  async function handleTaskCancelSetup(body: unknown): Promise<{ cancelled: boolean }> {
    if (!ctx.tasksAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.cancelSetup 需要协商 tasks.v1')
    }
    const parsed = taskCancelSetupBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid task.cancelSetup body')
    }
    const entry = inFlightCreates.get(parsed.data.opId)
    if (entry === undefined) return { cancelled: false }
    entry.cancelRequested = true
    entry.controller.abort()
    killChildGroup(entry.child)
    return { cancelled: true }
  }

  async function handleTaskArchive(body: unknown): Promise<TaskArchiveResponse> {
    if (!ctx.tasksAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.archive 需要协商 tasks.v1')
    }
    if (!isRecord(body) || body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.archive 需要协商 chat.v3')
    }
    const parsed = taskArchiveBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid task.archive body')
    }
    return archiveTask({
      chatId: parsed.data.chatId,
      ...(parsed.data.force !== undefined ? { force: parsed.data.force } : {}),
      ...(parsed.data.archiveSubtasks !== undefined
        ? { archiveSubtasks: parsed.data.archiveSubtasks }
        : {}),
      ...(parsed.data.forceSubtasks !== undefined
        ? { forceSubtasks: parsed.data.forceSubtasks }
        : {}),
    })
  }

  return {
    handleTaskCreate,
    handleTaskCancelSetup,
    handleTaskArchive,
  }
}

export async function checkRunningChatInCheckout(options: {
  root: string
  checkoutRoot: string
  knownTurnStates: ReadonlyMap<string, string>
}): Promise<boolean> {
  const normRoot = resolve(options.checkoutRoot)
  const metas = await listChatMetas(options.root)
  for (const meta of metas) {
    if (meta.closedAt !== undefined || meta.archived === true) continue
    if (!isPathWithin(meta.cwd, normRoot)) continue
    const known = options.knownTurnStates.get(meta.chatId)
    if (known === 'running') return true
    if (known === undefined) {
      const { state } = await loadChatState(options.root, meta)
      if (state.turnState === 'running') return true
    }
  }
  return false
}

export async function syncWorktreeBranchMeta(options: {
  root: string
  worktreePath: string
  branch: string | null
  now: () => Date
  listSummaryCache: Map<string, unknown>
  notifyChatsChanged: () => void
}): Promise<void> {
  if (options.branch === null || options.branch.length === 0) return
  const normPath = resolve(options.worktreePath)
  const metas = await listChatMetas(options.root)
  let updated = false
  for (const meta of metas) {
    if (meta.kind !== 'task' || meta.archived === true || meta.worktree === undefined) continue
    if (meta.worktree.cleanedAt !== undefined) continue
    if (resolve(meta.worktree.path) !== normPath) continue
    if (meta.worktree.branch === options.branch) continue
    const nextWorktree = { ...meta.worktree, branch: options.branch }
    const updatedAt = options.now().toISOString()
    await patchChatMeta(options.root, meta.chatId, { worktree: nextWorktree, updatedAt })
    options.listSummaryCache.delete(meta.chatId)
    updated = true
  }
  if (updated) options.notifyChatsChanged()
}

export async function applyTaskRuntimePatch(
  meta: ChatMeta,
  resolved: EngineRuntime | { unavailable: EngineRuntimeUnavailable } | null,
  resolver: ChatManagerOptions['resolveTaskRuntimePatch'],
  logger: Logger,
): Promise<EngineRuntime | { unavailable: EngineRuntimeUnavailable } | null> {
  if (resolved === null || 'unavailable' in resolved || meta.kind !== 'task' || resolver === undefined) {
    return resolved
  }
  const patch = await resolver(meta).catch(error => {
    logger.warn(`failed to resolve task runtime patch: ${(error as Error).message}`)
    return null
  })
  if (patch === null) return resolved
  const mergedDirs = [...(resolved.extraPathDirs ?? []), ...(patch.extraPathDirs ?? [])]
  return {
    ...resolved,
    env: { ...resolved.env, ...patch.env },
    ...(mergedDirs.length > 0 ? { extraPathDirs: mergedDirs } : {}),
  }
}
