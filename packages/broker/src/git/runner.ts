/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See https://github.com/microsoft/vscode/blob/main/LICENSE.txt
 *  Command/argument conventions follow microsoft/vscode `extensions/git/src/git.ts`.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import {
  FS_CHUNK_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  type BrokerReqBody,
  type BrokerResBody,
  type ErrorCode,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BRANCH_REF_FORMAT, parseBranches, parseStatus } from './parser.js'

/** git.* 操作失败：`code` 直接作为 res 帧 error.code。 */
export class GitError extends Error {
  readonly code: ErrorCode
  readonly rawStderr?: string

  constructor(code: ErrorCode, message: string, rawStderr?: string) {
    super(message)
    this.name = 'GitError'
    this.code = code
    if (rawStderr !== undefined) this.rawStderr = rawStderr
  }
}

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
}

const DEFAULT_READ_TIMEOUT_MS = 15_000
const DEFAULT_WRITE_TIMEOUT_MS = 30_000
const DEFAULT_LOCATE_TIMEOUT_MS = 3_000
const READ_MAX_OUTPUT_BYTES = 64 * 1024 * 1024

interface ExecOptions {
  write?: boolean
  timeoutMs?: number
  maxOutputBytes?: number
}

interface ExecResult {
  stdout: Buffer
  stderr: string
}

function shellOf(env: NodeJS.ProcessEnv): string {
  return env.SHELL !== undefined && env.SHELL.length > 0 ? env.SHELL : '/bin/sh'
}

/** macOS daemon 没有 LANG 会让 git 输出按 Latin-1 处理，中文路径变乱码，这里统一补齐。 */
export function buildGitEnv(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  optionalLocks: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  // 这些变量会把 cwd 之外的对象库/index 注入命令，导致读到错误仓库。
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  delete env.GIT_OBJECT_DIRECTORY
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_PAGER = 'cat'
  if (platform === 'darwin') {
    delete env.LC_ALL
    env.LANG = 'en_US.UTF-8'
    env.LC_CTYPE = 'UTF-8'
    env.LC_MESSAGES = 'C'
  } else if (platform !== 'win32') {
    env.LC_ALL = 'C.UTF-8'
  }
  if (optionalLocks) env.GIT_OPTIONAL_LOCKS = '0'
  else delete env.GIT_OPTIONAL_LOCKS
  return env
}

/** 校验并规范化为仓库内相对路径；越界（`..`、绝对路径在 root 外）一律 BAD_REQUEST。 */
export function normalizeGitPath(root: string, input: string): string {
  if (input.includes('\0')) throw new GitError('BAD_REQUEST', '路径包含非法字符')
  const absolute = isAbsolute(input) ? input : resolve(root, input)
  const rel = relative(root, absolute)
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new GitError('BAD_REQUEST', `路径不在仓库内：${input}`)
  }
  return rel.split(sep).join('/')
}

function classifyFailure(stderr: string, exitCode: number | string | null): GitError {
  const text = stderr.trim()
  if (/index\.lock/i.test(text) || /another git process seems to be running/i.test(text)) {
    // 绝不自动删除 index.lock：可能是另一个 git 进程正在持有。
    return new GitError('CONFLICT', 'git 索引被占用，请稍后重试', text)
  }
  if (/not a git repository/i.test(text)) {
    return new GitError('BAD_REQUEST', '不是 git 仓库', text)
  }
  if (/would be overwritten by checkout|local changes to the following files would be overwritten/i.test(text)) {
    return new GitError('CONFLICT', '本地改动会被覆盖，请先处理未提交的修改', text)
  }
  if (/pathspec .* did not match/i.test(text)) {
    return new GitError('NOT_FOUND', 'git 中找不到该路径', text)
  }
  if (/nothing to commit|no changes added to commit/i.test(text)) {
    return new GitError('BAD_REQUEST', '没有可提交的改动', text)
  }
  if (/unknown revision|bad revision|invalid object name|not a valid object name/i.test(text)) {
    return new GitError('NOT_FOUND', 'git 中找不到该引用', text)
  }
  return new GitError('INTERNAL', text.length > 0 ? text : `git exited with ${String(exitCode)}`, text)
}

function isMissingBase(error: unknown): boolean {
  if (!(error instanceof GitError)) return false
  if (error.code === 'NOT_FOUND') return true
  const raw = error.rawStderr ?? error.message
  return /does not exist|exists on disk, but not in|not a valid object name|invalid object name|unknown revision|bad revision|needed a single revision|bad object/i.test(
    raw,
  )
}

function isUnbornHead(error: unknown): boolean {
  if (!(error instanceof GitError)) return false
  const raw = error.rawStderr ?? error.message
  return /ambiguous argument 'HEAD'|unknown revision|needed a single revision|bad revision 'HEAD'|invalid object name 'HEAD'/i.test(
    raw,
  )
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
    const commandEnv = buildGitEnv(env, platform, !write)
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
            reject(classifyFailure(stderrText, typeof err.code === 'number' ? err.code : null))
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

  async function status(input: BrokerReqBody<'git.status'>): Promise<BrokerResBody<'git.status'>> {
    const root = resolveRoot(input.root)
    const output = await runRead(root, ['status', '--porcelain=v1', '-z', '-b', '-uall'])
    return parseStatus(output)
  }

  async function diffBase(
    input: BrokerReqBody<'git.diffBase'>,
  ): Promise<BrokerResBody<'git.diffBase'>> {
    const root = resolveRoot(input.root)
    const relPath = normalizeGitPath(root, input.path)
    const spec = input.ref === 'HEAD' ? `HEAD:${relPath}` : `:${relPath}`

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
    if (branch.startsWith('-') || branch.includes('\0')) {
      throw new GitError('BAD_REQUEST', `非法分支名：${branch}`)
    }
    await runWrite(root, ['checkout', branch])
  }

  return { status, diffBase, stage, unstage, discard, commit, branches, checkout }
}
