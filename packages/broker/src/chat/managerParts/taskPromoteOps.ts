import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import {
  deriveDefaultRecyclePolicy,
  deriveTaskDeliveryMode,
  hasInplaceBranchDrift,
  resolveEffectiveDeliveryPolicy,
  taskPromoteWorkspaceBodySchema,
  type ChatSummary,
  type ChatTaskWorkspace,
  type ChatWorkspacePromotedEvent,
  type InplaceBranchHealth,
  type ProjectVcsKind,
  type TaskIntent,
  type TaskPromoteWorkspaceResponse,
} from '@starhive/protocol'

import { GitError, type GitDirtyInspection, type GitManager } from '../../git/runner.js'
import { ChatOpError } from '../errors.js'
import {
  appendChatEvent,
  loadChatState,
  readChatMeta,
  readMissionLedger,
  withChatMetaLock,
} from '../log.js'
import { patchChatMetaAndInvalidate } from './runtimeLifecycle.js'
import {
  createCopyWorkspace,
  evaluateCopyEligibility,
  removeCopyWorkspace,
  saveCopyBaseManifest,
} from '../storage/copyWorkspace.js'
import { captureNonGitBaseline, cleanupNonGitSnapshot } from '../storage/nonGitSnapshot.js'
import { acquireInplaceLease, releaseInplaceLease } from '../storage/workspaceLease.js'
import { InplaceWorkspaceDriver } from '../workspace/driver.js'
import { markHostInstancesEnded, waitForHostLockCleared } from './hostRuntimeDelivery.js'
import { isReadonlyDetachedWorktree } from './readonlyWorktree.js'
import {
  assertTaintedTaskHumanConfirmed,
  buildInplaceBranchHealth,
  isTaintedTaskSource,
  markFindingAdopted,
} from './taskGovernance.js'
import {
  isChatInactive,
  runWithChatLifecycleLock,
  withInFlightTaskMutation,
} from './taskLifecycleGuard.js'
import { buildHandoffPrompt } from './taskPromoteHandoff.js'
import { runSetupScript } from './taskSetupRunner.js'
import type { ChatManagerOpsContext } from './types.js'

async function inspectDirtyState(git: GitManager, projectPath: string): Promise<GitDirtyInspection> {
  if (git.inspectDirtyWorkingTree !== undefined) return git.inspectDirtyWorkingTree(projectPath)
  const status = await git.status({ root: projectPath })
  return {
    dirty: status.changes.length > 0,
    dirtyFiles: status.changes.length,
    samplePaths: status.changes.slice(0, 20).map(c => c.path),
  }
}

async function runPromoteSetupScript(
  ctx: ChatManagerOpsContext,
  chatId: string,
  label: string,
  setupCommand: string,
  cwd: string,
): Promise<void> {
  if (setupCommand.length === 0) return
  const res = await runSetupScript({
    command: setupCommand,
    cwd,
    env: ctx.env,
    timeoutMs: ctx.setupScriptTimeoutMs,
    signal: new AbortController().signal,
    onChild: () => undefined,
    onTail: () => undefined,
  })
  if (!res.ok) {
    ctx.logger.warn(
      `setup script warning during ${label} (${chatId}): code=${String(res.code)} timedOut=${String(res.timedOut)}`,
    )
  }
}

