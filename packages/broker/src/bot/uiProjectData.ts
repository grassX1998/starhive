import { existsSync } from 'node:fs'
import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'

import {
  BOT_UI_MAX_PROJECT_DIR_ENTRIES,
  BOT_UI_MAX_PROJECT_FILE_BYTES,
  BOT_UI_PROJECT_DATA_RATE_LIMIT_PER_MIN,
  areProjectPathsEqual,
  isHiddenSystemWorkspacePath,
  type BotDefinition,
  type BotUiListProjectFilesPayload,
  type BotUiListProjectFilesResponse,
  type BotUiProjectFileEntry,
  type BotUiReadProjectFilePayload,
  type BotUiReadProjectFileResponse,
} from '@starhive/protocol'

import { normalizeLocalProjectPath, type LocalProjectsStore } from '../mesh/localProjects.js'
import { createDirectoryScanFilter, type DirectoryScanFilter } from '../shared/dirScanFilter.js'
import { BrokerRequestError } from '../shared/errors.js'
import {
  assertPathAllowed,
  defaultSensitiveRoots,
  isInsideSensitiveRoot,
  resolveWithNearestExistingRealpath,
} from '../shared/sensitivePaths.js'

const RATE_WINDOW_MS = 60_000
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

/**
 * L2b 内置密钥与凭据文件黑名单校验：
 * 阻断 `.env` / `.env.*` / `*.pem` / `*.key` / `*.p12` / `*.pfx` / `id_rsa*` / `id_ed25519*` /
 * `*secret*` / `*credential*` / `.npmrc` / `.netrc` / `.git/config`。
 */
export function isSecretProjectRelativePath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (normalized.length === 0) return false
  const lowerFull = normalized.toLowerCase()
  if (lowerFull === '.git/config' || lowerFull.endsWith('/.git/config')) {
    return true
  }
  const segments = normalized.split('/').filter(s => s.length > 0)
  for (const segment of segments) {
    const lower = segment.toLowerCase()
    if (
      lower === '.env' ||
      lower.startsWith('.env.') ||
      lower === '.npmrc' ||
      lower === '.netrc' ||
      lower.endsWith('.pem') ||
      lower.endsWith('.key') ||
      lower.endsWith('.p12') ||
      lower.endsWith('.pfx') ||
      lower === 'id_rsa' ||
      lower.startsWith('id_rsa.') ||
      lower === 'id_ed25519' ||
      lower.startsWith('id_ed25519.') ||
      lower.includes('secret') ||
      lower.includes('credential')
    ) {
      return true
    }
  }
  return false
}

export interface BotUiProjectDataServiceDeps {
  brokerRoot: string
  selfDeviceId: string
  localProjects: LocalProjectsStore | null
  homeDir?: string
  platform?: NodeJS.Platform
  deniedRoots?: readonly string[]
  rateLimitPerMin?: number
  now?: () => number
}

/**
 * L2b 受控已纳管项目只读文件服务（六重强校验）：
 * 1. `projectPath` 精确命中宿主 `localProjects.list()`，严禁未纳管目录与 `<brokerRoot>/state/device-workspace`；
 * 2. 词法 + `resolveWithNearestExistingRealpath` 严格落在 `projectPath` 内防符号链接逃逸；
 * 3. `assertPathAllowed` 封锁所有 `defaultSensitiveRoots` 与 `<brokerRoot>/state`；
 * 4. 内置密钥文件黑名单；
 * 5. 仅允许 UTF-8 文本、拒绝二进制，单文件 ≤ 512 KiB、目录列举 ≤ 200 项；
 * 6. 单 Bot 滑动窗口限流 60 req/min。
 */
export class BotUiProjectDataService {
  private readonly homeDir: string
  private readonly platform: NodeJS.Platform
  private readonly deniedRoots: string[]
  private readonly rateLimitPerMin: number
  private readonly now: () => number
  private readonly rateBuckets = new Map<string, number[]>()

  constructor(private readonly deps: BotUiProjectDataServiceDeps) {
    this.homeDir = deps.homeDir ?? homedir()
    this.platform = deps.platform ?? process.platform
    this.deniedRoots = defaultSensitiveRoots(this.homeDir, [
      join(deps.brokerRoot, 'state'),
      ...(deps.deniedRoots ?? []),
    ])
    this.rateLimitPerMin = deps.rateLimitPerMin ?? BOT_UI_PROJECT_DATA_RATE_LIMIT_PER_MIN
    this.now = deps.now ?? (() => Date.now())
  }

