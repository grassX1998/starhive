import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import type {
  GitRemoteEntry,
  ProjectVcsKind,
  TaskLocalMergeStrategy,
  TaskMergeLocalResponse,
} from '@starhive/protocol'

import { GitError } from './env.js'
import { isValidGitRefName } from './worktree.js'
import type { GitExecOptions } from './worktreeOps.js'

export interface GitLocalOpsDeps {
  home: string
  platform: NodeJS.Platform
  resolveRoot: (input: string, opts?: { forbidAncestors?: boolean }) => Promise<string>
  assertPathAllowed: (target: string, opts?: { forbidAncestors?: boolean }) => Promise<void>
  resolveRepoTopLevel: (root: string) => Promise<string>
  resolveRepoLockKey: (root: string) => Promise<string>
  serialize: <T>(root: string, task: () => Promise<T>) => Promise<T>
  execGit: (
    root: string,
    args: string[],
    exec?: GitExecOptions,
  ) => Promise<{ stdout: Buffer; stderr: string }>
  execGitWithStatus: (
    root: string,
    args: string[],
    exec?: GitExecOptions,
  ) => Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }>
  readStatus: (
    root: string,
    untrackedMode: 'all' | 'normal',
  ) => Promise<{ branch: string | null; changes: Array<{ path: string }> }>
  remoteInfo: (input: {
    root: string
  }) => Promise<{ remotes: GitRemoteEntry[]; defaultBranch?: string }>
  isGitInstalled: () => Promise<boolean>
}

export interface GitDirectoryInspection {
  projectPath: string
  exists: boolean
  gitInstalled: boolean
  isGitRepo: boolean
  vcsKind: ProjectVcsKind
  repoRoot?: string
  isSubdirOfRepo?: boolean
  hasCommits: boolean
  hasRemotes: boolean
  remotes: GitRemoteEntry[]
  defaultBranch?: string
  /** 当前检出分支名（detached HEAD 或无提交时为 undefined）。 */
  currentBranch?: string
  /** 当前 HEAD 是否处于 detached 状态（仅 hasCommits 为 true 时探测）。 */
  isDetached?: boolean
  /** 当前 HEAD 落后本地/远端默认分支的提交数（仅轻量本地 rev-list --count，不做网络 fetch）。 */
  behindDefaultBranch?: number
  /** 工作区是否存在未提交改动。 */
  dirty?: boolean
}

export interface GitInitProjectInput {
  projectPath: string
  initialBranch?: string
  createInitialCommit?: boolean
}

export interface GitInitProjectResult {
  initialized: boolean
  repoRoot: string
  defaultBranch: string
  initialCommitSha?: string
}

export interface GitMergeLocalInput {
  repoRoot: string
  worktreePath: string
  branch: string
  baseBranch: string
  strategy?: TaskLocalMergeStrategy
  commitMessage?: string
}

