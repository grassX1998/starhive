import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { basename, dirname, relative, resolve } from 'node:path'

import type { BrokerReqBody, BrokerResBody } from '@starhive/protocol'

import { classifyFailure, GitError, isMissingRemoteRef } from './env.js'
import { withGitAuth, type ResolvedGitAuth } from './gitAuth.js'
import { parseWorktrees } from './parser.js'
import {
  copyWorktreeIncludes,
  isPathWithin,
  isRealPathStrictlyWithin,
  isSignalAborted,
  isValidGitRefName,
  resolveExistingRealpath,
  sanitizeWorktreeSlug,
} from './worktree.js'

export interface WorktreeCreateHooks {
  onStage?: (
    stage: 'fetch' | 'checkout' | 'files',
    status: 'running' | 'done' | 'skipped' | 'warning',
    detail?: string,
  ) => void
  signal?: AbortSignal
}

export interface GitExecOptions {
  write?: boolean
  timeoutMs?: number
  maxOutputBytes?: number
  envOverrides?: Record<string, string | undefined>
  redactSecretsList?: readonly string[]
  signal?: AbortSignal
}

export interface WorktreeOpsDeps {
  env: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  deniedRoots?: readonly string[]
  worktreesDir: string
  writeTimeoutMs: number
  fetchTimeoutMs: number
  resolveRoot: (input: string, opts?: { forbidAncestors?: boolean }) => Promise<string>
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
  runRead: (root: string, args: string[], maxOutputBytes?: number) => Promise<string>
  runWrite: (root: string, args: string[]) => Promise<void>
  resolveGitAuth?: (repoRoot: string, remoteName?: string) => Promise<ResolvedGitAuth | null>
}

function assertSafeRemoteName(name: string): void {
  if (
    name.length === 0 ||
    name.length > 128 ||
    name.startsWith('-') ||
    /[\s\0-\x1f\x7f]/.test(name)
  ) {
    throw new GitError('BAD_REQUEST', `非法 remote 名称：${name}`)
  }
}

