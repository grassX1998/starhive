import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import {
  evaluateHighRiskPaths,
  projectGitInitBodySchema,
  projectInspectBodySchema,
  resolveEffectiveDeliveryPolicy,
  taskApplyCopyBodySchema,
  taskDiffBodySchema,
  taskMergeLocalBodySchema,
  taskNonGitDiffBodySchema,
  taskRollbackBodySchema,
  type ProjectGitInitResponse,
  type ProjectInspectResponse,
  type TaskApplyCopyResponse,
  type TaskArchiveResponse,
  type TaskDiffResponse,
  type TaskMergeLocalResponse,
  type TaskNonGitDiffResponse,
  type TaskRollbackResponse,
  type TaskWorkspaceMode,
} from '@starhive/protocol'

import { ChatOpError } from '../errors.js'
import { readChatLog, readChatMeta, withChatMetaLock } from '../log.js'
import { patchChatMetaAndInvalidate } from './runtimeLifecycle.js'
import {
  applyCopyWorkspaceToProject,
  computeCopyWorkspaceDiff,
  evaluateCopyEligibility,
} from '../storage/copyWorkspace.js'
import {
  computeInplaceNonGitDiff,
  rollbackNonGitInplaceChanges,
} from '../storage/nonGitSnapshot.js'
import { listActiveInplaceHolders } from '../storage/workspaceLease.js'
import { computeUnifiedTaskDiff } from '../workspace/driver.js'
import type { TaskArchiveInternalInput } from './taskArchive.js'
import { isTaintedTaskSource } from './taskGovernance.js'
import type { ChatManagerOpsContext } from './types.js'

export interface TaskWorkspaceOpHandlers {
  handleProjectInspect(body: unknown): Promise<ProjectInspectResponse>
  handleProjectGitInit(body: unknown): Promise<ProjectGitInitResponse>
  handleTaskMergeLocal(body: unknown): Promise<TaskMergeLocalResponse>
  handleTaskDiff(body: unknown): Promise<TaskDiffResponse>
  handleTaskNonGitDiff(body: unknown): Promise<TaskNonGitDiffResponse>
  handleTaskRollback(body: unknown): Promise<TaskRollbackResponse>
  handleTaskApplyCopy(body: unknown): Promise<TaskApplyCopyResponse>
}

