import { spawn } from 'node:child_process'
import { lstat, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

import {
  isAllowedSkillRepoUrl,
  MAX_AGENT_INLINE_CONTENT_BYTES,
  MAX_AGENT_SKILL_FILE_BYTES,
  metaString,
  parseFrontmatter,
  type AgentText,
  type ScannedRepoSkill,
  type SkillFile,
  type SkillRepoSource,
} from '@starhive/protocol'

import { withGitAuth, type ResolvedGitAuth } from '../git/gitAuth.js'
import { silentLogger, type Logger } from '../log.js'
import { safeName, sha256Hex } from '../shared/naming.js'
import { redactSecrets, redactUrlCredentials } from '../shared/redact.js'

/**
 * Broker 侧 Git Skill 仓库同步与目录扫描（供 Zero-Hub `WorkspaceAgentConfigService` 使用）。
 *
 * - 复用 `withGitAuth`：支持 SSH（本机密钥 `BatchMode=yes`）与 HTTPS + Token（临时 `GIT_ASKPASS`，不落盘）；
 * - 严格协议白名单与 Git 安全参数隔离（禁止 ext/file 协议、禁用符号链接与 submodule 递归、屏蔽仓库 hooks）；
 * - 在 `<cacheRoot>/<safeName(source.id)>-<hash12>` 复用浅拉取缓存，原生支持分支/Tag/Commit SHA；
 * - 递归扫描 `subdir`（或仓库根）下所有含 `SKILL.md` 的目录，保留子目录相对路径与可执行位，强制体积/数量/深度上限。
 */

export interface GitSkillRepoSyncInput {
  cacheRoot: string
  source: SkillRepoSource
  token?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  logger?: Logger
  /** 仅限单元测试：放行本地路径与 `file://` 协议以测试本地 bare 仓库，生产环境严禁开启。 */
  allowLocalFileProtocolForTest?: boolean
}

export interface GitSkillRepoSyncOutput {
  commit: string
  skills: ScannedRepoSkill[]
  blobs: Map<string, Buffer>
}

export const MAX_SKILL_MD_BYTES = Math.min(1024 * 1024, MAX_AGENT_SKILL_FILE_BYTES)
export const MAX_REPO_SKILLS = 512
export const MAX_REPO_FILES = 2000
export const MAX_REPO_TOTAL_BYTES = 64 * 1024 * 1024
export const MAX_REPO_SCAN_DEPTH = 16

const DEFAULT_GIT_TIMEOUT_MS = 60_000
const GIT_MAX_BUFFER = 8 * 1024 * 1024

interface ScanBudget {
  skillCount: number
  fileCount: number
  totalBytes: number
}

/** 构造防截断碰撞的仓库缓存目录名。 */
export function skillRepoCacheDirName(sourceId: string): string {
  return `${safeName(sourceId)}-${sha256Hex(sourceId).slice(0, 12)}`
}

export function detectTransportAndHost(url: string): {
  transport: 'ssh' | 'https'
  host?: string
  provider?: 'github' | 'gitlab'
} {
  const trimmed = url.trim()
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const host = parsed.host
      const provider = host.toLowerCase().includes('github') ? 'github' : 'gitlab'
      return { transport: 'https', host, provider }
    } catch {
      return { transport: 'https' }
    }
  }
  if (/^ssh:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const host = parsed.host
      const provider = host.toLowerCase().includes('github') ? 'github' : 'gitlab'
      return { transport: 'ssh', host, provider }
    } catch {
      return { transport: 'ssh' }
    }
  }
  const scpMatch = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):(?!\/\/)/.exec(trimmed)
  if (scpMatch?.[1] !== undefined) {
    const host = scpMatch[1]
    const provider = host.toLowerCase().includes('github') ? 'github' : 'gitlab'
    return { transport: 'ssh', host, provider }
  }
  // 本地路径或 file://（仅测试模式可达）
  return { transport: 'https' }
}

function assertAllowedRepoUrl(url: string, allowLocalForTest: boolean): string {
  const trimmed = url.trim()
  if (trimmed.length === 0 || /[\r\n\0]/.test(trimmed) || trimmed.startsWith('-')) {
    throw new Error('仓库地址非法：包含控制字符或以 - 开头')
  }
  if (isAllowedSkillRepoUrl(trimmed)) return trimmed
  if (allowLocalForTest) {
    const isLocalPath = isAbsolute(trimmed) || /^file:\/\//i.test(trimmed)
    if (isLocalPath && !/^(?:ext|fd)::/i.test(trimmed)) {
      return trimmed
    }
  }
  throw new Error('不支持的仓库协议：仅允许 https://、ssh:// 或标准 SCP 格式（user@host:path）')
}

