import { spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import type { ErrorCode } from '@starhive/protocol'

import type { Logger } from '../log.js'
import { redactSecrets } from '../shared/redact.js'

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

/** macOS daemon 没有 LANG 会让 git 输出按 Latin-1 处理，中文路径变乱码，这里统一补齐。 */
export function buildGitEnv(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  optionalLocks: boolean,
  envOverrides?: Record<string, string | undefined>,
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
  if (envOverrides !== undefined) {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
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

export function classifyFailure(
  stderr: string,
  exitCode: number | string | null,
  redactList?: readonly string[],
): GitError {
  const redacted =
    redactList !== undefined && redactList.length > 0 ? redactSecrets(stderr, redactList) : stderr
  const text = redacted.trim()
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

export function isMissingBase(error: unknown): boolean {
  if (!(error instanceof GitError)) return false
  if (error.code === 'NOT_FOUND') return true
  const raw = error.rawStderr ?? error.message
  return /does not exist|exists on disk, but not in|not a valid object name|invalid object name|unknown revision|bad revision|needed a single revision|bad object/i.test(
    raw,
  )
}

export function isUnbornHead(error: unknown): boolean {
  if (!(error instanceof GitError)) return false
  const raw = error.rawStderr ?? error.message
  return /ambiguous argument 'HEAD'|unknown revision|needed a single revision|bad revision 'HEAD'|invalid object name 'HEAD'/i.test(
    raw,
  )
}

export function isMissingRemoteRef(error: unknown): boolean {
  if (!(error instanceof GitError)) return false
  const raw = error.rawStderr ?? error.message
  return /couldn't find remote ref|remote ref does not exist|no such ref was fetched|remote branch .* not found/i.test(
    raw,
  )
}

export interface RunGitChildOptions {
  binary: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
  redactSecretsList?: readonly string[]
  logger: Logger
}

/**
 * 以独立进程组运行 git 子进程：支持 AbortSignal 与超时即时终止整个进程组，
 * 避免 git fetch 派生的 upload-pack / ssh / remote-https 孙进程残留。
 */
export function runGitChild(
  opts: RunGitChildOptions,
): Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }> {
  const { binary, args, cwd, env, platform, timeoutMs, maxOutputBytes, signal, logger } = opts
  if (signal?.aborted) return Promise.reject(new GitError('BAD_REQUEST', 'git 操作已取消'))

  return new Promise((resolvePromise, reject) => {
    let settled = false
    let timedOut = false
    let spawnErrored = false
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    const child = spawn(binary, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: platform !== 'win32',
      windowsHide: true,
    })

    const killTree = (): void => {
      if (platform !== 'win32' && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL')
          return
        } catch {
          // fall back to direct child kill
        }
      }
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore if already exited
      }
    }

    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = (): void => {
      killTree()
      done(() => reject(new GitError('BAD_REQUEST', 'git 操作已取消')))
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree()
      logger.warn(`git ${args[2] ?? args[0] ?? ''} timed out after ${timeoutMs}ms`)
      done(() => reject(new GitError('TIMEOUT', 'git 操作超时')))
    }, timeoutMs)

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > maxOutputBytes) {
        killTree()
        done(() => reject(new GitError('BAD_REQUEST', 'git 输出过大')))
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength
      if (stderrBytes > maxOutputBytes) {
        killTree()
        done(() => reject(new GitError('BAD_REQUEST', 'git 输出过大')))
        return
      }
      stderrChunks.push(chunk)
    })

    child.on('error', (error: NodeJS.ErrnoException) => {
      spawnErrored = true
      if (signal?.aborted) return done(() => reject(new GitError('BAD_REQUEST', 'git 操作已取消')))
      if (error.code === 'ENOENT') {
        void lstat(cwd).then(
          () => done(() => reject(new GitError('SERVICE_UNAVAILABLE', '找不到 git 可执行文件'))),
          () => done(() => reject(new GitError('NOT_FOUND', `工作区目录不存在：${cwd}`))),
        )
        return
      }
      const stderrText = Buffer.concat(stderrChunks).toString('utf8')
      done(() => reject(classifyFailure(stderrText, error.code ?? null, opts.redactSecretsList)))
    })

    child.on('close', code => {
      if (spawnErrored) return
      if (signal?.aborted) return done(() => reject(new GitError('BAD_REQUEST', 'git 操作已取消')))
      if (timedOut) return done(() => reject(new GitError('TIMEOUT', 'git 操作超时')))
      const stdout = Buffer.concat(stdoutChunks)
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      done(() => resolvePromise({ stdout, stderr, exitCode: code }))
    })
  })
}
