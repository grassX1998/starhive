/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See https://github.com/microsoft/vscode/blob/main/LICENSE.txt
 *  Command/argument conventions follow microsoft/vscode `extensions/git/src/git.ts`.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import {
  FS_CHUNK_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  type BrokerReqBody,
  type BrokerResBody,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { withGitAuth, type ResolvedGitAuth } from '../scm/gitAuth.js'
import {
  GitError,
  buildGitEnv,
  classifyFailure,
  isMissingBase,
  isUnbornHead,
  normalizeGitPath,
} from './env.js'
import {
  BRANCH_REF_FORMAT,
  parseBranches,
  parseDiffBranchCommits,
  parseDiffBranchFiles,
  parseStatus,
  parseWorktrees,
} from './parser.js'
import { createGitRemoteOps } from './remoteOps.js'
import {
  copyWorktreeIncludes,
  isPathWithin,
  isSignalAborted,
  isValidGitRefName,
  sanitizeWorktreeSlug,
} from './worktree.js'

export { GitError, buildGitEnv, normalizeGitPath }

export interface GitManagerOptions {
  /** 登录 shell 与 git 子进程的环境；默认 process.env。 */
  env?: NodeJS.ProcessEnv
  /** `~` 与相对 root 的展开目标。 */
  home?: string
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
}

export interface WorktreeCreateHooks {
  onStage?: (
    stage: 'fetch' | 'checkout' | 'files',
    status: 'running' | 'done' | 'skipped' | 'warning',
    detail?: string,
  ) => void
  signal?: AbortSignal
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
  mergeCheck(input: BrokerReqBody<'git.mergeCheck'>): Promise<BrokerResBody<'git.mergeCheck'>>
  remoteInfo(input: BrokerReqBody<'git.remoteInfo'>): Promise<BrokerResBody<'git.remoteInfo'>>
  fetch(input: BrokerReqBody<'git.fetch'>): Promise<void>
  push(input: BrokerReqBody<'git.push'>): Promise<BrokerResBody<'git.push'>>
  resolveMainRepoRoot?(rootPath: string): Promise<string | null>
}

const DEFAULT_READ_TIMEOUT_MS = 15_000
const DEFAULT_WRITE_TIMEOUT_MS = 30_000
const DEFAULT_LOCATE_TIMEOUT_MS = 3_000
const READ_MAX_OUTPUT_BYTES = 64 * 1024 * 1024

interface ExecOptions {
  write?: boolean
  timeoutMs?: number
  maxOutputBytes?: number
  envOverrides?: Record<string, string | undefined>
  redactSecretsList?: readonly string[]
}

interface ExecResult {
  stdout: Buffer
  stderr: string
}

function shellOf(env: NodeJS.ProcessEnv): string {
  return env.SHELL !== undefined && env.SHELL.length > 0 ? env.SHELL : '/bin/sh'
}

/**
 * git 服务。
 *
 * - git 绝对路径经登录 shell 解析一次后缓存，之后直接 execFile（避免每次拉 shell、
 *   也避免 shell rc 污染 stdout）。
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
  const fetchTimeoutMs = 60_000

  let gitPath: string | null = null
  let locating: Promise<string> | null = null
  const repoLocks = new Map<string, Promise<void>>()

  function locateGit(): Promise<string> {
    if (gitPath !== null) return Promise.resolve(gitPath)
    if (locating !== null) return locating
    locating = new Promise<string>((resolvePromise, reject) => {
      execFile(
        shellOf(env),
        ['-lc', 'command -v git'],
        { env, timeout: locateTimeoutMs, killSignal: 'SIGKILL', encoding: 'utf8' },
        (error, stdout) => {
          if (error !== null) {
            reject(new GitError('SERVICE_UNAVAILABLE', '设备上未安装 git（登录 shell 中找不到）'))
            return
          }
          const found = stdout
            .split('\n')
            .map(line => line.trim())
            .find(line => line.length > 0)
          if (found === undefined) {
            reject(new GitError('SERVICE_UNAVAILABLE', '设备上未安装 git（登录 shell 中找不到）'))
            return
          }
          gitPath = found
          resolvePromise(found)
        },
      )
    }).finally(() => {
      locating = null
    })
    return locating
  }

  async function execGit(root: string, args: string[], exec: ExecOptions = {}): Promise<ExecResult> {
    const binary = await locateGit()
    const write = exec.write === true
    const timeoutMs = exec.timeoutMs ?? (write ? writeTimeoutMs : readTimeoutMs)
    const maxOutputBytes = exec.maxOutputBytes ?? READ_MAX_OUTPUT_BYTES
    const commandEnv = buildGitEnv(env, platform, !write, exec.envOverrides)
    const commandArgs = ['-c', 'core.quotepath=false', ...args]

    return new Promise<ExecResult>((resolvePromise, reject) => {
      execFile(
        binary,
        commandArgs,
        {
          cwd: root,
          env: commandEnv,
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer: maxOutputBytes,
          encoding: 'buffer',
        },
        (error, stdout, stderr) => {
          const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr)
          if (error !== null) {
            const err = error as NodeJS.ErrnoException & { killed?: boolean }
            if (err.code === 'ENOENT') {
              reject(new GitError('SERVICE_UNAVAILABLE', '找不到 git 可执行文件'))
              return
            }
            if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
              reject(new GitError('BAD_REQUEST', 'git 输出过大'))
              return
            }
            if (err.killed === true) {
              logger.warn(`git ${args[0] ?? ''} timed out after ${timeoutMs}ms`)
              reject(new GitError('TIMEOUT', 'git 操作超时'))
              return
            }
            reject(
              classifyFailure(
                stderrText,
                typeof err.code === 'number' ? err.code : null,
                exec.redactSecretsList,
              ),
            )
            return
          }
          resolvePromise({
            stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout)),
            stderr: stderrText,
          })
        },
      )
    })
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

  function runWrite(root: string, args: string[]): Promise<void> {
    return serialize(root, async () => {
      await execGit(root, args, { write: true })
    })
  }

  /** 同一仓库的写命令串行；读命令不受影响。 */
  function serialize<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = repoLocks.get(root) ?? Promise.resolve()
    const result = previous.then(task, task)
    const tracked = result.then(
      () => undefined,
      () => undefined,
    )
    repoLocks.set(root, tracked)
    void tracked.finally(() => {
      if (repoLocks.get(root) === tracked) repoLocks.delete(root)
    })
    return result
  }

  function resolveRoot(input: string): string {
    if (input === '~') return home
    if (input.startsWith('~/')) return resolve(home, input.slice(2))
    return isAbsolute(input) ? resolve(input) : resolve(home, input)
  }

  async function execGitWithStatus(
    root: string,
    args: string[],
    exec: ExecOptions = {},
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }> {
    const binary = await locateGit()
    const write = exec.write === true
    const timeoutMs = exec.timeoutMs ?? (write ? writeTimeoutMs : readTimeoutMs)
    const maxOutputBytes = exec.maxOutputBytes ?? READ_MAX_OUTPUT_BYTES
    const commandEnv = buildGitEnv(env, platform, !write, exec.envOverrides)
    const commandArgs = ['-c', 'core.quotepath=false', ...args]

    return new Promise((resolvePromise, reject) => {
      execFile(
        binary,
        commandArgs,
        {
          cwd: root,
          env: commandEnv,
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer: maxOutputBytes,
          encoding: 'buffer',
        },
        (error, stdout, stderr) => {
          const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr)
          if (error !== null) {
            const err = error as NodeJS.ErrnoException & { killed?: boolean }
            if (err.code === 'ENOENT') {
              reject(new GitError('SERVICE_UNAVAILABLE', '找不到 git 可执行文件'))
              return
            }
            if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
              reject(new GitError('BAD_REQUEST', 'git 输出过大'))
              return
            }
            if (err.killed === true) {
              logger.warn(`git ${args[0] ?? ''} timed out after ${timeoutMs}ms`)
              reject(new GitError('TIMEOUT', 'git 操作超时'))
              return
            }
            if (typeof err.code === 'number') {
              resolvePromise({
                stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? '')),
                stderr: stderrText,
                exitCode: err.code,
              })
              return
            }
            reject(classifyFailure(stderrText, err.code ?? null, exec.redactSecretsList))
            return
          }
          resolvePromise({
            stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout)),
            stderr: stderrText,
            exitCode: 0,
          })
        },
      )
    })
  }

  async function status(input: BrokerReqBody<'git.status'>): Promise<BrokerResBody<'git.status'>> {
    const root = resolveRoot(input.root)
    const output = await runRead(root, ['status', '--porcelain=v1', '-z', '-b', '-uall'])
    const parsed = parseStatus(output)
    try {
      await options.onBranchChanged?.(root, parsed.branch)
    } catch {
      // ignore observer error
    }
    return parsed
  }

  async function diffBase(
    input: BrokerReqBody<'git.diffBase'>,
  ): Promise<BrokerResBody<'git.diffBase'>> {
    const root = resolveRoot(input.root)
    const relPath = normalizeGitPath(root, input.path)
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
        mergeBase = (await runRead(root, ['merge-base', targetRef, 'HEAD'])).trim()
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
      // 新文件（不在 HEAD/INDEX 中）与空仓库没有基准内容：返回空分块。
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
    const root = resolveRoot(input.root)
    const paths = input.paths.map(path => normalizeGitPath(root, path))
    await runWrite(root, ['add', '--', ...paths])
  }

  async function unstage(input: BrokerReqBody<'git.unstage'>): Promise<void> {
    const root = resolveRoot(input.root)
    const paths = input.paths.map(path => normalizeGitPath(root, path))
    try {
      await runWrite(root, ['reset', '-q', 'HEAD', '--', ...paths])
    } catch (error) {
      if (!isUnbornHead(error)) throw error
      // 空仓库（没有 HEAD）没有可 reset 的目标。
      await runWrite(root, ['rm', '--cached', '-q', '--ignore-unmatch', '--', ...paths])
    }
  }

  async function discard(input: BrokerReqBody<'git.discard'>): Promise<void> {
    const root = resolveRoot(input.root)
    const paths = input.paths.map(path => normalizeGitPath(root, path))
    const output = await runRead(root, ['status', '--porcelain=v1', '-z', '--', ...paths])
    const records = output.split('\0')

    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]
      if (record === undefined || record.length < 4) continue
      const x = record.charAt(0)
      const path = record.slice(3)
      if (path.length === 0) continue

      const absolute = join(root, path)
      if (x === 'R' || x === 'C') {
        const origPath = records[index + 1]
        if (origPath !== undefined) index += 1
        await runWrite(root, ['reset', '-q', 'HEAD', '--', path])
        await rm(absolute, { recursive: true, force: true })
        if (origPath !== undefined && origPath.length > 0) {
          await runWrite(root, ['reset', '-q', 'HEAD', '--', origPath])
          await restoreFromHead(root, origPath, true).catch(() => undefined)
        }
        continue
      }
      if (x === '?') {
        await rm(absolute, { recursive: true, force: true })
        continue
      }
      if (x === 'A') {
        await runWrite(root, ['rm', '--cached', '-q', '--ignore-unmatch', '--', path])
        await rm(absolute, { recursive: true, force: true })
        continue
      }
      await restoreFromHead(root, path, false)
    }
  }

  async function restoreFromHead(root: string, path: string, required: boolean): Promise<void> {
    try {
      await runWrite(root, ['checkout', 'HEAD', '--', path])
    } catch (error) {
      if (required || !(error instanceof GitError)) throw error
      if (error.code !== 'NOT_FOUND') throw error
      // 不在 HEAD 中的路径（如重命名后的新路径）退回从 index 恢复。
      await runWrite(root, ['checkout', '--', path])
    }
  }

  async function commit(input: BrokerReqBody<'git.commit'>): Promise<void> {
    const root = resolveRoot(input.root)
    await runWrite(root, ['commit', '-m', input.message])
  }

  async function branches(
    input: BrokerReqBody<'git.branches'>,
  ): Promise<BrokerResBody<'git.branches'>> {
    const root = resolveRoot(input.root)
    const output = await runRead(root, [
      'for-each-ref',
      `--format=${BRANCH_REF_FORMAT}`,
      'refs/heads',
      'refs/remotes',
    ])
    return parseBranches(output)
  }

  async function checkout(input: BrokerReqBody<'git.checkout'>): Promise<void> {
    const root = resolveRoot(input.root)
    const branch = input.branch
    if (!isValidGitRefName(branch)) {
      throw new GitError('BAD_REQUEST', `非法分支名：${branch}`)
    }
    await options.beforeCheckout?.(root, branch)
    await runWrite(root, ['checkout', branch])
  }

  async function resolveRepoTopLevel(root: string): Promise<string> {
    const top = (await runRead(root, ['rev-parse', '--show-toplevel'])).trim()
    return top.length > 0 ? resolve(top) : root
  }

  async function resolveCommitSha(root: string, ref: string): Promise<string> {
    for (const candidate of [ref, `refs/heads/${ref}`, `refs/remotes/origin/${ref}`]) {
      const check = await execGitWithStatus(root, [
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
    const check = await execGitWithStatus(root, [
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
    const root = resolveRoot(input.root)
    const output = await runRead(root, ['worktree', 'list', '--porcelain', '-z'])
    return { worktrees: parseWorktrees(output) }
  }

  async function worktreeCreate(
    input: BrokerReqBody<'git.worktreeCreate'>,
    hooks?: WorktreeCreateHooks,
  ): Promise<BrokerResBody<'git.worktreeCreate'>> {
    if (!isValidGitRefName(input.baseRef)) {
      throw new GitError('BAD_REQUEST', `非法基准分支名：${input.baseRef}`)
    }
    const branch = input.branch ?? `task/${randomBytes(4).toString('hex')}`
    if (!isValidGitRefName(branch)) {
      throw new GitError('BAD_REQUEST', `非法目标分支名：${branch}`)
    }

    const root = resolveRoot(input.root)
    const repoRoot = await resolveRepoTopLevel(root)

    if (isSignalAborted(hooks?.signal)) {
      throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
    }

    let startSha: string | null = null
    if (input.fetchRemote === true) {
      hooks?.onStage?.('fetch', 'running', input.baseRef)
      const remotesRaw = (await runRead(repoRoot, ['remote'])).trim()
      const remotes = remotesRaw
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
      if (remotes.length === 0) {
        hooks?.onStage?.('fetch', 'warning', '未配置远端，改用本地引用')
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
        const fetchAuth = (await options.resolveGitAuth?.(repoRoot, remoteName)) ?? null
        await withGitAuth(fetchAuth, env, async gitAuth => {
          await execGit(
            repoRoot,
            [...gitAuth.extraArgs, 'fetch', '--no-tags', remoteName, remoteBranch],
            {
              write: true,
              timeoutMs: fetchTimeoutMs,
              envOverrides: gitAuth.envOverrides,
              redactSecretsList: gitAuth.secrets,
            },
          )
        })
        const remoteRef = `refs/remotes/${remoteName}/${remoteBranch}^{commit}`
        const check = await execGitWithStatus(repoRoot, ['rev-parse', '--verify', '--quiet', remoteRef])
        if (check.exitCode === 0 && check.stdout.toString('utf8').trim().length > 0) {
          startSha = check.stdout.toString('utf8').trim()
        } else {
          startSha = await resolveCommitSha(repoRoot, 'FETCH_HEAD')
        }
        hooks?.onStage?.('fetch', 'done', `${remoteName}/${remoteBranch}`)
      }
    } else {
      hooks?.onStage?.('fetch', 'skipped')
    }

    if (startSha === null) {
      startSha = await resolveCommitSha(repoRoot, input.baseRef)
    }

    if (isSignalAborted(hooks?.signal)) {
      throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
    }

    hooks?.onStage?.('checkout', 'running', branch)
    if (await branchExists(repoRoot, branch)) {
      throw new GitError('CONFLICT', `分支已存在：${branch}`)
    }

    const repoSlug = sanitizeWorktreeSlug(basename(repoRoot))
    const branchSlug = sanitizeWorktreeSlug(branch)
    const uniqHash = createHash('sha256')
      .update(`${repoRoot}\0${branch}\0${randomBytes(8).toString('hex')}`)
      .digest('hex')
      .slice(0, 12)
    const targetPath = resolve(worktreesDir, repoSlug, `${branchSlug}-${uniqHash}`)

    let createdWorktree = false
    let createdBranch = false

    const rollbackWorktree = async (): Promise<void> => {
      if (createdWorktree) {
        await runWrite(repoRoot, ['worktree', 'unlock', '--', targetPath]).catch(() => undefined)
        await runWrite(repoRoot, [
          '-c',
          'status.showUntrackedFiles=normal',
          'worktree',
          'remove',
          '--force',
          '--',
          targetPath,
        ]).catch(() => undefined)
        await rm(targetPath, { recursive: true, force: true }).catch(() => undefined)
        await runWrite(repoRoot, ['worktree', 'prune']).catch(() => undefined)
      }
      if (createdBranch) {
        await runWrite(repoRoot, ['branch', '-D', '--', branch]).catch(() => undefined)
      }
    }

    try {
      await serialize(repoRoot, async () => {
        if (await branchExists(repoRoot, branch)) {
          throw new GitError('CONFLICT', `分支已存在：${branch}`)
        }
        await mkdir(dirname(targetPath), { recursive: true })
        await execGit(
          repoRoot,
          [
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
            startSha,
          ],
          { write: true },
        )
        createdWorktree = true
        createdBranch = true
        await execGit(
          repoRoot,
          ['config', '--local', `branch.${branch}.starhiveBaseSha`, startSha],
          { write: true },
        ).catch(() => undefined)
        await execGit(repoRoot, ['worktree', 'unlock', '--', targetPath], { write: true }).catch(
          () => undefined,
        )
      })
      if (isSignalAborted(hooks?.signal)) {
        throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
      }
      hooks?.onStage?.('checkout', 'done', branch)

      hooks?.onStage?.('files', 'running')
      const copiedFiles = await copyWorktreeIncludes(
        repoRoot,
        targetPath,
        input.copyPatterns ?? [],
        hooks?.signal,
      )
      if (isSignalAborted(hooks?.signal)) {
        throw new GitError('BAD_REQUEST', '已取消创建 Worktree')
      }
      hooks?.onStage?.(
        'files',
        copiedFiles.length > 0 ? 'done' : 'skipped',
        copiedFiles.length > 0 ? `已复制 ${copiedFiles.length} 个文件` : undefined,
      )

      return {
        path: targetPath,
        branch,
        baseBranch: input.baseRef,
        copiedFiles,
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
    const root = resolveRoot(input.root)
    const repoRoot = await resolveRepoTopLevel(root)
    const targetPath = resolveRoot(input.path)

    const { worktrees } = await worktreeList({ root: repoRoot })
    const matched = worktrees.find(wt => resolve(wt.path) === targetPath)
    if (matched?.isMain === true || resolve(repoRoot) === targetPath) {
      throw new GitError('BAD_REQUEST', '不能移除主工作区目录')
    }
    if (matched === undefined && !isPathWithin(targetPath, worktreesDir)) {
      throw new GitError('BAD_REQUEST', `路径不是受管理的 worktree：${targetPath}`)
    }

    await serialize(repoRoot, async () => {
      const exists = await lstat(targetPath)
        .then(() => true)
        .catch(() => false)
      if (matched?.locked === true) {
        await execGit(repoRoot, ['worktree', 'unlock', '--', targetPath], { write: true }).catch(
          () => undefined,
        )
      }
      if (exists) {
        try {
          await execGit(
            repoRoot,
            [
              '-c',
              'status.showUntrackedFiles=normal',
              'worktree',
              'remove',
              ...(input.force === true ? ['--force'] : []),
              '--',
              targetPath,
            ],
            { write: true },
          )
        } catch (error) {
          if (error instanceof GitError && /contains modified or untracked/i.test(error.rawStderr ?? error.message)) {
            throw new GitError('CONFLICT', 'Worktree 中存在未提交或未跟踪改动')
          }
          throw error
        }
      }
      await execGit(repoRoot, ['worktree', 'prune'], { write: true })
    })
  }

  async function branchRename(
    input: BrokerReqBody<'git.branchRename'>,
  ): Promise<BrokerResBody<'git.branchRename'>> {
    const root = resolveRoot(input.root)
    if (!isValidGitRefName(input.oldBranch) || !isValidGitRefName(input.newBranch)) {
      throw new GitError('BAD_REQUEST', '非法分支名')
    }
    await runWrite(root, ['branch', '-m', '--', input.oldBranch, input.newBranch])
    return { branch: input.newBranch }
  }

  async function branchDelete(input: BrokerReqBody<'git.branchDelete'>): Promise<void> {
    const root = resolveRoot(input.root)
    if (!isValidGitRefName(input.branch)) {
      throw new GitError('BAD_REQUEST', `非法分支名：${input.branch}`)
    }
    try {
      await runWrite(root, ['branch', input.force === true ? '-D' : '-d', '--', input.branch])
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

  async function diffBranch(
    input: BrokerReqBody<'git.diffBranch'>,
  ): Promise<BrokerResBody<'git.diffBranch'>> {
    const root = resolveRoot(input.root)
    if (!isValidGitRefName(input.baseRef)) {
      throw new GitError('BAD_REQUEST', `非法基准分支名：${input.baseRef}`)
    }
    let mergeBase: string
    try {
      mergeBase = (await runRead(root, ['merge-base', input.baseRef, 'HEAD'])).trim()
    } catch (error) {
      if (isMissingBase(error) || isUnbornHead(error)) {
        return { baseRef: input.baseRef, aheadCommits: [], files: [] }
      }
      throw error
    }
    if (mergeBase.length === 0) {
      return { baseRef: input.baseRef, aheadCommits: [], files: [] }
    }
    const range = `${mergeBase}..HEAD`
    const [logOut, nameStatusOut, numstatOut] = await Promise.all([
      runRead(root, ['log', '--format=%H%x00%s%x00%aI%x1e', range]),
      runRead(root, ['diff', '--name-status', '-z', range]),
      runRead(root, ['diff', '--numstat', '-z', range]),
    ])
    return {
      baseRef: input.baseRef,
      aheadCommits: parseDiffBranchCommits(logOut),
      files: parseDiffBranchFiles(nameStatusOut, numstatOut),
    }
  }

  async function mergeCheck(
    input: BrokerReqBody<'git.mergeCheck'>,
  ): Promise<BrokerResBody<'git.mergeCheck'>> {
    const root = resolveRoot(input.root)
    if (!isValidGitRefName(input.branch) || !isValidGitRefName(input.baseRef)) {
      throw new GitError('BAD_REQUEST', '非法分支名')
    }
    const headCheck = await execGitWithStatus(root, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${input.branch}^{commit}`,
    ])
    const headSha =
      headCheck.exitCode === 0 && headCheck.stdout.toString('utf8').trim().length > 0
        ? headCheck.stdout.toString('utf8').trim()
        : null

    let isAncestor = false
    if (headSha !== null) {
      const ancestorCheck = await execGitWithStatus(root, [
        'merge-base',
        '--is-ancestor',
        `refs/heads/${input.branch}`,
        input.baseRef,
      ])
      if (ancestorCheck.exitCode === 0) {
        isAncestor = true
      } else if (ancestorCheck.exitCode === 1) {
        isAncestor = false
      } else {
        throw classifyFailure(ancestorCheck.stderr, ancestorCheck.exitCode)
      }
    }

    let hasCommits = false
    if (headSha !== null) {
      let originBaseSha: string | null = null
      const baseCfgCheck = await execGitWithStatus(root, [
        'config',
        '--get',
        `branch.${input.branch}.starhiveBaseSha`,
      ])
      if (baseCfgCheck.exitCode === 0) {
        const raw = baseCfgCheck.stdout.toString('utf8').trim()
        if (raw.length > 0) originBaseSha = raw
      }
      if (originBaseSha === null) {
        const reflogCheck = await execGitWithStatus(root, [
          'reflog',
          'show',
          '--format=%H',
          `refs/heads/${input.branch}`,
        ])
        if (reflogCheck.exitCode === 0) {
          const lines = reflogCheck.stdout
            .toString('utf8')
            .split('\n')
            .map(line => line.trim())
            .filter(line => line.length > 0)
          const earliest = lines.at(-1)
          if (earliest !== undefined) originBaseSha = earliest
        }
      }
      if (originBaseSha !== null && originBaseSha !== headSha) {
        const commitCountCheck = await execGitWithStatus(root, [
          'rev-list',
          '--count',
          `${originBaseSha}..refs/heads/${input.branch}`,
        ])
        if (commitCountCheck.exitCode === 0) {
          const parsedCount = Number.parseInt(commitCountCheck.stdout.toString('utf8').trim(), 10)
          hasCommits = Number.isSafeInteger(parsedCount) && parsedCount > 0
        }
      }
    }

    const workdirExists = await lstat(root)
      .then(() => true)
      .catch(() => false)
    const dirtyFiles = workdirExists ? (await status({ root })).changes.length : 0

    let unpushedCommits = 0
    if (headSha !== null) {
      const upstreamCheck = await execGitWithStatus(root, [
        'rev-parse',
        '--abbrev-ref',
        '--symbolic-full-name',
        `${input.branch}@{upstream}`,
      ])
      const upstreamRef =
        upstreamCheck.exitCode === 0 ? upstreamCheck.stdout.toString('utf8').trim() : ''
      const compareBase = upstreamRef.length > 0 ? upstreamRef : input.baseRef
      const countCheck = await execGitWithStatus(root, [
        'rev-list',
        '--count',
        `${compareBase}..refs/heads/${input.branch}`,
      ])
      if (countCheck.exitCode === 0) {
        const parsedCount = Number.parseInt(countCheck.stdout.toString('utf8').trim(), 10)
        if (Number.isSafeInteger(parsedCount) && parsedCount >= 0) {
          unpushedCommits = parsedCount
        }
      }
    }

    return { isAncestor, hasCommits, dirtyFiles, unpushedCommits, headSha }
  }

  const remoteOps = createGitRemoteOps({
    resolveRoot,
    resolveRepoTopLevel,
    serialize,
    execGit,
    execGitWithStatus,
    runRead,
    getBaseEnv: () => env,
    fetchTimeoutMs,
    ...(options.resolveGitAuth !== undefined ? { resolveGitAuth: options.resolveGitAuth } : {}),
    createError: (code, message) => new GitError(code, message),
  })

  return {
    status,
    diffBase,
    stage,
    unstage,
    discard,
    commit,
    branches,
    checkout,
    worktreeList,
    worktreeCreate,
    worktreeRemove,
    branchRename,
    branchDelete,
    diffBranch,
    mergeCheck,
    remoteInfo: remoteOps.remoteInfo,
    fetch: remoteOps.fetchRemote,
    push: remoteOps.pushRemote,
    resolveMainRepoRoot: remoteOps.resolveMainRepoRoot,
  }
}
