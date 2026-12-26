import {
  MAX_CHAT_TEXT_CHARS,
  deriveWorkspaceCapabilities,
  type ProjectVcsKind,
  type TaskDiffChangedFile,
  type TaskDiffResponse,
  type TaskNonGitDiffResponse,
  type TaskRollbackResponse,
  type TaskWorkspaceMode,
  type WorkspaceCapabilities,
} from '@starhive/protocol'

import type { GitManager } from '../../git/runner.js'
import { readChatLog, type ChatMeta } from '../log.js'
import {
  computeCopyWorkspaceDiff,
  createCopyWorkspace,
  removeCopyWorkspace,
  saveCopyBaseManifest,
  type CopyBaseManifest,
  type CopyWorkspaceCreateOptions,
} from '../storage/copyWorkspace.js'
import {
  captureNonGitBaseline,
  cleanupNonGitSnapshot,
  computeInplaceNonGitDiff,
  rollbackNonGitInplaceChanges,
} from '../storage/nonGitSnapshot.js'
import {
  acquireInplaceLease,
  releaseInplaceLease,
  upgradeInplaceLeaseToWrite,
} from '../storage/workspaceLease.js'

const DEFAULT_DIFF_MAX_CHARS = MAX_CHAT_TEXT_CHARS

export interface WorkspacePrepareContext {
  brokerRoot: string
  chatId?: string
  projectPath: string
  worktreesDir: string
  vcsKind: ProjectVcsKind
  readonly?: boolean
  allowSharedInplace?: boolean
  symlinkIgnoredDeps?: boolean
}

export interface WorkspacePrepareResult {
  rootPath: string
  copyManifest?: CopyBaseManifest
}

export interface WorkspaceUpgradeLeaseContext {
  brokerRoot: string
  chatId: string
  projectPath: string
  allowShared?: boolean
}

export interface WorkspaceDiffContext {
  brokerRoot: string
  meta: ChatMeta
  git?: GitManager | null | undefined
  baseRef?: string
  maxChars?: number
}

export interface WorkspaceRollbackContext {
  brokerRoot: string
  chatId: string
  projectPath: string
  paths?: string[]
}

export interface WorkspaceCleanupContext {
  brokerRoot: string
  meta: ChatMeta
  worktreesDir: string
  git?: GitManager | null | undefined
  force?: boolean
}

export interface WorkspaceCleanupResult {
  worktreeRemoved?: boolean
  branchDeleted?: boolean
  copyRemoved?: boolean
  leaseReleased?: boolean
}

/** 统一工作区驱动接口（收口 worktree / copy / inplace 的准备、锁升级、Diff、回滚与清理）。 */
export interface WorkspaceDriver {
  readonly mode: TaskWorkspaceMode
  capabilities(meta: Pick<ChatMeta, 'workspace' | 'worktree'>): WorkspaceCapabilities
  prepare?(ctx: WorkspacePrepareContext): Promise<WorkspacePrepareResult>
  upgradeLease?(ctx: WorkspaceUpgradeLeaseContext): Promise<void>
  diff(ctx: WorkspaceDiffContext): Promise<TaskDiffResponse>
  rollback?(ctx: WorkspaceRollbackContext): Promise<TaskRollbackResponse>
  cleanup(ctx: WorkspaceCleanupContext): Promise<WorkspaceCleanupResult>
}

function normalizeGitFileStatus(raw: string): TaskDiffChangedFile['status'] {
  const s = raw.trim().toLowerCase()
  if (s === 'a' || s === 'added') return 'added'
  if (s === 'd' || s === 'deleted') return 'deleted'
  if (s === 'r' || s === 'renamed') return 'renamed'
  if (s === '?' || s === '??' || s === 'untracked') return 'untracked'
  if (s === 'm' || s === 'modified') return 'modified'
  return 'other'
}

function summarizePatchLineStats(patch: string): {
  filesChanged: number
  additions: number
  deletions: number
} {
  let filesChanged = 0
  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) filesChanged += 1
    else if (line.startsWith('+') && !line.startsWith('+++')) additions += 1
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1
  }
  return { filesChanged, additions, deletions }
}

