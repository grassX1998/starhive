import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
  CHAT_ENGINES, defaultChatModeFor, deriveDefaultRecyclePolicy, isChatModeFor,
  taskArchiveBodySchema, taskCancelSetupBodySchema, taskCreateBodySchema,
  type BrokerEvtBody, type ChatEngine, type ChatMode, type ChatTaskWorkspace, type ProjectVcsKind,
  type TaskArchiveResponse, type TaskCreateResponse, type TaskWorkspaceMode,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { cleanupScopeAttachments } from '../attachmentGc.js'
import { prepareChatAttachments } from '../attachments.js'
import type { EngineRuntime, EngineRuntimeUnavailable } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import { ensureChatDir, removeChatFiles, writeChatMeta, type ChatMeta } from '../log.js'
import { createCopyWorkspace, removeCopyWorkspace, saveCopyBaseManifest } from '../storage/copyWorkspace.js'
import { captureNonGitBaseline, cleanupNonGitSnapshot } from '../storage/nonGitSnapshot.js'
import { acquireInplaceLease, DEFAULT_PENDING_META_GRACE_MS, releaseInplaceLease } from '../storage/workspaceLease.js'
import { buildTaskWorktreeCreateInput, buildWorktreeTaskWorkspace, shouldUseReadonlyDetachedWorktree } from './readonlyWorktree.js'
import type { TaskArchiveInternalInput } from './taskArchive.js'
import { buildInplaceBranchHealth, resolveEffectiveSetupCommand, resolveTaskCreateGovernance } from './taskGovernance.js'
import { createOrchestratorTask } from './taskOrchestratorOps.js'
import { killChildGroup, makeInitialStages, runSetupScript, updateStageList, type InFlightCreate } from './taskSetupRunner.js'
import type { ChatManagerOpsContext, ChatManagerOptions } from './types.js'

export type { TaskArchiveInternalInput }

const MAX_COMPLETED_OPS = 200
const CANCEL_SETUP_WAIT_TIMEOUT_MS = 15_000

