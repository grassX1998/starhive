import { spawn } from 'node:child_process'
import { lstat, readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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

const MAX_GIT_CONFIG_BYTES = 256 * 1024
const MAX_GIT_CONFIG_INCLUDES = 3
const MAX_REPO_DRIVERS = 64
const MAX_GIT_DIR_WALK_DEPTH = 32

/**
 * 所有 Broker Git 子进程默认注入的安全配置参数：
 * - 禁用不可信仓库通过 `.git/config` 触发的 hooks / fsmonitor / 外部 diff / pager / editor / askPass /
 *   credential.helper / 自定义 core.sshCommand / ext 协议 / submodule 递归；
 * - 保留 `core.quotepath=false` 以正确输出 UTF-8 中文路径，且不影响正常本地 worktree / commit / push；
 * - `core.sshCommand=ssh -o BatchMode=yes` 保持读取用户 `~/.ssh/config`，同时阻止恶意 `.git/config` 劫持 SSH 命令；
 * - `credential.helper=` 清空仓库/全局凭据助手，HTTPS PAT 仍通过 `withGitAuth` 注入的 `GIT_ASKPASS` 正常鉴权。
 */
export const SAFE_GIT_CONFIG_ARGS: readonly string[] = [
  '-c',
  'core.quotepath=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.pager=cat',
  '-c',
  'core.editor=true',
  '-c',
  'core.askPass=',
  '-c',
  'credential.helper=',
  '-c',
  'core.sshCommand=ssh -o BatchMode=yes',
  '-c',
  'diff.external=',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'submodule.recurse=false',
]

/** 为 git 子进程拼装防投毒 `-c` 前缀与业务参数。 */
export function buildSafeGitArgs(
  args: readonly string[],
  extraConfigArgs: readonly string[] = [],
): string[] {
  return [...SAFE_GIT_CONFIG_ARGS, ...extraConfigArgs, ...args]
}

function unescapeGitConfigSubsection(raw: string): string {
  return raw.replace(/\\(.)/g, '$1')
}

function isSafeConfigSubsectionName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && !/[\0\r\n=]/.test(name)
}

async function readSmallTextFile(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_GIT_CONFIG_BYTES) return null
    return await readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

async function resolveGitConfigFiles(cwd: string): Promise<string[]> {
  let current = resolve(cwd)
  for (let depth = 0; depth < MAX_GIT_DIR_WALK_DEPTH; depth += 1) {
    const dotGit = join(current, '.git')
    const info = await lstat(dotGit).catch(() => null)
    if (info !== null) {
      if (info.isDirectory()) {
        return [join(dotGit, 'config')]
      }
      if (info.isFile()) {
        const content = await readSmallTextFile(dotGit)
        const match = content !== null ? /^gitdir:\s*(.+)$/m.exec(content) : null
        if (match?.[1] !== undefined) {
          const gitDir = resolve(current, match[1].trim())
          const files = [join(gitDir, 'config'), join(gitDir, 'config.worktree')]
          const commonRaw = await readSmallTextFile(join(gitDir, 'commondir'))
          if (commonRaw !== null && commonRaw.trim().length > 0) {
            files.unshift(join(resolve(gitDir, commonRaw.trim()), 'config'))
          }
          return files
        }
      }
      return []
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return []
}

function parseLocalConfigDriversAndIncludes(
  content: string,
  configDir: string,
  filters: Set<string>,
  diffDrivers: Set<string>,
  includes: string[],
): void {
  let currentSection = ''
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      const sectionMatch = /^\[\s*([A-Za-z0-9-]+)(?:\s+"((?:\\.|[^"\\])*)")?\s*\]/.exec(line)
      if (sectionMatch === null) {
        currentSection = ''
        continue
      }
      const section = sectionMatch[1]!.toLowerCase()
      currentSection = section
      const rawSub = sectionMatch[2]
      if (rawSub !== undefined) {
        const sub = unescapeGitConfigSubsection(rawSub)
        if (isSafeConfigSubsectionName(sub)) {
          if (section === 'filter' && filters.size < MAX_REPO_DRIVERS) {
            filters.add(sub)
          } else if (section === 'diff' && diffDrivers.size < MAX_REPO_DRIVERS) {
            diffDrivers.add(sub)
          }
        }
      }
      continue
    }
    if (currentSection === 'include' || currentSection === 'includeif') {
      const pathMatch = /^path\s*=\s*(.+)$/i.exec(line)
      if (pathMatch?.[1] !== undefined) {
        let includePath = pathMatch[1].trim()
        if (
          (includePath.startsWith('"') && includePath.endsWith('"')) ||
          (includePath.startsWith("'") && includePath.endsWith("'"))
        ) {
          includePath = includePath.slice(1, -1)
        }
        if (includePath.length > 0 && !includePath.startsWith('~') && !includePath.includes('\0')) {
          includes.push(resolve(configDir, includePath))
        }
      }
    }
  }
}

