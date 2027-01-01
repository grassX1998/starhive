import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import {
  hasInplaceBranchDrift,
  type BrokerReqBody,
  type BrokerResBody,
  type ChatTaskWorkspace,
  type InplaceBranchHealth,
  type ProjectVcsKind,
  type TaskCreateWorkspaceMode,
  type TaskLocalMergeStrategy,
  type TaskRecyclePolicy,
} from '@starhive/protocol'

import type { GitManager } from '../../git/runner.js'
import { isPathWithin, isRealPathStrictlyWithin } from '../../git/worktree.js'
import type { Logger } from '../../log.js'
import { listChatMetas, loadChatState, type ChatMeta } from '../log.js'
import { patchChatMetaAndInvalidate } from './runtimeLifecycle.js'

/** 孤儿只读 detached worktree（`ro-*`）清理宽限期：默认 10 分钟。 */
export const DEFAULT_ORPHAN_READONLY_WT_GRACE_MS = 10 * 60 * 1000

/** 判定任务是否运行在受控只读 detached HEAD worktree 中。 */
export function isReadonlyDetachedWorktree(
  meta: Pick<ChatMeta, 'worktree' | 'workspace'> | null | undefined,
): boolean {
  if (meta === null || meta === undefined) return false
  return meta.worktree?.detached === true && meta.workspace?.readonly === true
}

export interface ReadonlyDetachedDecisionInput {
  isGitRepo: boolean
  effectiveReadonly: boolean
  requestedMode: TaskCreateWorkspaceMode
  explicitWorkspaceMode?: TaskCreateWorkspaceMode
  isTainted: boolean
  branchHealth?: InplaceBranchHealth
  recyclePolicy?: TaskRecyclePolicy
  cronScout?: boolean
}

/**
 * 判定只读任务是否应自动启用基于 `origin/<defaultBranch>` 的只读 detached worktree：
 * 1. 仅对有效 Git 仓库且只读任务生效；
 * 2. 显式传 `workspaceMode: 'inplace'` 时保持主目录原地语义；
 * 3. `auto` 模式下，若主目录存在分支漂移（非默认分支/detached/落后默认分支）或属于无人值守自动化巡检
 *    （`cronScout === true` 或 `recyclePolicy === 'on_stage_done' | 'on_idle_grace'`），自动启用只读 detached worktree；
 * 4. 带外部 Taint 的只读 Plan 任务在主目录漂移且未显式要求 `inplace` 时，同样启用只读 detached worktree。
 */
export function shouldUseReadonlyDetachedWorktree(input: ReadonlyDetachedDecisionInput): boolean {
  if (!input.isGitRepo || !input.effectiveReadonly) return false
  if (input.explicitWorkspaceMode === 'inplace') return false
  const drifted = hasInplaceBranchDrift(input.branchHealth)
  if (input.isTainted) {
    return drifted
  }
  if (input.requestedMode !== 'auto') return false
  if (drifted) return true
  return (
    input.cronScout === true ||
    input.recyclePolicy === 'on_stage_done' ||
    input.recyclePolicy === 'on_idle_grace'
  )
}

/** 构造只读 detached worktree 或常规 worktree 的 `git.worktreeCreate` 入参。 */
export function buildTaskWorktreeCreateInput(input: {
  projectPath: string
  baseRef?: string
  inspectedDefaultBranch?: string
  branch?: string
  vcsKind: ProjectVcsKind
  fetchRemote?: boolean
  strictFetch?: boolean
  copyPatterns?: string[]
  useReadonlyDetached: boolean
}): BrokerReqBody<'git.worktreeCreate'> {
  const baseRef = input.baseRef ?? input.inspectedDefaultBranch ?? 'HEAD'
  if (input.useReadonlyDetached) {
    return {
      root: input.projectPath,
      baseRef,
      detached: true,
      fetchRemote: input.vcsKind === 'git-local' ? false : (input.fetchRemote ?? true),
      ...(input.strictFetch === true && input.vcsKind !== 'git-local' ? { strictFetch: true } : {}),
    }
  }
  const fetchRemote = input.vcsKind === 'git-local' ? false : input.fetchRemote
  return {
    root: input.projectPath,
    baseRef,
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(fetchRemote !== undefined ? { fetchRemote } : {}),
    ...(input.copyPatterns !== undefined ? { copyPatterns: input.copyPatterns } : {}),
  }
}

