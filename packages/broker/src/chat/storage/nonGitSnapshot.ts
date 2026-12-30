import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

import {
  MAX_CHAT_TEXT_CHARS,
  type TaskNonGitChangedFile,
  type TaskNonGitDiffResponse,
  type TaskRollbackResponse,
} from '@starhive/protocol'

import {
  NON_GIT_IGNORED_DIRS,
  createDirectoryScanFilter,
  isHomeOrFilesystemRoot,
  type DirectoryScanOptions,
} from '../../shared/dirScanFilter.js'
import { chatStateDir } from '../socket-path.js'
import {
  ARCHIVED_BACKUP_TTL_MS,
  archiveNonGitSnapshotFor24h,
  pruneExpiredArchivedBackups,
  readArchivedBackupMeta,
  resolveNonGitSnapshotPaths,
  type ArchivedBackupMeta,
} from './archivedBackup.js'
import { isSafeTargetPath } from './nonGitPathSafety.js'
import { writeJsonAtomic } from './paths.js'

export {
  ARCHIVED_BACKUP_TTL_MS,
  archiveNonGitSnapshotFor24h,
  pruneExpiredArchivedBackups,
  readArchivedBackupMeta,
  type ArchivedBackupMeta,
}

/** 非 Git 目录启动基线扫描硬上限（防大目录扫爆 I/O）。 */
export const MANIFEST_MAX_FILES = 20_000
/** 单文件参与基线哈希/备份的最大体积（2 MiB）。 */
export const BACKUP_MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024
/** 单 Task Pre-edit Backup 总体积上限（32 MiB）。 */
export const BACKUP_MAX_TOTAL_BYTES = 32 * 1024 * 1024
/** Racy-clean 保护窗口（2s）：基线附近等长同 tick 覆写不跳过 SHA-256。 */
export const RACY_MTIME_WINDOW_MS = 2_000
export function canSkipHashByMtime(cur: { size: number; mtimeMs: number }, base: { size: number; mtimeMs?: number }, baselineTimeMs: number): boolean {
  return base.mtimeMs !== undefined && Number.isFinite(baselineTimeMs) && cur.size === base.size && cur.mtimeMs === base.mtimeMs && base.mtimeMs <= baselineTimeMs - RACY_MTIME_WINDOW_MS
}

export { NON_GIT_IGNORED_DIRS }

export interface DirManifestEntry {
  size: number
  mtimeMs: number
  sha256?: string
  backedUp?: boolean
}

export interface DirManifestFile {
  version: 1
  projectPath: string
  capturedAt: string
  skipped: boolean
  backupBytes: number
  backupLimitExceeded: boolean
  files: Record<string, DirManifestEntry>
}

function manifestPath(root: string, chatId: string): string {
  return join(chatStateDir(root, chatId), 'manifest.json')
}

function backupsDir(root: string, chatId: string): string {
  return join(chatStateDir(root, chatId), 'backups')
}

function backupBlobPath(root: string, chatId: string, sha256: string): string {
  return join(backupsDir(root, chatId), `${sha256}.blob`)
}

function toPosixRel(rootDir: string, absPath: string): string {
  return relative(rootDir, absPath).split(sep).join('/')
}

/** 流式计算文件 SHA-256（避免大文件整块读入内存导致 OOM）。 */
export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex')))
    stream.on('error', rejectHash)
  })
}

