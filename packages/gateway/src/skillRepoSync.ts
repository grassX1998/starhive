import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import {
  MAX_AGENT_INLINE_CONTENT_BYTES,
  MAX_AGENT_SKILL_FILE_BYTES,
  mergeSkillRepoSyncResult,
  metaString,
  parseFrontmatter,
  protocolError,
  recordSkillRepoSyncError,
  validateAgentConfig,
  type AgentConfig,
  type AgentConfigSkillSourceSyncResponse,
  type AgentText,
  type ScannedRepoSkill,
  type SkillFile,
  type SkillRepoSource,
} from '@starhive/protocol'

import type { AgentConfigStore } from './agentConfigStore.js'
import type { Clock, Logger } from './types.js'

/**
 * Gateway (Hub) 侧 Git Skill 仓库同步与目录扫描。
 *
 * - 支持 SSH（复用宿主机 SSH 密钥，非交互 `BatchMode=yes`）与 HTTPS + Token（临时 `GIT_ASKPASS` 脚本，
 *   用后即毁，不写入 `.git/config`，错误信息严格脱敏）；
 * - 复用 `<cacheRoot>/<safeId>` 浅克隆缓存目录；
 * - 递归扫描 `subdir`（或仓库根）中全部含 `SKILL.md` 的目录，保留子目录结构与可执行权限并校验 5 MiB 上限。
 */

export interface HubSkillRepoSyncInput {
  cacheRoot: string
  source: SkillRepoSource
  token?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  logger?: Logger
}

export interface HubSkillRepoSyncOutput {
  commit: string
  skills: ScannedRepoSkill[]
  blobs: Map<string, Buffer>
}

export type SkillRepoSyncRunner = (
  input: HubSkillRepoSyncInput,
) => Promise<HubSkillRepoSyncOutput>

const DEFAULT_GIT_TIMEOUT_MS = 60_000
const GIT_MAX_BUFFER = 8 * 1024 * 1024

const ASKPASS_SCRIPT = [
  '#!/bin/sh',
  'case "$1" in',
  '  *[Uu]sername*) printf "%s\\n" "$STARHIVE_GIT_USER" ;;',
  '  *) printf "%s\\n" "$STARHIVE_GIT_PASS" ;;',
  'esac',
  '',
].join('\n')

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function safeCacheName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 80)
  return cleaned.length > 0 ? cleaned : 'repo'
}

function redactToken(text: string, token?: string): string {
  if (token === undefined || token.length === 0) return text
  return text.split(token).join('[redacted]')
}

function detectRepoMeta(url: string): {
  transport: 'ssh' | 'https' | 'local'
  host?: string
  gitUser: string
} {
  const trimmed = url.trim()
  if (trimmed.startsWith('/') || trimmed.startsWith('file://')) {
    return { transport: 'local', gitUser: 'oauth2' }
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const gitUser = parsed.host.toLowerCase().includes('github') ? 'x-access-token' : 'oauth2'
      return { transport: 'https', host: parsed.host, gitUser }
    } catch {
      return { transport: 'https', gitUser: 'oauth2' }
    }
  }
  const scp = /^(?:[^@]+@)?([^:/]+):/.exec(trimmed)
  if (scp?.[1] !== undefined) {
    const gitUser = scp[1].toLowerCase().includes('github') ? 'x-access-token' : 'oauth2'
    return { transport: 'ssh', host: scp[1], gitUser }
  }
  if (/^ssh:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const gitUser = parsed.host.toLowerCase().includes('github') ? 'x-access-token' : 'oauth2'
      return { transport: 'ssh', host: parsed.host, gitUser }
    } catch {
      return { transport: 'ssh', gitUser: 'oauth2' }
    }
  }
  return { transport: 'https', gitUser: 'oauth2' }
}

function execGit(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; token?: string },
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
          rejectPromise(new Error(redactToken(detail, options.token).slice(0, 1200)))
          return
        }
        resolvePromise(stdout)
      },
    )
  })
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    const info = await stat(join(dir, '.git'))
    return info.isDirectory() || info.isFile()
  } catch {
    return false
  }
}