  private createScanFilter(projectRoot: string): DirectoryScanFilter {
    return createDirectoryScanFilter({
      scanRoot: projectRoot,
      homeDir: this.homeDir,
      platform: this.platform,
      deniedRoots: this.deniedRoots,
      protectedOnly: true,
    })
  }

  private consumeRateLimit(botId: string): void {
    const nowMs = this.now()
    const cutoff = nowMs - RATE_WINDOW_MS
    const bucket = this.rateBuckets.get(botId) ?? []
    let startIdx = 0
    while (startIdx < bucket.length && bucket[startIdx]! <= cutoff) {
      startIdx += 1
    }
    const active = startIdx > 0 ? bucket.slice(startIdx) : bucket
    if (active.length >= this.rateLimitPerMin) {
      this.rateBuckets.set(botId, active)
      throw new BrokerRequestError(
        'SERVICE_UNAVAILABLE',
        `L2b 项目只读请求频率超限（每分钟最多 ${this.rateLimitPerMin} 次）`,
      )
    }
    active.push(nowMs)
    this.rateBuckets.set(botId, active)
  }

  private resolveManagedProjectRoot(rawProjectPath: string): string {
    if (rawProjectPath.includes('\0')) {
      throw new BrokerRequestError('BAD_REQUEST', '非法 projectPath')
    }
    if (isHiddenSystemWorkspacePath(rawProjectPath, this.deps.brokerRoot)) {
      throw new BrokerRequestError('UNAUTHORIZED', '禁止通过 L2b 读取内部隐藏系统工作区')
    }
    const managedList = this.deps.localProjects?.list() ?? []
    const normalizedInput = normalizeLocalProjectPath(rawProjectPath)
    const matched = managedList.find(item => areProjectPathsEqual(item.path, normalizedInput))
    if (matched === undefined) {
      throw new BrokerRequestError('UNAUTHORIZED', `项目 "${rawProjectPath}" 未在宿主节点纳管`)
    }
    return resolve(matched.path)
  }

  private async resolveSafeProjectSubpath(
    projectRoot: string,
    rawSubpath: string,
    options?: { allowEmpty?: boolean },
  ): Promise<{ absPath: string; relPosix: string }> {
    const trimmed = rawSubpath.trim()
    if (trimmed.length === 0) {
      if (options?.allowEmpty === true) {
        await assertPathAllowed(projectRoot, this.deniedRoots, {
          createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
        })
        return { absPath: projectRoot, relPosix: '' }
      }
      throw new BrokerRequestError('BAD_REQUEST', '文件路径不能为空')
    }
    if (trimmed.includes('\0') || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
      throw new BrokerRequestError('BAD_REQUEST', '仅允许相对项目根目录的安全路径')
    }
    const segments = trimmed.split(/[\\/]+/)
    if (segments.some(seg => seg === '..')) {
      throw new BrokerRequestError('UNAUTHORIZED', '禁止使用 ".." 越界访问项目目录外部')
    }
    const lexical = resolve(projectRoot, trimmed)
    if (!isInsideSensitiveRoot(projectRoot, lexical)) {
      throw new BrokerRequestError('UNAUTHORIZED', '目标路径超出已纳管项目根目录')
    }
    const rootCanonical = await resolveWithNearestExistingRealpath(projectRoot)
    const targetCanonical = await resolveWithNearestExistingRealpath(lexical)
    if (!isInsideSensitiveRoot(rootCanonical, targetCanonical)) {
      throw new BrokerRequestError('UNAUTHORIZED', '检测到符号链接逃逸出项目根目录，已拒绝访问')
    }
    const scanFilter = this.createScanFilter(projectRoot)
    if (scanFilter.isProtectedPath(lexical) || scanFilter.isProtectedPath(targetCanonical)) {
      throw new BrokerRequestError('UNAUTHORIZED', '禁止访问受保护的系统目录')
    }
    await assertPathAllowed(lexical, this.deniedRoots, {
      createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
    })
    const relPosix = relative(projectRoot, lexical).replaceAll('\\', '/')
    const canonicalRelPosix = relative(rootCanonical, targetCanonical).replaceAll('\\', '/')
    if (isSecretProjectRelativePath(relPosix) || isSecretProjectRelativePath(canonicalRelPosix)) {
      throw new BrokerRequestError('UNAUTHORIZED', `禁止读取敏感/密钥文件：${relPosix}`)
    }
    return { absPath: lexical, relPosix }
  }