function normalizeForCompare(p: string, platform: NodeJS.Platform): string {
  const resolved = resolve(p).replace(/[\\/]+$/, '')
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

const FALLBACK_GIT_AUTHOR = [
  '-c',
  'user.name=Starhive',
  '-c',
  'user.email=starhive@local',
] as const

export function createGitLocalOps(deps: GitLocalOpsDeps) {
  /**
   * 探测任意目录的 Git / VCS 状态（绝不因非 Git 或空仓库抛错）。
   * 若目录本身无 `.git` 但外层命中 `$HOME`，视为非 Git 目录以免误将家目录当代码仓。
   */
  async function inspectDirectory(projectPathInput: string): Promise<GitDirectoryInspection> {
    const projectPath = await deps.resolveRoot(projectPathInput)
    const dirInfo = await stat(projectPath).catch(() => null)
    const exists = dirInfo !== null && dirInfo.isDirectory()
    const gitInstalled = await deps.isGitInstalled()

    if (!exists || !gitInstalled) {
      return {
        projectPath,
        exists,
        gitInstalled,
        isGitRepo: false,
        vcsKind: 'non-git',
        hasCommits: false,
        hasRemotes: false,
        remotes: [],
      }
    }

    const topCheck = await deps.execGitWithStatus(projectPath, [
      'rev-parse',
      '--show-toplevel',
    ])
    const rawTop = topCheck.exitCode === 0 ? topCheck.stdout.toString('utf8').trim() : ''
    if (topCheck.exitCode !== 0 || rawTop.length === 0) {
      return {
        projectPath,
        exists: true,
        gitInstalled: true,
        isGitRepo: false,
        vcsKind: 'non-git',
        hasCommits: false,
        hasRemotes: false,
        remotes: [],
      }
    }

    const repoRoot = resolve(rawTop)
    await deps.assertPathAllowed(repoRoot)
    const normProject = normalizeForCompare(projectPath, deps.platform)
    const normRepo = normalizeForCompare(repoRoot, deps.platform)
    const normHome = normalizeForCompare(deps.home, deps.platform)
    const isSubdirOfRepo = normProject !== normRepo

    // 若外层仓库恰好落在用户家目录且当前项目只是其下子目录，按非 Git 目录安全处理。
    if (isSubdirOfRepo && normRepo === normHome) {
      return {
        projectPath,
        exists: true,
        gitInstalled: true,
        isGitRepo: false,
        vcsKind: 'non-git',
        hasCommits: false,
        hasRemotes: false,
        remotes: [],
      }
    }

    const [headCheck, info] = await Promise.all([
      deps.execGitWithStatus(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']),
      deps.remoteInfo({ root: repoRoot }).catch(
        (): { remotes: GitRemoteEntry[]; defaultBranch?: string } => ({ remotes: [] }),
      ),
    ])
    const hasCommits =
      headCheck.exitCode === 0 && headCheck.stdout.toString('utf8').trim().length > 0
    const remotes = info.remotes
    const hasRemotes = remotes.length > 0
    const vcsKind: ProjectVcsKind = !hasCommits
      ? 'git-empty'
      : hasRemotes
        ? 'git-remote'
        : 'git-local'

    let currentBranch: string | undefined
    let isDetached: boolean | undefined
    let behindDefaultBranch: number | undefined
    let dirty: boolean | undefined

    if (hasCommits) {
      const preferredRemote = remotes.find(r => r.name === 'origin')?.name ?? remotes[0]?.name
      const defaultBranch = info.defaultBranch
      const [symRes, statusRes, behindRes] = await Promise.all([
        deps.execGitWithStatus(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
        deps.readStatus(repoRoot, 'normal').catch(() => null),
        (async (): Promise<number | undefined> => {
          if (defaultBranch === undefined || !isValidGitRefName(defaultBranch)) return undefined
          const candidates: string[] = []
          if (preferredRemote !== undefined && isValidGitRefName(preferredRemote)) {
            candidates.push(`refs/remotes/${preferredRemote}/${defaultBranch}`)
          }
          candidates.push(`refs/heads/${defaultBranch}`)
          for (const ref of candidates) {
            const rev = await deps.execGitWithStatus(repoRoot, [
              'rev-list',
              '--count',
              `HEAD..${ref}`,
            ])
            if (rev.exitCode === 0) {
              const count = Number.parseInt(rev.stdout.toString('utf8').trim(), 10)
              if (Number.isFinite(count) && count >= 0) return count
            }
          }
          return undefined
        })(),
      ])

      const rawBranch = symRes.exitCode === 0 ? symRes.stdout.toString('utf8').trim() : ''
      if (rawBranch.length > 0) {
        currentBranch = rawBranch
        isDetached = false
      } else {
        isDetached = true
      }
      if (behindRes !== undefined) behindDefaultBranch = behindRes
      if (statusRes !== null) dirty = statusRes.changes.length > 0
    }

    return {
      projectPath,
      exists: true,
      gitInstalled: true,
      isGitRepo: true,
      vcsKind,
      repoRoot,
      ...(isSubdirOfRepo ? { isSubdirOfRepo: true } : {}),
      hasCommits,
      hasRemotes,
      remotes,
      ...(info.defaultBranch !== undefined ? { defaultBranch: info.defaultBranch } : {}),
      ...(currentBranch !== undefined ? { currentBranch } : {}),
      ...(isDetached !== undefined ? { isDetached } : {}),
      ...(behindDefaultBranch !== undefined ? { behindDefaultBranch } : {}),
      ...(dirty !== undefined ? { dirty } : {}),
    }
  }

  /**
   * 显式用户触发的 `git init`（支持可选首个空提交，供 `non-git` 或 `git-empty` 升级）。
   */
  async function initProject(input: GitInitProjectInput): Promise<GitInitProjectResult> {
    const projectPath = await deps.resolveRoot(input.projectPath, { forbidAncestors: true })
    const dirInfo = await stat(projectPath).catch(() => null)
    if (dirInfo === null || !dirInfo.isDirectory()) {
      throw new GitError('NOT_FOUND', `项目目录不存在：${projectPath}`)
    }
    const branch = input.initialBranch?.trim() || 'main'
    if (!isValidGitRefName(branch)) {
      throw new GitError('BAD_REQUEST', `非法初始分支名：${branch}`)
    }

    const lockKey = await deps.resolveRepoLockKey(projectPath)
    return deps.serialize(lockKey, async () => {
      const current = await inspectDirectory(projectPath)
      let initialized = false
      let repoRoot = projectPath
      let defaultBranch = branch

      if (!current.isGitRepo) {
        const initRes = await deps.execGitWithStatus(
          projectPath,
          ['init', '-b', branch],
          { write: true },
        )
        if (initRes.exitCode !== 0) {
          // 兼容较旧版本 git（不支持 -b）
          await deps.execGit(projectPath, ['init'], { write: true })
          await deps.execGitWithStatus(
            projectPath,
            ['symbolic-ref', 'HEAD', `refs/heads/${branch}`],
            { write: true },
          )
        }
        initialized = true
      } else {
        repoRoot = current.repoRoot ?? projectPath
        await deps.assertPathAllowed(repoRoot, { forbidAncestors: true })
        defaultBranch = current.defaultBranch ?? branch
      }

      let initialCommitSha: string | undefined
      if (input.createInitialCommit === true) {
        const headCheck = await deps.execGitWithStatus(repoRoot, [
          'rev-parse',
          '--verify',
          '--quiet',
          'HEAD^{commit}',
        ])
        if (headCheck.exitCode !== 0) {
          const commitRes = await deps.execGitWithStatus(
            repoRoot,
            ['commit', '--allow-empty', '-m', 'chore: initial commit'],
            { write: true },
          )
          if (commitRes.exitCode !== 0) {
            await deps.execGit(
              repoRoot,
              [...FALLBACK_GIT_AUTHOR, 'commit', '--allow-empty', '-m', 'chore: initial commit'],
              { write: true },
            )
          }
          const shaOut = await deps.execGit(repoRoot, ['rev-parse', 'HEAD'])
          initialCommitSha = shaOut.stdout.toString('utf8').trim()
          const symOut = await deps.execGitWithStatus(repoRoot, [
            'symbolic-ref',
            '--quiet',
            '--short',
            'HEAD',
          ])
          if (symOut.exitCode === 0 && symOut.stdout.toString('utf8').trim().length > 0) {
            defaultBranch = symOut.stdout.toString('utf8').trim()
          }
        } else {
          initialCommitSha = headCheck.stdout.toString('utf8').trim()
        }
      }

      return {
        initialized,
        repoRoot,
        defaultBranch,
        ...(initialCommitSha !== undefined ? { initialCommitSha } : {}),
      }
    })
  }

  /**
   * 纯本地 Git / Worktree 一键合并回 `baseBranch`。
   * - 可 Fast-Forward 且主目录未检出 `baseBranch` 时用 `git update-ref` 零干扰推进引用；
   * - 主目录检出 `baseBranch` 且干净时在主目录合并；
   * - 发生冲突立即 `merge --abort` / `reset --merge` 保护主目录并返回冲突文件列表。
   */
  async function mergeLocal(input: GitMergeLocalInput): Promise<TaskMergeLocalResponse> {
    if (!isValidGitRefName(input.branch) || !isValidGitRefName(input.baseBranch)) {
      throw new GitError('BAD_REQUEST', '非法分支名')
    }
    const repoRoot = await deps.resolveRepoTopLevel(await deps.resolveRoot(input.repoRoot))
    const lockKey = await deps.resolveRepoLockKey(repoRoot)
    const worktreePath = await deps.resolveRoot(input.worktreePath)
    const strategy: TaskLocalMergeStrategy = input.strategy ?? 'ff-only'

    return deps.serialize(lockKey, async () => {
      const wtExists = await stat(worktreePath)
        .then(s => s.isDirectory())
        .catch(() => false)
      if (wtExists) {
        const wtStatus = await deps.readStatus(worktreePath, 'normal')
        if (wtStatus.changes.length > 0) {
          return {
            merged: false,
            reason: 'dirty_worktree',
            message: `Worktree 存在 ${wtStatus.changes.length} 处未提交改动，请先提交后再合并。`,
          }
        }
      }

      const [taskShaRes, baseShaRes] = await Promise.all([
        deps.execGitWithStatus(repoRoot, [
          'rev-parse',
          '--verify',
          '--quiet',
          `refs/heads/${input.branch}^{commit}`,
        ]),
        deps.execGitWithStatus(repoRoot, [
          'rev-parse',
          '--verify',
          '--quiet',
          `refs/heads/${input.baseBranch}^{commit}`,
        ]),
      ])
      const taskSha = taskShaRes.exitCode === 0 ? taskShaRes.stdout.toString('utf8').trim() : ''
      const baseSha = baseShaRes.exitCode === 0 ? baseShaRes.stdout.toString('utf8').trim() : ''
      if (taskSha.length === 0) {
        throw new GitError('NOT_FOUND', `找不到任务分支：${input.branch}`)
      }
      if (baseSha.length === 0) {
        throw new GitError('NOT_FOUND', `找不到基准本地分支：${input.baseBranch}`)
      }

      // 1. 已是 baseBranch 祖先：幂等视为已合入
      const alreadyAnc = await deps.execGitWithStatus(repoRoot, [
        'merge-base',
        '--is-ancestor',
        taskSha,
        baseSha,
      ])
      if (alreadyAnc.exitCode === 0) {
        return {
          merged: true,
          alreadyMerged: true,
          mergeCommitSha: baseSha,
          previousBaseSha: baseSha,
        }
      }

      const mainHeadRes = await deps.execGitWithStatus(repoRoot, [
        'symbolic-ref',
        '--quiet',
        '--short',
        'HEAD',
      ])
      const mainCurrentBranch =
        mainHeadRes.exitCode === 0 ? mainHeadRes.stdout.toString('utf8').trim() : null

      // 2. 判断是否可 Fast-Forward（baseSha 是 taskSha 祖先）
      const canFastForwardRes = await deps.execGitWithStatus(repoRoot, [
        'merge-base',
        '--is-ancestor',
        baseSha,
        taskSha,
      ])
      const canFastForward = canFastForwardRes.exitCode === 0

      if (canFastForward && strategy === 'ff-only') {
        if (mainCurrentBranch !== input.baseBranch) {
          // 主目录未检出 baseBranch：直接原子 update-ref，零干扰！
          await deps.execGit(
            repoRoot,
            ['update-ref', `refs/heads/${input.baseBranch}`, taskSha, baseSha],
            { write: true },
          )
          return {
            merged: true,
            mergeCommitSha: taskSha,
            previousBaseSha: baseSha,
          }
        }
        const mainStatus = await deps.readStatus(repoRoot, 'normal')
        if (mainStatus.changes.length > 0) {
          return {
            merged: false,
            reason: 'main_worktree_dirty',
            message: `主目录当前位于 ${input.baseBranch} 且有 ${mainStatus.changes.length} 处未提交改动，请先提交或暂存主目录改动。`,
          }
        }
        await deps.execGit(repoRoot, ['merge', '--ff-only', `refs/heads/${input.branch}`], {
          write: true,
        })
        return {
          merged: true,
          mergeCommitSha: taskSha,
          previousBaseSha: baseSha,
        }
      }

      if (!canFastForward && strategy === 'ff-only') {
        return {
          merged: false,
          reason: 'diverged',
          message: `分支 ${input.branch} 与 ${input.baseBranch} 已分叉，无法 Fast-Forward；请先在 Task Worktree 中 rebase/merge ${input.baseBranch}，或改用 merge / squash 策略。`,
        }
      }

      // 3. merge / squash 策略要求主目录位于 baseBranch 且工作区干净，避免静默切换主目录分支
      if (mainCurrentBranch !== input.baseBranch) {
        return {
          merged: false,
          reason: 'main_worktree_dirty',
          message: `非 Fast-Forward 合并要求主目录位于基准分支 ${input.baseBranch}（当前为 ${mainCurrentBranch ?? 'detached HEAD'}），请先将主目录切回 ${input.baseBranch} 或在 Task 分支 rebase 后使用 ff-only。`,
        }
      }
      const mainStatus = await deps.readStatus(repoRoot, 'normal')
      if (mainStatus.changes.length > 0) {
        return {
          merged: false,
          reason: 'main_worktree_dirty',
          message: `主目录存在 ${mainStatus.changes.length} 处未提交改动，请先清理后再合并。`,
        }
      }

      const message =
        input.commitMessage?.trim() || `Merge branch '${input.branch}' into ${input.baseBranch}`
      if (strategy === 'merge') {
        const mergeRes = await deps.execGitWithStatus(
          repoRoot,
          ['merge', '--no-ff', '-m', message, `refs/heads/${input.branch}`],
          { write: true },
        )
        if (mergeRes.exitCode !== 0) {
          const conflicts = await collectConflictsAndAbort(repoRoot, 'merge')
          if (conflicts.length > 0) {
            return {
              merged: false,
              reason: 'conflict',
              conflictFiles: conflicts,
              message: `合并产生 ${conflicts.length} 个文件冲突，已自动回滚主目录；请先在 Task Worktree 内合并 ${input.baseBranch} 解决冲突。`,
            }
          }
          // 可能是缺少 user.name / user.email，用兜底作者再试一次
          const retry = await deps.execGitWithStatus(
            repoRoot,
            [...FALLBACK_GIT_AUTHOR, 'merge', '--no-ff', '-m', message, `refs/heads/${input.branch}`],
            { write: true },
          )
          if (retry.exitCode !== 0) {
            const retryConflicts = await collectConflictsAndAbort(repoRoot, 'merge')
            return {
              merged: false,
              reason: 'conflict',
              ...(retryConflicts.length > 0 ? { conflictFiles: retryConflicts } : {}),
              message: retry.stderr.trim() || '本地合并失败',
            }
          }
        }
      } else {
        // squash
        const sqRes = await deps.execGitWithStatus(
          repoRoot,
          ['merge', '--squash', `refs/heads/${input.branch}`],
          { write: true },
        )
        if (sqRes.exitCode !== 0) {
          const conflicts = await collectConflictsAndAbort(repoRoot, 'squash')
          return {
            merged: false,
            reason: 'conflict',
            ...(conflicts.length > 0 ? { conflictFiles: conflicts } : {}),
            message:
              conflicts.length > 0
                ? `Squash 合并产生 ${conflicts.length} 个文件冲突，已自动回滚主目录。`
                : sqRes.stderr.trim() || 'Squash 合并失败',
          }
        }
        const commitRes = await deps.execGitWithStatus(
          repoRoot,
          ['commit', '-m', message],
          { write: true },
        )
        if (commitRes.exitCode !== 0) {
          const retryCommit = await deps.execGitWithStatus(
            repoRoot,
            [...FALLBACK_GIT_AUTHOR, 'commit', '-m', message],
            { write: true },
          )
          if (retryCommit.exitCode !== 0) {
            await deps.execGitWithStatus(repoRoot, ['reset', '--merge', baseSha], { write: true })
            throw new GitError('INTERNAL', retryCommit.stderr.trim() || 'Squash 提交失败')
          }
        }
      }

      const newHead = (await deps.execGit(repoRoot, ['rev-parse', 'HEAD'])).stdout
        .toString('utf8')
        .trim()
      return {
        merged: true,
        mergeCommitSha: newHead,
        previousBaseSha: baseSha,
      }
    })
  }

  async function collectConflictsAndAbort(
    repoRoot: string,
    mode: 'merge' | 'squash',
  ): Promise<string[]> {
    const diffOut = await deps.execGitWithStatus(repoRoot, [
      'diff',
      '--name-only',
      '--diff-filter=U',
    ])
    const files =
      diffOut.exitCode === 0
        ? diffOut.stdout
            .toString('utf8')
            .split('\n')
            .map(l => l.trim())
            .filter(Boolean)
        : []
    if (mode === 'merge') {
      await deps.execGitWithStatus(repoRoot, ['merge', '--abort'], { write: true })
    } else {
      await deps.execGitWithStatus(repoRoot, ['reset', '--merge'], { write: true })
    }
    return files
  }

  return {
    inspectDirectory,
    initProject,
    mergeLocal,
  }
}