function killProcessGroup(pid: number | undefined, fallbackKill: () => void): void {
  if (pid !== undefined && process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL')
      return
    } catch {
      // 进程组已退出或不可达，回退直接杀子进程
    }
  }
  try {
    fallbackKill()
  } catch {
    // 忽略已退出进程错误
  }
}

function buildSafeGitArgs(args: readonly string[], allowLocalForTest: boolean): string[] {
  const safePrefix = [
    '-c',
    'core.quotepath=false',
    '-c',
    'core.symlinks=false',
    '-c',
    'protocol.ext.allow=never',
    ...(allowLocalForTest ? [] : ['-c', 'protocol.file.allow=never']),
    '-c',
    'submodule.recurse=false',
    '-c',
    'core.hooksPath=/dev/null',
  ]
  return [...safePrefix, ...args]
}

function execGitCommand(
  args: string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    timeoutMs: number
    secrets: readonly string[]
    allowLocalForTest: boolean
  },
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const env: NodeJS.ProcessEnv = {
      ...options.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: options.allowLocalForTest ? 'https:ssh:file' : 'https:ssh',
    }
    const child = spawn('git', buildSafeGitArgs(args, options.allowLocalForTest), {
      cwd: options.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let timedOut = false
    let bufferExceeded = false

    const finish = (error: Error | null, stdout = ''): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error !== null) rejectPromise(error)
      else resolvePromise(stdout)
    }

    const timer = setTimeout(() => {
      timedOut = true
      killProcessGroup(child.pid, () => child.kill('SIGKILL'))
    }, options.timeoutMs)
    timer.unref?.()

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > GIT_MAX_BUFFER) {
        bufferExceeded = true
        killProcessGroup(child.pid, () => child.kill('SIGKILL'))
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength
      if (stderrBytes > GIT_MAX_BUFFER) {
        bufferExceeded = true
        killProcessGroup(child.pid, () => child.kill('SIGKILL'))
        return
      }
      stderrChunks.push(chunk)
    })

    child.on('error', (error: Error) => {
      const redacted = redactUrlCredentials(
        redactSecrets(error.message || 'git command failed', options.secrets),
      )
      finish(new Error(redacted.slice(0, 1200)))
    })

    child.on('close', (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (timedOut) {
        finish(new Error(`git command timed out after ${options.timeoutMs}ms`))
        return
      }
      if (bufferExceeded) {
        finish(new Error('git command output exceeded max buffer limit'))
        return
      }
      if (code !== 0) {
        const detail = (stderr || `git exited with code ${code ?? signal ?? 'unknown'}`).trim()
        const redacted = redactUrlCredentials(redactSecrets(detail, options.secrets))
        finish(new Error(redacted.slice(0, 1200)))
        return
      }
      finish(null, stdout)
    })
  })
}

async function isGitWorkingCopy(dir: string): Promise<boolean> {
  try {
    const info = await lstat(join(dir, '.git'))
    return !info.isSymbolicLink() && (info.isDirectory() || info.isFile())
  } catch {
    return false
  }
}