function convertNonGitDiffResponse(
  diff: TaskNonGitDiffResponse,
  vcsKind: ProjectVcsKind,
  maxChars: number,
): TaskDiffResponse {
  const slicedPatch = diff.patch.slice(0, maxChars)
  const truncated = diff.truncated === true || diff.patch.length > maxChars
  return {
    mode: diff.mode,
    vcsKind,
    files: diff.files.map(f => ({
      path: f.path,
      status: f.status,
      added: f.added,
      removed: f.removed,
      hasBackup: f.hasBackup,
      source: f.source,
    })),
    patch: slicedPatch,
    totalAdded: diff.totalAdded,
    totalRemoved: diff.totalRemoved,
    ...(truncated ? { truncated: true } : {}),
    hasBackup: diff.hasBackup,
    ...(diff.backupBytes !== undefined ? { backupBytes: diff.backupBytes } : {}),
    ...(diff.backupLimitExceeded === true ? { backupLimitExceeded: true } : {}),
    ...(diff.manifestSkipped === true ? { manifestSkipped: true } : {}),
  }
}

async function computeGitDiffResponse(
  mode: 'worktree' | 'inplace',
  vcsKind: ProjectVcsKind,
  workRoot: string,
  git: GitManager | null | undefined,
  baseRef: string | undefined,
  maxChars: number,
): Promise<TaskDiffResponse> {
  if (git === null || git === undefined) {
    return {
      mode,
      vcsKind,
      files: [],
      patch: '',
      totalAdded: 0,
      totalRemoved: 0,
      ...(baseRef !== undefined ? { baseRef } : {}),
    }
  }

  const [diffPatchRes, branchDiff, statusRes] = await Promise.all([
    git.diffPatch !== undefined
      ? git
          .diffPatch({
            root: workRoot,
            ...(baseRef !== undefined ? { baseRef } : {}),
            maxChars,
          })
          .catch(() => ({ patch: '', truncated: false }))
      : Promise.resolve({ patch: '', truncated: false }),
    baseRef !== undefined && typeof git.diffBranch === 'function'
      ? git.diffBranch({ root: workRoot, baseRef }).catch(() => null)
      : Promise.resolve(null),
    typeof git.status === 'function'
      ? git.status({ root: workRoot }).catch(() => null)
      : Promise.resolve(null),
  ])

  const fileMap = new Map<string, TaskDiffChangedFile>()
  if (branchDiff !== null) {
    for (const file of branchDiff.files) {
      if (file.path.length === 0) continue
      fileMap.set(file.path, {
        path: file.path,
        status: normalizeGitFileStatus(file.status),
        added: file.additions,
        removed: file.deletions,
        source: 'git',
      })
    }
  }
  if (statusRes !== null) {
    for (const item of statusRes.changes) {
      if (item.path.length === 0 || fileMap.has(item.path)) continue
      fileMap.set(item.path, {
        path: item.path,
        status: normalizeGitFileStatus(item.kind || item.workingTree || item.index || 'modified'),
        added: 0,
        removed: 0,
        source: 'git',
      })
    }
  }

  const files = [...fileMap.values()].slice(0, 500)
  const patchStats = summarizePatchLineStats(diffPatchRes.patch)
  const totalAdded = Math.max(
    files.reduce((sum, f) => sum + f.added, 0),
    patchStats.additions,
  )
  const totalRemoved = Math.max(
    files.reduce((sum, f) => sum + f.removed, 0),
    patchStats.deletions,
  )
  const aheadCommits = branchDiff?.aheadCommits
    ?.slice(0, 200)
    .map(c => `${c.sha.slice(0, 7)} ${c.subject}`)

  const slicedPatch = diffPatchRes.patch.slice(0, maxChars)
  const truncated = diffPatchRes.truncated || diffPatchRes.patch.length > maxChars

  return {
    mode,
    vcsKind,
    files,
    patch: slicedPatch,
    totalAdded,
    totalRemoved,
    ...(truncated ? { truncated: true } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    ...(aheadCommits !== undefined && aheadCommits.length > 0 ? { aheadCommits } : {}),
  }
}

async function readChatLogDiffPatch(brokerRoot: string, chatId: string): Promise<string | undefined> {
  const log = await readChatLog(brokerRoot, chatId).catch(() => null)
  if (log === null) return undefined
  const patches: string[] = []
  for (const entry of log.events) {
    if (
      entry.event.type === 'file_diff' &&
      typeof entry.event.patch === 'string' &&
      entry.event.patch.length > 0
    ) {
      patches.push(entry.event.patch)
    }
  }
  return patches.length > 0 ? patches.join('\n') : undefined
}

export const GitWorktreeDriver: WorkspaceDriver = {
  mode: 'worktree',
  capabilities(meta) {
    return deriveWorkspaceCapabilities('worktree', {
      vcsKind: meta.workspace?.vcsKind ?? 'git-remote',
      readonly: meta.workspace?.readonly === true,
      detachedWorktree: meta.workspace?.detachedWorktree === true,
    })
  },
  async diff(ctx) {
    const vcsKind = ctx.meta.workspace?.vcsKind ?? 'git-remote'
    const baseRef = ctx.baseRef?.trim() || ctx.meta.worktree?.baseBranch
    if (ctx.meta.worktree?.cleanedAt !== undefined || ctx.meta.workspace?.cleanedAt !== undefined) {
      return {
        mode: 'worktree',
        vcsKind,
        files: [],
        patch: '',
        totalAdded: 0,
        totalRemoved: 0,
        ...(baseRef !== undefined ? { baseRef } : {}),
      }
    }
    const workRoot = ctx.meta.worktree?.path ?? ctx.meta.workspace?.rootPath ?? ctx.meta.cwd
    return computeGitDiffResponse(
      'worktree',
      vcsKind,
      workRoot,
      ctx.git,
      baseRef,
      ctx.maxChars ?? DEFAULT_DIFF_MAX_CHARS,
    )
  },
  async cleanup(ctx) {
    const wt = ctx.meta.worktree
    if (wt === undefined || ctx.git === null || ctx.git === undefined) {
      return { worktreeRemoved: false, branchDeleted: false }
    }
    const projectPath = ctx.meta.projectPath ?? ctx.meta.cwd
    let worktreeRemoved = false
    let branchDeleted = false
    try {
      await ctx.git.worktreeRemove({
        root: projectPath,
        path: wt.path,
        ...(ctx.force === true ? { force: true } : {}),
      })
      worktreeRemoved = true
    } catch {
      worktreeRemoved = false
    }
    if (wt.branch !== 'HEAD' && ctx.meta.workspace?.detachedWorktree !== true) {
      try {
        await ctx.git.branchDelete({
          root: projectPath,
          branch: wt.branch,
          ...(ctx.force === true ? { force: true } : {}),
        })
        branchDeleted = true
      } catch {
        branchDeleted = false
      }
    }
    return { worktreeRemoved, branchDeleted }
  },
}

export const CopyWorkspaceDriver: WorkspaceDriver = {
  mode: 'copy',
  capabilities(meta) {
    return deriveWorkspaceCapabilities('copy', {
      vcsKind: meta.workspace?.vcsKind ?? 'non-git',
      readonly: meta.workspace?.readonly === true,
    })
  },
  async prepare(ctx) {
    const opts: CopyWorkspaceCreateOptions = {
      root: ctx.brokerRoot,
      ...(ctx.symlinkIgnoredDeps === true ? { symlinkIgnoredDeps: true } : {}),
    }
    const created = await createCopyWorkspace(ctx.worktreesDir, ctx.projectPath, opts)
    if (ctx.chatId !== undefined) {
      await saveCopyBaseManifest(ctx.brokerRoot, ctx.chatId, created.manifest)
    }
    return { rootPath: created.copyPath, copyManifest: created.manifest }
  },
  async diff(ctx) {
    const vcsKind = ctx.meta.workspace?.vcsKind ?? 'non-git'
    if (ctx.meta.workspace?.cleanedAt !== undefined) {
      return {
        mode: 'copy',
        vcsKind,
        files: [],
        patch: '',
        totalAdded: 0,
        totalRemoved: 0,
        hasBackup: false,
      }
    }
    const copyPath = ctx.meta.workspace?.rootPath ?? ctx.meta.cwd
    const nonGit = await computeCopyWorkspaceDiff(ctx.brokerRoot, ctx.meta.chatId, copyPath)
    return convertNonGitDiffResponse(nonGit, vcsKind, ctx.maxChars ?? DEFAULT_DIFF_MAX_CHARS)
  },
  async cleanup(ctx) {
    const copyPath = ctx.meta.workspace?.rootPath ?? ctx.meta.cwd
    const copyRemoved = await removeCopyWorkspace(
      ctx.brokerRoot,
      ctx.meta.chatId,
      ctx.worktreesDir,
      copyPath,
    )
    return { copyRemoved }
  },
}

export const InplaceWorkspaceDriver: WorkspaceDriver = {
  mode: 'inplace',
  capabilities(meta) {
    return deriveWorkspaceCapabilities('inplace', {
      vcsKind: meta.workspace?.vcsKind ?? 'non-git',
      readonly: meta.workspace?.readonly === true,
    })
  },
  async prepare(ctx) {
    if (ctx.chatId !== undefined) {
      await acquireInplaceLease(ctx.brokerRoot, ctx.projectPath, ctx.chatId, {
        ...(ctx.readonly === true ? { readonly: true } : {}),
        ...(ctx.allowSharedInplace === true ? { allowShared: true } : {}),
      })
      if (ctx.vcsKind === 'non-git' && ctx.readonly !== true) {
        await captureNonGitBaseline(ctx.brokerRoot, ctx.chatId, ctx.projectPath)
      }
    }
    return { rootPath: ctx.projectPath }
  },
  async upgradeLease(ctx) {
    await upgradeInplaceLeaseToWrite(ctx.brokerRoot, ctx.projectPath, ctx.chatId, {
      ...(ctx.allowShared === true ? { allowShared: true } : {}),
    })
  },
  async diff(ctx) {
    const vcsKind = ctx.meta.workspace?.vcsKind ?? 'non-git'
    const projectPath = ctx.meta.projectPath ?? ctx.meta.workspace?.rootPath ?? ctx.meta.cwd
    const maxChars = ctx.maxChars ?? DEFAULT_DIFF_MAX_CHARS
    if ((vcsKind === 'git-remote' || vcsKind === 'git-local') && ctx.git !== null && ctx.git !== undefined) {
      return computeGitDiffResponse('inplace', vcsKind, projectPath, ctx.git, ctx.baseRef, maxChars)
    }
    const chatDiffPatch = await readChatLogDiffPatch(ctx.brokerRoot, ctx.meta.chatId)
    const nonGit = await computeInplaceNonGitDiff(
      ctx.brokerRoot,
      ctx.meta.chatId,
      projectPath,
      chatDiffPatch,
    )
    return convertNonGitDiffResponse(nonGit, vcsKind, maxChars)
  },
  async rollback(ctx) {
    return rollbackNonGitInplaceChanges(ctx.brokerRoot, ctx.chatId, ctx.projectPath, ctx.paths)
  },
  async cleanup(ctx) {
    const projectPath = ctx.meta.projectPath ?? ctx.meta.workspace?.rootPath ?? ctx.meta.cwd
    const leaseReleased = await releaseInplaceLease(ctx.brokerRoot, projectPath, ctx.meta.chatId)
    await cleanupNonGitSnapshot(ctx.brokerRoot, ctx.meta.chatId)
    return { leaseReleased }
  },
}

const NoneWorkspaceDriver: WorkspaceDriver = {
  mode: 'none',
  capabilities() {
    return deriveWorkspaceCapabilities('none')
  },
  async diff(ctx) {
    return {
      mode: 'none',
      vcsKind: ctx.meta.workspace?.vcsKind ?? 'non-git',
      files: [],
      patch: '',
      totalAdded: 0,
      totalRemoved: 0,
    }
  },
  async cleanup() {
    return {}
  },
}

/** 按工作区模式获取对应的统一 `WorkspaceDriver`。 */
export function resolveWorkspaceDriver(mode: TaskWorkspaceMode): WorkspaceDriver {
  switch (mode) {
    case 'worktree':
      return GitWorktreeDriver
    case 'copy':
      return CopyWorkspaceDriver
    case 'inplace':
      return InplaceWorkspaceDriver
    case 'none':
      return NoneWorkspaceDriver
  }
}

/** 按 `ChatMeta` 推导并获取对应的 `WorkspaceDriver`。 */
export function resolveWorkspaceDriverForMeta(
  meta: Pick<ChatMeta, 'workspace' | 'worktree'>,
): WorkspaceDriver {
  const mode: TaskWorkspaceMode =
    meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
  return resolveWorkspaceDriver(mode)
}

/** 统一 Task Diff 内部入口：自动按 `WorkspaceDriver` 路由 Git / Copy / Inplace Diff。 */
export async function computeUnifiedTaskDiff(ctx: WorkspaceDiffContext): Promise<TaskDiffResponse> {
  const driver = resolveWorkspaceDriverForMeta(ctx.meta)
  return driver.diff(ctx)
}
