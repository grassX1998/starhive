import { randomBytes } from 'node:crypto'
import {
  constants, copyFile, lstat, mkdir, readdir, readFile, rm, symlink, unlink, utimes,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'

import {
  MAX_CHAT_TEXT_CHARS,
  type TaskApplyCopyResponse,
  type TaskNonGitChangedFile,
  type TaskNonGitDiffResponse,
} from '@starhive/protocol'

import { isRealPathStrictlyWithin, resolveExistingRealpath } from '../../git/worktree.js'
import {
  createDirectoryScanFilter,
  isHomeOrFilesystemRoot,
  type DirectoryScanOptions,
} from '../../shared/dirScanFilter.js'
import { assertPathAllowed, defaultSensitiveRoots } from '../../shared/sensitivePaths.js'
import { ChatOpError } from '../errors.js'
import { chatStateDir } from '../socket-path.js'
import { isSafeTargetPath, isWithinDir } from './nonGitPathSafety.js'
import {
  BACKUP_MAX_SINGLE_FILE_BYTES, buildSimpleUnifiedDiff, canSkipHashByMtime,
  isBinaryFile, looksBinary, scanNonGitDirectory, sha256File,
} from './nonGitSnapshot.js'
import { writeJsonAtomic } from './paths.js'

/** Phase 3 受控副本隔离硬阈值：最多 2,000 个文件、总大小 200 MiB。 */
export const COPY_WORKSPACE_MAX_FILES = 2_000
export const COPY_WORKSPACE_MAX_BYTES = 200 * 1024 * 1024

/** 开启 `symlinkIgnoredDeps` 时，允许在副本根目录软链回主目录的顶层依赖目录白名单。 */
export const COPY_SYMLINKABLE_DEP_DIRS = new Set(['node_modules', '.venv', 'venv'])

export interface CopyEligibilityResult {
  eligible: boolean
  reason?: string
  fileCount: number
  totalBytes: number
}

export interface CopyWorkspaceCreateOptions {
  /** 是否在副本根目录为被忽略的顶层依赖目录（如 `node_modules`/`.venv`/`venv`）创建指向主目录的符号链接（默认 false）。 */
  symlinkIgnoredDeps?: boolean
  /** Broker 根目录；提供后自动封锁 `<root>/state` 作为复制源或内部符号链接目标。 */
  root?: string
  /** 用户主目录（默认 `os.homedir()`），用于推导默认敏感根目录。 */
  home?: string
  /** 额外禁止复制的敏感根目录列表。 */
  deniedRoots?: readonly string[]
  /** 覆盖运行平台判定（仅测试注入用）。 */
  platform?: NodeJS.Platform
}

export interface CopyEligibilityOptions {
  root?: string
  home?: string
  deniedRoots?: readonly string[]
  platform?: NodeJS.Platform
}

const HOME_OR_ROOT_COPY_REJECT_REASON =
  '用户主目录或系统根目录不支持副本隔离模式，请使用原地模式或指定具体项目子目录。'

export interface CopyBaseManifest {
  version: 1
  projectPath: string
  copyPath: string
  createdAt: string
  updatedAt?: string
  files: Record<string, { size: number; mtimeMs?: number; checkedAtMs?: number; sha256: string }>
  symlinkedDeps?: string[]
}

function copyManifestPath(root: string, chatId: string): string {
  return join(chatStateDir(root, chatId), 'copy-base-manifest.json')
}

function copyDeniedRoots(root: string): string[] {
  return defaultSensitiveRoots(homedir(), [resolve(root, 'state')])
}

async function isAllowedCopyTarget(
  target: string,
  deniedRoots: readonly string[],
  forbidAncestors = false,
): Promise<boolean> {
  try {
    await assertPathAllowed(target, deniedRoots, { forbidAncestors })
    return true
  } catch {
    return false
  }
}

function slugifyName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 40) || 'dir'
}