function buildAuth(
  source: SkillRepoSource,
  url: string,
  token?: string,
  allowLocalForTest = false,
): ResolvedGitAuth | null {
  if (allowLocalForTest && (isAbsolute(url) || /^file:\/\//i.test(url))) {
    return null
  }
  const info = detectTransportAndHost(url)
  const authMode = source.auth?.type ?? (info.transport === 'ssh' ? 'ssh' : 'https')
  if (authMode === 'token') {
    if (token === undefined || token.length === 0) {
      throw new Error('仓库源配置了 Token 鉴权，但尚未设置对应密钥')
    }
    return {
      ...(info.provider !== undefined ? { provider: info.provider } : {}),
      ...(info.host !== undefined ? { host: info.host } : {}),
      transport: info.transport,
      token,
      preferHttpsWithToken: true,
      proxyMode: 'auto',
    }
  }
  if (info.transport === 'ssh') {
    return {
      ...(info.provider !== undefined ? { provider: info.provider } : {}),
      ...(info.host !== undefined ? { host: info.host } : {}),
      transport: 'ssh',
      proxyMode: 'auto',
    }
  }
  return null
}

function blobifyText(text: string, blobs: Map<string, Buffer>): AgentText {
  const data = Buffer.from(text, 'utf8')
  if (data.byteLength <= MAX_AGENT_INLINE_CONTENT_BYTES) return text
  const sha256 = sha256Hex(data)
  blobs.set(sha256, data)
  return { blob: sha256, size: data.byteLength }
}

function assertWithinBudget(budget: ScanBudget, addFiles: number, addBytes: number): void {
  if (budget.fileCount + addFiles > MAX_REPO_FILES) {
    throw new Error(`仓库扫描文件数超过上限（${MAX_REPO_FILES}）`)
  }
  if (budget.totalBytes + addBytes > MAX_REPO_TOTAL_BYTES) {
    throw new Error(`仓库扫描总字节数超过上限（${Math.floor(MAX_REPO_TOTAL_BYTES / (1024 * 1024))} MiB）`)
  }
  budget.fileCount += addFiles
  budget.totalBytes += addBytes
}

async function collectSkillAttachments(
  skillDir: string,
  blobs: Map<string, Buffer>,
  budget: ScanBudget,
  baseDepth: number,
  relParts: string[] = [],
  out: SkillFile[] = [],
): Promise<SkillFile[]> {
  if (baseDepth + relParts.length > MAX_REPO_SCAN_DEPTH) {
    throw new Error(`仓库目录深度超过上限（${MAX_REPO_SCAN_DEPTH}）`)
  }
  const dir = join(skillDir, ...relParts)
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git') continue
    const parts = [...relParts, entry.name]
    const relPath = parts.join('/')
    if (relPath === 'SKILL.md') continue
    const absPath = join(skillDir, ...parts)
    const info = await lstat(absPath)
    if (info.isSymbolicLink()) {
      throw new Error(`Skill 目录中不允许符号链接：${relPath}`)
    }
    if (info.isDirectory()) {
      await collectSkillAttachments(skillDir, blobs, budget, baseDepth, parts, out)
      continue
    }
    if (!info.isFile()) continue
    if (info.size > MAX_AGENT_SKILL_FILE_BYTES) {
      throw new Error(
        `附件 ${relPath} 超过单文件 5 MiB 上限（${Math.ceil(info.size / 1024)} KiB）`,
      )
    }
    assertWithinBudget(budget, 1, info.size)
    const data = await readFile(absPath)
    const sha256 = sha256Hex(data)
    blobs.set(sha256, data)
    out.push({
      path: relPath,
      size: data.byteLength,
      sha256,
      executable: (info.mode & 0o111) !== 0,
    })
  }
  return out
}

async function discoverSkillsInDir(
  scanRoot: string,
  blobs: Map<string, Buffer>,
  budget: ScanBudget,
  relParts: string[] = [],
  out: ScannedRepoSkill[] = [],
): Promise<ScannedRepoSkill[]> {
  if (relParts.length > MAX_REPO_SCAN_DEPTH) {
    throw new Error(`仓库目录深度超过上限（${MAX_REPO_SCAN_DEPTH}）`)
  }
  const currentDir = join(scanRoot, ...relParts)
  const entries = await readdir(currentDir, { withFileTypes: true })
  const sorted = entries.sort((a, b) => a.name.localeCompare(b.name))

  // 若当前非根目录直接包含 SKILL.md，则视为一个完整 Skill 单元。
  if (relParts.length > 0 && sorted.some(entry => entry.name === 'SKILL.md')) {
    const skillMdPath = join(currentDir, 'SKILL.md')
    const mdStat = await lstat(skillMdPath)
    if (mdStat.isSymbolicLink()) {
      throw new Error(`Skill 目录中不允许符号链接：${relParts.join('/')}/SKILL.md`)
    }
    if (mdStat.isFile()) {
      if (mdStat.size > MAX_SKILL_MD_BYTES) {
        throw new Error(
          `SKILL.md 超过单文件上限（${Math.ceil(mdStat.size / 1024)} KiB > ${Math.floor(MAX_SKILL_MD_BYTES / 1024)} KiB）：${relParts.join('/')}/SKILL.md`,
        )
      }
      if (budget.skillCount + 1 > MAX_REPO_SKILLS) {
        throw new Error(`仓库 Skill 数量超过上限（${MAX_REPO_SKILLS}）`)
      }
      budget.skillCount += 1
      assertWithinBudget(budget, 1, mdStat.size)
      const raw = await readFile(skillMdPath, 'utf8')
      const { meta, body } = parseFrontmatter(raw)
      const fallbackName = relParts[relParts.length - 1] ?? 'skill'
      const name = (metaString(meta, 'name')?.trim() || fallbackName).slice(0, 128)
      const description = (metaString(meta, 'description')?.trim() ?? '').slice(0, 2000)
      const files = await collectSkillAttachments(currentDir, blobs, budget, relParts.length)
      out.push({
        relDir: relParts.join('/'),
        name,
        description,
        body: blobifyText(body.trimEnd(), blobs),
        files,
      })
      return out
    }
  }

  for (const entry of sorted) {
    if (entry.name === '.git' || entry.name.startsWith('.')) continue
    const nextParts = [...relParts, entry.name]
    const absPath = join(scanRoot, ...nextParts)
    const info = await lstat(absPath)
    if (info.isSymbolicLink() || !info.isDirectory()) continue
    await discoverSkillsInDir(scanRoot, blobs, budget, nextParts, out)
  }
  return out
}

