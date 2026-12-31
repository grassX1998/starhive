import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'

import {
  BOT_UI_ALLOWED_DATA_EXTENSIONS,
  BOT_UI_MAX_BUNDLE_FILE_BYTES,
  BOT_UI_MAX_BUNDLE_FILES,
  BOT_UI_MAX_BUNDLE_TOTAL_BYTES,
  BOT_UI_MAX_DATA_FILE_BYTES,
  botUiDataKeySchema,
  botUiPageIdSchema,
  botUiPagesManifestSchema,
  type BotUiAllowedDataExt,
  type BotUiBundleFile,
  type BotUiDeletePageResponse,
  type BotUiHistoryEntry,
  type BotUiHistoryResponse,
  type BotUiListPagesResponse,
  type BotUiPageBundle,
  type BotUiPagesManifest,
  type BotUiReadDataResponse,
  type BotUiReadPageBundleResponse,
  type BotUiRollbackPayload,
  type BotUiRollbackResponse,
} from '@starhive/protocol'

import { buildGitEnv, buildSafeGitArgs } from '../git/env.js'
import { locateGitBinary, mergePathIntoEnv, type LocatedGit } from '../git/locate.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import {
  assertPathAllowed,
  defaultSensitiveRoots,
  isInsideSensitiveRoot,
  resolveWithNearestExistingRealpath,
} from '../shared/sensitivePaths.js'

const execFileAsync = promisify(execFile)
const GIT_EXEC_TIMEOUT_MS = 15_000
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i
const WORKSPACE_META_FILE = '.bot-ui-meta.json'
const ALLOWED_DATA_EXT_SET = new Set<string>(BOT_UI_ALLOWED_DATA_EXTENSIONS)

const GIT_AUTHOR_ARGS = ['-c', 'user.name=Starhive Bot UI', '-c', 'user.email=starhive-ui@local'] as const
const UTF8_MIME: Record<string, string> = {
  '.html': 'text/html;charset=utf-8', '.htm': 'text/html;charset=utf-8',
  '.css': 'text/css;charset=utf-8', '.js': 'application/javascript;charset=utf-8',
  '.mjs': 'application/javascript;charset=utf-8', '.json': 'application/json;charset=utf-8',
  '.svg': 'image/svg+xml', '.txt': 'text/plain;charset=utf-8',
  '.md': 'text/markdown;charset=utf-8', '.csv': 'text/csv;charset=utf-8', '.xml': 'application/xml;charset=utf-8',
}
const BINARY_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.epub': 'application/epub+zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
}

function mimeInfoForExt(ext: string): { mimeType: string; encoding: 'utf8' | 'base64' } {
  const utf8 = UTF8_MIME[ext]
  if (utf8 !== undefined) return { mimeType: utf8, encoding: 'utf8' }
  return { mimeType: BINARY_MIME[ext] ?? 'application/octet-stream', encoding: 'base64' }
}

interface WorkspaceMeta {
  lastKnownGoodCommit: string | null
}

/**
 * 将 `botId` 清洗为跨平台（Linux/macOS/Windows NTFS）安全目录名：
 * 所有非 `[a-zA-Z0-9._-]` 字符（如 `bot:host:<deviceId>` 中的 `:`）替换为 `_` 并附 8 位 SHA-256 哈希。
 */
export function safeBotDirName(botId: string): string {
  const cleaned = botId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const hash = createHash('sha256').update(botId).digest('hex').slice(0, 8)
  return `${cleaned.slice(0, 48)}-${hash}`
}

export interface BotUiWorkspaceOptions {
  brokerRoot: string
  homeDir?: string
  deniedRoots?: readonly string[]
}