/** 安全解除副本根目录下的所有符号链接（绝不穿透删除符号链接指向的主目录目标）。 */
async function unlinkTopLevelSymlinks(copyPath: string): Promise<void> {
  let items
  try {
    items = await readdir(copyPath, { withFileTypes: true })
  } catch {
    return
  }
  for (const item of items) {
    if (!item.isSymbolicLink()) continue
    await unlink(join(copyPath, item.name)).catch(() => {})
  }
}

/** 评估非 Git 目录是否满足受控 `copy` 隔离模式阈值。 */
export async function evaluateCopyEligibility(
  projectPath: string,
  options: CopyEligibilityOptions = {},
): Promise<CopyEligibilityResult> {
  const resolvedProject = resolve(projectPath)
  const scanOpts: DirectoryScanOptions = {
    ...(options.home !== undefined ? { homeDir: options.home } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    deniedRoots: [
      ...(options.root !== undefined ? [resolve(options.root, 'state')] : []),
      ...(options.deniedRoots ?? []),
    ],
  }
  if (isHomeOrFilesystemRoot(resolvedProject, scanOpts)) {
    return { eligible: false, reason: HOME_OR_ROOT_COPY_REJECT_REASON, fileCount: 0, totalBytes: 0 }
  }
  const { entries, truncated } = await scanNonGitDirectory(
    resolvedProject,
    COPY_WORKSPACE_MAX_FILES + 1,
    scanOpts,
  )
  if (truncated || entries.length > COPY_WORKSPACE_MAX_FILES) {
    return {
      eligible: false,
      reason: `目录文件数超过受控副本上限（${COPY_WORKSPACE_MAX_FILES} 个），请使用原地模式或初始化 Git 仓库。`,
      fileCount: entries.length,
      totalBytes: 0,
    }
  }
  let totalBytes = 0
  for (const e of entries) {
    totalBytes += e.size
    if (totalBytes > COPY_WORKSPACE_MAX_BYTES) {
      return {
        eligible: false,
        reason: `目录体积超过受控副本上限（200 MiB），请使用原地模式或初始化 Git 仓库。`,
        fileCount: entries.length,
        totalBytes,
      }
    }
  }
  return { eligible: true, fileCount: entries.length, totalBytes }
}

/** 优先尝试 CoW reflink（Linux btrfs/xfs / macOS APFS），不支持时无缝回退普通拷贝。 */
async function copyFilePreferCow(src: string, dest: string): Promise<void> {
  try {
    await copyFile(src, dest, constants.COPYFILE_FICLONE)
  } catch {
    await copyFile(src, dest)
  }
}

async function assertNoSensitiveSymlinksInSource(
  rootDir: string,
  deniedRoots: readonly string[],
  options: Pick<CopyWorkspaceCreateOptions, 'home' | 'platform'> = {},
): Promise<void> {
  const dirFilter = createDirectoryScanFilter({
    scanRoot: rootDir,
    ...(options.home !== undefined ? { homeDir: options.home } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    deniedRoots,
  })
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let items
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of items) {
      const abs = join(dir, item.name)
      if (item.isSymbolicLink()) {
        await assertPathAllowed(abs, deniedRoots, {
          forbidAncestors: false,
          createError: msg => new ChatOpError('UNAUTHORIZED', msg),
        })
        continue
      }
      if (item.isDirectory() && !dirFilter.shouldSkipDir(abs, item.name)) {
        stack.push(abs)
      }
    }
  }
}

/**
 * Phase 3：为小中型非 Git 目录创建隔离副本工作区，并返回基线清单（供后续三方冲突回写）。
 */
