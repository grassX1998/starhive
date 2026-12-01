import { spawn, type ChildProcess } from 'node:child_process'
import { lstat, rm } from 'node:fs/promises'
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
  type TaskSetupStage,
  type TaskSetupStageId,
  type TaskSetupStageStatus,
} from '@starhive/protocol'

import { isPathWithin } from '../../git/worktree.js'
import { TmuxSessionNotFoundError } from '../../tmux.js'
import { ChatOpError } from '../errors.js'
import {
  ensureChatDir,
  ensureOpencodeFamilyDir,
  listChatMetas,
  readChatMeta,
  removeChatFiles,
  writeChatMeta,
  type ChatMeta,
} from '../log.js'
import { isRecord } from '../wire.js'
import type { EngineRuntime, EngineRuntimeUnavailable } from '../contracts.js'
import type { Logger } from '../../log.js'
import type { ChatManagerOpsContext, ChatManagerOptions } from './types.js'
import { loadChatState } from '../log.js'

const MAX_COMPLETED_OPS = 200
const MAX_SCRIPT_TAIL_LINES = 4

interface InFlightCreate {
  promise: Promise<TaskCreateResponse>
  controller: AbortController
  cancelRequested: boolean
  child: ChildProcess | null
}

function makeInitialStages(hasSetupCommand: boolean): TaskSetupStage[] {
  return [
    { id: 'fetch', status: 'pending' },
    { id: 'checkout', status: 'pending' },
    { id: 'files', status: 'pending' },
    { id: 'setup-script', status: hasSetupCommand ? 'pending' : 'skipped' },
    { id: 'agent', status: 'pending' },
  ]
}

function updateStageList(
  stages: TaskSetupStage[],
  id: TaskSetupStageId,
  status: TaskSetupStageStatus,
  extra: { detail?: string; tail?: string[] } = {},
): TaskSetupStage[] {
  return stages.map(stage => {
    if (stage.id !== id) return stage
    return {
      id,
      status,
      ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
      ...(extra.tail !== undefined && extra.tail.length > 0 ? { tail: extra.tail } : {}),
    }
  })
}

function appendTailLines(current: string[], chunk: string): string[] {
  const next = [...current]
  for (const rawLine of chunk.split(/\r?\n/)) {
    const line = rawLine.trimEnd().slice(0, 1000)
    if (line.trim().length === 0) continue
    next.push(line)
  }
  if (next.length <= MAX_SCRIPT_TAIL_LINES) return next
  return next.slice(-MAX_SCRIPT_TAIL_LINES)
}

function killChildGroup(child: ChildProcess | null): void {
  if (child === null || child.pid === undefined) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
}