/** 构造 worktree 模式下落盘的 `ChatTaskWorkspace` 结构。 */
export function buildWorktreeTaskWorkspace(input: {
  wt: BrokerResBody<'git.worktreeCreate'>
  vcsKind: ProjectVcsKind
  effectiveReadonly: boolean
  useReadonlyDetached: boolean
  allowAutoMergeLocal: boolean
  autoMergeLocalStrategy?: TaskLocalMergeStrategy
}): ChatTaskWorkspace {
  return {
    mode: 'worktree',
    rootPath: input.wt.path,
    vcsKind: input.vcsKind,
    ...(input.effectiveReadonly ? { readonly: true } : {}),
    ...(input.wt.headSha !== undefined ? { baseCommitSha: input.wt.headSha } : {}),
    ...(input.useReadonlyDetached ? { detachedWorktree: true } : {}),
    ...(!input.useReadonlyDetached && input.vcsKind === 'git-local' && input.allowAutoMergeLocal
      ? {
          autoMergeLocal: true,
          ...(input.autoMergeLocalStrategy !== undefined
            ? { autoMergeLocalStrategy: input.autoMergeLocalStrategy }
            : {}),
        }
      : {}),
  }
}

/** 从 worktree 目录内的 `.git` 指针文件反推所属主仓库根目录（`<repo>/.git/worktrees/<name>` -> `<repo>`）。 */
async function inferRepoRootFromWorktreeDir(worktreeDir: string): Promise<string | null> {
  try {
    const raw = await readFile(join(worktreeDir, '.git'), 'utf8')
    const match = /^gitdir:\s*(.+)$/m.exec(raw)
    if (match === null || match[1] === undefined) return null
    const gitdir = resolve(worktreeDir, match[1].trim())
    const worktreesParent = dirname(gitdir)
    const dotGitDir = dirname(worktreesParent)
    if (dotGitDir.endsWith('/.git') || dotGitDir.endsWith('\\.git')) {
      return dirname(dotGitDir)
    }
    return null
  } catch {
    return null
  }
}

export interface PruneOrphanReadonlyWorktreesOptions {
  root: string
  worktreesDir: string
  git?: Pick<GitManager, 'worktreeRemove'>
  nowMs?: number
  graceMs?: number
  logger?: Logger
}

/**
 * 周期/启动反熵清理：扫描 `<worktreesDir>/<repoSlug>/ro-*` 目录，
 * 移除无活跃未归档 `ChatMeta` 引用且 mtime 超过宽限期的孤儿只读 detached worktree。
 */
export async function pruneOrphanReadonlyWorktrees(
  options: PruneOrphanReadonlyWorktreesOptions,
): Promise<{ prunedPaths: string[] }> {
  const { root, worktreesDir, git, logger } = options
  const nowMs = options.nowMs ?? Date.now()
  const graceMs = options.graceMs ?? DEFAULT_ORPHAN_READONLY_WT_GRACE_MS
  const prunedPaths: string[] = []

  let repoEntries
  try {
    repoEntries = await readdir(worktreesDir, { withFileTypes: true })
  } catch {
    return { prunedPaths }
  }

  const metas = await listChatMetas(root).catch(() => [])
  const activePaths = new Set<string>()
  for (const meta of metas) {
    if (meta.archived === true) continue
    if (meta.worktree !== undefined && meta.worktree.cleanedAt === undefined) {
      activePaths.add(resolve(meta.worktree.path))
    }
    if (meta.workspace?.mode === 'worktree' && meta.workspace.cleanedAt === undefined) {
      activePaths.add(resolve(meta.workspace.rootPath))
    }
  }

  for (const repoEntry of repoEntries) {
    if (!repoEntry.isDirectory()) continue
    const repoSlugDir = join(worktreesDir, repoEntry.name)
    let wtEntries
    try {
      wtEntries = await readdir(repoSlugDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const wtEntry of wtEntries) {
      if (!wtEntry.isDirectory() || !wtEntry.name.startsWith('ro-')) continue
      const candidatePath = resolve(repoSlugDir, wtEntry.name)
      if (activePaths.has(candidatePath)) continue
      if (!(await isRealPathStrictlyWithin(candidatePath, worktreesDir))) continue
      const info = await stat(candidatePath).catch(() => null)
      if (info === null || nowMs - info.mtimeMs < graceMs) continue

      const repoRoot = await inferRepoRootFromWorktreeDir(candidatePath)
      let removed = false
      if (repoRoot !== null && git !== undefined) {
        try {
          await git.worktreeRemove({ root: repoRoot, path: candidatePath, force: true })
          removed = true
        } catch (error) {
          logger?.warn(
            `orphan readonly worktree remove fallback (${candidatePath}): ${(error as Error).message}`,
          )
        }
      }
      if (!removed) {
        await rm(candidatePath, { recursive: true, force: true }).catch(() => undefined)
      }
      prunedPaths.push(candidatePath)
    }
  }

  return { prunedPaths }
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
    if (meta.worktree.cleanedAt !== undefined || meta.worktree.detached === true) continue
    if (resolve(meta.worktree.path) !== normPath) continue
    if (meta.worktree.branch === options.branch) continue
    const nextWorktree = { ...meta.worktree, branch: options.branch }
    const updatedAt = options.now().toISOString()
    await patchChatMetaAndInvalidate(options, meta.chatId, { worktree: nextWorktree, updatedAt })
    updated = true
  }
  if (updated) options.notifyChatsChanged()
}
