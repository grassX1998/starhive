/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See https://github.com/microsoft/vscode/blob/main/LICENSE.txt
 *  Command/argument conventions follow microsoft/vscode `extensions/git/src/git.ts`.
 *--------------------------------------------------------------------------------------------*/

import { lstat, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

import { FS_CHUNK_BYTES, MAX_EDITABLE_FILE_BYTES, type BrokerReqBody, type BrokerResBody } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { KeyedLock } from '../shared/keyedLock.js'
import { expandHome } from '../shared/paths.js'
import { assertPathAllowed as assertSensitivePathAllowed, defaultAllowedGitRoots, defaultSensitiveRoots } from '../shared/sensitivePaths.js'
import { checkIsAncestor, countAheadOfBase, resolveEffectiveBaseRef, resolveRefSha as resolveCommitRefSha, runBranchMergeCheck, runDiffBranch, runDiffPatch } from './baseRef.js'
import { GitError, SAFE_GIT_CONFIG_ARGS, buildGitEnv, buildSafeGitArgs, classifyFailure, collectRepoDriverDisableArgs, isMissingBase, isUnbornHead, normalizeGitPath, resolvePorcelainTargetPath, runGitChild } from './env.js'
import type { ResolvedGitAuth } from './gitAuth.js'
import { BRANCH_REF_FORMAT, parseBranches, parseStatus } from './parser.js'
import { createGitRemoteOps, type GitVerifyRemoteBaseInput, type GitVerifyRemoteBaseResult } from './remoteOps.js'
import { locateGitBinary, mergePathIntoEnv, type LocatedGit, type WindowsRegistryPathReader } from './locate.js'
import { createGitLocalOps, type GitDirectoryInspection, type GitInitProjectInput, type GitInitProjectResult, type GitMergeLocalInput } from './localOps.js'
import { createGitPatchMigrateOps, type GitDirtyInspection, type GitMigrateUncommittedInput, type GitMigrateUncommittedResult } from './patchMigrate.js'
import { isValidGitRefName, resolveExistingRealpath } from './worktree.js'
import { createGitWorktreeOps, type GitExecOptions, type WorktreeCreateHooks } from './worktreeOps.js'

export { GitError, SAFE_GIT_CONFIG_ARGS, buildGitEnv, buildSafeGitArgs, normalizeGitPath }
export type { GitDirectoryInspection, GitInitProjectInput, GitInitProjectResult, GitMergeLocalInput } from './localOps.js'
export type { GitDirtyInspection, GitMigrateUncommittedInput, GitMigrateUncommittedResult } from './patchMigrate.js'
export type { GitVerifyRemoteBaseInput, GitVerifyRemoteBaseResult } from './remoteOps.js'
export type { WorktreeCreateHooks } from './worktreeOps.js'

export interface GitManagerOptions {
  /** 登录 shell 与 git 子进程的环境；默认 process.env。 */
  env?: NodeJS.ProcessEnv
  /** `~` 与相对 root 的展开目标。 */
  home?: string
  /** 额外禁止 `git.*` 访问的敏感根目录（如 `<broker-root>/state`）。 */
  deniedRoots?: readonly string[]
  /** 显式豁免的受控子目录（如 `<broker-root>/state/device-workspace`）。 */
  allowedRoots?: readonly string[]
  logger?: Logger
  /** 只读命令超时，默认 15s。 */
  readTimeoutMs?: number
  /** 写命令超时，默认 30s。 */
  writeTimeoutMs?: number
  /** `command -v git` 超时，默认 3s。 */
  locateTimeoutMs?: number
  /** 平台（决定 LANG/LC_* 修补），默认 process.platform。 */
  platform?: NodeJS.Platform
  /** 托管 worktree 根目录（`<brokerRoot>/worktrees`）。 */
  worktreesDir?: string
  /** `git.checkout` 前的互斥校验钩子（例如检查当前工作区是否有运行中的对话）。 */
  beforeCheckout?: (root: string, branch: string) => Promise<void> | void
  /** `git.status` 读取到当前分支变化后通知（用于同步 Worktree Task 元数据）。 */
  onBranchChanged?: (root: string, branch: string | null) => Promise<void> | void
  /** scm.v1：为 fetch / push 解析一次性认证与代理覆盖。 */
  resolveGitAuth?: (repoRoot: string, remoteName?: string) => Promise<ResolvedGitAuth | null>
  /** 可选：自定义 Windows 注册表 PATH 读取（默认读取 HKLM/HKCU；测试可注入）。 */
  readWindowsRegistryPath?: WindowsRegistryPathReader
  /** 可选：覆盖 Windows 常见 Git 安装目录（测试可注入）。 */
  windowsCommonGitDirs?: readonly string[]
}

export interface GitManager {
  status(input: BrokerReqBody<'git.status'>): Promise<BrokerResBody<'git.status'>>
  diffBase(input: BrokerReqBody<'git.diffBase'>): Promise<BrokerResBody<'git.diffBase'>>
  stage(input: BrokerReqBody<'git.stage'>): Promise<void>
  unstage(input: BrokerReqBody<'git.unstage'>): Promise<void>
  discard(input: BrokerReqBody<'git.discard'>): Promise<void>
  commit(input: BrokerReqBody<'git.commit'>): Promise<void>
  branches(input: BrokerReqBody<'git.branches'>): Promise<BrokerResBody<'git.branches'>>
  checkout(input: BrokerReqBody<'git.checkout'>): Promise<void>
  worktreeList(input: BrokerReqBody<'git.worktreeList'>): Promise<BrokerResBody<'git.worktreeList'>>
  worktreeCreate(
    input: BrokerReqBody<'git.worktreeCreate'>,
    hooks?: WorktreeCreateHooks,
  ): Promise<BrokerResBody<'git.worktreeCreate'>>
  worktreeRemove(input: BrokerReqBody<'git.worktreeRemove'>): Promise<void>
  branchRename(input: BrokerReqBody<'git.branchRename'>): Promise<BrokerResBody<'git.branchRename'>>
  branchDelete(input: BrokerReqBody<'git.branchDelete'>): Promise<void>
  diffBranch(input: BrokerReqBody<'git.diffBranch'>): Promise<BrokerResBody<'git.diffBranch'>>
  /** 读取相对基线的 unified diff 补丁（用于跨引擎对抗评审等只读上下文收集）。 */
  diffPatch?(input: {
    root: string
    baseRef?: string
    maxChars?: number
  }): Promise<{ patch: string; truncated: boolean; effectiveBaseRef?: string }>
  mergeCheck(input: BrokerReqBody<'git.mergeCheck'>): Promise<BrokerResBody<'git.mergeCheck'>>
  /** 解析单个 git ref（如 `refs/remotes/origin/main`）对应的 commit SHA。 */
  resolveRefSha?(root: string, ref: string): Promise<string | null>
  /** 校验 `commitSha` 是否已被 `targetRef` 包含（`git merge-base --is-ancestor`）。 */
  isAncestor?(root: string, commitSha: string, targetRef: string): Promise<boolean>
  /** 计算分支相对有效基线的领先提交数与祖先关系。 */
  aheadOfBase?(root: string, baseRef: string, branch?: string): Promise<{ aheadOfBase: number; isAncestorOfBase: boolean; effectiveBaseRef: string }>
  /** 仅读取当前分支并触发 onBranchChanged，避免大仓 status -uall 阻塞归档。 */
  syncBranch?(root: string): Promise<string | null>
  remoteInfo(input: BrokerReqBody<'git.remoteInfo'>): Promise<BrokerResBody<'git.remoteInfo'>>
  fetch(input: BrokerReqBody<'git.fetch'>): Promise<void>
  /** 锁内原子 fetch 显式 refspec 并三态校验 requiredShas 是否均已合入远端基线。 */
  verifyRemoteBaseAlignment?(input: GitVerifyRemoteBaseInput): Promise<GitVerifyRemoteBaseResult>
  push(input: BrokerReqBody<'git.push'>): Promise<BrokerResBody<'git.push'>>
  resolveMainRepoRoot?(rootPath: string): Promise<string | null>
  initRepo?(rootPath: string): Promise<{ initialized: boolean; createdInitialCommit: boolean; branch?: string }>
  inspectDirectory?(projectPath: string): Promise<GitDirectoryInspection>
  initProject?(input: GitInitProjectInput): Promise<GitInitProjectResult>
  mergeLocal?(input: GitMergeLocalInput): Promise<BrokerResBody<'task.mergeLocal'>>
  inspectDirtyWorkingTree?(rootPath: string): Promise<GitDirtyInspection>
  migrateUncommittedToWorktree?(input: GitMigrateUncommittedInput): Promise<GitMigrateUncommittedResult>
}

const DEFAULT_READ_TIMEOUT_MS = 15_000
const DEFAULT_WRITE_TIMEOUT_MS = 30_000
const DEFAULT_LOCATE_TIMEOUT_MS = 3_000
const READ_MAX_OUTPUT_BYTES = 64 * 1024 * 1024

interface ExecResult {
  stdout: Buffer
  stderr: string
}

/**
 * git 服务。
 *
 * - git 绝对路径按平台解析（POSIX 经登录 shell，Windows 依次探测进程 PATH、注册表最新 PATH 与常见安装目录），
 *   命中后缓存，失败不缓存以支持运行中安装 Git 后免重启自动恢复。
 * - 只读命令加 GIT_OPTIONAL_LOCKS=0；写命令按仓库根串行互斥。
 * - index.lock 错误映射 CONFLICT，绝不删除锁文件。
 */
export function createGitManager(options: GitManagerOptions = {}): GitManager {
  const env = options.env ?? process.env
  const home = options.home ?? process.env.HOME ?? '/'
  const logger = options.logger ?? silentLogger
  const readTimeoutMs = Math.max(1, Math.trunc(options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS))
  const writeTimeoutMs = Math.max(1, Math.trunc(options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS))
  const locateTimeoutMs = Math.max(1, Math.trunc(options.locateTimeoutMs ?? DEFAULT_LOCATE_TIMEOUT_MS))
  const platform = options.platform ?? process.platform
  const worktreesDir = options.worktreesDir ?? join(home, '.starhive-worktrees')
  const deniedRoots = defaultSensitiveRoots(home, options.deniedRoots)
  const allowedRoots = defaultAllowedGitRoots(home, options.allowedRoots)
  const fetchTimeoutMs = 60_000

  let locatedGit: LocatedGit | null = null
  let locating: Promise<LocatedGit> | null = null
  const repoLocks = new KeyedLock()

  function locateGit(): Promise<LocatedGit> {
    if (locatedGit !== null) return Promise.resolve(locatedGit)
    if (locating !== null) return locating
    locating = locateGitBinary({
      env,
      platform,
      timeoutMs: locateTimeoutMs,
      ...(options.readWindowsRegistryPath !== undefined
        ? { readWindowsRegistryPath: options.readWindowsRegistryPath }
        : {}),
      ...(options.windowsCommonGitDirs !== undefined
        ? { windowsCommonGitDirs: options.windowsCommonGitDirs }
        : {}),
    })
      .then(result => {
        locatedGit = result
        return result
      })
      .finally(() => {
        locating = null
      })
    return locating
  }

  async function execGitWithStatus(
    root: string,
    args: string[],
    exec: GitExecOptions = {},
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }> {
    if (exec.signal?.aborted) throw new GitError('BAD_REQUEST', 'git 操作已取消')
    const located = await locateGit()
    if (exec.signal?.aborted) throw new GitError('BAD_REQUEST', 'git 操作已取消')
    const write = exec.write === true
    const driverDisableArgs = await collectRepoDriverDisableArgs(root)
    const childBaseEnv =
      located.extraPathDirs.length > 0 ? mergePathIntoEnv(env, platform, located.extraPathDirs) : env
    try {
      return await runGitChild({
        binary: located.binary,
        args: buildSafeGitArgs(args, driverDisableArgs),
        cwd: root,
        env: buildGitEnv(childBaseEnv, platform, !write, exec.envOverrides),
        platform,
        timeoutMs: exec.timeoutMs ?? (write ? writeTimeoutMs : readTimeoutMs),
        maxOutputBytes: exec.maxOutputBytes ?? READ_MAX_OUTPUT_BYTES,
        ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
        ...(exec.redactSecretsList !== undefined ? { redactSecretsList: exec.redactSecretsList } : {}),
        logger,
      })
    } catch (error) {
      // 若已缓存的 git 可执行文件被移除或路径失效，清除正缓存以便下次重新探测。
      if (error instanceof GitError && error.code === 'SERVICE_UNAVAILABLE') {
        locatedGit = null
      }
      throw error
    }
  }

  async function execGit(
    root: string,
    args: string[],
    exec: GitExecOptions = {},
  ): Promise<ExecResult> {
    const result = await execGitWithStatus(root, args, exec)
    if (result.exitCode !== 0) {
      throw classifyFailure(result.stderr, result.exitCode, exec.redactSecretsList)
    }
    return { stdout: result.stdout, stderr: result.stderr }
  }

  async function runRead(
    root: string,
    args: string[],
    maxOutputBytes?: number,
  ): Promise<string> {
    const result = await execGit(root, args, {
      write: false,
      ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
    })
    return result.stdout.toString('utf8')
  }

  /** 同一仓库的写命令串行；读命令不受影响。 */
  function serialize<T>(root: string, task: () => Promise<T>): Promise<T> {
    return repoLocks.run(root, task)
  }

  async function runWrite(root: string, args: string[]): Promise<void> {
    const lockKey = await resolveRepoLockKey(root)
    return serialize(lockKey, async () => {
      await execGit(root, args, { write: true })
    })
  }

  async function assertGitPathAllowed(target: string, opts?: { forbidAncestors?: boolean }): Promise<void> {
    await assertSensitivePathAllowed(target, deniedRoots, {
      ...(opts?.forbidAncestors === true ? { forbidAncestors: true } : {}),
      allowedRoots,
      createError: message => new GitError('UNAUTHORIZED', message),
      insideMessage: '禁止通过 Git 访问受保护的系统敏感目录',
      ancestorMessage: '禁止对包含受保护系统敏感目录的祖先目录执行 Git 操作',
    })
  }

  async function resolveRoot(input: string, opts?: { forbidAncestors?: boolean }): Promise<string> {
    const expanded = expandHome(input, home)
    const resolved = isAbsolute(expanded) ? resolve(expanded) : resolve(home, expanded)
    await assertGitPathAllowed(resolved, opts)
    return resolved
  }

  async function normalizeAndGuardPaths(root: string, rawPaths: readonly string[], forbidAncestors = false): Promise<string[]> {
    const paths = rawPaths.map(path => normalizeGitPath(root, path))
    for (const relPath of paths) await assertGitPathAllowed(join(root, relPath), { forbidAncestors })
    return paths
  }

  async function notifyBranchChanged(root: string, branch: string | null): Promise<void> {
    try {
      await options.onBranchChanged?.(root, branch)
    } catch {
      // ignore observer error
    }
  }

  async function readStatus(root: string, untrackedMode: 'all' | 'normal'): Promise<BrokerResBody<'git.status'>> {
    const untrackedArg = untrackedMode === 'normal' ? '--untracked-files=normal' : '-uall'
    const output = await runRead(root, ['status', '--porcelain=v1', '-z', '-b', untrackedArg])
    const parsed = parseStatus(output)
    await notifyBranchChanged(root, parsed.branch)
    return parsed
  }

  async function status(input: BrokerReqBody<'git.status'>): Promise<BrokerResBody<'git.status'>> {
    return readStatus(await resolveRoot(input.root), 'all')
  }

  async function syncBranch(inputRoot: string): Promise<string | null> {
    const root = await resolveRoot(inputRoot)
    const check = await execGitWithStatus(root, ['symbolic-ref', '--short', '-q', 'HEAD'])
    const branch = check.exitCode === 0 ? check.stdout.toString('utf8').trim() || null : null
    await notifyBranchChanged(root, branch)
    return branch
  }

  async function diffBase(
    input: BrokerReqBody<'git.diffBase'>,
  ): Promise<BrokerResBody<'git.diffBase'>> {
    const root = await resolveRoot(input.root)
    const relPath = normalizeGitPath(root, input.path)
    await assertGitPathAllowed(join(root, relPath))
    let spec: string
    if (input.ref === 'HEAD') {
      spec = `HEAD:${relPath}`
    } else if (input.ref === 'INDEX') {
      spec = `:${relPath}`
    } else {
      const targetRef = input.baseRef ?? 'HEAD'
      if (!isValidGitRefName(targetRef)) {
        throw new GitError('BAD_REQUEST', `非法基准引用：${targetRef}`)
      }
      let mergeBase: string
      try {
        const effectiveBase = await resolveEffectiveBaseRef(execGitWithStatus, root, targetRef)
        mergeBase = (await runRead(root, ['merge-base', effectiveBase, 'HEAD'])).trim()
      } catch (error) {
        if (isMissingBase(error) || isUnbornHead(error)) {
          return { data: '', eof: true, totalSize: 0 }
        }
        throw error
      }
      if (mergeBase.length === 0) return { data: '', eof: true, totalSize: 0 }
      spec = `${mergeBase}:${relPath}`
    }

    let totalSize: number
    try {
      const raw = (await runRead(root, ['cat-file', '-s', spec], 64 * 1024)).trim()
      totalSize = Number.parseInt(raw, 10)
      if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
        throw new GitError('INTERNAL', `无法解析 git 对象大小：${raw}`)
      }
    } catch (error) {
      if (isMissingBase(error)) return { data: '', eof: true, totalSize: 0 }
      throw error
    }

    if (totalSize > MAX_EDITABLE_FILE_BYTES) {
      throw new GitError('BAD_REQUEST', '文件过大，无法比较')
    }

    let content: Buffer = Buffer.alloc(0)
    if (totalSize > 0) {
      const result = await execGit(root, ['cat-file', 'blob', spec], {
        write: false,
        maxOutputBytes: MAX_EDITABLE_FILE_BYTES + 64 * 1024,
      })
      content = result.stdout
      totalSize = content.byteLength
    }

    const start = Math.min(input.offset ?? 0, totalSize)
    const requested = Math.min(input.length ?? FS_CHUNK_BYTES, FS_CHUNK_BYTES)
    const end = Math.min(totalSize, start + Math.max(0, requested))
    return {
      data: content.subarray(start, end).toString('base64'),
      eof: end >= totalSize,
      totalSize,
    }
  }

  async function stage(input: BrokerReqBody<'git.stage'>): Promise<void> {
    const root = await resolveRoot(input.root)
    const paths = await normalizeAndGuardPaths(root, input.paths)
    await runWrite(root, ['add', '--', ...paths])
  }

  async function unstage(input: BrokerReqBody<'git.unstage'>): Promise<void> {
    const root = await resolveRoot(input.root)
    const paths = await normalizeAndGuardPaths(root, input.paths)
    try {
      await runWrite(root, ['reset', '-q', 'HEAD', '--', ...paths])
    } catch (error) {
      if (!isUnbornHead(error)) throw error
      await runWrite(root, ['rm', '--cached', '-q', '--ignore-unmatch', '--', ...paths])
    }
  }

  async function discard(input: BrokerReqBody<'git.discard'>): Promise<void> {
    const root = await resolveRoot(input.root)
    const paths = await normalizeAndGuardPaths(root, input.paths, true)
    const repoRoot = await resolveRepoTopLevel(root)
    const [realRepoRoot, realRoot] = await Promise.all([resolveExistingRealpath(repoRoot), resolveExistingRealpath(root)])
    const output = await runRead(root, ['status', '--porcelain=v1', '-z', '--', ...paths])
    const records = output.split('\0')

    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]
      if (record === undefined || record.length < 4) continue
      const x = record.charAt(0)
      const rawPath = record.slice(3)
      if (rawPath.length === 0) continue

      const target = await resolvePorcelainTargetPath(realRepoRoot, realRoot, rawPath, resolveExistingRealpath)
      if (target === null) throw new GitError('BAD_REQUEST', `路径超出项目目录边界：${rawPath}`)
      await assertGitPathAllowed(target.abs, { forbidAncestors: true })
      if (x === 'R' || x === 'C') {
        const origRaw = records[index + 1]
        if (origRaw !== undefined) index += 1
        await runWrite(repoRoot, ['reset', '-q', 'HEAD', '--', target.repoRel])
        await rm(target.abs, { recursive: true, force: true })
        if (origRaw !== undefined && origRaw.length > 0) {
          const orig = await resolvePorcelainTargetPath(realRepoRoot, realRoot, origRaw, resolveExistingRealpath)
          if (orig !== null) {
            await assertGitPathAllowed(orig.abs, { forbidAncestors: true })
            await runWrite(repoRoot, ['reset', '-q', 'HEAD', '--', orig.repoRel])
            await restoreFromHead(repoRoot, orig.repoRel, true).catch(() => undefined)
          }
        }
        continue
      }
      if (x === '?') { await rm(target.abs, { recursive: true, force: true }); continue }
      if (x === 'A') {
        await runWrite(repoRoot, ['rm', '--cached', '-q', '--ignore-unmatch', '--', target.repoRel])
        await rm(target.abs, { recursive: true, force: true })
        continue
      }
      await restoreFromHead(repoRoot, target.repoRel, false)
    }
  }

  async function restoreFromHead(root: string, path: string, required: boolean): Promise<void> {
    try {
      await runWrite(root, ['checkout', 'HEAD', '--', path])
    } catch (error) {
      if (required || !(error instanceof GitError)) throw error
      if (error.code !== 'NOT_FOUND') throw error
      await runWrite(root, ['checkout', '--', path])
    }
  }

  async function commit(input: BrokerReqBody<'git.commit'>): Promise<void> {
    const root = await resolveRoot(input.root)
    await runWrite(root, ['commit', '-m', input.message])
  }

  async function branches(
    input: BrokerReqBody<'git.branches'>,
  ): Promise<BrokerResBody<'git.branches'>> {
    const root = await resolveRoot(input.root)
    const output = await runRead(root, [
      'for-each-ref',
      `--format=${BRANCH_REF_FORMAT}`,
      'refs/heads',
      'refs/remotes',
    ])
    return parseBranches(output)
  }

  async function checkout(input: BrokerReqBody<'git.checkout'>): Promise<void> {
    const root = await resolveRoot(input.root)
    const branch = input.branch
    if (!isValidGitRefName(branch)) {
      throw new GitError('BAD_REQUEST', `非法分支名：${branch}`)
    }
    await options.beforeCheckout?.(root, branch)
    await runWrite(root, ['checkout', branch])
  }

  async function resolveRepoTopLevel(root: string): Promise<string> {
    await assertGitPathAllowed(root)
    const top = (await runRead(root, ['rev-parse', '--show-toplevel'])).trim()
    const resolvedTop = top.length > 0 ? resolve(top) : root
    await assertGitPathAllowed(resolvedTop)
    return resolvedTop
  }

  /** 将同仓库的所有 worktree 映射到同一共享 .git 公共目录锁键，避免并发写冲突。 */
  async function resolveRepoLockKey(root: string): Promise<string> {
    const common = await execGitWithStatus(root, ['rev-parse', '--git-common-dir']).catch(() => null)
    if (common !== null && common.exitCode === 0) {
      const raw = common.stdout.toString('utf8').trim()
      if (raw.length > 0) {
        const commonDir = isAbsolute(raw) ? resolve(raw) : resolve(root, raw)
        await assertGitPathAllowed(commonDir)
        return commonDir
      }
    }
    return resolveRepoTopLevel(root).catch(error => {
      if (error instanceof GitError && error.code === 'UNAUTHORIZED') throw error
      return root
    })
  }

  async function resolveRefSha(inputRoot: string, ref: string): Promise<string | null> {
    const root = await resolveRoot(inputRoot)
    if (!isValidGitRefName(ref)) throw new GitError('BAD_REQUEST', `非法引用名：${ref}`)
    return resolveCommitRefSha(execGitWithStatus, root, ref)
  }

  async function isAncestor(inputRoot: string, commitSha: string, targetRef: string): Promise<boolean> {
    const root = await resolveRoot(inputRoot)
    if (!isValidGitRefName(commitSha) || !isValidGitRefName(targetRef)) throw new GitError('BAD_REQUEST', '非法引用名')
    return checkIsAncestor(execGitWithStatus, root, commitSha, targetRef)
  }

  async function aheadOfBase(inputRoot: string, baseRef: string, branch?: string): Promise<{ aheadOfBase: number; isAncestorOfBase: boolean; effectiveBaseRef: string }> {
    const root = await resolveRoot(inputRoot)
    if (!isValidGitRefName(baseRef) || (branch !== undefined && !isValidGitRefName(branch))) throw new GitError('BAD_REQUEST', '非法分支名')
    return countAheadOfBase({ execGitWithStatus, root, baseRef, ...(branch !== undefined ? { branch } : {}) })
  }

  async function diffBranch(
    input: BrokerReqBody<'git.diffBranch'>,
  ): Promise<BrokerResBody<'git.diffBranch'>> {
    const root = await resolveRoot(input.root)
    if (!isValidGitRefName(input.baseRef)) {
      throw new GitError('BAD_REQUEST', `非法基准分支名：${input.baseRef}`)
    }
    return runDiffBranch({ execGitWithStatus, runRead, root, baseRef: input.baseRef })
  }

  async function mergeCheck(
    input: BrokerReqBody<'git.mergeCheck'>,
  ): Promise<BrokerResBody<'git.mergeCheck'>> {
    const root = await resolveRoot(input.root)
    if (!isValidGitRefName(input.branch) || !isValidGitRefName(input.baseRef)) {
      throw new GitError('BAD_REQUEST', '非法分支名')
    }
    const workdirExists = await lstat(root)
      .then(() => true)
      .catch(() => false)
    if (!workdirExists) {
      throw new GitError('NOT_FOUND', `工作区目录不存在：${root}`)
    }
    const dirtyFiles = (await readStatus(root, 'normal')).changes.length
    return runBranchMergeCheck({
      execGitWithStatus,
      root,
      branch: input.branch,
      baseRef: input.baseRef,
      dirtyFiles,
    })
  }

  const worktreeOps = createGitWorktreeOps({
    env,
    home,
    platform,
    deniedRoots,
    worktreesDir,
    writeTimeoutMs,
    fetchTimeoutMs,
    resolveRoot,
    resolveRepoTopLevel,
    resolveRepoLockKey,
    serialize,
    execGit,
    execGitWithStatus,
    runRead,
    runWrite,
    ...(options.resolveGitAuth !== undefined ? { resolveGitAuth: options.resolveGitAuth } : {}),
  })

  const remoteOps = createGitRemoteOps({
    resolveRoot,
    resolveRepoTopLevel,
    resolveRepoLockKey,
    serialize,
    execGit,
    execGitWithStatus,
    runRead,
    getBaseEnv: () =>
      locatedGit !== null && locatedGit.extraPathDirs.length > 0
        ? mergePathIntoEnv(env, platform, locatedGit.extraPathDirs)
        : env,
    fetchTimeoutMs,
    ...(options.resolveGitAuth !== undefined ? { resolveGitAuth: options.resolveGitAuth } : {}),
    createError: (code, message) => new GitError(code, message),
  })

  const localOps = createGitLocalOps({
    home,
    platform,
    resolveRoot,
    assertPathAllowed: assertGitPathAllowed,
    resolveRepoTopLevel,
    resolveRepoLockKey,
    serialize,
    execGit,
    execGitWithStatus,
    readStatus,
    remoteInfo: remoteOps.remoteInfo,
    isGitInstalled: async () => {
      try {
        await locateGit()
        return true
      } catch {
        return false
      }
    },
  })

  const patchMigrateOps = createGitPatchMigrateOps({ resolveRoot, resolveRepoTopLevel, resolveRepoLockKey, serialize, execGit, execGitWithStatus, readStatus })
  return {
    status,
    diffBase,
    stage,
    unstage,
    discard,
    commit,
    branches,
    checkout,
    worktreeList: worktreeOps.worktreeList,
    worktreeCreate: worktreeOps.worktreeCreate,
    worktreeRemove: worktreeOps.worktreeRemove,
    branchRename: worktreeOps.branchRename,
    branchDelete: worktreeOps.branchDelete,
    diffBranch,
    diffPatch: async input => {
      const repoRoot = await resolveRepoTopLevel(await resolveRoot(input.root))
      return runDiffPatch({ execGitWithStatus, root: repoRoot, ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}), ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}) })
    },
    mergeCheck,
    resolveRefSha,
    isAncestor,
    aheadOfBase,
    syncBranch,
    remoteInfo: remoteOps.remoteInfo,
    fetch: remoteOps.fetchRemote,
    verifyRemoteBaseAlignment: remoteOps.verifyRemoteBaseAlignment,
    push: remoteOps.pushRemote,
    resolveMainRepoRoot: remoteOps.resolveMainRepoRoot,
    initRepo: remoteOps.initRepo,
    inspectDirectory: localOps.inspectDirectory,
    initProject: localOps.initProject,
    mergeLocal: localOps.mergeLocal,
    inspectDirtyWorkingTree: patchMigrateOps.inspectDirtyWorkingTree,
    migrateUncommittedToWorktree: patchMigrateOps.migrateUncommittedToWorktree,
  }
}