/**
 * Bot 多页自定义 UI 工作区存储与 Git 快照底座：
 * - 物理隔离落盘于 `<brokerRoot>/bot-workspaces/<safeBotDirName(botId)>/`（与 `state/` 平级隔离）；
 * - 每次写操作自动生成 Git 快照提交，维护 `lastKnownGoodCommit`，支持审计保留式回滚；
 * - 所有读写路径均经词法 + `resolveWithNearestExistingRealpath` + `assertPathAllowed` 三重校验；
 * - 严格强制 Bundle 预算（单文件 ≤ 2 MiB、单页 ≤ 8 MiB、单页 ≤ 32 文件）与 `data/` 白名单（≤ 1 MiB）。
 */
export class BotUiWorkspace {
  readonly baseDir: string
  private readonly deniedRoots: string[]
  private readonly locks = new Map<string, Promise<unknown>>()
  private locatedGitPromise: Promise<LocatedGit> | null = null

  constructor(options: BotUiWorkspaceOptions) {
    this.baseDir = resolve(options.brokerRoot, 'bot-workspaces')
    const home = options.homeDir ?? homedir()
    this.deniedRoots = defaultSensitiveRoots(home, [
      join(options.brokerRoot, 'state'),
      ...(options.deniedRoots ?? []),
    ])
  }

  dirFor(botId: string): string {
    return join(this.baseDir, safeBotDirName(botId))
  }

  private withBotLock<T>(botId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(botId) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    this.locks.set(botId, next)
    void next.finally(() => {
      if (this.locks.get(botId) === next) {
        this.locks.delete(botId)
      }
    })
    return next
  }

  private async getLocatedGit(): Promise<LocatedGit> {
    if (this.locatedGitPromise === null) {
      this.locatedGitPromise = locateGitBinary({ env: process.env })
    }
    return this.locatedGitPromise
  }

  private async runGit(cwd: string, args: readonly string[]): Promise<string> {
    const located = await this.getLocatedGit()
    const baseEnv =
      located.extraPathDirs.length > 0
        ? mergePathIntoEnv(process.env, process.platform, located.extraPathDirs)
        : process.env
    const { stdout } = await execFileAsync(located.binary, buildSafeGitArgs(args), {
      cwd,
      timeout: GIT_EXEC_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: buildGitEnv(baseEnv, process.platform, false),
    })
    return stdout
  }

  private async assertWithinRoot(rootDir: string, relPath: string): Promise<string> {
    if (relPath.includes('\0') || relPath.startsWith('/') || relPath.startsWith('\\')) {
      throw new BrokerRequestError('BAD_REQUEST', '非法路径：不允许绝对路径或空字节')
    }
    const segments = relPath.split(/[\\/]+/)
    if (segments.some(seg => seg === '..')) {
      throw new BrokerRequestError('UNAUTHORIZED', '禁止使用 ".." 越界访问工作区外部路径')
    }
    const rootLexical = resolve(rootDir)
    const targetLexical = resolve(rootLexical, relPath)
    if (!isInsideSensitiveRoot(rootLexical, targetLexical)) {
      throw new BrokerRequestError('UNAUTHORIZED', '目标路径超出工作区根目录')
    }
    const rootCanonical = await resolveWithNearestExistingRealpath(rootLexical)
    const targetCanonical = await resolveWithNearestExistingRealpath(targetLexical)
    if (!isInsideSensitiveRoot(rootCanonical, targetCanonical)) {
      throw new BrokerRequestError('UNAUTHORIZED', '检测到符号链接逃逸，已拒绝访问')
    }
    await assertPathAllowed(targetLexical, this.deniedRoots, {
      createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
    })
    return targetLexical
  }