export function looksBinary(buf: Buffer): boolean {
  const probeLen = Math.min(buf.length, 4096)
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

/** 仅读取前 4 KiB 判断文件是否为二进制（避免大文件全量读盘）。 */
export async function isBinaryFile(filePath: string): Promise<boolean> {
  let fh
  try {
    fh = await open(filePath, 'r')
    const buf = Buffer.allocUnsafe(4096)
    const { bytesRead } = await fh.read(buf, 0, 4096, 0)
    return looksBinary(buf.subarray(0, bytesRead))
  } catch {
    return true
  } finally {
    await fh?.close().catch(() => undefined)
  }
}

interface IgnoreRule {
  regex: RegExp
  dirOnly: boolean
  matchPath: boolean
}

function globPatternToRegex(pattern: string): RegExp {
  let out = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') { out += '(?:.*/)?'; i += 2 } else { out += '.*'; i += 1 }
      } else { out += '[^/]*' }
    } else if (ch === '?') { out += '[^/]' }
    else if ('\\^$.|+()[]{}'.includes(ch)) { out += `\\${ch}` }
    else { out += ch }
  }
  return new RegExp(`${out}$`)
}

function parseStarhiveIgnore(raw: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const dirOnly = trimmed.endsWith('/')
    const normalized = (dirOnly ? trimmed.replace(/\/+$/, '') : trimmed).replace(/^\/+/, '')
    if (normalized.length === 0) continue
    rules.push({ regex: globPatternToRegex(normalized), dirOnly, matchPath: normalized.includes('/') })
  }
  return rules
}

async function loadStarhiveIgnoreRules(rootDir: string): Promise<IgnoreRule[]> {
  try {
    const raw = await readFile(join(rootDir, '.starhiveignore'), 'utf8')
    return parseStarhiveIgnore(raw)
  } catch {
    return []
  }
}

function matchesIgnoreRules(
  rules: readonly IgnoreRule[],
  relPath: string,
  name: string,
  isDir: boolean,
): boolean {
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue
    const target = rule.matchPath ? relPath : name
    if (rule.regex.test(target)) return true
  }
  return false
}

export interface ScannedDirEntry {
  relPath: string
  absPath: string
  size: number
  mtimeMs: number
}

/** 扫描目录（跳过软链、受保护/忽略目录与 `.starhiveignore` 规则）；主目录/系统根默认浅层保护。 */
export async function scanNonGitDirectory(
  rootDir: string,
  maxFiles: number = MANIFEST_MAX_FILES,
  options: DirectoryScanOptions = {},
): Promise<{ entries: ScannedDirEntry[]; truncated: boolean }> {
  const resolvedRoot = resolve(rootDir)
  const ignoreRules = await loadStarhiveIgnoreRules(resolvedRoot)
  const isHomeOrRoot = isHomeOrFilesystemRoot(resolvedRoot, options)
  const maxDepth = options.maxDepth ?? (isHomeOrRoot ? 1 : Infinity)
  const skipHidden = options.skipHidden ?? (options.maxDepth === undefined && isHomeOrRoot)
  const dirFilter = createDirectoryScanFilter({ ...options, scanRoot: resolvedRoot })
  const entries: ScannedDirEntry[] = []
  let truncated = false
  const stack: Array<{ dir: string; depth: number }> = [{ dir: resolvedRoot, depth: 0 }]

  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!
    let items
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    items.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      if (item.isSymbolicLink()) continue
      if (skipHidden && item.name.startsWith('.')) continue
      const abs = join(dir, item.name)
      const relPath = toPosixRel(resolvedRoot, abs)
      if (item.isDirectory()) {
        if (depth + 1 >= maxDepth || dirFilter.shouldSkipDir(abs, item.name)) continue
        if (ignoreRules.length > 0 && matchesIgnoreRules(ignoreRules, relPath, item.name, true)) {
          continue
        }
        stack.push({ dir: abs, depth: depth + 1 })
      } else if (item.isFile()) {
        if (ignoreRules.length > 0 && matchesIgnoreRules(ignoreRules, relPath, item.name, false)) {
          continue
        }
        if (entries.length >= maxFiles) {
          truncated = true
          return { entries, truncated }
        }
        try {
          const st = await lstat(abs)
          if (st.isSymbolicLink() || !st.isFile()) continue
          entries.push({ relPath, absPath: abs, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) })
        } catch {
          // ignore transient unreadable file
        }
      }
    }
  }
  return { entries, truncated }
}