export function createGitWorktreeOps(deps: WorktreeOpsDeps) {
  let worktreeListZSupported = true

  async function resolveCommitSha(
    root: string,
    ref: string,
    preferRemote?: string,
  ): Promise<string> {
    const candidates =
      preferRemote !== undefined
        ? [
            `refs/remotes/${preferRemote}/${ref}`,
            ref,
            `refs/heads/${ref}`,
            `refs/remotes/origin/${ref}`,
          ]
        : [ref, `refs/heads/${ref}`, `refs/remotes/origin/${ref}`]
    for (const candidate of candidates) {
      const check = await deps.execGitWithStatus(root, [
        'rev-parse',
        '--verify',
        '--quiet',
        `${candidate}^{commit}`,
      ])
      if (check.exitCode === 0) {
        const sha = check.stdout.toString('utf8').trim()
        if (sha.length > 0) return sha
      }
    }
    throw new GitError('NOT_FOUND', `git 中找不到该引用：${ref}`)
  }

  async function branchExists(root: string, branch: string): Promise<boolean> {
    const check = await deps.execGitWithStatus(root, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ])
    return check.exitCode === 0
  }

  async function worktreeList(
    input: BrokerReqBody<'git.worktreeList'>,
  ): Promise<BrokerResBody<'git.worktreeList'>> {
    const root = await deps.resolveRoot(input.root)
    if (worktreeListZSupported) {
      const check = await deps.execGitWithStatus(root, ['worktree', 'list', '--porcelain', '-z'])
      if (check.exitCode === 0) {
        return { worktrees: parseWorktrees(check.stdout.toString('utf8')) }
      }
      // Git < 2.36（如 Ubuntu 22.04 默认 Git 2.34.1）不支持 `worktree list -z`，回退到 `--porcelain`
      if (/unknown switch|unknown option|usage:\s*git worktree/i.test(check.stderr)) {
        worktreeListZSupported = false
      } else {
        throw classifyFailure(check.stderr, check.exitCode)
      }
    }
    const output = await deps.runRead(root, ['worktree', 'list', '--porcelain'])
    return { worktrees: parseWorktrees(output) }
  }

  async function worktreeCreate(
    input: BrokerReqBody<'git.worktreeCreate'>,
    hooks?: WorktreeCreateHooks,
  ): Promise<BrokerResBody<'git.worktreeCreate'>> {
    if (!isValidGitRefName(input.baseRef)) {
      throw new GitError('BAD_REQUEST', `非法基准分支名：${input.baseRef}`)
    }
    const detached = input.detached === true
    const branch = detached ? '' : (input.branch ?? `task/${randomBytes(4).toString('hex')}`)
    if (!detached && !isValidGitRefName(branch)) {
      throw new GitError('BAD_REQUEST', `非法目标分支名：${branch}`)
    }

    const root = await deps.resolveRoot(input.root)
    const repoRoot = await deps.resolveRepoTopLevel(root)
    const lockKey = await deps.resolveRepoLockKey(repoRoot)

    if (isSignalAborted(hooks?.signal)) {
      throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
    }

    let startSha: string | null = null
    if (input.fetchRemote === true) {
      hooks?.onStage?.('fetch', 'running', input.baseRef)
      const remotesRaw = (await deps.runRead(repoRoot, ['remote'])).trim()
      const remotes = remotesRaw
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
      if (remotes.length === 0) {
        hooks?.onStage?.('fetch', 'skipped', '无远端仓库，已改用本地分支')
      } else {
        let remoteName = remotes.includes('origin') ? 'origin' : remotes[0]!
        let remoteBranch = input.baseRef
        const slashIdx = input.baseRef.indexOf('/')
        if (slashIdx > 0) {
          const prefix = input.baseRef.slice(0, slashIdx)
          if (remotes.includes(prefix)) {
            remoteName = prefix
            remoteBranch = input.baseRef.slice(slashIdx + 1)
          }
        }
        assertSafeRemoteName(remoteName)
        if (!isValidGitRefName(remoteBranch)) {
          throw new GitError('BAD_REQUEST', `非法基准分支名：${input.baseRef}`)
        }
        const fetchAuth = (await deps.resolveGitAuth?.(repoRoot, remoteName)) ?? null
        let fellBackToLocal = false
        await deps.serialize(lockKey, async () => {
          try {
            await withGitAuth(fetchAuth, deps.env, async gitAuth => {
              await deps.execGit(
                repoRoot,
                [...gitAuth.extraArgs, 'fetch', '--no-tags', '--', remoteName, remoteBranch],
                {
                  write: true,
                  timeoutMs: deps.fetchTimeoutMs,
                  envOverrides: gitAuth.envOverrides,
                  redactSecretsList: gitAuth.secrets,
                  ...(hooks?.signal !== undefined ? { signal: hooks.signal } : {}),
                },
              )
            })
          } catch (fetchError) {
            if (isSignalAborted(hooks?.signal)) {
              throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
            }
            if (detached) {
              if (input.strictFetch === true) {
                throw fetchError
              }
              // 只读 detached worktree 允许离线/超时优雅降级：优先使用本地已有 refs/remotes/<remote>/<branch>，再回退本地分支。
              const fallbackCandidates = [
                `refs/remotes/${remoteName}/${remoteBranch}^{commit}`,
                `refs/heads/${remoteBranch}^{commit}`,
                `${input.baseRef}^{commit}`,
              ]
              let fallbackSha: string | null = null
              let fallbackLabel = ''
              for (const candidate of fallbackCandidates) {
                const check = await deps.execGitWithStatus(repoRoot, [
                  'rev-parse',
                  '--verify',
                  '--quiet',
                  candidate,
                ])
                const sha = check.stdout.toString('utf8').trim()
                if (check.exitCode === 0 && sha.length > 0) {
                  fallbackSha = sha
                  fallbackLabel = candidate.startsWith('refs/remotes/')
                    ? `${remoteName}/${remoteBranch}`
                    : remoteBranch
                  break
                }
              }
              if (fallbackSha !== null) {
                startSha = fallbackSha
                fellBackToLocal = true
                hooks?.onStage?.(
                  'fetch',
                  'warning',
                  `远端拉取失败，已降级使用本地 ${fallbackLabel}`,
                )
              } else {
                throw fetchError
              }
            } else if (isMissingRemoteRef(fetchError)) {
              const localCandidate =
                input.baseRef === 'HEAD'
                  ? 'HEAD^{commit}'
                  : input.baseRef.startsWith('refs/heads/')
                    ? `${input.baseRef}^{commit}`
                    : `refs/heads/${input.baseRef}^{commit}`
              const localCheck = await deps.execGitWithStatus(repoRoot, [
                'rev-parse',
                '--verify',
                '--quiet',
                localCandidate,
              ])
              const localSha = localCheck.stdout.toString('utf8').trim()
              if (localCheck.exitCode === 0 && localSha.length > 0) {
                startSha = localSha
                fellBackToLocal = true
                hooks?.onStage?.(
                  'fetch',
                  'warning',
                  `远端无 ${remoteName}/${remoteBranch}，已改用本地分支`,
                )
              } else {
                throw fetchError
              }
            } else {
              throw fetchError
            }
          }
          if (!fellBackToLocal) {
            const fetchHeadCheck = await deps.execGitWithStatus(repoRoot, [
              'rev-parse',
              '--verify',
              '--quiet',
              'FETCH_HEAD^{commit}',
            ])
            if (
              fetchHeadCheck.exitCode === 0 &&
              fetchHeadCheck.stdout.toString('utf8').trim().length > 0
            ) {
              startSha = fetchHeadCheck.stdout.toString('utf8').trim()
            } else {
              const remoteRef = `refs/remotes/${remoteName}/${remoteBranch}^{commit}`
              const check = await deps.execGitWithStatus(repoRoot, [
                'rev-parse',
                '--verify',
                '--quiet',
                remoteRef,
              ])
              if (check.exitCode === 0 && check.stdout.toString('utf8').trim().length > 0) {
                startSha = check.stdout.toString('utf8').trim()
              }
            }
            hooks?.onStage?.('fetch', 'done', `${remoteName}/${remoteBranch}`)
          }
        })
      }
    } else {
      hooks?.onStage?.('fetch', 'skipped')
    }

    const resolvedStartSha =
      startSha ?? (await resolveCommitSha(repoRoot, input.baseRef, detached ? 'origin' : undefined))
    const displayBranch = detached ? `detached:${resolvedStartSha.slice(0, 8)}` : branch

    if (isSignalAborted(hooks?.signal)) {
      throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
    }

    hooks?.onStage?.('checkout', 'running', displayBranch)
    if (!detached && (await branchExists(repoRoot, branch))) {
      throw new GitError('CONFLICT', `分支已存在：${branch}`)
    }

    const repoSlug = sanitizeWorktreeSlug(basename(repoRoot))
    const dirName = detached
      ? `ro-${createHash('sha256')
          .update(`${repoRoot}\0detached\0${resolvedStartSha}\0${randomBytes(8).toString('hex')}`)
          .digest('hex')
          .slice(0, 12)}`
      : `${sanitizeWorktreeSlug(branch)}-${createHash('sha256')
          .update(`${repoRoot}\0${branch}\0${randomBytes(8).toString('hex')}`)
          .digest('hex')
          .slice(0, 12)}`
    const targetPath = resolve(deps.worktreesDir, repoSlug, dirName)
    if (!(await isRealPathStrictlyWithin(targetPath, deps.worktreesDir))) {
      throw new GitError('BAD_REQUEST', `Worktree 目标路径越界：${targetPath}`)
    }

    let attemptedWorktreeAdd = false
    let createdWorktree = false
    let createdBranch = false

    const rollbackWorktree = async (): Promise<void> => {
      if (!attemptedWorktreeAdd && !createdWorktree && !createdBranch) return
      await deps.serialize(lockKey, async () => {
        if (createdWorktree || attemptedWorktreeAdd) {
          await deps
            .execGit(repoRoot, ['worktree', 'unlock', '--', targetPath], { write: true })
            .catch(() => undefined)
          await deps
            .execGit(
              repoRoot,
              [
                '-c',
                'status.showUntrackedFiles=normal',
                'worktree',
                'remove',
                '--force',
                '--force',
                '--',
                targetPath,
              ],
              { write: true },
            )
            .catch(() => undefined)
          await rm(targetPath, { recursive: true, force: true }).catch(() => undefined)
          await deps.execGit(repoRoot, ['worktree', 'prune'], { write: true }).catch(() => undefined)
        }
        if (!detached && (createdBranch || attemptedWorktreeAdd)) {
          await deps
            .execGit(repoRoot, ['branch', '-D', '--', branch], { write: true })
            .catch(() => undefined)
        }
      })
    }

    try {
      await deps.serialize(lockKey, async () => {
        if (!detached && (await branchExists(repoRoot, branch))) {
          throw new GitError('CONFLICT', `分支已存在：${branch}`)
        }
        await mkdir(dirname(targetPath), { recursive: true })
        if (!(await isRealPathStrictlyWithin(targetPath, deps.worktreesDir))) {
          throw new GitError('BAD_REQUEST', `Worktree 目标路径越界：${targetPath}`)
        }
        attemptedWorktreeAdd = true
        const addArgs = detached
          ? [
              'worktree',
              'add',
              '--lock',
              '--reason',
              'starhive-create',
              '--detach',
              '--',
              targetPath,
              resolvedStartSha,
            ]
          : [
              'worktree',
              'add',
              '--lock',
              '--reason',
              'starhive-create',
              '--no-track',
              '-b',
              branch,
              '--',
              targetPath,
              resolvedStartSha,
            ]
        await deps.execGit(repoRoot, addArgs, {
          write: true,
          ...(hooks?.signal !== undefined ? { signal: hooks.signal } : {}),
        })
        createdWorktree = true
        if (!detached) {
          createdBranch = true
          await deps
            .execGit(
              repoRoot,
              ['config', '--local', `branch.${branch}.starhiveBaseSha`, resolvedStartSha],
              { write: true },
            )
            .catch(() => undefined)
        }
        await deps
          .execGit(repoRoot, ['worktree', 'unlock', '--', targetPath], { write: true })
          .catch(() => undefined)
      })
      if (isSignalAborted(hooks?.signal)) {
        throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
      }
      hooks?.onStage?.('checkout', 'done', displayBranch)

      let copiedFiles: string[] = []
      if (detached) {
        hooks?.onStage?.('files', 'skipped', '只读 detached worktree')
      } else {
        hooks?.onStage?.('files', 'running')
        copiedFiles = await copyWorktreeIncludes(
          repoRoot,
          targetPath,
          input.copyPatterns ?? [],
          hooks?.signal,
          {
            ...(deps.home !== undefined ? { homeDir: deps.home } : {}),
            ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
            ...(deps.deniedRoots !== undefined ? { deniedRoots: deps.deniedRoots } : {}),
          },
        )
        if (isSignalAborted(hooks?.signal)) {
          throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
        }
        hooks?.onStage?.(
          'files',
          copiedFiles.length > 0 ? 'done' : 'skipped',
          copiedFiles.length > 0 ? `已复制 ${copiedFiles.length} 个文件` : undefined,
        )
      }

      return {
        path: targetPath,
        branch: displayBranch,
        baseBranch: input.baseRef,
        copiedFiles,
        ...(detached ? { detached: true } : {}),
        headSha: resolvedStartSha,
      }
    } catch (error) {
      await rollbackWorktree()
      if (isSignalAborted(hooks?.signal)) {
        throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
      }
      if (error instanceof GitError) throw error
      throw new GitError('BAD_REQUEST', error instanceof Error ? error.message : String(error))
    }
  }

  async function worktreeRemove(input: BrokerReqBody<'git.worktreeRemove'>): Promise<void> {
    const root = await deps.resolveRoot(input.root)
    const repoRoot = await deps.resolveRepoTopLevel(root)
    const targetPath = await deps.resolveRoot(input.path, { forbidAncestors: true })

    const lockKey = await deps.resolveRepoLockKey(repoRoot)
    await deps.serialize(lockKey, async () => {
      const { worktrees } = await worktreeList({ root: repoRoot })
      const [realTargetPath, realRepoRoot] = await Promise.all([
        resolveExistingRealpath(targetPath),
        resolveExistingRealpath(repoRoot),
      ])
      const resolvedWorktrees = await Promise.all(
        worktrees.map(async wt => ({
          wt,
          realPath: await resolveExistingRealpath(wt.path),
        })),
      )
      const matched = resolvedWorktrees.find(
        item => resolve(item.wt.path) === targetPath || item.realPath === realTargetPath,
      )?.wt
      if (
        matched?.isMain === true ||
        resolve(repoRoot) === targetPath ||
        realRepoRoot === realTargetPath
      ) {
        throw new GitError('BAD_REQUEST', '不能移除主工作区目录')
      }
      if (matched === undefined) {
        if (!(await isRealPathStrictlyWithin(targetPath, deps.worktreesDir))) {
          throw new GitError('BAD_REQUEST', `路径不是受管理的 worktree：${targetPath}`)
        }
        const realWorktreesDir = await resolveExistingRealpath(deps.worktreesDir)
        const rel = relative(realWorktreesDir, realTargetPath)
        const segments = rel.split(/[\\/]+/).filter(Boolean)
        if (segments.length !== 2 || segments.some(seg => seg === '.' || seg === '..')) {
          throw new GitError(
            'BAD_REQUEST',
            `孤儿目录必须为 worktrees 下的 2 级叶子目录：${targetPath}`,
          )
        }
        const containsRegistered = resolvedWorktrees.some(
          item =>
            isPathWithin(item.realPath, realTargetPath) ||
            isPathWithin(resolve(item.wt.path), targetPath),
        )
        if (containsRegistered) {
          throw new GitError('BAD_REQUEST', `目标路径包含已登记的 worktree，拒绝删除：${targetPath}`)
        }
      }

      const exists = await lstat(targetPath)
        .then(() => true)
        .catch(() => false)
      if (matched?.locked === true) {
        await deps
          .execGit(repoRoot, ['worktree', 'unlock', '--', targetPath], { write: true })
          .catch(() => undefined)
      }
      if (exists) {
        if (matched === undefined) {
          // 非 git 登记的孤儿目录（已校验严格位于 worktreesDir 2 级叶子路径且不含已登记 worktree）：直接递归删除再执行 prune。
          await rm(targetPath, { recursive: true, force: true })
        } else {
          try {
            await deps.execGit(
              repoRoot,
              [
                '-c',
                'status.showUntrackedFiles=normal',
                'worktree',
                'remove',
                ...(input.force === true ? ['--force', '--force'] : []),
                '--',
                targetPath,
              ],
              { write: true, timeoutMs: Math.max(deps.writeTimeoutMs, 60_000) },
            )
          } catch (error) {
            if (
              error instanceof GitError &&
              /contains modified or untracked/i.test(error.rawStderr ?? error.message)
            ) {
              throw new GitError('CONFLICT', 'Worktree 中存在未提交或未跟踪改动')
            }
            throw error
          }
        }
      }
      await deps.execGit(repoRoot, ['worktree', 'prune'], { write: true })
    })
  }

  async function branchRename(
    input: BrokerReqBody<'git.branchRename'>,
  ): Promise<BrokerResBody<'git.branchRename'>> {
    const root = await deps.resolveRoot(input.root)
    if (!isValidGitRefName(input.oldBranch) || !isValidGitRefName(input.newBranch)) {
      throw new GitError('BAD_REQUEST', '非法分支名')
    }
    const lockKey = await deps.resolveRepoLockKey(root)
    await deps.serialize(lockKey, async () => {
      await deps.execGit(root, ['branch', '-m', '--', input.oldBranch, input.newBranch], {
        write: true,
      })
    })
    return { branch: input.newBranch }
  }

  async function branchDelete(input: BrokerReqBody<'git.branchDelete'>): Promise<void> {
    const root = await deps.resolveRoot(input.root)
    if (!isValidGitRefName(input.branch)) {
      throw new GitError('BAD_REQUEST', `非法分支名：${input.branch}`)
    }
    const lockKey = await deps.resolveRepoLockKey(root)
    try {
      await deps.serialize(lockKey, async () => {
        await deps.execGit(
          root,
          ['branch', input.force === true ? '-D' : '-d', '--', input.branch],
          { write: true },
        )
      })
    } catch (error) {
      if (error instanceof GitError && /is not fully merged/i.test(error.rawStderr ?? error.message)) {
        throw new GitError('CONFLICT', `分支 ${input.branch} 尚未合并`)
      }
      if (error instanceof GitError && /branch .* not found/i.test(error.rawStderr ?? error.message)) {
        throw new GitError('NOT_FOUND', `找不到分支：${input.branch}`)
      }
      throw error
    }
  }

  return { worktreeList, worktreeCreate, worktreeRemove, branchRename, branchDelete }
}