export async function handleTaskPromoteWorkspaceOp(
  ctx: ChatManagerOpsContext,
  body: unknown,
): Promise<TaskPromoteWorkspaceResponse> {
  const parsed = taskPromoteWorkspaceBodySchema.safeParse(body)
  if (!parsed.success) {
    throw new ChatOpError('BAD_REQUEST', 'invalid task.promoteWorkspace body')
  }
  const input = parsed.data
  return withInFlightTaskMutation(
    ctx,
    input.chatId,
    '该任务正在执行工作区晋升或状态变更，请勿重复操作',
    async (): Promise<TaskPromoteWorkspaceResponse> => {
      const meta = await readChatMeta(ctx.root, input.chatId)
      if (meta === null) throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
      if (meta.kind !== 'task') throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持工作区动态晋升')
      if (isChatInactive(meta)) throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 不可晋升工作区')
      if (meta.taskKind === 'orchestrator') throw new ChatOpError('BAD_REQUEST', 'Mission 编排会话不支持工作区晋升')
      if (meta.parentTask !== undefined) throw new ChatOpError('BAD_REQUEST', '托管 Subtask 禁止自升维工作区')
      if (meta.missionId !== undefined || meta.orchestrator?.parentTaskId !== undefined) {
        throw new ChatOpError('BAD_REQUEST', 'Mission 阶段子任务禁止自升维工作区')
      }
      if (meta.cronScout === true) throw new ChatOpError('BAD_REQUEST', 'Cron Scout 巡检任务禁止自升维工作区')
    assertTaintedTaskHumanConfirmed(meta, 'task.promoteWorkspace', {
      ...(input.humanConfirmed !== undefined ? { humanConfirmed: input.humanConfirmed } : {}),
    })
    if (meta.managedMissionId !== undefined) {
      const ledger = await readMissionLedger(ctx.root, meta.managedMissionId)
      if (ledger === null || (ledger.phase !== 'completed' && ledger.phase !== 'cancelled')) {
        throw new ChatOpError(
          'CONFLICT',
          `当前 Plan Task 已绑定活跃 Mission（${meta.managedMissionId}），请先完成或取消关联 Mission 后再晋升工作区`,
        )
      }
    }

    const currentMode = meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
    const isDetachedReadonly = isReadonlyDetachedWorktree(meta)
    if (currentMode === 'worktree' && !isDetachedReadonly) {
      throw new ChatOpError('BAD_REQUEST', '当前任务已在隔离 Worktree 中运行，禁止降级或重复晋升')
    }
    if (isDetachedReadonly && input.targetMode !== 'worktree') {
      throw new ChatOpError('BAD_REQUEST', '只读 detached Worktree 仅支持晋升为正式可写 Worktree')
    }
    if (currentMode !== 'inplace' && !isDetachedReadonly) {
      throw new ChatOpError('BAD_REQUEST', `当前工作区模式（${currentMode}）不支持晋升为 ${input.targetMode}`)
    }
    const oldReadonlyWorktreePath = isDetachedReadonly ? meta.worktree?.path : undefined

    const projectPath = meta.projectPath ?? meta.cwd
    const isReadonly = meta.workspace?.readonly === true
    let vcsKind: ProjectVcsKind = meta.workspace?.vcsKind ?? 'non-git'
    let inspectedDefaultBranch: string | undefined
    let prePromoteBranchHealth: InplaceBranchHealth | undefined = meta.workspace?.inplaceBranchHealth

    if (ctx.git?.inspectDirectory !== undefined) {
      const inspected = await ctx.git.inspectDirectory(projectPath)
      vcsKind = inspected.vcsKind
      inspectedDefaultBranch = inspected.defaultBranch
      const inspectedHealth = buildInplaceBranchHealth(inspected, ctx.now().toISOString())
      prePromoteBranchHealth = hasInplaceBranchDrift(inspectedHealth)
        ? inspectedHealth
        : (prePromoteBranchHealth ?? inspectedHealth)
    }

    if (input.targetMode === 'worktree') {
      if (vcsKind !== 'git-remote' && vcsKind !== 'git-local') {
        throw new ChatOpError('BAD_REQUEST', '仅 Git 仓库支持晋升为隔离 Worktree')
      }
      if (ctx.git === undefined) throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用')
    } else if (input.targetMode === 'copy') {
      if (!isReadonly) throw new ChatOpError('BAD_REQUEST', '仅只读原地任务支持晋升为副本隔离工作区')
      if (vcsKind !== 'non-git') {
        throw new ChatOpError('BAD_REQUEST', 'Git 仓库请晋升为隔离 Worktree，而非副本隔离模式')
      }
      const eligibility = await evaluateCopyEligibility(projectPath, {
        root: ctx.root,
        ...(ctx.home !== undefined ? { home: ctx.home } : {}),
        ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}),
      })
      if (!eligibility.eligible) {
        throw new ChatOpError('BAD_REQUEST', eligibility.reason ?? '当前目录不满足副本隔离条件')
      }
    } else {
      if (!isReadonly) throw new ChatOpError('BAD_REQUEST', '当前任务已处于原地可写模式，无需重复晋升')
      if (vcsKind === 'git-remote' || vcsKind === 'git-local') {
        throw new ChatOpError('BAD_REQUEST', 'Git 仓库请晋升为隔离 Worktree，不支持原地可写晋升')
      }
    }

    // Step 1: 校验当前 agent-host 处于空闲态
    const runtime = ctx.runtimeFor(input.chatId)
    if (runtime.connected) {
      const stateRes = (await ctx.requestHost(runtime, 'state', {})) as {
        summary?: ChatSummary
        runningTools?: number
      }
      const summary = stateRes?.summary
      if (
        summary === undefined ||
        summary.turnState === 'running' ||
        summary.pendingApprovals > 0 ||
        (stateRes.runningTools ?? 0) > 0
      ) {
        throw new ChatOpError('CHAT_BUSY', '任务正在执行或存在待审批请求，请待空闲后再晋升工作区')
      }
    }

    // Step 1b: 脏工作区门禁（inplace writable → worktree 默认阻断返回结构化响应，严禁静默 git stash）
    let dirtyInfo: GitDirtyInspection = { dirty: false, dirtyFiles: 0, samplePaths: [] }
    if (input.targetMode === 'worktree' && (!isReadonly || input.carryUncommitted === 'patch')) {
      dirtyInfo = await inspectDirtyState(ctx.git!, projectPath)
      if (!isReadonly && dirtyInfo.dirty && input.carryUncommitted === undefined) {
        return {
          promoted: false,
          chatId: input.chatId,
          blocked: {
            reason: 'dirty_workspace',
            dirtyFiles: dirtyInfo.dirtyFiles,
            ...(dirtyInfo.samplePaths.length > 0 ? { samplePaths: dirtyInfo.samplePaths } : {}),
            message:
              '主目录存在未提交改动，请选择基于干净 HEAD 新建 Worktree，或以 patch 携带未提交改动迁移到新 Worktree',
          },
        }
      }
    }

    // Step 2: 创建隔离 Worktree / Copy 工作区 + 初始化脚本 + 可选 patch 迁移
    const projectDefaults =
      ctx.getProjectTaskDefaults !== undefined
        ? await ctx.getProjectTaskDefaults(projectPath).catch(() => null)
        : null
    const setupCommand = projectDefaults?.setupCommand?.trim() ?? ''
    const worktreesDir = ctx.worktreesDir ?? join(ctx.root, 'worktrees')

    let createdWorktree: { path: string; branch: string; baseBranch: string } | null = null
    let createdCopyPath: string | null = null
    let upgradedInplaceLease = false
    let capturedInplaceBaseline = false
    let carriedUncommitted = false

    const rollbackCreatedWorkspace = async (
      opts: { restoreReadonlyLease?: boolean } = {},
    ): Promise<{ preservedWorktreePath?: string }> => {
      const restoreReadonlyLease = opts.restoreReadonlyLease ?? true
      let preservedWorktreePath: string | undefined
      if (createdWorktree !== null && ctx.git !== undefined) {
        let canRemoveWorktree = true
        if (carriedUncommitted) {
          canRemoveWorktree = false
          if (ctx.git.migrateUncommittedToWorktree !== undefined) {
            try {
              await ctx.git.migrateUncommittedToWorktree({
                sourceRoot: createdWorktree.path,
                targetWorktreePath: projectPath,
              })
              carriedUncommitted = false
              canRemoveWorktree = true
            } catch (reverseErr) {
              ctx.logger.warn(
                `failed to reverse-migrate uncommitted changes from ${createdWorktree.path} to ${projectPath}: ${(reverseErr as Error).message}`,
              )
            }
          }
          if (!canRemoveWorktree) preservedWorktreePath = createdWorktree.path
        }
        if (canRemoveWorktree) {
          await ctx.git
            .worktreeRemove({ root: projectPath, path: createdWorktree.path, force: true })
            .catch(() => undefined)
          await ctx.git
            .branchDelete({ root: projectPath, branch: createdWorktree.branch, force: true })
            .catch(() => undefined)
          createdWorktree = null
        }
      }
      if (createdCopyPath !== null) {
        await removeCopyWorkspace(ctx.root, input.chatId, worktreesDir, createdCopyPath).catch(
          () => undefined,
        )
        createdCopyPath = null
      }
      if (capturedInplaceBaseline) {
        await cleanupNonGitSnapshot(ctx.root, input.chatId).catch(() => undefined)
        capturedInplaceBaseline = false
      }
      if (upgradedInplaceLease) {
        await releaseInplaceLease(ctx.root, projectPath, input.chatId).catch(() => undefined)
        if (restoreReadonlyLease) {
          await acquireInplaceLease(ctx.root, projectPath, input.chatId, {
            readonly: true,
            ...(meta.workspace?.sharedInplace === true ? { allowShared: true } : {}),
          }).catch(() => undefined)
        }
        upgradedInplaceLease = false
      }
      return preservedWorktreePath !== undefined ? { preservedWorktreePath } : {}
    }

    let nextCwd: string
    let nextWorkspace: ChatTaskWorkspace

    try {
      if (input.targetMode === 'worktree') {
        const baseRef = input.baseRef ?? inspectedDefaultBranch ?? 'HEAD'
        const fetchRemote = vcsKind === 'git-local' ? false : (input.fetchRemote ?? true)
        const copyPatterns = input.copyPatterns ?? projectDefaults?.copyPatterns
        const wt = await ctx.git!.worktreeCreate({
          root: projectPath,
          baseRef,
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          fetchRemote,
          ...(copyPatterns !== undefined ? { copyPatterns } : {}),
        })
        createdWorktree = { path: wt.path, branch: wt.branch, baseBranch: wt.baseBranch }
        nextCwd = wt.path
        nextWorkspace = {
          mode: 'worktree',
          rootPath: wt.path,
          vcsKind,
          ...(wt.headSha !== undefined ? { baseCommitSha: wt.headSha } : {}),
        }

        await runPromoteSetupScript(ctx, input.chatId, 'workspace promote', setupCommand, nextCwd)

        if (
          input.carryUncommitted === 'patch' &&
          dirtyInfo.dirty &&
          ctx.git!.migrateUncommittedToWorktree === undefined
        ) {
          throw new ChatOpError('SERVICE_UNAVAILABLE', '当前 Git 服务不支持 patch 迁移未提交改动')
        }
      } else if (input.targetMode === 'copy') {
        const created = await createCopyWorkspace(worktreesDir, projectPath, {
          root: ctx.root,
          ...(ctx.home !== undefined ? { home: ctx.home } : {}),
          ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}),
          ...(projectDefaults?.symlinkIgnoredDeps === true ? { symlinkIgnoredDeps: true } : {}),
        })
        createdCopyPath = created.copyPath
        await saveCopyBaseManifest(ctx.root, input.chatId, created.manifest)
        nextCwd = created.copyPath
        nextWorkspace = { mode: 'copy', rootPath: created.copyPath, vcsKind: 'non-git' }
        await runPromoteSetupScript(ctx, input.chatId, 'copy promote', setupCommand, nextCwd)
      } else {
        // targetMode === 'inplace-write'：原地升级独占写锁并补采非 Git 基线快照
        await InplaceWorkspaceDriver.upgradeLease!({
          brokerRoot: ctx.root,
          chatId: input.chatId,
          projectPath,
          ...(meta.workspace?.sharedInplace === true ? { allowShared: true } : {}),
        })
        upgradedInplaceLease = true
        if (vcsKind === 'non-git') {
          capturedInplaceBaseline = true
          await captureNonGitBaseline(ctx.root, input.chatId, projectPath, {
            ...(ctx.home !== undefined ? { homeDir: ctx.home } : {}),
            ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}),
          })
        }
        nextCwd = projectPath
        nextWorkspace = {
          ...(meta.workspace ?? {}),
          mode: 'inplace',
          rootPath: projectPath,
          vcsKind,
          readonly: false,
        }
      }
    } catch (error) {
      await rollbackCreatedWorkspace()
      if (error instanceof ChatOpError) throw error
      if (error instanceof GitError) throw new ChatOpError(error.code, error.message)
      throw new ChatOpError('INTERNAL', `工作区晋升失败：${(error as Error).message}`)
    }

    // Step 3 ~ Step 8: 纳入 L1 生命周期锁，与 task.archive / chat.close 互斥并在提交前重读复核归档态
    type PromoteOutcome =
      | { status: 'ok'; result: TaskPromoteWorkspaceResponse }
      | {
          status: 'abort'
          code: 'CONFLICT' | 'CHAT_BUSY' | 'SERVICE_UNAVAILABLE' | 'INTERNAL'
          message: string
          restoreReadonlyLease: boolean
        }
      | { status: 'error'; error: unknown; restoreReadonlyLease: boolean }

    const outcome = await runWithChatLifecycleLock(
      ctx,
      input.chatId,
      async (): Promise<PromoteOutcome> => {
        const preCommit = await readChatMeta(ctx.root, input.chatId)
        if (preCommit !== null && isChatInactive(preCommit)) {
          return {
            status: 'abort',
            code: 'CONFLICT',
            message: '任务已归档或已关闭，工作区晋升已中止并回滚',
            restoreReadonlyLease: false,
          }
        }
        const activeMeta = preCommit ?? meta

        // Step 3: 优雅停止旧 agent-host（复用 restartIdleHost 范式）
        const hostWasAlive =
          runtime.connected || (await ctx.launcher.isAlive(input.chatId).catch(() => false))
        if (hostWasAlive) {
          runtime.stopping = true
          await ctx.launcher.stop(input.chatId).catch(() => undefined)
          runtime.socket?.destroy()
          runtime.socket = null
          runtime.connected = false
          runtime.runtime = null
          runtime.hostVersion = undefined
          const lockCleared = await waitForHostLockCleared(ctx.root, input.chatId)
          if (!lockCleared) {
            runtime.stopping = false
            return {
              status: 'abort',
              code: 'CHAT_BUSY',
              message: '旧对话宿主进程尚未释放锁，请稍后重试',
              restoreReadonlyLease: true,
            }
          }
          await markHostInstancesEnded(ctx.root, activeMeta, ctx.now, {
            exitReason: 'workspace_promote',
          })
          runtime.stopping = false
        } else {
          runtime.runtime = null
        }

        // Step 3b: 旧 host 锁已确认释放后再执行 patch 迁移，避免 Step 3 失败回滚销毁未提交改动
        if (
          input.targetMode === 'worktree' &&
          input.carryUncommitted === 'patch' &&
          dirtyInfo.dirty &&
          createdWorktree !== null
        ) {
          if (ctx.git!.migrateUncommittedToWorktree === undefined) {
            return {
              status: 'abort',
              code: 'SERVICE_UNAVAILABLE',
              message: '当前 Git 服务不支持 patch 迁移未提交改动',
              restoreReadonlyLease: true,
            }
          }
          try {
            const migrated = await ctx.git!.migrateUncommittedToWorktree({
              sourceRoot: projectPath,
              targetWorktreePath: createdWorktree.path,
            })
            carriedUncommitted = migrated.migratedFiles > 0
          } catch (error) {
            return { status: 'error', error, restoreReadonlyLease: true }
          }
        }

        // Step 4: 计算四层交付策略并构建交接上下文包（Handoff Context）
        const previousIntent: TaskIntent = activeMeta.taskIntent ?? 'execute'
        const nextRecyclePolicy =
          activeMeta.recyclePolicy === undefined ||
          activeMeta.recyclePolicy === deriveDefaultRecyclePolicy(previousIntent)
            ? deriveDefaultRecyclePolicy('execute')
            : activeMeta.recyclePolicy
        const effectiveDeliveryOverride = input.deliveryOverride ?? activeMeta.deliveryOverride
        const deliveryMode = deriveTaskDeliveryMode({
          taskIntent: 'execute',
          workspaceMode: nextWorkspace.mode,
          vcsKind: nextWorkspace.vcsKind,
        })
        let effectiveDeliveryMode: 'autopilot' | 'prompt' | 'manual' | 'none' = 'none'
        if (deliveryMode === 'pr') {
          const nodeDefaults =
            ctx.getNodeDeliveryDefaults !== undefined
              ? await ctx.getNodeDeliveryDefaults().catch(() => undefined)
              : undefined
          effectiveDeliveryMode = resolveEffectiveDeliveryPolicy(
            projectDefaults?.deliveryDefaults,
            effectiveDeliveryOverride,
            nodeDefaults,
          ).mode
        }
        const loadedBefore = await loadChatState(ctx.root, activeMeta)
        const handoffText = await buildHandoffPrompt({
          root: ctx.root,
          meta: activeMeta,
          previousIntent,
          fromMode: isDetachedReadonly ? 'worktree' : currentMode,
          isDetachedReadonly,
          nextCwd,
          targetMode: input.targetMode,
          ...(createdWorktree !== null
            ? { branch: createdWorktree.branch, baseBranch: createdWorktree.baseBranch }
            : {}),
          deliveryMode,
          effectiveDeliveryMode,
          carriedUncommitted,
          ...(input.handoffNotes !== undefined ? { handoffNotes: input.handoffNotes } : {}),
          messages: loadedBefore.state.messages,
          ...(prePromoteBranchHealth !== undefined ? { prePromoteBranchHealth } : {}),
          ...(input.message !== undefined ? { userMessage: input.message } : {}),
        })

        // Step 5: 在 meta 互斥锁内重读复核归档态，原子更新 ChatMeta（清空 resumeId）并写入里程碑事件
        const promotedAt = ctx.now().toISOString()
        const nextSeq = loadedBefore.state.lastSeq + 1
        const resolvedRequestId =
          input.requestId ?? [...loadedBefore.state.promotions.keys()].at(-1)
        const promotedEvent: ChatWorkspacePromotedEvent = {
          type: 'workspace_promoted',
          ...(resolvedRequestId !== undefined ? { requestId: resolvedRequestId } : {}),
          fromMode: isDetachedReadonly ? 'worktree' : 'inplace',
          toMode: nextWorkspace.mode,
          previousIntent,
          taskIntent: 'execute',
          cwd: nextCwd,
          ...(createdWorktree !== null
            ? { branch: createdWorktree.branch, baseBranch: createdWorktree.baseBranch }
            : {}),
          deliveryMode,
          effectiveDeliveryMode,
          ...(carriedUncommitted ? { carriedUncommitted: true } : {}),
          promotedAt,
        }

        type MetaCommitResult =
          | { state: 'committed' }
          | { state: 'inactive' }
          | { state: 'missing'; error?: Error }

        const commitRes = await withChatMetaLock(
          ctx.root,
          input.chatId,
          async (): Promise<MetaCommitResult> => {
            const current = await readChatMeta(ctx.root, input.chatId)
            if (current === null) return { state: 'missing' }
            if (isChatInactive(current)) return { state: 'inactive' }
            try {
              const adoptedFinding = markFindingAdopted(current.findingMeta, promotedAt)
              const updated = await patchChatMetaAndInvalidate(
                ctx,
                input.chatId,
                {
                  cwd: nextCwd,
                  ...(createdWorktree !== null
                    ? { worktree: { ...createdWorktree, managed: true } }
                    : {}),
                  workspace: nextWorkspace,
                  taskIntent: 'execute',
                  recyclePolicy: nextRecyclePolicy,
                  ...(input.deliveryOverride !== undefined
                    ? { deliveryOverride: input.deliveryOverride }
                    : {}),
                  ...(isTaintedTaskSource(current) ? { triggerOrigin: 'external' } : {}),
                  ...(adoptedFinding !== undefined ? { findingMeta: adoptedFinding } : {}),
                  updatedAt: promotedAt,
                },
                { unset: ['resumeId'] },
              )
              if (updated === null) return { state: 'missing' }
            } catch (error) {
              return { state: 'missing', error: error as Error }
            }
            await appendChatEvent(ctx.root, input.chatId, nextSeq, promotedEvent)
            return { state: 'committed' }
          },
        )

        if (commitRes.state === 'inactive') {
          return {
            status: 'abort',
            code: 'CONFLICT',
            message: '任务已归档或已关闭，工作区晋升已中止并回滚',
            restoreReadonlyLease: false,
          }
        }
        if (commitRes.state === 'missing') {
          return {
            status: 'abort',
            code: 'INTERNAL',
            message: `更新任务元数据失败并已回滚工作区：${commitRes.error?.message ?? 'chat meta missing during promote commit'}`,
            restoreReadonlyLease: true,
          }
        }

        // 退出 meta 磁盘锁后再释放旧 inplace 租约，避免锁嵌套
        if (!isDetachedReadonly && input.targetMode !== 'inplace-write') {
          await releaseInplaceLease(ctx.root, projectPath, input.chatId).catch(() => false)
        }

        // Step 6 & 7: 广播事件并重启 host；finally 确保即使 ensureHost 抛错也清理旧只读 detached worktree
        try {
          ctx.emit(input.chatId, nextSeq, promotedEvent)
          runtime.runtime = null
          await ctx.ensureHost(input.chatId)
        } finally {
          if (oldReadonlyWorktreePath !== undefined && ctx.git !== undefined) {
            await ctx.git
              .worktreeRemove({ root: projectPath, path: oldReadonlyWorktreePath, force: true })
              .catch(error => {
                ctx.logger.warn(
                  `failed to remove old readonly detached worktree ${oldReadonlyWorktreePath}: ${(error as Error).message}`,
                )
              })
          }
          ctx.onTaskRecyclePolicyChanged?.(input.chatId, nextRecyclePolicy)
          ctx.onTaskWorkspacePromoted?.(input.chatId)
          ctx.notifyChatsChanged()
        }

        // Step 8: 下发交接上下文，在新隔离工作区立即开始执行
        await ctx.requestHost(ctx.runtimeFor(input.chatId), 'send', {
          chatId: input.chatId,
          clientMessageId: `promote-${randomUUID().slice(0, 12)}`,
          input: { kind: 'prompt', text: handoffText },
          clientProto: 3,
        })

        return {
          status: 'ok',
          result: {
            promoted: true,
            chatId: input.chatId,
            ...(createdWorktree !== null ? { worktree: createdWorktree } : {}),
            workspace: nextWorkspace,
            taskIntent: 'execute',
            deliveryMode,
            effectiveDeliveryMode,
            ...(carriedUncommitted ? { carriedUncommitted: true } : {}),
          },
        }
      },
    )

    if (outcome.status === 'ok') return outcome.result
    const rb = await rollbackCreatedWorkspace({ restoreReadonlyLease: outcome.restoreReadonlyLease })
    const preserveHint =
      rb.preservedWorktreePath !== undefined
        ? `；未提交改动反向迁回失败，已保留新 Worktree 供取回：${rb.preservedWorktreePath}`
        : ''
    if (outcome.status === 'abort') {
      throw new ChatOpError(outcome.code, `${outcome.message}${preserveHint}`)
    }
    if (outcome.error instanceof ChatOpError) throw outcome.error
    if (outcome.error instanceof GitError) {
      throw new ChatOpError(outcome.error.code, outcome.error.message)
    }
    throw new ChatOpError(
      'INTERNAL',
      `迁移未提交改动失败${preserveHint}：${(outcome.error as Error).message}`,
    )
    },
  )
}