/** 计算非 Git 目录的确定性文件指纹（供 Phase 2 Cron 变更门禁使用）。 */
export async function computeDirFingerprint(
  projectPath: string,
  options: DirectoryScanOptions = {},
): Promise<string | null> {
  const { entries } = await scanNonGitDirectory(projectPath, MANIFEST_MAX_FILES, options)
  const hash = createHash('sha256')
  for (const e of entries) {
    hash.update(`${e.relPath}\0${e.size}\0${e.mtimeMs}\n`)
  }
  return hash.digest('hex')
}

/**
 * Phase 2：在非 Git `inplace` Task 启动时采集目录基线 Manifest + 32 MiB 预算内 Pre-edit Backup。
 * 绝不修改项目目录本身；所有备份存于 `<brokerRoot>/state/chats/<chatId>/backups/`。
 */
export async function captureNonGitBaseline(
  root: string,
  chatId: string,
  projectPath: string,
  options: DirectoryScanOptions = {},
): Promise<DirManifestFile> {
  const resolvedProject = resolve(projectPath)
  const files: Record<string, DirManifestEntry> = {}
  let backupBytes = 0
  let backupLimitExceeded = false
  let skipped = isHomeOrFilesystemRoot(resolvedProject, options)

  if (!skipped) {
    const scanOpts: DirectoryScanOptions = {
      ...options,
      deniedRoots: [resolve(root, 'state'), ...(options.deniedRoots ?? [])],
    }
    const { entries, truncated } = await scanNonGitDirectory(resolvedProject, MANIFEST_MAX_FILES, scanOpts)
    skipped = truncated
    const writtenShas = new Set<string>()
    if (!truncated) {
      await mkdir(backupsDir(root, chatId), { recursive: true })
      const sortedForBackup = [...entries].sort((a, b) => a.size - b.size)
      for (const item of sortedForBackup) {
        const entry: DirManifestEntry = { size: item.size, mtimeMs: item.mtimeMs }
        try {
          const hash = await sha256File(item.absPath)
          entry.sha256 = hash
          if (item.size <= BACKUP_MAX_SINGLE_FILE_BYTES) {
            const buf = await readFile(item.absPath)
            if (!looksBinary(buf)) {
              if (writtenShas.has(hash)) {
                entry.backedUp = true
              } else if (backupBytes + buf.length <= BACKUP_MAX_TOTAL_BYTES) {
                await writeFile(backupBlobPath(root, chatId, hash), buf)
                writtenShas.add(hash)
                backupBytes += buf.length
                entry.backedUp = true
              } else {
                backupLimitExceeded = true
              }
            }
          }
        } catch {
          // ignore unreadable file
        }
        files[item.relPath] = entry
      }
    }
  }

  const manifest: DirManifestFile = {
    version: 1,
    projectPath: resolvedProject,
    capturedAt: new Date().toISOString(),
    skipped,
    backupBytes,
    backupLimitExceeded,
    files,
  }
  await writeJsonAtomic(manifestPath(root, chatId), manifest)
  return manifest
}

