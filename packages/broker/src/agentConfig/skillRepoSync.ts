import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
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
import { redactSecrets } from '../shared/redact.js'

/**
 * Broker 侧 Git Skill 仓库同步与目录扫描（供 Zero-Hub `WorkspaceAgentConfigService` 使用）。
 *
 * - 复用 `withGitAuth`：支持 SSH（本机密钥 `BatchMode=yes`）与 HTTPS + Token（临时 `GIT_ASKPASS`，不落盘）；
 * - 在 `<cacheRoot>/<safeName(source.id)>` 复用浅克隆缓存，避免每次全量重新 clone；
 * - 递归扫描 `subdir`（或仓库根）下所有含 `SKILL.md` 的目录，保留子目录相对路径与可执行位，校验 5 MiB 上限。
 */

export interface GitSkillRepoSyncInput {
  cacheRoot: string
  source: SkillRepoSource
  token?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  logger?: Logger
}

export interface GitSkillRepoSyncOutput {
  commit: string
  skills: ScannedRepoSkill[]
  blobs: Map<string, Buffer>
}

const DEFAULT_GIT_TIMEOUT_MS = 60_000
const GIT_MAX_BUFFER = 8 * 1024 * 1024

function detectTransportAndHost(url: string): {
  transport: 'ssh' | 'https'
  host?: string
  provider?: 'github' | 'gitlab'
} {
  const trimmed = url.trim()
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const host = parsed.host
      const provider = host.toLowerCase().includes('github') ? 'github' : 'gitlab'
      return { transport: 'https', host, provider }
    } catch {
      return { transport: 'https' }
    }
  }
  const scpMatch = /^(?:[^@]+@)?([^:/]+):/.exec(trimmed)
  if (scpMatch?.[1] !== undefined) {
    const host = scpMatch[1]
    const provider = host.toLowerCase().includes('github') ? 'github' : 'gitlab'
    return { transport: 'ssh', host, provider }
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
  // 本地路径或 file://（主要用于测试）
  return { transport: 'https' }
}

function execGitCommand(
  args: string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    timeoutMs: number
    secrets: readonly string[]
  },
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: GIT_MAX_BUFFER,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = (stderr || error.message || 'git command failed').trim()
          const redacted = redactSecrets(detail, options.secrets)
          rejectPromise(new Error(redacted.slice(0, 1200)))
          return
        }
        resolvePromise(stdout)
      },
    )
  })
}

async function isGitWorkingCopy(dir: string): Promise<boolean> {
  try {
    const info = await stat(join(dir, '.git'))
    return info.isDirectory() || info.isFile()
  } catch {
    return false
  }
}

function buildAuth(source: SkillRepoSource, token?: string): ResolvedGitAuth | null {
  const trimmed = source.url.trim()
  if (trimmed.startsWith('/') || trimmed.startsWith('file://')) {
    return null
  }
  const info = detectTransportAndHost(trimmed)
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

async function collectSkillAttachments(
  skillDir: string,
  blobs: Map<string, Buffer>,
  relParts: string[] = [],
  out: SkillFile[] = [],
): Promise<SkillFile[]> {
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
      await collectSkillAttachments(skillDir, blobs, parts, out)
      continue
    }
    if (!info.isFile()) continue
    if (info.size > MAX_AGENT_SKILL_FILE_BYTES) {
      throw new Error(
        `附件 ${relPath} 超过单文件 5 MiB 上限（${Math.ceil(info.size / 1024)} KiB）`,
      )
    }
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
  relParts: string[] = [],
  out: ScannedRepoSkill[] = [],
): Promise<ScannedRepoSkill[]> {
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
      const raw = await readFile(skillMdPath, 'utf8')
      const { meta, body } = parseFrontmatter(raw)
      const fallbackName = relParts[relParts.length - 1] ?? 'skill'
      const name = (metaString(meta, 'name')?.trim() || fallbackName).slice(0, 128)
      const description = (metaString(meta, 'description')?.trim() ?? '').slice(0, 2000)
      const files = await collectSkillAttachments(currentDir, blobs)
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
    await discoverSkillsInDir(scanRoot, blobs, nextParts, out)
  }
  return out
}