function blobifyText(text: string, blobs: Map<string, Buffer>): AgentText {
  const data = Buffer.from(text, 'utf8')
  if (data.byteLength <= MAX_AGENT_INLINE_CONTENT_BYTES) return text
  const sha256 = sha256Hex(data)
  blobs.set(sha256, data)
  return { blob: sha256, size: data.byteLength }
}

async function collectAttachments(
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
      await collectAttachments(skillDir, blobs, parts, out)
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

async function discoverSkills(
  scanRoot: string,
  blobs: Map<string, Buffer>,
  relParts: string[] = [],
  out: ScannedRepoSkill[] = [],
): Promise<ScannedRepoSkill[]> {
  const currentDir = join(scanRoot, ...relParts)
  const entries = await readdir(currentDir, { withFileTypes: true })
  const sorted = entries.sort((a, b) => a.name.localeCompare(b.name))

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
      const files = await collectAttachments(currentDir, blobs)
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
    await discoverSkills(scanRoot, blobs, nextParts, out)
  }
  return out
}

export async function syncSkillRepoFromGitHubOrGit(
  input: HubSkillRepoSyncInput,
): Promise<HubSkillRepoSyncOutput> {
  const baseEnv = input.env ?? process.env
  const timeoutMs = input.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const cacheRoot = resolve(input.cacheRoot)
  const repoDir = join(cacheRoot, safeCacheName(input.source.id))
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 })

  const url = input.source.url.trim()
  const ref = input.source.ref?.trim()
  const meta = detectRepoMeta(url)
  const useToken = input.source.auth?.type === 'token'
  if (useToken && (input.token === undefined || input.token.length === 0)) {
    throw new Error('仓库源配置了 Token 鉴权，但尚未设置对应密钥')
  }

  let askpassDir: string | null = null
  const extraArgs: string[] = []
  const runEnv: NodeJS.ProcessEnv = { ...baseEnv, GIT_TERMINAL_PROMPT: '0' }

  try {
    if (useToken && input.token !== undefined) {
      askpassDir = await mkdtemp(join(tmpdir(), 'starhive-skill-askpass-'))
      await chmod(askpassDir, 0o700)
      const askpassPath = join(askpassDir, 'askpass.sh')
      await writeFile(askpassPath, ASKPASS_SCRIPT, { encoding: 'utf8', mode: 0o700 })
      await chmod(askpassPath, 0o700)
      extraArgs.push('-c', 'credential.helper=')
      if (meta.transport === 'ssh' && meta.host !== undefined) {
        const hostOnly = meta.host.split(':')[0] ?? meta.host
        extraArgs.push(
          '-c',
          `url.https://${meta.host}/.insteadOf=git@${hostOnly}:`,
          '-c',
          `url.https://${meta.host}/.insteadOf=ssh://git@${hostOnly}/`,
        )
      }
      runEnv.GIT_ASKPASS = askpassPath
      runEnv.STARHIVE_GIT_USER = meta.gitUser
      runEnv.STARHIVE_GIT_PASS = input.token
    } else if (meta.transport === 'ssh' && runEnv.GIT_SSH_COMMAND === undefined) {
      runEnv.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'
    }

    const freshClone = async (): Promise<void> => {
      await rm(repoDir, { recursive: true, force: true })
      const cloneArgs = [
        ...extraArgs,
        'clone',
        '--depth',
        '1',
        '--no-tags',
        ...(ref !== undefined && ref.length > 0 ? ['--branch', ref] : []),
        '--',
        url,
        repoDir,
      ]
      await execGit(cloneArgs, { cwd: cacheRoot, env: runEnv, timeoutMs, token: input.token })
    }

    if (await isGitRepo(repoDir)) {
      try {
        await execGit(['remote', 'set-url', 'origin', url], {
          cwd: repoDir,
          env: runEnv,
          timeoutMs,
          token: input.token,
        })
        const fetchTarget = ref !== undefined && ref.length > 0 ? ref : 'HEAD'
        await execGit([...extraArgs, 'fetch', '--depth', '1', '--no-tags', 'origin', fetchTarget], {
          cwd: repoDir,
          env: runEnv,
          timeoutMs,
          token: input.token,
        })
        await execGit(['checkout', '--force', '--detach', 'FETCH_HEAD'], {
          cwd: repoDir,
          env: runEnv,
          timeoutMs,
          token: input.token,
        })
        await execGit(['clean', '-fdx'], {
          cwd: repoDir,
          env: runEnv,
          timeoutMs,
          token: input.token,
        })
      } catch (cacheError) {
        input.logger?.warn(
          `skill repo cache refresh failed for ${input.source.id}, retrying fresh clone: ${(cacheError as Error).message}`,
        )
        await freshClone()
      }
    } else {
      await freshClone()
    }

    const commit = (
      await execGit(['rev-parse', 'HEAD'], {
        cwd: repoDir,
        env: runEnv,
        timeoutMs,
        token: input.token,
      })
    ).trim()
    if (commit.length === 0) throw new Error('无法解析仓库 HEAD commit')

    const scanRoot =
      input.source.subdir !== undefined && input.source.subdir.trim() !== ''
        ? resolve(repoDir, input.source.subdir)
        : repoDir
    if (scanRoot !== repoDir && !scanRoot.startsWith(`${repoDir}/`)) {
      throw new Error(`非法仓库子目录：${input.source.subdir}`)
    }
    const exists = await stat(scanRoot).then(
      info => info.isDirectory(),
      () => false,
    )
    if (!exists) {
      throw new Error(`仓库中找不到子目录：${input.source.subdir ?? '.'}`)
    }

    const blobs = new Map<string, Buffer>()
    const skills = await discoverSkills(scanRoot, blobs)
    return { commit, skills, blobs }
  } finally {
    if (askpassDir !== null) {
      await rm(askpassDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export interface GatewaySkillSourceManagerDeps {
  store: AgentConfigStore
  clock: Clock
  logger: Logger
  runner?: SkillRepoSyncRunner
  autoSyncPollMs?: number
  onCommitted: (rev: number) => void
}

/**
 * Hub 侧 Skill 仓库源同步协调器（防并发锁、合并校验、按 changed 决定是否递进 rev、可选定时轮询）。
 */
export class GatewaySkillSourceManager {
  private readonly deps: GatewaySkillSourceManagerDeps
  private readonly runner: SkillRepoSyncRunner
  private readonly cacheRoot: string
  private readonly inFlight = new Map<string, Promise<AgentConfigSkillSourceSyncResponse>>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(deps: GatewaySkillSourceManagerDeps) {
    this.deps = deps
    this.runner = deps.runner ?? syncSkillRepoFromGitHubOrGit
    this.cacheRoot = join(dirname(deps.store.blobDir), 'skill-repos')
  }

  startScheduler(): void {
    if (this.timer !== null) return
    const pollMs = Math.max(1000, this.deps.autoSyncPollMs ?? 60_000)
    this.timer = setInterval(() => {
      void this.pollDueSources()
    }, pollMs)
    this.timer.unref()
  }

  close(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private async pollDueSources(): Promise<void> {
    if (!this.deps.store.hasConfig()) return
    const config = this.deps.store.getConfig()
    const nowMs = this.deps.clock()
    for (const source of config.skillSources ?? []) {
      if (source.autoSyncIntervalMin === undefined) continue
      if (this.inFlight.has(source.id)) continue
      const lastAt =
        source.lastSync?.syncedAt !== undefined ? Date.parse(source.lastSync.syncedAt) : 0
      if (Number.isFinite(lastAt) && nowMs - lastAt < source.autoSyncIntervalMin * 60_000) continue
      await this.sync(source.id).catch(error => {
        this.deps.logger.warn(`auto sync skill source ${source.id} failed: ${String(error)}`)
      })
    }
  }

  sync(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse> {
    const existing = this.inFlight.get(sourceId)
    if (existing !== undefined) return existing
    const task = this.doSync(sourceId).finally(() => {
      if (this.inFlight.get(sourceId) === task) this.inFlight.delete(sourceId)
    })
    this.inFlight.set(sourceId, task)
    return task
  }

  private commit(nextConfig: AgentConfig): void {
    const validation = validateAgentConfig(nextConfig)
    if (!validation.ok) {
      const msg = validation.errors.map(e => `${e.path}: ${e.message}`).join('; ')
      throw protocolError('BAD_REQUEST', `invalid agent config: ${msg}`)
    }
    this.deps.store.saveConfig(nextConfig)
    this.deps.onCommitted(nextConfig.rev)
  }

  private persistFailure(
    latest: AgentConfig,
    sourceId: string,
    errorMessage: string,
    syncedAt: string,
  ): AgentConfigSkillSourceSyncResponse {
    const recorded = recordSkillRepoSyncError(latest, sourceId, errorMessage, syncedAt)
    let rev = latest.rev
    let updatedAt = latest.updatedAt
    if (recorded.changed) {
      rev = latest.rev + 1
      updatedAt = syncedAt
      this.commit({ ...recorded.nextConfig, rev, updatedAt })
    }
    const source = (recorded.nextConfig.skillSources ?? []).find(item => item.id === sourceId)
    return {
      sourceId,
      ok: false,
      rev,
      updatedAt,
      changed: recorded.changed,
      ...(source?.lastSync?.commit !== undefined ? { commit: source.lastSync.commit } : {}),
      added: 0,
      updated: 0,
      removed: 0,
      total: source?.lastSync?.skillIds.length ?? 0,
      skillIds: source?.lastSync?.skillIds ?? [],
      error: errorMessage.slice(0, 2000),
    }
  }

  private async doSync(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse> {
    const initial = this.deps.store.getConfig()
    const source = (initial.skillSources ?? []).find(item => item.id === sourceId)
    if (source === undefined) {
      throw protocolError('NOT_FOUND', `unknown skill source ${sourceId}`)
    }
    const token =
      source.auth?.type === 'token'
        ? this.deps.store.getSecret(source.auth.secret.secretId)?.value
        : undefined
    const syncedAt = new Date(this.deps.clock()).toISOString()

    try {
      const fetched = await this.runner({
        cacheRoot: this.cacheRoot,
        source,
        ...(token !== undefined ? { token } : {}),
        logger: this.deps.logger,
      })
      for (const bytes of fetched.blobs.values()) {
        this.deps.store.writeBlob(bytes)
      }
      const latest = this.deps.store.getConfig()
      const merged = mergeSkillRepoSyncResult(latest, sourceId, fetched.skills, {
        commit: fetched.commit,
        syncedAt,
      })
      if (!merged.ok) {
        return this.persistFailure(latest, sourceId, merged.error, syncedAt)
      }
      if (!merged.changed) {
        return {
          sourceId,
          ok: true,
          rev: latest.rev,
          updatedAt: latest.updatedAt,
          changed: false,
          commit: fetched.commit,
          added: merged.added,
          updated: merged.updated,
          removed: merged.removed,
          total: merged.skillIds.length,
          skillIds: merged.skillIds,
        }
      }
      const rev = latest.rev + 1
      this.commit({ ...merged.nextConfig, rev, updatedAt: syncedAt })
      return {
        sourceId,
        ok: true,
        rev,
        updatedAt: syncedAt,
        changed: true,
        commit: fetched.commit,
        added: merged.added,
        updated: merged.updated,
        removed: merged.removed,
        total: merged.skillIds.length,
        skillIds: merged.skillIds,
      }
    } catch (error) {
      const latest = this.deps.store.getConfig()
      const message = error instanceof Error ? error.message : String(error)
      return this.persistFailure(latest, sourceId, message, syncedAt)
    }
  }
}