  private readMeta(wsDir: string): WorkspaceMeta {
    const metaPath = join(wsDir, WORKSPACE_META_FILE)
    if (!existsSync(metaPath)) return { lastKnownGoodCommit: null }
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<WorkspaceMeta>
      const commit =
        typeof parsed.lastKnownGoodCommit === 'string' && GIT_SHA_RE.test(parsed.lastKnownGoodCommit)
          ? parsed.lastKnownGoodCommit
          : null
      return { lastKnownGoodCommit: commit }
    } catch {
      return { lastKnownGoodCommit: null }
    }
  }

  private writeMeta(wsDir: string, meta: WorkspaceMeta): void {
    atomicWriteJsonSync(join(wsDir, WORKSPACE_META_FILE), meta, 0o600)
  }

  private async getHeadCommit(wsDir: string): Promise<string | null> {
    if (!existsSync(join(wsDir, '.git'))) return null
    try {
      const sha = (await this.runGit(wsDir, ['rev-parse', '--verify', 'HEAD'])).trim()
      return GIT_SHA_RE.test(sha) ? sha : null
    } catch {
      return null
    }
  }

  /** 幂等初始化 `<brokerRoot>/bot-workspaces/<safeBotDirName(botId)>/` 与本地 Git 仓库。 */
  async ensureWorkspace(botId: string): Promise<string> {
    const wsDir = this.dirFor(botId)
    await assertPathAllowed(wsDir, this.deniedRoots, {
      forbidAncestors: true,
      createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
    })
    await mkdir(join(wsDir, 'ui'), { recursive: true })
    await mkdir(join(wsDir, 'data'), { recursive: true })
    const gitignorePath = join(wsDir, '.gitignore')
    if (!existsSync(gitignorePath)) {
      await writeFile(gitignorePath, `${WORKSPACE_META_FILE}\n`, 'utf8')
    }
    if (!existsSync(join(wsDir, '.git'))) {
      try {
        await this.runGit(wsDir, ['init', '-b', 'main'])
      } catch {
        await this.runGit(wsDir, ['init'])
      }
    }
    const head = await this.getHeadCommit(wsDir)
    if (head === null) {
      await this.runGit(wsDir, ['add', '--', '.gitignore'])
      await this.runGit(wsDir, [...GIT_AUTHOR_ARGS, 'commit', '--allow-empty', '-m', 'chore(bot-ui): init workspace'])
    }
    return wsDir
  }

  private async commitSnapshot(
    wsDir: string,
    message: string,
    options?: { markLastKnownGood?: boolean; allowEmpty?: boolean },
  ): Promise<string> {
    await this.runGit(wsDir, ['add', '-A', '--', '.gitignore', 'ui', 'data'])
    const status = (await this.runGit(wsDir, ['status', '--porcelain'])).trim()
    if (status.length > 0 || options?.allowEmpty === true) {
      await this.runGit(wsDir, [
        ...GIT_AUTHOR_ARGS,
        'commit',
        ...(options?.allowEmpty === true ? ['--allow-empty'] : []),
        '-m',
        message,
      ])
    }
    const head = await this.getHeadCommit(wsDir)
    if (head === null) {
      throw new BrokerRequestError('INTERNAL', 'Bot UI 工作区提交后未找到 HEAD')
    }
    if (options?.markLastKnownGood === true) {
      this.writeMeta(wsDir, { lastKnownGoodCommit: head })
    }
    return head
  }

  private async readManifestFromDisk(wsDir: string): Promise<BotUiPagesManifest | null> {
    const manifestPath = await this.assertWithinRoot(wsDir, 'ui/pages.json')
    if (!existsSync(manifestPath)) return null
    const raw = await readFile(manifestPath, 'utf8')
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(raw)
    } catch {
      throw new BrokerRequestError('BAD_REQUEST', 'ui/pages.json 不是合法的 JSON')
    }
    const parsed = botUiPagesManifestSchema.safeParse(parsedJson)
    if (!parsed.success) {
      throw new BrokerRequestError('BAD_REQUEST', `ui/pages.json 校验失败：${parsed.error.message}`)
    }
    return parsed.data
  }

  async listPages(botId: string): Promise<BotUiListPagesResponse> {
    const wsDir = this.dirFor(botId)
    await assertPathAllowed(wsDir, this.deniedRoots, {
      createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
    })
    if (!existsSync(wsDir)) {
      return { schemaVersion: 1, rev: 'empty', lastKnownGoodCommit: null, pages: [] }
    }
    const manifest = await this.readManifestFromDisk(wsDir)
    const head = await this.getHeadCommit(wsDir)
    const meta = this.readMeta(wsDir)
    return {
      schemaVersion: 1,
      rev: head ?? 'empty',
      lastKnownGoodCommit: meta.lastKnownGoodCommit,
      pages: manifest !== null ? [...manifest.pages].sort((a, b) => a.order - b.order) : [],
    }
  }

  async readPageBundle(botId: string, rawPageId: string): Promise<BotUiReadPageBundleResponse> {
    const pageIdRes = botUiPageIdSchema.safeParse(rawPageId)
    if (!pageIdRes.success) {
      throw new BrokerRequestError('BAD_REQUEST', `非法 pageId：${pageIdRes.error.message}`)
    }
    const pageId = pageIdRes.data
    const wsDir = this.dirFor(botId)
    await assertPathAllowed(wsDir, this.deniedRoots, {
      createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
    })
    const manifest = await this.readManifestFromDisk(wsDir)
    const page = manifest?.pages.find(p => p.id === pageId)
    if (page === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `未找到自定义页面 "${pageId}"`)
    }
    if (page.kind === 'proxy-embed') {
      throw new BrokerRequestError('BAD_REQUEST', `受控反代嵌入页 "${pageId}" 由宿主直接渲染，无静态 Bundle`)
    }
    const pageDir = await this.assertWithinRoot(wsDir, join('ui', pageId))
    if (!existsSync(pageDir)) {
      throw new BrokerRequestError('NOT_FOUND', `页面目录 ui/${pageId} 不存在`)
    }

    const files: BotUiBundleFile[] = []
    let totalBytes = 0

    const walk = async (currentDir: string): Promise<void> => {
      const entries = await readdir(currentDir, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        const abs = join(currentDir, entry.name)
        const relPosix = relative(pageDir, abs).replaceAll('\\', '/')
        const safePath = await this.assertWithinRoot(pageDir, relPosix)
        const ls = await lstat(safePath)
        if (ls.isSymbolicLink()) {
          // 对符号链接做严格 realpath 校验，已在 assertWithinRoot 内阻断逃逸；此处再禁止指向目录形成循环
          const st = await stat(safePath)
          if (st.isDirectory()) {
            throw new BrokerRequestError('UNAUTHORIZED', `页面 Bundle 禁止包含符号链接目录：${relPosix}`)
          }
        }
        if (ls.isDirectory()) {
          await walk(safePath)
          continue
        }
        if (!ls.isFile() && !ls.isSymbolicLink()) continue

        if (files.length >= BOT_UI_MAX_BUNDLE_FILES) {
          throw new BrokerRequestError('BAD_REQUEST', `页面 "${pageId}" 文件数超过上限（最多 ${BOT_UI_MAX_BUNDLE_FILES} 个文件）`)
        }
        const st = await stat(safePath)
        if (st.size > BOT_UI_MAX_BUNDLE_FILE_BYTES) {
          throw new BrokerRequestError('BAD_REQUEST', `页面 "${pageId}" 文件 "${relPosix}" 超过单文件 2 MiB 预算`)
        }
        totalBytes += st.size
        if (totalBytes > BOT_UI_MAX_BUNDLE_TOTAL_BYTES) {
          throw new BrokerRequestError('BAD_REQUEST', `页面 "${pageId}" 总 Bundle 大小超过 8 MiB 预算`)
        }
        const mimeInfo = mimeInfoForExt(extname(entry.name).toLowerCase())
        const buf = await readFile(safePath)
        files.push({
          path: relPosix,
          mimeType: mimeInfo.mimeType,
          encoding: mimeInfo.encoding,
          content: mimeInfo.encoding === 'utf8' ? buf.toString('utf8') : buf.toString('base64'),
          sizeBytes: buf.byteLength,
        })
      }
    }

    await walk(pageDir)
    if (!files.some(f => f.path === page.entry)) {
      throw new BrokerRequestError('NOT_FOUND', `页面 "${pageId}" 缺少入口文件 "${page.entry}"`)
    }
    const rev = (await this.getHeadCommit(wsDir)) ?? 'working-tree'
    const bundle: BotUiPageBundle = {
      page,
      rev,
      entry: page.entry,
      files,
      totalBytes,
    }
    return { bundle }
  }

  async readData(botId: string, rawKey: string): Promise<BotUiReadDataResponse> {
    const keyRes = botUiDataKeySchema.safeParse(rawKey)
    if (!keyRes.success) {
      throw new BrokerRequestError('BAD_REQUEST', `非法 data key：${keyRes.error.message}`)
    }
    const key = keyRes.data
    const ext = extname(key).toLowerCase()
    if (!ALLOWED_DATA_EXT_SET.has(ext)) {
      throw new BrokerRequestError('BAD_REQUEST', `不支持的数据文件扩展名 "${ext || '(无)'}"，仅允许 .json/.md/.csv/.txt`)
    }
    const wsDir = this.dirFor(botId)
    const targetPath = await this.assertWithinRoot(join(wsDir, 'data'), key)
    if (!existsSync(targetPath)) throw new BrokerRequestError('NOT_FOUND', `未找到数据文件 data/${key}`)
    const st = await stat(targetPath)
    if (!st.isFile()) throw new BrokerRequestError('BAD_REQUEST', `目标 data/${key} 不是常规文件`)
    if (st.size > BOT_UI_MAX_DATA_FILE_BYTES) {
      throw new BrokerRequestError('BAD_REQUEST', `数据文件 data/${key} 超过 1 MiB 大小限制`)
    }
    const content = await readFile(targetPath, 'utf8')
    if (ext === '.json') {
      try { JSON.parse(content) } catch { throw new BrokerRequestError('BAD_REQUEST', `数据文件 data/${key} 不是合法 JSON`) }
    }
    return {
      key,
      ext: ext as BotUiAllowedDataExt,
      content,
      sizeBytes: Buffer.byteLength(content, 'utf8'),
      updatedAt: st.mtime.toISOString(),
    }
  }

  async writePagesManifest(
    botId: string,
    manifestInput: BotUiPagesManifest,
    message = 'chore(bot-ui): update pages manifest',
  ): Promise<{ commit: string; manifest: BotUiPagesManifest }> {
    const parsed = botUiPagesManifestSchema.safeParse(manifestInput)
    if (!parsed.success) {
      throw new BrokerRequestError('BAD_REQUEST', `pages manifest 校验失败：${parsed.error.message}`)
    }
    return this.withBotLock(botId, async () => {
      const wsDir = await this.ensureWorkspace(botId)
      const manifestPath = await this.assertWithinRoot(wsDir, 'ui/pages.json')
      await writeFile(manifestPath, `${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8')
      const commit = await this.commitSnapshot(wsDir, message, { markLastKnownGood: true })
      return { commit, manifest: parsed.data }
    })
  }

  async writePageFiles(
    botId: string,
    rawPageId: string,
    files: Record<string, string | Buffer>,
    message?: string,
  ): Promise<{ commit: string; fileCount: number; totalBytes: number }> {
    const pageIdRes = botUiPageIdSchema.safeParse(rawPageId)
    if (!pageIdRes.success) {
      throw new BrokerRequestError('BAD_REQUEST', `非法 pageId：${pageIdRes.error.message}`)
    }
    const pageId = pageIdRes.data
    const entries = Object.entries(files)
    if (entries.length > BOT_UI_MAX_BUNDLE_FILES) {
      throw new BrokerRequestError('BAD_REQUEST', `页面 "${pageId}" 文件数超过上限（最多 ${BOT_UI_MAX_BUNDLE_FILES} 个文件）`)
    }
    let totalBytes = 0
    const normalizedEntries: Array<{ relPath: string; buf: Buffer }> = []
    for (const [relPath, rawContent] of entries) {
      const buf = typeof rawContent === 'string' ? Buffer.from(rawContent, 'utf8') : rawContent
      if (buf.byteLength > BOT_UI_MAX_BUNDLE_FILE_BYTES) {
        throw new BrokerRequestError('BAD_REQUEST', `文件 "${relPath}" 超过单文件 2 MiB 预算`)
      }
      totalBytes += buf.byteLength
      if (totalBytes > BOT_UI_MAX_BUNDLE_TOTAL_BYTES) {
        throw new BrokerRequestError('BAD_REQUEST', `页面 "${pageId}" 总 Bundle 大小超过 8 MiB 预算`)
      }
      normalizedEntries.push({ relPath, buf })
    }

    return this.withBotLock(botId, async () => {
      const wsDir = await this.ensureWorkspace(botId)
      const pageDir = await this.assertWithinRoot(wsDir, join('ui', pageId))
      await mkdir(pageDir, { recursive: true })
      for (const { relPath, buf } of normalizedEntries) {
        const absPath = await this.assertWithinRoot(pageDir, relPath)
        await mkdir(dirname(absPath), { recursive: true })
        await writeFile(absPath, buf)
      }
      const commit = await this.commitSnapshot(
        wsDir,
        message ?? `feat(bot-ui): update page ${pageId}`,
        { markLastKnownGood: true },
      )
      return { commit, fileCount: normalizedEntries.length, totalBytes }
    })
  }

  async writeDataFile(
    botId: string,
    rawKey: string,
    content: string,
    message?: string,
  ): Promise<{ commit: string; sizeBytes: number }> {
    const keyRes = botUiDataKeySchema.safeParse(rawKey)
    if (!keyRes.success) {
      throw new BrokerRequestError('BAD_REQUEST', `非法 data key：${keyRes.error.message}`)
    }
    const key = keyRes.data
    const ext = extname(key).toLowerCase()
    if (!ALLOWED_DATA_EXT_SET.has(ext)) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `不支持的数据文件扩展名 "${ext || '(无)'}"，仅允许 .json/.md/.csv/.txt`,
      )
    }
    const sizeBytes = Buffer.byteLength(content, 'utf8')
    if (sizeBytes > BOT_UI_MAX_DATA_FILE_BYTES) {
      throw new BrokerRequestError('BAD_REQUEST', `数据文件 data/${key} 超过 1 MiB 大小限制`)
    }
    return this.withBotLock(botId, async () => {
      const wsDir = await this.ensureWorkspace(botId)
      const dataDir = join(wsDir, 'data')
      const targetPath = await this.assertWithinRoot(dataDir, key)
      await mkdir(dirname(targetPath), { recursive: true })
      await writeFile(targetPath, content, 'utf8')
      const commit = await this.commitSnapshot(
        wsDir,
        message ?? `chore(bot-ui): update data ${key}`,
      )
      return { commit, sizeBytes }
    })
  }

  async deletePage(botId: string, rawPageId: string): Promise<BotUiDeletePageResponse> {
    const pageIdRes = botUiPageIdSchema.safeParse(rawPageId)
    if (!pageIdRes.success) {
      throw new BrokerRequestError('BAD_REQUEST', `非法 pageId：${pageIdRes.error.message}`)
    }
    const pageId = pageIdRes.data
    return this.withBotLock(botId, async () => {
      const wsDir = this.dirFor(botId)
      await assertPathAllowed(wsDir, this.deniedRoots, {
        createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
      })
      if (!existsSync(wsDir)) {
        return { deleted: false, pageId, commit: null, rev: 'empty' }
      }
      const manifest = await this.readManifestFromDisk(wsDir)
      const pageDir = await this.assertWithinRoot(wsDir, join('ui', pageId))
      const inManifest = manifest?.pages.some(p => p.id === pageId) ?? false
      const dirExists = existsSync(pageDir)
      if (!inManifest && !dirExists) {
        const head = await this.getHeadCommit(wsDir)
        return { deleted: false, pageId, commit: head, rev: head ?? 'empty' }
      }
      if (manifest !== null && inManifest) {
        const nextManifest: BotUiPagesManifest = {
          schemaVersion: 1,
          pages: manifest.pages.filter(p => p.id !== pageId),
        }
        const manifestPath = await this.assertWithinRoot(wsDir, 'ui/pages.json')
        await writeFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8')
      }
      if (dirExists) {
        await rm(pageDir, { recursive: true, force: true })
      }
      await this.ensureWorkspace(botId)
      const commit = await this.commitSnapshot(
        wsDir,
        `chore(bot-ui): delete page ${pageId}`,
        { markLastKnownGood: true },
      )
      return { deleted: true, pageId, commit, rev: commit }
    })
  }

  async history(botId: string, limit = 20): Promise<BotUiHistoryResponse> {
    const wsDir = this.dirFor(botId)
    await assertPathAllowed(wsDir, this.deniedRoots, {
      createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
    })
    const meta = this.readMeta(wsDir)
    const head = await this.getHeadCommit(wsDir)
    if (head === null) {
      return { entries: [], lastKnownGoodCommit: meta.lastKnownGoodCommit }
    }
    const clampedLimit = Math.min(100, Math.max(1, Math.floor(limit)))
    const out = await this.runGit(wsDir, ['log', '-n', String(clampedLimit), '--format=%H%x1f%aI%x1f%an%x1f%s'])
    const entries: BotUiHistoryEntry[] = []
    for (const line of out.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      const [commit, at, author, message] = trimmed.split('\x1f')
      if (commit === undefined || at === undefined || message === undefined) continue
      entries.push({
        commit, at, message,
        ...(author !== undefined && author.length > 0 ? { author } : {}),
        ...(meta.lastKnownGoodCommit === commit ? { isLastKnownGood: true } : {}),
      })
    }
    return { entries, lastKnownGoodCommit: meta.lastKnownGoodCommit }
  }

  async rollback(botId: string, input: BotUiRollbackPayload): Promise<BotUiRollbackResponse> {
    return this.withBotLock(botId, async () => {
      const wsDir = await this.ensureWorkspace(botId)
      const meta = this.readMeta(wsDir)
      const requested =
        input.commit ?? (input.toLastKnownGood === true ? (meta.lastKnownGoodCommit ?? undefined) : undefined)
      if (requested === undefined) {
        throw new BrokerRequestError('BAD_REQUEST', '未指定回滚目标提交，且当前无 lastKnownGoodCommit')
      }
      if (!GIT_SHA_RE.test(requested)) {
        throw new BrokerRequestError('BAD_REQUEST', `非法提交哈希：${requested}`)
      }
      let resolvedTarget: string
      try {
        resolvedTarget = (await this.runGit(wsDir, ['rev-parse', '--verify', `${requested}^{commit}`])).trim()
      } catch {
        throw new BrokerRequestError('NOT_FOUND', `未找到目标提交 "${requested}"`)
      }

      const treeEntries = new Set(
        (await this.runGit(wsDir, ['ls-tree', '--name-only', resolvedTarget]))
          .split('\n')
          .map(s => s.trim())
          .filter(Boolean),
      )

      await this.runGit(wsDir, ['rm', '-rf', '--ignore-unmatch', '--', 'ui', 'data'])
      rmSync(join(wsDir, 'ui'), { recursive: true, force: true })
      rmSync(join(wsDir, 'data'), { recursive: true, force: true })
      mkdirSync(join(wsDir, 'ui'), { recursive: true })
      mkdirSync(join(wsDir, 'data'), { recursive: true })

      if (treeEntries.has('ui')) {
        await this.runGit(wsDir, ['checkout', resolvedTarget, '--', 'ui'])
      }
      if (treeEntries.has('data')) {
        await this.runGit(wsDir, ['checkout', resolvedTarget, '--', 'data'])
      }

      const shortSha = resolvedTarget.slice(0, 8)
      const newCommit = await this.commitSnapshot(
        wsDir,
        `revert(bot-ui): rollback to ${shortSha}`,
        { allowEmpty: true, markLastKnownGood: true },
      )
      return {
        commit: newCommit,
        targetCommit: resolvedTarget,
        rev: newCommit,
      }
    })
  }
}