/** 从 Git 仓库浅拉取并扫描全部 Skill（含多级子目录附件与可执行位）。 */
export async function syncSkillRepoFromGit(
  input: GitSkillRepoSyncInput,
): Promise<GitSkillRepoSyncOutput> {
  const logger = input.logger ?? silentLogger
  const baseEnv = input.env ?? process.env
  const timeoutMs = input.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const cacheRoot = resolve(input.cacheRoot)
  const repoDir = join(cacheRoot, safeName(input.source.id))
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 })

  const auth = buildAuth(input.source, input.token)
  const commit = await withGitAuth(auth, baseEnv, async gitAuth => {
    const runEnv: NodeJS.ProcessEnv = { ...baseEnv }
    for (const [key, value] of Object.entries(gitAuth.envOverrides)) {
      if (value === undefined) delete runEnv[key]
      else runEnv[key] = value
    }
    runEnv.GIT_TERMINAL_PROMPT = '0'

    const url = input.source.url.trim()
    const ref = input.source.ref?.trim()
    const hasCache = await isGitWorkingCopy(repoDir)

    const freshClone = async (): Promise<void> => {
      await rm(repoDir, { recursive: true, force: true })
      const cloneArgs = [
        ...gitAuth.extraArgs,
        'clone',
        '--depth',
        '1',
        '--no-tags',
        ...(ref !== undefined && ref.length > 0 ? ['--branch', ref] : []),
        '--',
        url,
        repoDir,
      ]
      await execGitCommand(cloneArgs, {
        cwd: cacheRoot,
        env: runEnv,
        timeoutMs,
        secrets: gitAuth.secrets,
      })
    }

    if (hasCache) {
      try {
        await execGitCommand(['remote', 'set-url', 'origin', url], {
          cwd: repoDir,
          env: runEnv,
          timeoutMs,
          secrets: gitAuth.secrets,
        })
        const fetchTarget = ref !== undefined && ref.length > 0 ? ref : 'HEAD'
        await execGitCommand(
          [...gitAuth.extraArgs, 'fetch', '--depth', '1', '--no-tags', 'origin', fetchTarget],
          {
            cwd: repoDir,
            env: runEnv,
            timeoutMs,
            secrets: gitAuth.secrets,
          },
        )
        await execGitCommand(['checkout', '--force', '--detach', 'FETCH_HEAD'], {
          cwd: repoDir,
          env: runEnv,
          timeoutMs,
          secrets: gitAuth.secrets,
        })
        await execGitCommand(['clean', '-fdx'], {
          cwd: repoDir,
          env: runEnv,
          timeoutMs,
          secrets: gitAuth.secrets,
        })
      } catch (cacheError) {
        logger.warn(
          `skill repo cache update failed for ${input.source.id}, retrying fresh clone: ${(cacheError as Error).message}`,
        )
        await freshClone()
      }
    } else {
      await freshClone()
    }

    const headSha = (
      await execGitCommand(['rev-parse', 'HEAD'], {
        cwd: repoDir,
        env: runEnv,
        timeoutMs,
        secrets: gitAuth.secrets,
      })
    ).trim()
    if (headSha.length === 0) {
      throw new Error('无法解析仓库 HEAD commit')
    }
    return headSha
  })

  const scanRoot =
    input.source.subdir !== undefined && input.source.subdir.trim() !== ''
      ? resolve(repoDir, input.source.subdir)
      : repoDir
  if (scanRoot !== repoDir && !scanRoot.startsWith(`${repoDir}/`)) {
    throw new Error(`非法仓库子目录：${input.source.subdir}`)
  }
  const scanRootExists = await stat(scanRoot).then(
    info => info.isDirectory(),
    () => false,
  )
  if (!scanRootExists) {
    throw new Error(`仓库中找不到子目录：${input.source.subdir ?? '.'}`)
  }

  const blobs = new Map<string, Buffer>()
  const skills = await discoverSkillsInDir(scanRoot, blobs)
  return { commit, skills, blobs }
}