  async listProjectFiles(
    bot: BotDefinition,
    input: BotUiListProjectFilesPayload,
  ): Promise<BotUiListProjectFilesResponse> {
    this.consumeRateLimit(bot.id)
    const projectRoot = this.resolveManagedProjectRoot(input.projectPath)
    const { absPath: dirPath, relPosix } = await this.resolveSafeProjectSubpath(
      projectRoot,
      input.dir ?? '',
      { allowEmpty: true },
    )
    if (!existsSync(dirPath)) {
      throw new BrokerRequestError('NOT_FOUND', `目录不存在：${relPosix || '.'}`)
    }
    const dirStat = await stat(dirPath)
    if (!dirStat.isDirectory()) {
      throw new BrokerRequestError('BAD_REQUEST', `目标不是目录：${relPosix || '.'}`)
    }

    const rawEntries = await readdir(dirPath, { withFileTypes: true })
    rawEntries.sort((a, b) => a.name.localeCompare(b.name))
    const rootCanonical = await resolveWithNearestExistingRealpath(projectRoot)
    const scanFilter = this.createScanFilter(projectRoot)

    const entries: BotUiProjectFileEntry[] = []
    let truncated = false

    for (const dirent of rawEntries) {
      const childRel = relPosix.length > 0 ? `${relPosix}/${dirent.name}` : dirent.name
      if (isSecretProjectRelativePath(childRel)) continue

      const childAbs = join(dirPath, dirent.name)
      if (scanFilter.isProtectedPath(childAbs)) continue
      const childCanonical = await resolveWithNearestExistingRealpath(childAbs)
      if (scanFilter.isProtectedPath(childCanonical)) continue
      if (!isInsideSensitiveRoot(rootCanonical, childCanonical)) continue
      const childCanonicalRel = relative(rootCanonical, childCanonical).replaceAll('\\', '/')
      if (isSecretProjectRelativePath(childCanonicalRel)) continue
      try {
        await assertPathAllowed(childAbs, this.deniedRoots, {
          createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
        })
      } catch {
        continue
      }

      let st
      try {
        st = await stat(childAbs)
      } catch {
        continue
      }
      if (!st.isFile() && !st.isDirectory()) continue

      if (entries.length >= BOT_UI_MAX_PROJECT_DIR_ENTRIES) {
        truncated = true
        break
      }
      entries.push({
        name: dirent.name,
        path: childRel,
        kind: st.isDirectory() ? 'dir' : 'file',
        ...(st.isFile() ? { sizeBytes: st.size } : {}),
        updatedAt: st.mtime.toISOString(),
      })
    }

    return {
      projectPath: projectRoot,
      dir: relPosix,
      entries,
      truncated,
    }
  }

  async readProjectFile(
    bot: BotDefinition,
    input: BotUiReadProjectFilePayload,
  ): Promise<BotUiReadProjectFileResponse> {
    this.consumeRateLimit(bot.id)
    const projectRoot = this.resolveManagedProjectRoot(input.projectPath)
    const { absPath, relPosix } = await this.resolveSafeProjectSubpath(
      projectRoot,
      input.filePath,
      { allowEmpty: false },
    )
    if (!existsSync(absPath)) {
      throw new BrokerRequestError('NOT_FOUND', `文件不存在：${relPosix}`)
    }
    const ls = await lstat(absPath)
    if (!ls.isFile() && !ls.isSymbolicLink()) {
      throw new BrokerRequestError('BAD_REQUEST', `目标不是常规文件：${relPosix}`)
    }
    const st = await stat(absPath)
    if (!st.isFile()) {
      throw new BrokerRequestError('BAD_REQUEST', `目标不是常规文件：${relPosix}`)
    }
    if (st.size > BOT_UI_MAX_PROJECT_FILE_BYTES) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `文件 "${relPosix}" 超过 L2b 单文件 512 KiB 大小限制`,
      )
    }
    const buf = await readFile(absPath)
    if (buf.includes(0)) {
      throw new BrokerRequestError('BAD_REQUEST', `文件 "${relPosix}" 包含二进制内容，仅允许读取 UTF-8 文本`)
    }
    let content: string
    try {
      content = utf8FatalDecoder.decode(buf)
    } catch {
      throw new BrokerRequestError('BAD_REQUEST', `文件 "${relPosix}" 不是合法 UTF-8 文本`)
    }

    return {
      projectPath: projectRoot,
      filePath: relPosix,
      content,
      sizeBytes: buf.byteLength,
      updatedAt: st.mtime.toISOString(),
    }
  }
}