async function runSetupScript(options: {
  command: string
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  signal: AbortSignal
  onChild: (child: ChildProcess | null) => void
  onTail: (tail: string[]) => void
}): Promise<{ ok: boolean; code: number | null; timedOut: boolean; aborted: boolean; tail: string[] }> {
  const shell = options.env.SHELL !== undefined && options.env.SHELL.length > 0 ? options.env.SHELL : '/bin/sh'
  return new Promise(resolvePromise => {
    let tail: string[] = []
    let timedOut = false
    let aborted = false
    let settled = false

    const child = spawn(shell, ['-lc', options.command], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    options.onChild(child)

    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      options.onChild(null)
      resolvePromise({
        ok: code === 0 && !timedOut && !aborted,
        code,
        timedOut,
        aborted,
        tail,
      })
    }

    const onAbort = (): void => {
      aborted = true
      killChildGroup(child)
    }
    if (options.signal.aborted) {
      onAbort()
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = setTimeout(() => {
      timedOut = true
      killChildGroup(child)
    }, Math.max(100, options.timeoutMs))
    timer.unref?.()

    const handleChunk = (buf: Buffer): void => {
      const updated = appendTailLines(tail, buf.toString('utf8'))
      if (updated !== tail) {
        tail = updated
        options.onTail(tail)
      }
    }

    child.stdout?.on('data', handleChunk)
    child.stderr?.on('data', handleChunk)
    child.on('error', error => {
      tail = appendTailLines(tail, error.message)
      finish(1)
    })
    child.on('close', code => {
      finish(code)
    })
  })
}

export interface TaskArchiveInternalInput {
  chatId: string
  force?: boolean
  archiveSubtasks?: boolean
  forceSubtasks?: boolean
}

export interface TaskOpHandlers {
  handleTaskCreate(body: unknown): Promise<TaskCreateResponse>
  handleTaskCancelSetup(body: unknown): Promise<{ cancelled: boolean }>
  handleTaskArchive(body: unknown): Promise<TaskArchiveResponse>
  archiveTaskInternal(input: TaskArchiveInternalInput): Promise<TaskArchiveResponse>
}

export function createTaskOpHandlers(
  ctx: ChatManagerOpsContext,
  closeChatInternal: (chatId: string) => Promise<void>,
  archiveSubtaskLocal?: (body: unknown) => Promise<TaskArchiveResponse>,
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
              ...(input.initialInput.attachments !== undefined && input.initialInput.attachments.length > 0
                ? { attachments: input.initialInput.attachments }
                : {}),
              ...(input.initialInput.mentions !== undefined && input.initialInput.mentions.length > 0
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
          await ctx.launcher.stop(createdChatId).catch(() => undefined)
          await ctx.closeServer(ctx.runtimeFor(createdChatId), true).catch(() => undefined)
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

  async function archiveTaskInternal(
    input: TaskArchiveInternalInput,
  ): Promise<TaskArchiveResponse> {
    const meta = await ctx.requireMeta(input.chatId)
    if (meta.kind !== 'task' || meta.worktree === undefined) {
      throw new ChatOpError('BAD_REQUEST', '普通 Session 请使用 chat.archive')
    }
    if (ctx.git === undefined) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用')
    }
    const git = ctx.git
    const worktreePath = meta.worktree.path

    return ctx.withCwdLock(worktreePath, async (): Promise<TaskArchiveResponse> => {
      const latest = await ctx.requireMeta(input.chatId)
      const wt = latest.worktree
      if (latest.kind !== 'task' || wt === undefined) {
        throw new ChatOpError('BAD_REQUEST', '普通 Session 请使用 chat.archive')
      }
      if (latest.archived === true) {
        const cleaned = wt.cleanedAt !== undefined
        return {
          archived: true,
          reason: latest.archiveReason ?? 'merged',
          cleanup: {
            worktreeRemoved: cleaned,
            branchDeleted: cleaned,
            terminalsKilled: 0,
            sharedByOthers: false,
          },
        }
      }

      const projectRoot = latest.projectPath ?? resolve(wt.path)
      const wtExists = await lstat(wt.path)
        .then(() => true)
        .catch(() => false)
      const checkRoot = wtExists ? wt.path : projectRoot

      // 若 worktree 内外部切换过分支，先轻量同步最新 worktree.branch，避免沿用旧分支检查远端与合并状态
      let activeLatest = latest
      let activeWt = wt
      if (wtExists) {
        if (git.syncBranch !== undefined) {
          await git.syncBranch(wt.path).catch(() => null)
        } else {
          await git.status({ root: wt.path }).catch(() => null)
        }
        const refreshed = await readChatMeta(root, latest.chatId)
        if (refreshed?.worktree !== undefined) {
          activeLatest = refreshed
          activeWt = refreshed.worktree
        }
      }

      let remoteMerged = false
      let remoteInfo: Awaited<ReturnType<NonNullable<typeof ctx.checkRemoteMerged>>> = null
      if (input.force !== true && ctx.checkRemoteMerged !== undefined) {
        const timeoutMs = Math.max(50, ctx.archiveRemoteCheckTimeoutMs)
        let timer: NodeJS.Timeout | undefined
        try {
          remoteInfo = await Promise.race([
            ctx.checkRemoteMerged(activeLatest).catch(() => null),
            new Promise<null>(resolveTimeout => {
              timer = setTimeout(() => resolveTimeout(null), timeoutMs)
              timer.unref?.()
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
        remoteMerged = remoteInfo?.merged === true
      }

      if (input.force !== true) {
        const localCheck = await git.mergeCheck({
          root: checkRoot,
          branch: activeWt.branch,
          baseRef: activeWt.baseBranch,
        })
        // Worktree 目录已不存在时，不得把主仓未提交改动误算成该 Worktree 的脏文件
        const dirtyFiles = wtExists ? localCheck.dirtyFiles : 0
        const merged =
          remoteMerged ||
          (!wtExists && localCheck.headSha === null) ||
          (localCheck.isAncestor && dirtyFiles === 0)
        if (!merged) {
          return {
            archived: false,
            blocked: {
              reason: 'not_merged',
              branch: activeWt.branch,
              baseBranch: activeWt.baseBranch,
              dirtyFiles,
              unpushedCommits: localCheck.unpushedCommits,
              ...(remoteInfo?.prState !== undefined ? { prState: remoteInfo.prState } : {}),
              ...(remoteInfo?.prUrl !== undefined ? { prUrl: remoteInfo.prUrl } : {}),
              ...(remoteInfo?.ciState !== undefined ? { ciState: remoteInfo.ciState } : {}),
            },
          }
        }
      }

      const allMetas = await listChatMetas(root)
      const normalizedWtPath = resolve(activeWt.path)
      const sharedByOthers = allMetas.some(
        other =>
          other.chatId !== activeLatest.chatId &&
          other.archived !== true &&
          other.worktree !== undefined &&
          other.worktree.cleanedAt === undefined &&
          resolve(other.worktree.path) === normalizedWtPath,
      )

      await closeChatInternal(activeLatest.chatId)

      // 自动级联回收关联 Subtask（同节点本地直调 + 跨节点经 ClusterTransport 调 subtask.archive，幂等）。
      const archivedSubtaskReasons = new Map<string, 'merged' | 'abandoned'>()
      if (input.archiveSubtasks !== false) {
        const selfNodeId = ctx.selfNodeId ?? 'local'
        const targets = new Map<string, { nodeId: string; chatId: string }>()
        for (const edge of activeLatest.subtasks ?? []) {
          if (edge.snapshot?.archived === true) continue
          targets.set(`${edge.target.nodeId}\u0000${edge.target.chatId}`, {
            nodeId: edge.target.nodeId,
            chatId: edge.target.chatId,
          })
        }
        // 反熵兜底：同时扫描本节点上归属该父 Task 但未归档的子任务入边。
        for (const other of allMetas) {
          if (other.chatId === activeLatest.chatId || other.archived === true) continue
          if (
            other.parentTask?.parent.nodeId === selfNodeId &&
            other.parentTask?.parent.chatId === activeLatest.chatId
          ) {
            const key = `${selfNodeId}\u0000${other.chatId}`
            if (!targets.has(key)) {
              targets.set(key, { nodeId: selfNodeId, chatId: other.chatId })
            }
          }
        }
        const allowForceSubtasks = input.force === true || input.forceSubtasks === true
        if (targets.size > 0) {
          await Promise.all(
            [...targets.entries()].map(async ([coord, target]) => {
              const invoke = async (forceSub: boolean): Promise<TaskArchiveResponse | null> => {
                const subBody = {
                  chatId: target.chatId,
                  parentNodeId: selfNodeId,
                  parentChatId: activeLatest.chatId,
                  ...(forceSub ? { force: true } : {}),
                }
                if (target.nodeId === selfNodeId) {
                  if (archiveSubtaskLocal === undefined) return null
                  return archiveSubtaskLocal(subBody)
                }
                if (ctx.callClusterNode === undefined) return null
                return (await ctx.callClusterNode(
                  target.nodeId,
                  'subtask.archive',
                  subBody,
                )) as TaskArchiveResponse
              }
              try {
                let subRes: TaskArchiveResponse | null = null
                try {
                  subRes = await invoke(false)
                } catch (firstError) {
                  const isBusy =
                    (firstError instanceof ChatOpError && firstError.code === 'CHAT_BUSY') ||
                    (typeof firstError === 'object' &&
                      firstError !== null &&
                      (firstError as { code?: string }).code === 'CHAT_BUSY')
                  if (isBusy && allowForceSubtasks) {
                    subRes = await invoke(true)
                  } else {
                    throw firstError
                  }
                }
                if (subRes !== null && !subRes.archived && allowForceSubtasks) {
                  subRes = await invoke(true)
                }
                if (subRes?.archived === true) {
                  archivedSubtaskReasons.set(coord, subRes.reason)
                }
              } catch (error) {
                const isNotFound =
                  (error instanceof ChatOpError && error.code === 'NOT_FOUND') ||
                  (typeof error === 'object' &&
                    error !== null &&
                    (error as { code?: string }).code === 'NOT_FOUND')
                if (isNotFound) {
                  archivedSubtaskReasons.set(coord, 'abandoned')
                } else {
                  logger.warn(
                    `failed to auto-archive subtask ${target.nodeId}:${target.chatId} for parent ${activeLatest.chatId}: ${(error as Error).message}`,
                  )
                }
              }
            }),
          )
        }
      }

      let terminalsKilled = 0
      let worktreeRemoved = false
      let branchDeleted = false

      if (!sharedByOthers && activeWt.managed && activeWt.cleanedAt === undefined) {
        if (ctx.tmux !== undefined) {
          const sessions = await ctx.tmux.list().catch(() => [])
          for (const session of sessions) {
            if (!isPathWithin(session.cwd, normalizedWtPath)) continue
            try {
              await ctx.tmux.kill(session.name)
              terminalsKilled += 1
            } catch (error) {
              if (!(error instanceof TmuxSessionNotFoundError)) {
                logger.warn(`failed to kill worktree terminal ${session.name}: ${(error as Error).message}`)
              }
            }
          }
        }

        const forceCleanup = input.force === true || remoteMerged
        await git.worktreeRemove({
          root: projectRoot,
          path: activeWt.path,
          force: forceCleanup,
        })
        worktreeRemoved = true

        if (activeWt.branch !== activeWt.baseBranch) {
          try {
            // 归档门禁已按本地基线与远端跟踪基线完成合并校验（或已显式 force/remoteMerged）；
            // 主仓本地 HEAD 可能落后于 origin/<base>，若用 -d 会误报未合并并导致半归档残留，此处统一 -D 清理。
            await git.branchDelete({
              root: projectRoot,
              branch: activeWt.branch,
              force: true,
            })
            branchDeleted = true
          } catch (error) {
            if (
              error instanceof ChatOpError ||
              (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'NOT_FOUND')
            ) {
              branchDeleted = false
            } else {
              throw error
            }
          }
        }
      }

      const stamp = now().toISOString()
      const reason = input.force === true ? 'abandoned' : 'merged'
      const afterClose = (await readChatMeta(root, latest.chatId)) ?? latest
      afterClose.archived = true
      afterClose.archiveReason = reason
      if (afterClose.closedAt === undefined) afterClose.closedAt = stamp
      afterClose.updatedAt = stamp
      if (!sharedByOthers && wt.managed && afterClose.worktree !== undefined) {
        afterClose.worktree = {
          ...afterClose.worktree,
          cleanedAt: afterClose.worktree.cleanedAt ?? stamp,
        }
      }
      if (
        archivedSubtaskReasons.size > 0 &&
        afterClose.subtasks !== undefined &&
        afterClose.subtasks.length > 0
      ) {
        afterClose.subtasks = afterClose.subtasks.map(edge => {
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
      await writeChatMeta(root, afterClose)
      listSummaryCache.delete(latest.chatId)

      // 同节点父 Task 同步回写子任务出边快照，避免父任务仍把已归档子任务视为未归档。
      const parentRef = afterClose.parentTask?.parent
      if (parentRef !== undefined && parentRef.nodeId === (ctx.selfNodeId ?? 'local')) {
        try {
          const parentMeta = await readChatMeta(root, parentRef.chatId)
          if (parentMeta?.subtasks !== undefined && parentMeta.subtasks.length > 0) {
            let changed = false
            const nextSubtasks = parentMeta.subtasks.map(edge => {
              const matches =
                edge.linkId === afterClose.parentTask?.linkId ||
                (edge.target.nodeId === parentRef.nodeId && edge.target.chatId === afterClose.chatId)
              if (!matches) return edge
              changed = true
              return {
                ...edge,
                snapshot: {
                  ...edge.snapshot,
                  archived: true,
                  ...(reason === 'merged' ? { merged: true } : {}),
                  updatedAt: stamp,
                },
              }
            })
            if (changed) {
              await writeChatMeta(root, {
                ...parentMeta,
                subtasks: nextSubtasks,
                updatedAt: stamp,
              })
              listSummaryCache.delete(parentMeta.chatId)
            }
          }
        } catch (error) {
          logger.warn(
            `failed to sync archived subtask snapshot to parent ${parentRef.chatId}: ${(error as Error).message}`,
          )
        }
      }

      notifyChatsChanged()

      return {
        archived: true,
        reason,
        cleanup: {
          worktreeRemoved,
          branchDeleted,
          terminalsKilled,
          sharedByOthers,
        },
      }
    })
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
    return archiveTaskInternal({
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
    archiveTaskInternal,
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
    meta.worktree = { ...meta.worktree, branch: options.branch }
    meta.updatedAt = options.now().toISOString()
    await writeChatMeta(options.root, meta)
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