export async function readNonGitManifest(
  root: string,
  chatId: string,
): Promise<DirManifestFile | null> {
  try {
    const loc = await resolveNonGitSnapshotPaths(root, chatId)
    if (loc === null) return null
    const raw = await readFile(loc.manifestFile, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DirManifestFile>
    if (parsed.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null) return null
    return parsed as DirManifestFile
  } catch {
    return null
  }
}

/** 构造简洁准确的 Unified Diff（无外部 `diff` 命令依赖，跨平台 100% 可用）。 */
export function buildSimpleUnifiedDiff(
  relPath: string,
  oldText: string | null,
  newText: string | null,
): { patch: string; added: number; removed: number } {
  const oldLines = oldText === null ? [] : oldText.replace(/\r\n/g, '\n').split('\n')
  const newLines = newText === null ? [] : newText.replace(/\r\n/g, '\n').split('\n')
  if (oldLines.length > 0 && oldLines[oldLines.length - 1] === '') oldLines.pop()
  if (newLines.length > 0 && newLines[newLines.length - 1] === '') newLines.pop()

  if (oldText === null) {
    const body = newLines.map(l => `+${l}`).join('\n')
    const header = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${newLines.length} @@`
    return {
      patch: body.length > 0 ? `${header}\n${body}` : header,
      added: newLines.length,
      removed: 0,
    }
  }
  if (newText === null) {
    const body = oldLines.map(l => `-${l}`).join('\n')
    const header = `--- a/${relPath}\n+++ /dev/null\n@@ -1,${oldLines.length} +0,0 @@`
    return {
      patch: body.length > 0 ? `${header}\n${body}` : header,
      added: 0,
      removed: oldLines.length,
    }
  }

  // 寻找前后公共前缀与后缀，精准框定改动块
  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix += 1

  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1
    newEnd -= 1
  }

  const removedSlice = oldLines.slice(prefix, oldEnd)
  const addedSlice = newLines.slice(prefix, newEnd)
  if (removedSlice.length === 0 && addedSlice.length === 0) {
    return { patch: '', added: 0, removed: 0 }
  }

  const ctxStart = Math.max(0, prefix - 3)
  const ctxEndOld = Math.min(oldLines.length, oldEnd + 3)
  const ctxEndNew = Math.min(newLines.length, newEnd + 3)
  const lines: string[] = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${ctxStart + 1},${ctxEndOld - ctxStart} +${ctxStart + 1},${ctxEndNew - ctxStart} @@`,
  ]
  for (let i = ctxStart; i < prefix; i += 1) lines.push(` ${oldLines[i]}`)
  for (const l of removedSlice) lines.push(`-${l}`)
  for (const l of addedSlice) lines.push(`+${l}`)
  for (let i = oldEnd; i < ctxEndOld; i += 1) lines.push(` ${oldLines[i]}`)

  return {
    patch: lines.join('\n'),
    added: addedSlice.length,
    removed: removedSlice.length,
  }
}

/**
 * 汇总非 Git `inplace` Task 的完整变更：合并目录 Manifest/Backup 实测变化与 `chat.diff` 事件日志。
 */
export async function computeInplaceNonGitDiff(
  root: string,
  chatId: string,
  projectPath: string,
  chatLogPatch?: string,
): Promise<TaskNonGitDiffResponse> {
  const snapshotLoc = await resolveNonGitSnapshotPaths(root, chatId)
  const manifest = await readNonGitManifest(root, chatId)
  const resolveBlob = (sha: string): string =>
    snapshotLoc !== null ? join(snapshotLoc.backupsDir, `${sha}.blob`) : backupBlobPath(root, chatId, sha)
  const files: TaskNonGitChangedFile[] = []
  const patches: string[] = []
  let totalAdded = 0
  let totalRemoved = 0
  const seenPaths = new Set<string>()

  let scanTruncated = false
  if (manifest !== null && !manifest.skipped) {
    const resolvedProject = resolve(projectPath)
    const scanned = await scanNonGitDirectory(resolvedProject, MANIFEST_MAX_FILES, {
      deniedRoots: [resolve(root, 'state')],
    })
    scanTruncated = scanned.truncated
    const currentMap = new Map(scanned.entries.map(e => [e.relPath, e]))
    const baselineTimeMs = Date.parse(manifest.capturedAt)

    // 1. 新增与修改
    for (const [relPath, cur] of currentMap.entries()) {
      const base = manifest.files[relPath]
      if (base === undefined) {
        let added = 0
        let patch = ''
        if (cur.size <= BACKUP_MAX_SINGLE_FILE_BYTES) {
          const buf = await readFile(cur.absPath).catch(() => null)
          if (buf !== null && !looksBinary(buf)) {
            const diff = buildSimpleUnifiedDiff(relPath, null, buf.toString('utf8'))
            patch = diff.patch
            added = diff.added
          }
        }
        seenPaths.add(relPath)
        files.push({ path: relPath, status: 'added', added, removed: 0, hasBackup: true, source: 'manifest' })
        if (patch.length > 0) patches.push(patch)
        totalAdded += added
        continue
      }

      if (canSkipHashByMtime(cur, base, baselineTimeMs)) continue
      const curSha = await sha256File(cur.absPath).catch(() => undefined)
      if (curSha !== undefined && base.sha256 !== undefined && curSha === base.sha256) continue

      let added = 0
      let removed = 0
      let patch = ''
      const hasBackup = base.backedUp === true && base.sha256 !== undefined
      if (hasBackup && cur.size <= BACKUP_MAX_SINGLE_FILE_BYTES) {
        const buf = await readFile(cur.absPath).catch(() => null)
        if (buf !== null && !looksBinary(buf)) {
          const oldBuf = await readFile(resolveBlob(base.sha256!)).catch(() => null)
          if (oldBuf !== null) {
            const diff = buildSimpleUnifiedDiff(
              relPath,
              oldBuf.toString('utf8'),
              buf.toString('utf8'),
            )
            patch = diff.patch
            added = diff.added
            removed = diff.removed
          }
        }
      }
      seenPaths.add(relPath)
      files.push({ path: relPath, status: 'modified', added, removed, hasBackup, source: 'manifest' })
      if (patch.length > 0) patches.push(patch)
      totalAdded += added
      totalRemoved += removed
    }

    // 2. 删除的文件（扫描截断时禁止把未扫到的基线文件误判为 deleted）
    if (!scanTruncated) {
      for (const [relPath, base] of Object.entries(manifest.files)) {
        if (currentMap.has(relPath)) continue
        let removed = 0
        let patch = ''
        const hasBackup = base.backedUp === true && base.sha256 !== undefined
        if (hasBackup) {
          const oldBuf = await readFile(resolveBlob(base.sha256!)).catch(() => null)
          if (oldBuf !== null && !looksBinary(oldBuf)) {
            const diff = buildSimpleUnifiedDiff(relPath, oldBuf.toString('utf8'), null)
            patch = diff.patch
            removed = diff.removed
          }
        }
        seenPaths.add(relPath)
        files.push({ path: relPath, status: 'deleted', added: 0, removed, hasBackup, source: 'manifest' })
        if (patch.length > 0) patches.push(patch)
        totalRemoved += removed
      }
    }
  }

  // 3. 若 manifest 跳过或为空，回退合并 chat.diff 补丁中的文件
  if ((manifest === null || manifest.skipped || files.length === 0) && chatLogPatch && chatLogPatch.trim().length > 0) {
    const parsedFromChat = extractFilesFromUnifiedPatch(chatLogPatch)
    for (const f of parsedFromChat) {
      if (seenPaths.has(f.path)) continue
      seenPaths.add(f.path)
      files.push(f)
      totalAdded += f.added
      totalRemoved += f.removed
    }
    if (patches.length === 0) patches.push(chatLogPatch)
  }

  files.sort((a, b) => a.path.localeCompare(b.path))
  const joined = patches.join('\n')
  const truncated = scanTruncated || joined.length > MAX_CHAT_TEXT_CHARS || files.length > 500
  return {
    mode: 'inplace',
    files: files.slice(0, 500),
    patch: joined.slice(0, MAX_CHAT_TEXT_CHARS),
    totalAdded,
    totalRemoved,
    ...(truncated ? { truncated: true } : {}),
    hasBackup: manifest !== null && !manifest.skipped,
    ...(manifest !== null ? { backupBytes: manifest.backupBytes } : {}),
    ...(manifest?.backupLimitExceeded === true ? { backupLimitExceeded: true } : {}),
    ...(manifest?.skipped === true ? { manifestSkipped: true } : {}),
  }
}

export function extractFilesFromUnifiedPatch(patch: string): TaskNonGitChangedFile[] {
  const result: TaskNonGitChangedFile[] = []
  const chunks = patch.split(/(?=^--- )/m)
  for (const chunk of chunks) {
    const lines = chunk.split('\n')
    const minus = lines.find(l => l.startsWith('--- '))
    const plus = lines.find(l => l.startsWith('+++ '))
    if (!minus && !plus) continue
    const rawOld = minus?.slice(4).trim() ?? ''
    const rawNew = plus?.slice(4).trim() ?? ''
    const isAdded = rawOld === '/dev/null'
    const isDeleted = rawNew === '/dev/null'
    const path = (isDeleted ? rawOld : rawNew).replace(/^[ab]\//, '')
    if (!path || path === '/dev/null') continue
    let added = 0
    let removed = 0
    for (const l of lines) {
      if (l.startsWith('+') && !l.startsWith('+++')) added += 1
      else if (l.startsWith('-') && !l.startsWith('---')) removed += 1
    }
    result.push({
      path,
      status: isAdded ? 'added' : isDeleted ? 'deleted' : 'modified',
      added,
      removed,
      hasBackup: false,
      source: 'chat',
    })
  }
  return result
}

/**
 * Phase 2：按 Pre-edit Backup 回滚非 Git `inplace` Task 的全部或指定文件改动。
 * - 修改/删除的文件：从 `<chatId>/backups/<sha>.blob` 精确还原；
 * - Task 新增的文件（不在 manifest 中）：删除该文件；
 * - 无备份的大文件或二进制文件：记入 `skippedConflicts`，绝不盲目破坏。
 */
export async function rollbackNonGitInplaceChanges(
  root: string,
  chatId: string,
  projectPath: string,
  targetPaths?: string[],
): Promise<TaskRollbackResponse> {
  const snapshotLoc = await resolveNonGitSnapshotPaths(root, chatId)
  const manifest = await readNonGitManifest(root, chatId)
  if (manifest === null || manifest.skipped || snapshotLoc === null) {
    return { restored: [], removed: [], skippedConflicts: targetPaths ?? [] }
  }
  const resolvedProject = resolve(projectPath)
  const diff = await computeInplaceNonGitDiff(root, chatId, resolvedProject)
  const filterSet = targetPaths !== undefined ? new Set(targetPaths) : null
  const restored: string[] = []
  const removed: string[] = []
  const skippedConflicts: string[] = []

  for (const file of diff.files) {
    if (filterSet !== null && !filterSet.has(file.path)) continue
    const abs = resolve(resolvedProject, file.path)
    if (!(await isSafeTargetPath(resolvedProject, file.path))) { skippedConflicts.push(file.path); continue }
    if (file.status === 'added') {
      try { await unlink(abs); removed.push(file.path) } catch { skippedConflicts.push(file.path) }
      continue
    }
    const base = manifest.files[file.path]
    if (base?.backedUp === true && base.sha256 !== undefined) {
      try {
        const blob = await readFile(join(snapshotLoc.backupsDir, `${base.sha256}.blob`))
        await mkdir(dirname(abs), { recursive: true })
        await writeFile(abs, blob)
        restored.push(file.path)
      } catch { skippedConflicts.push(file.path) }
    } else { skippedConflicts.push(file.path) }
  }
  return { restored, removed, skippedConflicts }
}

/** 归档清理非 Git 快照与备份目录（不影响用户主目录）。 */
export async function cleanupNonGitSnapshot(root: string, chatId: string): Promise<void> {
  await Promise.all([
    rm(manifestPath(root, chatId), { force: true }).catch(() => {}),
    rm(backupsDir(root, chatId), { recursive: true, force: true }).catch(() => {}),
  ])
}