/**
 * 扫描本地仓库 `.git/config`（含 worktree commondir 与有限层级的 local `[include]`），
 * 为所有仓库级 `filter.<name>` 与 `diff.<name>` 驱动生成禁用参数，防止恶意仓库通过 `.git/config` + `.gitattributes`
 * 在 `status` / `diff` / `add` / `checkout` / `worktree add` 时执行任意命令。
 */
export async function collectRepoDriverDisableArgs(cwd: string): Promise<string[]> {
  const initialFiles = await resolveGitConfigFiles(cwd)
  if (initialFiles.length === 0) return []

  const filters = new Set<string>()
  const diffDrivers = new Set<string>()
  const visited = new Set<string>()
  const queue: Array<{ path: string; depth: number }> = initialFiles.map(path => ({
    path: resolve(path),
    depth: 0,
  }))

  while (queue.length > 0) {
    const item = queue.shift()!
    if (visited.has(item.path)) continue
    visited.add(item.path)
    const content = await readSmallTextFile(item.path)
    if (content === null) continue
    const includes: string[] = []
    parseLocalConfigDriversAndIncludes(content, dirname(item.path), filters, diffDrivers, includes)
    if (item.depth < MAX_GIT_CONFIG_INCLUDES) {
      for (const nextPath of includes) {
        if (!visited.has(nextPath)) {
          queue.push({ path: nextPath, depth: item.depth + 1 })
        }
      }
    }
  }

  const extraArgs: string[] = []
  for (const name of filters) {
    extraArgs.push(
      '-c',
      `filter.${name}.clean=`,
      '-c',
      `filter.${name}.smudge=`,
      '-c',
      `filter.${name}.process=`,
      '-c',
      `filter.${name}.required=false`,
    )
  }
  for (const name of diffDrivers) {
    extraArgs.push('-c', `diff.${name}.command=`, '-c', `diff.${name}.textconv=`)
  }
  return extraArgs
}

function extractGitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === undefined) break
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      i += 1
      continue
    }
    if (arg.startsWith('-')) continue
    return arg
  }
  return args[0] ?? ''
}

/**
 * 构造受控的 git 子进程环境变量：
 * - 默认清理所有可能被污染的 `GIT_*`（大小写不敏感）与 `SSH_ASKPASS*`，防止注入 `GIT_CONFIG_PARAMETERS` /
 *   `GIT_EXEC_PATH` / `GIT_SSH_COMMAND` / `GIT_DIR` / `GIT_TEMPLATE_DIR` 等；
 * - 仅写入受控项（`GIT_TERMINAL_PROMPT=0`、`GIT_PAGER=cat`、按需 `GIT_OPTIONAL_LOCKS=0`）与显式 `envOverrides`；
 * - macOS daemon 没有 LANG 会让 git 输出按 Latin-1 处理，中文路径变乱码，这里统一补齐。
 */
export function buildGitEnv(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  optionalLocks: boolean,
  envOverrides?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (/^GIT_/i.test(key) || /^SSH_ASKPASS(?:_REQUIRE)?$/i.test(key)) continue
    env[key] = value
  }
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

/** 将 `git status --porcelain=v1` 的仓库顶层相对路径换算并严格限制在 `realRoot` 子目录边界内。 */
export async function resolvePorcelainTargetPath(
  realRepoRoot: string,
  realRoot: string,
  rawPorcelainPath: string,
  resolveRealpath: (target: string) => Promise<string>,
): Promise<{ abs: string; repoRel: string } | null> {
  const repoRel = rawPorcelainPath.replace(/\/+$/, '')
  if (repoRel.length === 0 || repoRel.includes('\0')) return null
  const abs = resolve(realRepoRoot, repoRel)
  const relToRoot = relative(realRoot, abs)
  const relToRepo = relative(realRepoRoot, abs)
  if (
    relToRoot.length === 0 || relToRoot === '..' || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot) ||
    relToRepo.length === 0 || relToRepo === '..' || relToRepo.startsWith(`..${sep}`) || isAbsolute(relToRepo)
  ) {
    return null
  }
  const realParent = await resolveRealpath(dirname(abs))
  const parentRel = relative(realRoot, realParent)
  if (parentRel === '..' || parentRel.startsWith(`..${sep}`) || isAbsolute(parentRel)) {
    return null
  }
  return { abs, repoRel }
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
      logger.warn(`git ${extractGitSubcommand(args)} timed out after ${timeoutMs}ms`)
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