export function createTaskWorkspaceOpHandlers(
  ctx: ChatManagerOpsContext,
  archiveTask: (input: TaskArchiveInternalInput) => Promise<TaskArchiveResponse>,
): TaskWorkspaceOpHandlers {
  const { root, now, notifyChatsChanged } = ctx

  async function resolveEffectiveHighRiskPaths(
    projectPath: string,
    deliveryOverride: Parameters<typeof resolveEffectiveDeliveryPolicy>[1],
  ): Promise<string[]> {
    const [projectDefaults, nodeDefaults] = await Promise.all([
      ctx.getProjectTaskDefaults?.(projectPath).then(d => d?.deliveryDefaults).catch(() => undefined) ??
        Promise.resolve(undefined),
      ctx.getNodeDeliveryDefaults?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ])
    return resolveEffectiveDeliveryPolicy(projectDefaults, deliveryOverride, nodeDefaults).highRiskPaths
  }

  async function handleProjectInspect(body: unknown): Promise<ProjectInspectResponse> {
    const parsed = projectInspectBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid project.inspect body')
    }
    const projectPath = await ctx.resolveChatCwd(parsed.data.projectPath).catch(error => {
      if (error instanceof ChatOpError && error.code === 'UNAUTHORIZED') throw error
      return resolve(parsed.data.projectPath)
    })
    const dirInfo = await stat(projectPath).catch(() => null)
    const exists = dirInfo !== null && dirInfo.isDirectory()

    const git = ctx.git
    const gitInspect =
      git !== undefined && git.inspectDirectory !== undefined
        ? await git.inspectDirectory(projectPath)
        : {
            projectPath,
            exists,
            gitInstalled: git !== undefined,
            isGitRepo: false,
            vcsKind: 'non-git' as const,
            hasCommits: false,
            hasRemotes: false,
            remotes: [],
          }

    const [activeInplaceTasks, scmBound, copyEval, projectDefaults] = await Promise.all([
      exists ? listActiveInplaceHolders(root, projectPath) : Promise.resolve([]),
      gitInspect.hasRemotes && ctx.isProjectScmBound !== undefined
        ? ctx.isProjectScmBound(projectPath).catch(() => false)
        : Promise.resolve(false),
      exists && gitInspect.vcsKind === 'non-git'
        ? evaluateCopyEligibility(projectPath, {
            root,
            ...(ctx.home !== undefined ? { home: ctx.home } : {}),
            ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}),
          }).catch(() => ({
            eligible: false,
            reason: '无法评估目录体积',
            fileCount: 0,
            totalBytes: 0,
          }))
        : Promise.resolve(null),
      exists && gitInspect.vcsKind === 'non-git' && ctx.getProjectTaskDefaults !== undefined
        ? ctx.getProjectTaskDefaults(projectPath).catch(() => null)
        : Promise.resolve(null),
    ])

    let supportedTaskModes: TaskWorkspaceMode[]
    let defaultTaskMode: TaskWorkspaceMode
    if (gitInspect.vcsKind === 'git-remote' || gitInspect.vcsKind === 'git-local') {
      supportedTaskModes = ['worktree']
      defaultTaskMode = 'worktree'
    } else if (gitInspect.vcsKind === 'git-empty') {
      supportedTaskModes = ['worktree', 'inplace']
      defaultTaskMode = 'inplace'
    } else {
      supportedTaskModes = copyEval?.eligible === true ? ['inplace', 'copy'] : ['inplace']
      defaultTaskMode =
        projectDefaults?.defaultTaskMode === 'copy' && copyEval?.eligible === true
          ? 'copy'
          : 'inplace'
    }

    return {
      projectPath: gitInspect.projectPath,
      exists: gitInspect.exists,
      vcsKind: gitInspect.vcsKind,
      gitInstalled: gitInspect.gitInstalled,
      isGitRepo: gitInspect.isGitRepo,
      ...(gitInspect.repoRoot !== undefined ? { repoRoot: gitInspect.repoRoot } : {}),
      ...(gitInspect.isSubdirOfRepo === true ? { isSubdirOfRepo: true } : {}),
      hasCommits: gitInspect.hasCommits,
      hasRemotes: gitInspect.hasRemotes,
      remotes: gitInspect.remotes,
      ...(gitInspect.defaultBranch !== undefined ? { defaultBranch: gitInspect.defaultBranch } : {}),
      scmBound,
      supportedTaskModes,
      defaultTaskMode,
      activeInplaceTasks,
      ...(copyEval !== null ? { copyEligible: copyEval.eligible } : {}),
      ...(copyEval?.reason !== undefined ? { copyIneligibleReason: copyEval.reason } : {}),
    }
  }

  async function handleProjectGitInit(body: unknown): Promise<ProjectGitInitResponse> {
    const parsed = projectGitInitBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid project.gitInit body')
    }
    if (ctx.git === undefined || ctx.git.initProject === undefined) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用，无法初始化仓库')
    }
    const projectPath = await ctx.resolveChatCwd(parsed.data.projectPath)
    return ctx.git.initProject({
      projectPath,
      ...(parsed.data.initialBranch !== undefined
        ? { initialBranch: parsed.data.initialBranch }
        : {}),
      ...(parsed.data.createInitialCommit !== undefined
        ? { createInitialCommit: parsed.data.createInitialCommit }
        : {}),
    })
  }

  async function handleTaskMergeLocal(body: unknown): Promise<TaskMergeLocalResponse> {
    const parsed = taskMergeLocalBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid task.mergeLocal body')
    }
    const meta = await ctx.requireMeta(parsed.data.chatId)
    if (meta.kind !== 'task' || meta.worktree === undefined) {
      return {
        merged: false,
        reason: 'not_worktree',
        message: '仅 Git Worktree Task 支持本地分支合并。',
      }
    }
    if (ctx.git === undefined || ctx.git.mergeLocal === undefined) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用')
    }
    const repoRoot = meta.projectPath ?? resolve(meta.worktree.path)
    const isExternalOrTainted = meta.triggerOrigin === 'external' || isTaintedTaskSource(meta)
    const isGuardedAutoMerge =
      parsed.data.autoMerge === true ||
      (isExternalOrTainted && parsed.data.autoMerge !== false) ||
      (meta.workspace?.autoMergeLocal === true && parsed.data.autoMerge !== false)
    if (isGuardedAutoMerge) {
      if (typeof ctx.git.diffBranch !== 'function') {
        return {
          merged: false,
          reason: 'high_risk_paths',
          message:
            '无法扫描变更文件高危路径（Git diffBranch 能力不可用），为安全起见已阻止自动本地合并，请由用户确认后再合并。',
        }
      }
      try {
        const diff = await ctx.git.diffBranch({
          root: meta.worktree.path,
          baseRef: meta.worktree.baseBranch,
        })
        const changedPaths: string[] = []
        for (const file of diff.files) {
          changedPaths.push(file.path)
          if (file.origPath !== undefined) changedPaths.push(file.origPath)
        }
        const highRiskPaths = await resolveEffectiveHighRiskPaths(repoRoot, meta.deliveryOverride)
        const riskEval = evaluateHighRiskPaths(changedPaths, highRiskPaths)
        if (riskEval.highRisk) {
          const matchedPaths = [...new Set(riskEval.matches.map(m => m.path))]
          return {
            merged: false,
            reason: 'high_risk_paths',
            highRiskMatchedPaths: matchedPaths,
            message: `命中高危路径（${matchedPaths.slice(0, 5).join('、')}${matchedPaths.length > 5 ? ` 等 ${matchedPaths.length} 个文件` : ''}），禁止自动本地合并，请由用户确认后再合并。`,
          }
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        return {
          merged: false,
          reason: 'high_risk_paths',
          message: `无法扫描变更文件高危路径（${msg.slice(0, 180)}），为安全起见已阻止自动本地合并，请由用户确认后再合并。`,
        }
      }
    }
    const res = await ctx.git.mergeLocal({
      repoRoot,
      worktreePath: meta.worktree.path,
      branch: meta.worktree.branch,
      baseBranch: meta.worktree.baseBranch,
      ...(parsed.data.strategy !== undefined ? { strategy: parsed.data.strategy } : {}),
      ...(parsed.data.commitMessage !== undefined
        ? { commitMessage: parsed.data.commitMessage }
        : {}),
    })
    if (!res.merged) return res

    const stamp = now().toISOString()
    await withChatMetaLock(root, meta.chatId, async () => {
      const current = (await readChatMeta(root, meta.chatId)) ?? meta
      const existingWs = current.workspace ?? {
        mode: 'worktree' as const,
        rootPath: current.worktree?.path ?? current.cwd,
        vcsKind: 'git-local' as const,
      }
      await patchChatMetaAndInvalidate(ctx, meta.chatId, {
        workspace: { ...existingWs, mergedLocallyAt: stamp },
        updatedAt: stamp,
      })
    })
    notifyChatsChanged()

    if (parsed.data.autoArchive === true) {
      const archivedRes = await archiveTask({
        chatId: meta.chatId,
        force: false,
      })
      return {
        ...res,
        archived: archivedRes.archived,
      }
    }
    return res
  }

  async function handleTaskDiff(body: unknown): Promise<TaskDiffResponse> {
    const parsed = taskDiffBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid task.diff body')
    }
    const meta = await ctx.requireMeta(parsed.data.chatId)
    return computeUnifiedTaskDiff({
      brokerRoot: root,
      meta,
      git: ctx.git,
      ...(parsed.data.baseRef !== undefined ? { baseRef: parsed.data.baseRef } : {}),
      ...(parsed.data.maxChars !== undefined ? { maxChars: parsed.data.maxChars } : {}),
    })
  }

  async function handleTaskNonGitDiff(body: unknown): Promise<TaskNonGitDiffResponse> {
    const parsed = taskNonGitDiffBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid task.nonGitDiff body')
    }
    const meta = await ctx.requireMeta(parsed.data.chatId)
    const wsMode = meta.workspace?.mode
    if (wsMode === 'copy') {
      return computeCopyWorkspaceDiff(root, meta.chatId, meta.workspace?.rootPath ?? meta.cwd)
    }
    const log = await readChatLog(root, meta.chatId).catch(() => null)
    const chatDiffPatches: string[] = []
    if (log !== null) {
      for (const entry of log.events) {
        if (
          entry.event.type === 'file_diff' &&
          typeof entry.event.patch === 'string' &&
          entry.event.patch.length > 0
        ) {
          chatDiffPatches.push(entry.event.patch)
        }
      }
    }
    const projectPath = meta.projectPath ?? meta.cwd
    return computeInplaceNonGitDiff(
      root,
      meta.chatId,
      projectPath,
      chatDiffPatches.length > 0 ? chatDiffPatches.join('\n') : undefined,
    )
  }

  async function handleTaskRollback(body: unknown): Promise<TaskRollbackResponse> {
    const parsed = taskRollbackBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid task.rollback body')
    }
    const meta = await ctx.requireMeta(parsed.data.chatId)
    if (meta.kind !== 'task' || meta.workspace?.mode !== 'inplace') {
      throw new ChatOpError('BAD_REQUEST', '仅非 Git 原地模式 Task 支持快照回滚')
    }
    const projectPath = meta.projectPath ?? meta.cwd
    return ctx.withCwdLock(projectPath, async () => {
      const holders = await listActiveInplaceHolders(root, projectPath)
      const conflicting = holders.filter(h => h.chatId !== meta.chatId && h.readonly !== true)
      if (conflicting.length > 0) {
        const holderHint = conflicting
          .map(h => (h.title ? `${h.title} (${h.chatId})` : h.chatId))
          .join('、')
        throw new ChatOpError(
          'CONFLICT',
          `INPLACE_LOCKED：项目目录正被其他写入任务占用（${holderHint}），无法回滚快照`,
        )
      }
      return rollbackNonGitInplaceChanges(root, meta.chatId, projectPath, parsed.data.paths)
    })
  }

  async function handleTaskApplyCopy(body: unknown): Promise<TaskApplyCopyResponse> {
    const parsed = taskApplyCopyBodySchema.safeParse(body)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', 'invalid task.applyCopy body')
    }
    const meta = await ctx.requireMeta(parsed.data.chatId)
    if (meta.kind !== 'task' || meta.workspace?.mode !== 'copy') {
      throw new ChatOpError('BAD_REQUEST', '仅副本隔离模式 Task 支持回写主目录')
    }
    const projectPath = meta.projectPath ?? meta.cwd
    const copyPath = meta.workspace.rootPath
    const isExternalOrTainted = meta.triggerOrigin === 'external' || isTaintedTaskSource(meta)
    const isGuardedAutoApply =
      parsed.data.autoApply === true ||
      (isExternalOrTainted && parsed.data.autoApply !== false) ||
      (meta.workspace.autoApplyCopy === true &&
        parsed.data.autoApply !== false &&
        parsed.data.overwriteConflicts !== true)

    const res = await ctx.withCwdLock(projectPath, async (): Promise<TaskApplyCopyResponse> => {
      if (isGuardedAutoApply) {
        const diff = await computeCopyWorkspaceDiff(root, meta.chatId, copyPath, {
          maxFiles: Infinity,
        })
        const filterSet = parsed.data.paths !== undefined ? new Set(parsed.data.paths) : null
        const candidatePaths = diff.files
          .filter(file => filterSet === null || filterSet.has(file.path))
          .map(file => file.path)
        const highRiskPaths = await resolveEffectiveHighRiskPaths(
          projectPath,
          meta.deliveryOverride,
        )
        const riskEval = evaluateHighRiskPaths(candidatePaths, highRiskPaths)
        if (riskEval.highRisk) {
          const matchedPaths = riskEval.matches.map(m => m.path)
          return {
            applied: false,
            written: [],
            deleted: [],
            conflicts: [],
            blockedReason: 'high_risk_paths',
            highRiskMatchedPaths: matchedPaths,
            message: `命中高危路径（${matchedPaths.slice(0, 5).join('、')}${matchedPaths.length > 5 ? ` 等 ${matchedPaths.length} 个文件` : ''}），禁止自动覆盖主目录，请由用户确认后再回写。`,
          }
        }
      }
      const applyRes = await applyCopyWorkspaceToProject(root, meta.chatId, copyPath, {
        ...(isGuardedAutoApply
          ? { overwriteConflicts: false }
          : parsed.data.overwriteConflicts !== undefined
            ? { overwriteConflicts: parsed.data.overwriteConflicts }
            : {}),
        ...(parsed.data.paths !== undefined ? { paths: parsed.data.paths } : {}),
      })
      if (!applyRes.applied && applyRes.conflicts.length > 0) {
        return {
          ...applyRes,
          blockedReason: 'conflicts',
          message: isGuardedAutoApply
            ? `主目录存在 ${applyRes.conflicts.length} 处三方冲突，已阻止自动覆盖，请由用户确认处理。`
            : `主目录存在 ${applyRes.conflicts.length} 处三方冲突，请检查冲突文件后决定是否覆盖。`,
        }
      }
      return applyRes
    })
    if (!res.applied) return res

    const isPartialRequest = parsed.data.paths !== undefined && parsed.data.paths.length > 0
    let allChangesApplied = res.conflicts.length === 0
    if (allChangesApplied && isPartialRequest) {
      const remaining = await computeCopyWorkspaceDiff(root, meta.chatId, copyPath, {
        maxFiles: 1,
      }).catch(() => null)
      allChangesApplied = remaining !== null && remaining.files.length === 0 && remaining.truncated !== true
    }

    const stamp = now().toISOString()
    await withChatMetaLock(root, meta.chatId, async () => {
      const current = (await readChatMeta(root, meta.chatId)) ?? meta
      if (current.workspace !== undefined) {
        await patchChatMetaAndInvalidate(ctx, meta.chatId, {
          ...(allChangesApplied
            ? { workspace: { ...current.workspace, appliedCopyAt: stamp } }
            : {}),
          updatedAt: stamp,
        })
      }
    })
    notifyChatsChanged()
    if (allChangesApplied) {
      ctx.onTaskCopyApplied?.(meta.chatId)
      if (parsed.data.autoArchive !== true) {
        ctx.onTaskRecyclePolicyChanged?.(meta.chatId, meta.recyclePolicy ?? 'on_merged')
      }
    }

    if (parsed.data.autoArchive === true && allChangesApplied) {
      const archivedRes = await archiveTask({
        chatId: meta.chatId,
        force: false,
      })
      return {
        ...res,
        archived: archivedRes.archived,
      }
    }
    return res
  }

  return {
    handleProjectInspect,
    handleProjectGitInit,
    handleTaskMergeLocal,
    handleTaskDiff,
    handleTaskNonGitDiff,
    handleTaskRollback,
    handleTaskApplyCopy,
  }
}