async function resolveSafeScanRoot(repoDir: string, subdir: string | undefined): Promise<string> {
  const realRepoDir = await realpath(repoDir)
  const trimmed = subdir?.trim()
  if (trimmed === undefined || trimmed === '') {
    return realRepoDir
  }
  const normalized = trimmed.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  if (
    normalized.startsWith('/') ||
    segments.length === 0 ||
    segments.some(seg => seg === '.' || seg === '..')
  ) {
    throw new Error(`非法仓库子目录：${subdir}`)
  }

  let cursor = realRepoDir
  for (const seg of segments) {
    cursor = join(cursor, seg)
    let info
    try {
      info = await lstat(cursor)
    } catch {
      throw new Error(`仓库中找不到子目录：${subdir}`)
    }
    if (info.isSymbolicLink()) {
      throw new Error(`仓库子目录不允许符号链接：${subdir}`)
    }
    if (!info.isDirectory()) {
      throw new Error(`仓库中找不到子目录：${subdir}`)
    }
  }

  const realScanRoot = await realpath(cursor)
  const rel = relative(realRepoDir, realScanRoot)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`非法仓库子目录：${subdir}`)
  }
  return realScanRoot
}

/** 从 Git 仓库浅拉取并扫描全部 Skill（含多级子目录附件与可执行位）。 */
export async function syncSkillRepoFromGit(
  input: GitSkillRepoSyncInput,
): Promise<GitSkillRepoSyncOutput> {
  const logger = input.logger ?? silentLogger
  const baseEnv = input.env ?? process.env
  const timeoutMs = input.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const allowLocalForTest = input.allowLocalFileProtocolForTest === true
  const url = assertAllowedRepoUrl(input.source.url, allowLocalForTest)
  const ref = input.source.ref?.trim()
  if (ref !== undefined && (ref.startsWith('-') || /[\r\n\0\s]/.test(ref))) {
    throw new Error(`非法 Git ref：${ref}`)
  }

  const cacheRoot = resolve(input.cacheRoot)
  const repoDir = join(cacheRoot, skillRepoCacheDirName(input.source.id))
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 })

  const auth = buildAuth(input.source, url, input.token, allowLocalForTest)
  const commit = await withGitAuth(auth, baseEnv, async gitAuth => {
    const runEnv: NodeJS.ProcessEnv = { ...baseEnv }
    for (const [key, value] of Object.entries(gitAuth.envOverrides)) {
      if (value === undefined) delete runEnv[key]
      else runEnv[key] = value
    }

    const execOpts = (cwd: string) => ({
      cwd,
      env: runEnv,
      timeoutMs,
      secrets: gitAuth.secrets,
      allowLocalForTest,
    })

    const fetchTarget = ref !== undefined && ref.length > 0 ? ref : 'HEAD'

    const freshClone = async (): Promise<void> => {
      await rm(repoDir, { recursive: true, force: true })
      await mkdir(repoDir, { recursive: true, mode: 0o700 })
      await execGitCommand(['init'], execOpts(repoDir))
      await execGitCommand(['remote', 'add', 'origin', '--', url], execOpts(repoDir))
      await execGitCommand(
        [...gitAuth.extraArgs, 'fetch', '--depth', '1', '--no-tags', 'origin', '--', fetchTarget],
        execOpts(repoDir),
      )
      await execGitCommand(['checkout', '--force', '--detach', 'FETCH_HEAD'], execOpts(repoDir))
    }

    const hasCache = await isGitWorkingCopy(repoDir)
    if (hasCache) {
      try {
        await execGitCommand(['remote', 'set-url', 'origin', '--', url], execOpts(repoDir))
        await execGitCommand(
          [...gitAuth.extraArgs, 'fetch', '--depth', '1', '--no-tags', 'origin', '--', fetchTarget],
          execOpts(repoDir),
        )
        await execGitCommand(['checkout', '--force', '--detach', 'FETCH_HEAD'], execOpts(repoDir))
        await execGitCommand(['clean', '-fdx'], execOpts(repoDir))
      } catch (cacheError) {
        logger.warn(
          `skill repo cache update failed for ${input.source.id}, retrying fresh clone: ${(cacheError as Error).message}`,
        )
        await freshClone()
      }
    } else {
      await freshClone()
    }

    const headSha = (await execGitCommand(['rev-parse', 'HEAD'], execOpts(repoDir))).trim()
    if (headSha.length === 0) {
      throw new Error('无法解析仓库 HEAD commit')
    }
    return headSha
  })

  const scanRoot = await resolveSafeScanRoot(repoDir, input.source.subdir)
  const blobs = new Map<string, Buffer>()
  const budget: ScanBudget = { skillCount: 0, fileCount: 0, totalBytes: 0 }
  const skills = await discoverSkillsInDir(scanRoot, blobs, budget)
  return { commit, skills, blobs }
}