export interface TaskOpHandlers {
  handleTaskCreate(body: unknown): Promise<TaskCreateResponse>
  handleTaskCancelSetup(body: unknown): Promise<{ cancelled: boolean }>
  handleTaskArchive(body: unknown): Promise<TaskArchiveResponse>
  cancelAllInFlight(): Promise<void>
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
    if (input.engine === 'agy' && !ctx.systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${input.engine} 需要协商 engines.v2`)
    }
    const gov = resolveTaskCreateGovernance(input)
    if ((gov.effectiveReadonly || gov.isTainted) && (input.setupCommand?.trim().length ?? 0) > 0) {
      throw new ChatOpError('BAD_REQUEST', '只读或外部不可信来源任务禁止执行 setupCommand')
    }
    if (ctx.git === undefined && gov.requestedMode === 'worktree') {
      throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用')
    }

    const completed = completedCreates.get(input.opId)
    if (completed !== undefined) return completed
    const existing = inFlightCreates.get(input.opId)
    if (existing !== undefined) return existing.promise

    if (input.taskKind === 'orchestrator') {
      return createOrchestratorTask({ ctx, emitProgress, rememberCompleted }, input)
    }

    const git = ctx.git
    const worktreesDir = ctx.worktreesDir ?? join(root, 'worktrees')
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
      const copyPatterns = input.copyPatterns ?? projectDefaults?.copyPatterns
      const mode: ChatMode = input.mode ?? defaultChatModeFor(input.engine as ChatEngine)
      if (!isChatModeFor(input.engine, mode)) {
        throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${input.engine}`)
      }

      // 1. 探测项目 VCS 画像并推导工作区隔离模式（保持对无 inspectDirectory 旧 mock 的向后兼容）
      let vcsKind: ProjectVcsKind = 'git-remote'
      let inspectedDefaultBranch: string | undefined
      let inspectedDir: Awaited<ReturnType<NonNullable<NonNullable<typeof git>['inspectDirectory']>>> | undefined
      if (git?.inspectDirectory !== undefined) {
        inspectedDir = await git.inspectDirectory(projectPath)
        vcsKind = inspectedDir.vcsKind
        inspectedDefaultBranch = inspectedDir.defaultBranch
      } else if (git === undefined || input.workspaceMode === 'inplace' || input.workspaceMode === 'copy') {
        vcsKind = 'non-git'
      }

      const { effectiveIntent, effectiveReadonly, requestedMode, triggerOrigin, allowAutoMergeLocal, governanceMeta } = gov
      const isGitRepo = vcsKind === 'git-remote' || vcsKind === 'git-local'
      const branchHealth = isGitRepo ? buildInplaceBranchHealth(inspectedDir, now().toISOString()) : undefined
      const useReadonlyDetached = shouldUseReadonlyDetachedWorktree({
        isGitRepo,
        effectiveReadonly,
        requestedMode,
        ...(input.workspaceMode !== undefined ? { explicitWorkspaceMode: input.workspaceMode } : {}),
        isTainted: gov.isTainted,
        ...(branchHealth !== undefined ? { branchHealth } : {}),
        ...(input.recyclePolicy !== undefined ? { recyclePolicy: input.recyclePolicy } : {}),
        cronScout: input.cronScout === true,
      })
      const autoInplaceForIntent =
        requestedMode === 'auto' &&
        (effectiveIntent === 'explore' || effectiveIntent === 'plan' || effectiveIntent === 'ops')
      let resolvedMode: TaskWorkspaceMode = 'worktree'
      if (isGitRepo) {
        resolvedMode = useReadonlyDetached
          ? 'worktree'
          : requestedMode === 'inplace' || autoInplaceForIntent
            ? 'inplace'
            : 'worktree'
      } else if (vcsKind === 'git-empty') {
        if (input.emptyRepoStrategy === 'fail') {
          throw new ChatOpError(
            'BAD_REQUEST',
            '当前 Git 仓库尚无任何提交，请先创建初始提交或改用原地主目录模式',
          )
        }
        if (input.emptyRepoStrategy === 'init-commit' || requestedMode === 'worktree') {
          if (git?.initProject === undefined) {
            throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 初始化服务不可用')
          }
          const initRes = await git.initProject({ projectPath, createInitialCommit: true })
          vcsKind = 'git-local'
          inspectedDefaultBranch = initRes.defaultBranch
          resolvedMode = 'worktree'
        } else {
          resolvedMode = 'inplace'
        }
      } else {
        // non-git
        if (requestedMode === 'worktree') {
          throw new ChatOpError(
            'BAD_REQUEST',
            '当前目录不是 Git 仓库，请使用原地模式、副本隔离模式或先初始化 Git 仓库',
          )
        }
        const preferred =
          requestedMode === 'copy' ||
          (!autoInplaceForIntent &&
            requestedMode === 'auto' &&
            projectDefaults?.defaultTaskMode === 'copy')
        resolvedMode = preferred ? 'copy' : 'inplace'
      }

      if (resolvedMode === 'worktree' && git === undefined) {
        throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用')
      }

      const effectiveSetupCommand = resolveEffectiveSetupCommand({
        ...(input.setupCommand !== undefined ? { explicitSetupCommand: input.setupCommand } : {}),
        ...(projectDefaults?.setupCommand !== undefined ? { defaultSetupCommand: projectDefaults.setupCommand } : {}),
        effectiveReadonly, isTainted: gov.isTainted, resolvedMode, useReadonlyDetached,
      })
      let stages = makeInitialStages(effectiveSetupCommand.length > 0)
      let currentBranch = input.branch
      let currentWorktreePath: string | undefined
      let createdWorktree: {
        path: string
        branch: string
        baseBranch: string
        detached?: boolean
        headSha?: string
      } | null = null
      let createdCopyPath: string | null = null
      let acquiredLeaseChatId: string | null = null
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

      const assertNotCancelled = (aborted = false): void => {
        if (aborted || controller.signal.aborted || entry.cancelRequested) {
          throw new ChatOpError('BAD_REQUEST', '已取消创建 Task')
        }
      }

      pushProgress('running')

      try {
        let taskCwd = projectPath
        let workspace: ChatTaskWorkspace
        let copyManifestToSave: Awaited<ReturnType<typeof createCopyWorkspace>>['manifest'] | null =
          null

        if (resolvedMode === 'worktree') {
          const wtReq = buildTaskWorktreeCreateInput({
            projectPath,
            ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
            ...(inspectedDefaultBranch !== undefined ? { inspectedDefaultBranch } : {}),
            ...(input.branch !== undefined ? { branch: input.branch } : {}),
            vcsKind,
            ...(input.fetchRemote !== undefined ? { fetchRemote: input.fetchRemote } : {}),
            ...(copyPatterns !== undefined ? { copyPatterns } : {}),
            useReadonlyDetached,
          })
          const wt = await git!.worktreeCreate(wtReq, {
            signal: controller.signal,
            onStage: (id, status, detail) => {
              if (id === 'checkout' && detail !== undefined) currentBranch = detail
              stages = updateStageList(stages, id, status, detail === undefined ? {} : { detail })
              pushProgress('running')
            },
          })
          createdWorktree = {
            path: wt.path,
            branch: wt.branch,
            baseBranch: wt.baseBranch,
            ...(wt.detached === true ? { detached: true } : {}),
            ...(wt.headSha !== undefined ? { headSha: wt.headSha } : {}),
          }
          currentBranch = wt.branch
          currentWorktreePath = wt.path
          taskCwd = wt.path
          workspace = buildWorktreeTaskWorkspace({
            wt,
            vcsKind,
            effectiveReadonly,
            useReadonlyDetached,
            allowAutoMergeLocal,
            ...(input.autoMergeLocalStrategy !== undefined
              ? { autoMergeLocalStrategy: input.autoMergeLocalStrategy }
              : {}),
          })
        } else if (resolvedMode === 'copy') {
          stages = updateStageList(stages, 'fetch', 'skipped', { detail: '非 Git 目录' })
          stages = updateStageList(stages, 'checkout', 'skipped', { detail: '副本隔离模式' })
          stages = updateStageList(stages, 'files', 'running', { detail: '正在创建受控目录副本' })
          pushProgress('running')
          const created = await createCopyWorkspace(worktreesDir, projectPath, {
            root,
            ...(ctx.home !== undefined ? { home: ctx.home } : {}),
            ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}),
            ...(projectDefaults?.symlinkIgnoredDeps === true ? { symlinkIgnoredDeps: true } : {}),
          })
          createdCopyPath = created.copyPath
          copyManifestToSave = created.manifest
          currentWorktreePath = created.copyPath
          taskCwd = created.copyPath
          stages = updateStageList(stages, 'files', 'done', {
            detail: `已复制 ${Object.keys(created.manifest.files).length} 个文件`,
          })
          pushProgress('running')
          const allowAutoApplyCopy =
            effectiveIntent === 'execute' &&
            !effectiveReadonly &&
            (input.autoApplyCopy ?? projectDefaults?.autoApplyCopy ?? false) === true
          workspace = {
            mode: 'copy',
            rootPath: created.copyPath,
            vcsKind,
            ...(effectiveReadonly ? { readonly: true } : {}),
            ...(allowAutoApplyCopy ? { autoApplyCopy: true } : {}),
          }
        } else {
          // inplace 原地主目录执行（在 setupCommand 前原子占锁，消除 TOCTOU 并发双写）
          stages = updateStageList(stages, 'fetch', 'skipped', { detail: '原地目录模式' })
          stages = updateStageList(stages, 'checkout', 'skipped', { detail: '原地目录模式' })
          stages = updateStageList(stages, 'files', 'running', { detail: '获取目录写租约' })
          pushProgress('running')
          const preallocatedChatId = await ctx.allocateChatId()
          const preTitle = input.title?.trim().slice(0, 200)
          const pendingGraceMs =
            effectiveSetupCommand.length > 0
              ? ctx.setupScriptTimeoutMs + DEFAULT_PENDING_META_GRACE_MS
              : DEFAULT_PENDING_META_GRACE_MS
          const leaseRes = await acquireInplaceLease(root, projectPath, preallocatedChatId, {
            ...(effectiveReadonly ? { readonly: true } : {}),
            ...(input.allowSharedInplace !== undefined
              ? { allowShared: input.allowSharedInplace }
              : {}),
            pendingGraceMs,
            ...(preTitle !== undefined && preTitle.length > 0 ? { title: preTitle } : {}),
          })
          if (!leaseRes.acquired) {
            const holder = leaseRes.holders[0]
            throw new ChatOpError(
              'CONFLICT',
              `INPLACE_LOCKED:${holder?.chatId ?? 'unknown'}:${holder?.title ?? holder?.chatId ?? '活跃任务'}`,
            )
          }
          acquiredLeaseChatId = preallocatedChatId
          stages = updateStageList(stages, 'files', 'done', { detail: '使用项目主目录' })
          pushProgress('running')
          taskCwd = projectPath
          const inplaceBranchHealth =
            isGitRepo && (effectiveIntent === 'explore' || effectiveIntent === 'plan')
              ? branchHealth
              : undefined
          workspace = {
            mode: 'inplace',
            rootPath: projectPath,
            vcsKind,
            ...(effectiveReadonly ? { readonly: true } : {}),
            ...(input.allowSharedInplace === true ? { sharedInplace: true } : {}),
            ...(inplaceBranchHealth !== undefined ? { inplaceBranchHealth } : {}),
          }
        }

        if (effectiveSetupCommand.length > 0) {
          assertNotCancelled()
          stages = updateStageList(stages, 'setup-script', 'running', { detail: effectiveSetupCommand })
          pushProgress('running')
          const scriptResult = await runSetupScript({
            command: effectiveSetupCommand,
            cwd: taskCwd,
            env: ctx.env,
            timeoutMs: ctx.setupScriptTimeoutMs,
            signal: controller.signal,
            onChild: child => {
              entry.child = child
            },
            onTail: tail => {
              stages = updateStageList(stages, 'setup-script', 'running', {
                detail: effectiveSetupCommand,
                tail,
              })
              pushProgress('running')
            },
          })
          assertNotCancelled(scriptResult.aborted)
          if (scriptResult.ok) {
            stages = updateStageList(stages, 'setup-script', 'done', {
              detail: effectiveSetupCommand,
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

        assertNotCancelled()

        stages = updateStageList(stages, 'agent', 'running')
        pushProgress('running')

        const chatId = acquiredLeaseChatId ?? (await ctx.allocateChatId())
        createdChatId = chatId

        const stamp = now().toISOString()
        const trimmedTitle = input.title?.trim().slice(0, 200)
        const meta: ChatMeta = {
          chatId,
          ...(trimmedTitle !== undefined && trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
          engine: input.engine,
          cwd: taskCwd,
          mode,
          kind: 'task',
          projectPath,
          ...(createdWorktree !== null
            ? {
                worktree: {
                  path: createdWorktree.path,
                  branch: createdWorktree.branch,
                  baseBranch: createdWorktree.baseBranch,
                  managed: true,
                  ...(createdWorktree.detached === true ? { detached: true } : {}),
                  ...(createdWorktree.headSha !== undefined ? { headSha: createdWorktree.headSha } : {}),
                },
              }
            : {}),
          workspace,
          ...(input.orchestrator !== undefined ? { orchestrator: input.orchestrator } : {}),
          createdAt: stamp,
          updatedAt: stamp,
          configRev: 0,
          baseSeq: 0,
          hostInstances: [],
          pendingNativeConfirms: [],
          ...(input.cronScout === true ? { cronScout: true } : {}),
          ...(input.cronActionMode !== undefined ? { cronActionMode: input.cronActionMode } : {}),
          ...(input.deliveryOverride !== undefined ? { deliveryOverride: input.deliveryOverride } : {}),
          ...(triggerOrigin !== undefined ? { triggerOrigin } : {}),
          ...(gov.isTainted || input.taskIntent !== undefined ? { taskIntent: effectiveIntent } : {}),
          ...governanceMeta,
          recyclePolicy:
            input.recyclePolicy ??
            (input.cronScout === true && input.cronActionMode !== 'task'
              ? 'on_idle_grace'
              : deriveDefaultRecyclePolicy(effectiveIntent)),
        }
        await ensureChatDir(root, chatId)
        if (resolvedMode === 'inplace' && !effectiveReadonly && vcsKind === 'non-git') {
          const scanOpts = { ...(ctx.home !== undefined ? { homeDir: ctx.home } : {}), ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}) }
          await captureNonGitBaseline(root, chatId, projectPath, scanOpts).catch(err => {
            logger.warn(`failed to capture non-git baseline for ${chatId}: ${(err as Error).message}`)
          })
        } else if (resolvedMode === 'copy' && copyManifestToSave !== null) {
          await saveCopyBaseManifest(root, chatId, copyManifestToSave)
        }
        await writeChatMeta(root, meta)
        await ctx.ensureHost(chatId)

        assertNotCancelled()

        if (input.initialInput !== undefined) {
          const rawAttachments = input.initialInput.attachments
          const preparedAttachments =
            rawAttachments !== undefined && rawAttachments.length > 0
              ? await prepareChatAttachments(rawAttachments, {
                  ...(ctx.home !== undefined ? { home: ctx.home } : {}),
                  ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}),
                })
              : undefined
          const runtime = ctx.runtimeFor(chatId)
          await ctx.requestHost(runtime, 'send', {
            chatId,
            clientMessageId: input.initialInput.clientMessageId,
            input: {
              kind: 'prompt',
              text: input.initialInput.text,
              ...(preparedAttachments !== undefined && preparedAttachments.length > 0
                ? { attachments: preparedAttachments }
                : {}),
              ...(input.initialInput.mentions !== undefined &&
              input.initialInput.mentions.length > 0
                ? { mentions: input.initialInput.mentions }
                : {}),
            },
            clientProto: 3,
          })
        }

        assertNotCancelled()

        stages = updateStageList(stages, 'agent', 'done')
        pushProgress('done')
        listSummaryCache.delete(chatId)
        notifyChatsChanged()

        const result: TaskCreateResponse = {
          chatId,
          ...(createdWorktree !== null ? { worktree: createdWorktree } : {}),
          workspace,
          ...(workspace.baseCommitSha !== undefined ? { baseCommitSha: workspace.baseCommitSha } : {}),
        }
        rememberCompleted(input.opId, result)
        return result
      } catch (error) {
        if (acquiredLeaseChatId !== null) {
          await releaseInplaceLease(root, projectPath, acquiredLeaseChatId).catch(() => undefined)
          await cleanupNonGitSnapshot(root, acquiredLeaseChatId).catch(() => undefined)
        }
        if (createdChatId !== null) {
          const runtime = ctx.runtimes.get(createdChatId)
          if (runtime !== undefined) runtime.stopping = true
          await ctx.launcher.stop(createdChatId).catch(() => undefined)
          if (runtime !== undefined) {
            await ctx.closeServer(runtime, true).catch(() => undefined)
            ctx.runtimes.delete(createdChatId)
          }
          await removeChatFiles(root, createdChatId).catch(() => undefined)
          await cleanupScopeAttachments(createdChatId, {
            ...(ctx.home !== undefined ? { home: ctx.home } : {}),
            logger,
          }).catch(() => undefined)
          listSummaryCache.delete(createdChatId); notifyChatsChanged(); createdChatId = null
        }
        if (createdWorktree !== null && git !== undefined) {
          await git
            .worktreeRemove({ root: projectPath, path: createdWorktree.path, force: true })
            .catch(() => undefined)
          await rm(createdWorktree.path, { recursive: true, force: true }).catch(() => undefined)
          if (createdWorktree.detached !== true) {
            await git
              .branchDelete({ root: projectPath, branch: createdWorktree.branch, force: true })
              .catch(() => undefined)
          }
        }
        if (createdCopyPath !== null) {
          await removeCopyWorkspace(root, null, worktreesDir, createdCopyPath).catch(
            () => undefined,
          )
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
          error: cancelled ? '已取消创建并回滚工作区' : msg,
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
    if (!ctx.tasksAllowed()) throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.cancelSetup 需要协商 tasks.v1')
    const parsed = taskCancelSetupBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid task.cancelSetup body')
    const entry = inFlightCreates.get(parsed.data.opId)
    if (entry === undefined) return { cancelled: false }
    entry.cancelRequested = true
    entry.controller.abort()
    killChildGroup(entry.child)
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        entry.promise.catch(() => undefined),
        new Promise<void>(resolve => { timer = setTimeout(resolve, CANCEL_SETUP_WAIT_TIMEOUT_MS); timer.unref?.() }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (inFlightCreates.get(parsed.data.opId) === entry) {
      logger.warn(`task.cancelSetup timed out waiting for rollback of opId=${parsed.data.opId}`)
      return { cancelled: false }
    }
    return { cancelled: true }
  }

  async function handleTaskArchive(body: unknown): Promise<TaskArchiveResponse> {
    if (!ctx.tasksAllowed()) throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.archive 需要协商 tasks.v1')
    const parsed = taskArchiveBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid task.archive body')
    return archiveTask({
      chatId: parsed.data.chatId,
      ...(parsed.data.force !== undefined ? { force: parsed.data.force } : {}),
      ...(parsed.data.archiveSubtasks !== undefined ? { archiveSubtasks: parsed.data.archiveSubtasks } : {}),
      ...(parsed.data.forceSubtasks !== undefined ? { forceSubtasks: parsed.data.forceSubtasks } : {}),
      ...(parsed.data.archiveChildren !== undefined ? { archiveChildren: parsed.data.archiveChildren } : {}),
      ...(parsed.data.forceChildren !== undefined ? { forceChildren: parsed.data.forceChildren } : {}),
      ...(parsed.data.archiveOwnerPlan !== undefined ? { archiveOwnerPlan: parsed.data.archiveOwnerPlan } : {}),
      ...(parsed.data.keepBranch !== undefined ? { keepBranch: parsed.data.keepBranch } : {}),
      ...(parsed.data.rollbackChanges !== undefined ? { rollbackChanges: parsed.data.rollbackChanges } : {}),
      ...(parsed.data.dismissFindingPermanently !== undefined ? { dismissFindingPermanently: parsed.data.dismissFindingPermanently } : {}),
      ...(parsed.data.dismissFindingReason !== undefined ? { dismissFindingReason: parsed.data.dismissFindingReason } : {}),
      ...(parsed.data.origin !== undefined ? { origin: parsed.data.origin } : {}),
    })
  }

  async function cancelAllInFlight(): Promise<void> {
    const entries = [...inFlightCreates.values()]
    for (const entry of entries) {
      entry.cancelRequested = true
      entry.controller.abort()
      killChildGroup(entry.child)
    }
    await Promise.allSettled(entries.map(entry => entry.promise))
  }

  return {
    handleTaskCreate,
    handleTaskCancelSetup,
    handleTaskArchive,
    cancelAllInFlight,
  }
}

export { checkRunningChatInCheckout, syncWorktreeBranchMeta } from './readonlyWorktree.js'

export async function applyTaskRuntimePatch(
  meta: ChatMeta,
  resolved: EngineRuntime | { unavailable: EngineRuntimeUnavailable } | null,
  resolver: ChatManagerOptions['resolveTaskRuntimePatch'],
  logger: Logger,
): Promise<EngineRuntime | { unavailable: EngineRuntimeUnavailable } | null> {
  if (resolved === null || 'unavailable' in resolved || resolver === undefined) {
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
    ...(patch.taskProjectMemoryIndex !== undefined && patch.taskProjectMemoryIndex.length > 0
      ? { taskProjectMemoryIndex: patch.taskProjectMemoryIndex }
      : {}),
  }
}