export async function createCopyWorkspace(
  worktreesDir: string,
  projectPath: string,
  options: CopyWorkspaceCreateOptions = {},
): Promise<{ copyPath: string; manifest: CopyBaseManifest }> {
  const resolvedProject = resolve(projectPath)
  const homeOpts = {
    ...(options.home !== undefined ? { homeDir: options.home } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
  }
  if (isHomeOrFilesystemRoot(resolvedProject, homeOpts)) {
    throw new Error(HOME_OR_ROOT_COPY_REJECT_REASON)
  }
  const deniedRoots = defaultSensitiveRoots(options.home ?? homedir(), [
    ...(options.root !== undefined ? [resolve(options.root, 'state')] : []),
    ...(options.deniedRoots ?? []),
  ])
  await assertPathAllowed(resolvedProject, deniedRoots, {
    forbidAncestors: false,
    createError: msg => new ChatOpError('UNAUTHORIZED', msg),
  })
  await assertNoSensitiveSymlinksInSource(resolvedProject, deniedRoots, options)

  const eligibility = await evaluateCopyEligibility(resolvedProject, options)
  if (!eligibility.eligible) {
    throw new Error(eligibility.reason ?? '目录不满足副本隔离条件')
  }

  const slug = slugifyName(basename(resolvedProject))
  const uniq = randomBytes(6).toString('hex')
  const copyPath = resolve(worktreesDir, slug, `copy-${uniq}`)
  if (!isWithinDir(copyPath, worktreesDir)) {
    throw new Error('副本工作区路径越界')
  }

  await mkdir(copyPath, { recursive: true })
  const { entries } = await scanNonGitDirectory(resolvedProject, COPY_WORKSPACE_MAX_FILES, {
    ...homeOpts,
    deniedRoots,
  })
  const files: Record<string, { size: number; mtimeMs?: number; checkedAtMs?: number; sha256: string }> = {}
  const symlinkedDeps: string[] = []

  try {
    for (const item of entries) {
      const dest = resolve(copyPath, item.relPath)
      if (!isWithinDir(dest, copyPath)) continue
      await mkdir(dirname(dest), { recursive: true })
      await copyFilePreferCow(item.absPath, dest)
      const srcMtime = new Date(item.mtimeMs)
      await utimes(dest, srcMtime, srcMtime).catch(() => {})
      const [sha256, destStat] = await Promise.all([
        sha256File(dest),
        lstat(dest).catch(() => null),
      ])
      files[item.relPath] = {
        size: destStat?.size ?? item.size,
        ...(destStat !== null ? { mtimeMs: Math.trunc(destStat.mtimeMs) } : {}),
        sha256,
      }
    }

    if (options.symlinkIgnoredDeps === true) {
      const topEntries = await readdir(resolvedProject, { withFileTypes: true }).catch(() => [])
      for (const item of topEntries) {
        if (!COPY_SYMLINKABLE_DEP_DIRS.has(item.name)) continue
        if (!item.isDirectory() || item.isSymbolicLink()) continue
        const targetAbs = resolve(resolvedProject, item.name)
        await assertPathAllowed(targetAbs, deniedRoots, {
          forbidAncestors: false,
          createError: msg => new ChatOpError('UNAUTHORIZED', msg),
        })
        const linkAbs = resolve(copyPath, item.name)
        if (!isWithinDir(linkAbs, copyPath)) continue
        try {
          await symlink(targetAbs, linkAbs, process.platform === 'win32' ? 'junction' : 'dir')
          symlinkedDeps.push(item.name)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (code === 'EPERM' || code === 'EXDEV' || code === 'EACCES') continue
          throw err
        }
      }
    }
  } catch (err) {
    await unlinkTopLevelSymlinks(copyPath)
    await rm(copyPath, { recursive: true, force: true }).catch(() => {})
    throw err
  }

  const manifest: CopyBaseManifest = {
    version: 1,
    projectPath: resolvedProject,
    copyPath,
    createdAt: new Date().toISOString(),
    files,
    ...(symlinkedDeps.length > 0 ? { symlinkedDeps } : {}),
  }
  return { copyPath, manifest }
}

export async function saveCopyBaseManifest(
  root: string,
  chatId: string,
  manifest: CopyBaseManifest,
): Promise<void> {
  await writeJsonAtomic(copyManifestPath(root, chatId), manifest)
}

export async function readCopyBaseManifest(
  root: string,
  chatId: string,
): Promise<CopyBaseManifest | null> {
  try {
    const raw = await readFile(copyManifestPath(root, chatId), 'utf8')
    const parsed = JSON.parse(raw) as Partial<CopyBaseManifest>
    if (parsed.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null) {
      return null
    }
    return parsed as CopyBaseManifest
  } catch {
    return null
  }
}

/** 计算 `copy` 副本目录相对创建基线的变更集与 Unified Diff。 */
export async function computeCopyWorkspaceDiff(
  root: string,
  chatId: string,
  copyPath: string,
  options: { maxFiles?: number } = {},
): Promise<TaskNonGitDiffResponse> {
  const manifest = await readCopyBaseManifest(root, chatId)
  if (manifest === null) {
    return {
      mode: 'copy',
      files: [],
      patch: '',
      totalAdded: 0,
      totalRemoved: 0,
      hasBackup: false,
    }
  }
  const resolvedCopy = resolve(copyPath)
  const resolvedProject = resolve(manifest.projectPath)
  const { entries, truncated: scanTruncated } = await scanNonGitDirectory(
    resolvedCopy,
    COPY_WORKSPACE_MAX_FILES + 500,
  )
  const currentMap = new Map(entries.map(e => [e.relPath, e]))

  const files: TaskNonGitChangedFile[] = []
  const patches: string[] = []
  let totalAdded = 0
  let totalRemoved = 0

  const manifestBaselineMs = Date.parse(manifest.createdAt)
  for (const [relPath, cur] of currentMap.entries()) {
    const base = manifest.files[relPath]
    const entryBaselineMs = base?.checkedAtMs ?? manifestBaselineMs
    if (base !== undefined && canSkipHashByMtime(cur, base, entryBaselineMs)) {
      continue
    }
    const curSha = await sha256File(cur.absPath).catch(() => null)
    if (curSha === null) continue

    if (base === undefined) {
      let added = 0
      if (cur.size <= BACKUP_MAX_SINGLE_FILE_BYTES && !(await isBinaryFile(cur.absPath))) {
        const curBuf = await readFile(cur.absPath).catch(() => null)
        if (curBuf !== null) {
          const d = buildSimpleUnifiedDiff(relPath, null, curBuf.toString('utf8'))
          if (d.patch.length > 0) patches.push(d.patch)
          added = d.added
        }
      }
      files.push({ path: relPath, status: 'added', added, removed: 0, hasBackup: false, source: 'copy' })
      totalAdded += added
      continue
    }

    if (curSha === base.sha256) continue
    let added = 0
    let removed = 0
    if (cur.size <= BACKUP_MAX_SINGLE_FILE_BYTES && !(await isBinaryFile(cur.absPath))) {
      const curBuf = await readFile(cur.absPath).catch(() => null)
      const origAbs = resolve(resolvedProject, relPath)
      const origBuf = (await isSafeTargetPath(resolvedProject, relPath))
        ? await readFile(origAbs).catch(() => null)
        : null
      if (curBuf !== null && origBuf !== null && !looksBinary(origBuf)) {
        const d = buildSimpleUnifiedDiff(relPath, origBuf.toString('utf8'), curBuf.toString('utf8'))
        if (d.patch.length > 0) patches.push(d.patch)
        added = d.added
        removed = d.removed
      }
    }
    files.push({ path: relPath, status: 'modified', added, removed, hasBackup: false, source: 'copy' })
    totalAdded += added
    totalRemoved += removed
  }

  if (!scanTruncated) {
    for (const relPath of Object.keys(manifest.files)) {
      if (currentMap.has(relPath)) continue
      let removed = 0
      const origAbs = resolve(resolvedProject, relPath)
      const origBuf = (await isSafeTargetPath(resolvedProject, relPath))
        ? await readFile(origAbs).catch(() => null)
        : null
      if (origBuf !== null && origBuf.length <= BACKUP_MAX_SINGLE_FILE_BYTES && !looksBinary(origBuf)) {
        const d = buildSimpleUnifiedDiff(relPath, origBuf.toString('utf8'), null)
        if (d.patch.length > 0) patches.push(d.patch)
        removed = d.removed
      }
      files.push({ path: relPath, status: 'deleted', added: 0, removed, hasBackup: false, source: 'copy' })
      totalRemoved += removed
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path))
  const maxFiles = options.maxFiles ?? 500
  const limitedFiles = Number.isFinite(maxFiles) ? files.slice(0, maxFiles) : files
  const joined = patches.join('\n')
  const truncated = scanTruncated || joined.length > MAX_CHAT_TEXT_CHARS || limitedFiles.length < files.length
  return {
    mode: 'copy',
    files: limitedFiles,
    patch: joined.slice(0, MAX_CHAT_TEXT_CHARS),
    totalAdded,
    totalRemoved,
    ...(truncated ? { truncated: true } : {}),
    hasBackup: false,
  }
}

/**
 * Phase 3：将 `copy` 副本目录改动三方比对后回写至主项目目录。
 * - 若主目录对应文件自 Task 启动后被外部修改且 `overwriteConflicts !== true`，记入 `conflicts` 并跳过；
 * - 若全部无冲突（或显式允许覆盖），逐个写回/删除主目录文件并更新基线清单。
 */
export async function applyCopyWorkspaceToProject(
  root: string,
  chatId: string,
  copyPath: string,
  options: { overwriteConflicts?: boolean; paths?: string[] } = {},
): Promise<TaskApplyCopyResponse> {
  const manifest = await readCopyBaseManifest(root, chatId)
  if (manifest === null) {
    return { applied: false, written: [], deleted: [], conflicts: [] }
  }
  const resolvedProject = resolve(manifest.projectPath)
  const resolvedCopy = resolve(copyPath)
  const deniedRoots = copyDeniedRoots(root)
  await assertPathAllowed(resolvedProject, deniedRoots)
  const diff = await computeCopyWorkspaceDiff(root, chatId, copyPath, { maxFiles: Infinity })
  const filterSet = options.paths !== undefined ? new Set(options.paths) : null

  const unsafePaths: string[] = []
  const externalConflicts: string[] = []
  const toApply: TaskNonGitChangedFile[] = []

  const symlinkedDepSet = new Set(manifest.symlinkedDeps ?? [])

  for (const file of diff.files) {
    if (filterSet !== null && !filterSet.has(file.path)) continue
    const topSegment = file.path.split('/')[0] ?? ''
    if (symlinkedDepSet.has(topSegment)) {
      unsafePaths.push(file.path)
      continue
    }
    if (!(await isSafeTargetPath(resolvedProject, file.path))) {
      unsafePaths.push(file.path)
      continue
    }
    if (file.status !== 'deleted' && !(await isSafeTargetPath(resolvedCopy, file.path))) {
      unsafePaths.push(file.path)
      continue
    }
    const projAbs = resolve(resolvedProject, file.path)
    const copyAbs = resolve(resolvedCopy, file.path)
    if (
      !(await isRealPathStrictlyWithin(projAbs, resolvedProject)) ||
      (file.status !== 'deleted' && !(await isRealPathStrictlyWithin(copyAbs, resolvedCopy))) ||
      !(await isAllowedCopyTarget(projAbs, deniedRoots))
    ) {
      unsafePaths.push(file.path)
      continue
    }
    const base = manifest.files[file.path]
    const projSha = await sha256File(projAbs).catch(() => null)

    const externalChanged =
      base === undefined
        ? projSha !== null // 主目录外部也新建了同名文件
        : projSha !== base.sha256 // 主目录外部已修改或删除
    if (externalChanged && options.overwriteConflicts !== true) {
      externalConflicts.push(file.path)
      continue
    }
    toApply.push(file)
  }

  if (externalConflicts.length > 0 && options.overwriteConflicts !== true) {
    return {
      applied: false,
      written: [],
      deleted: [],
      conflicts: [...unsafePaths, ...externalConflicts],
    }
  }
  if (unsafePaths.length > 0 && toApply.length === 0) {
    return { applied: false, written: [], deleted: [], conflicts: unsafePaths }
  }

  const written: string[] = []
  const deleted: string[] = []
  const skippedUnsafe: string[] = [...unsafePaths]
  const nextFiles = { ...manifest.files }
  const appliedAtMs = Date.now()

  for (const file of toApply) {
    const projAbs = resolve(resolvedProject, file.path)
    const copyAbs = resolve(resolvedCopy, file.path)
    if (file.status === 'deleted') {
      if (
        !(await isSafeTargetPath(resolvedProject, file.path)) ||
        !(await isRealPathStrictlyWithin(projAbs, resolvedProject)) ||
        !(await isAllowedCopyTarget(projAbs, deniedRoots))
      ) {
        skippedUnsafe.push(file.path)
        continue
      }
      await unlink(projAbs).catch(() => {})
      delete nextFiles[file.path]
      deleted.push(file.path)
    } else {
      if (
        !(await isSafeTargetPath(resolvedCopy, file.path)) ||
        !(await isSafeTargetPath(resolvedProject, file.path)) ||
        !(await isRealPathStrictlyWithin(copyAbs, resolvedCopy)) ||
        !(await isRealPathStrictlyWithin(projAbs, resolvedProject)) ||
        !(await isAllowedCopyTarget(projAbs, deniedRoots))
      ) {
        skippedUnsafe.push(file.path)
        continue
      }
      await mkdir(dirname(projAbs), { recursive: true })
      await copyFile(copyAbs, projAbs)
      const [sha256, copyStat] = await Promise.all([
        sha256File(copyAbs),
        lstat(copyAbs).catch(() => null),
      ])
      nextFiles[file.path] = {
        size: copyStat?.size ?? 0,
        ...(copyStat !== null ? { mtimeMs: Math.trunc(copyStat.mtimeMs) } : {}),
        checkedAtMs: appliedAtMs,
        sha256,
      }
      written.push(file.path)
    }
  }

  await saveCopyBaseManifest(root, chatId, {
    ...manifest,
    updatedAt: new Date(appliedAtMs).toISOString(),
    files: nextFiles,
  })
  return {
    applied: skippedUnsafe.length === 0 || written.length > 0 || deleted.length > 0,
    written,
    deleted,
    conflicts: skippedUnsafe,
  }
}

/** 安全删除托管的副本隔离目录（先显式断开顶层符号链接，严禁穿透删除软链目标；严格校验位于 `worktreesDir` 2 级 `copy-*` 目录内且不涉敏感目录）。 */
export async function removeCopyWorkspace(
  root: string,
  chatId: string | null,
  worktreesDir: string,
  copyPath: string,
): Promise<boolean> {
  let removed = false
  const deniedRoots = copyDeniedRoots(root)
  const safeToRemove = await (async (): Promise<boolean> => {
    if (!(await isRealPathStrictlyWithin(copyPath, worktreesDir))) return false
    let st
    try {
      st = await lstat(copyPath)
    } catch {
      return false
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false
    const [realWorktreesDir, realCopyPath] = await Promise.all([
      resolveExistingRealpath(worktreesDir),
      resolveExistingRealpath(copyPath),
    ])
    const rel = relative(realWorktreesDir, realCopyPath)
    const segments = rel.split(/[\\/]+/).filter(Boolean)
    if (
      segments.length !== 2 ||
      segments.some(seg => seg === '.' || seg === '..') ||
      !segments[1]!.startsWith('copy-')
    ) {
      return false
    }
    return isAllowedCopyTarget(copyPath, deniedRoots, true)
  })()

  if (safeToRemove) {
    await unlinkTopLevelSymlinks(copyPath)
    await rm(copyPath, { recursive: true, force: true })
    removed = true
  }
  if (chatId !== null) {
    await rm(copyManifestPath(root, chatId), { force: true }).catch(() => {})
  }
  return removed
}
