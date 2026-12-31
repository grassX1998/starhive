import { randomBytes } from 'node:crypto'
import { cp, lstat, mkdir, readdir, readFile, rename, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'

import { chatStateDir } from '../socket-path.js'
import { writeJsonAtomic } from './paths.js'

/** 自动回收的 `inplace` 非 Git 写任务快照保留窗口：24 小时。 */
export const ARCHIVED_BACKUP_TTL_MS = 24 * 60 * 60 * 1000

const STALE_TMP_MS = 60 * 60 * 1000

export interface ArchivedBackupMeta {
  version: 1
  chatId: string
  projectPath?: string
  archivedAt: string
  expiresAt: string
}

export function archivedBackupsRoot(root: string): string {
  return join(root, 'state', 'archived-backups')
}

export function archivedBackupDir(root: string, chatId: string): string {
  return join(archivedBackupsRoot(root), chatId)
}

function archivedBackupMetaPath(root: string, chatId: string): string {
  return join(archivedBackupDir(root, chatId), 'backup-meta.json')
}

async function pathExists(filePath: string): Promise<boolean> {
  return lstat(filePath)
    .then(() => true)
    .catch(() => false)
}

async function movePathAtomic(src: string, dest: string): Promise<void> {
  try {
    await rename(src, dest)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await cp(src, dest, { recursive: true })
    await rm(src, { recursive: true, force: true })
  }
}

export async function readArchivedBackupMeta(
  root: string,
  chatId: string,
): Promise<ArchivedBackupMeta | null> {
  try {
    const raw = await readFile(archivedBackupMetaPath(root, chatId), 'utf8')
    const parsed = JSON.parse(raw) as Partial<ArchivedBackupMeta>
    if (
      parsed.version !== 1 ||
      typeof parsed.chatId !== 'string' ||
      typeof parsed.archivedAt !== 'string' ||
      typeof parsed.expiresAt !== 'string'
    ) {
      return null
    }
    return parsed as ArchivedBackupMeta
  } catch {
    return null
  }
}

/**
 * 将 `inplace` 非 Git 写任务的快照（`manifest.json` + `backups/`）原子转移至
 * `<root>/state/archived-backups/<chatId>/` 并写入 24h 过期时间戳。
 */
export async function archiveNonGitSnapshotFor24h(
  root: string,
  chatId: string,
  options: { now?: Date; ttlMs?: number; projectPath?: string } = {},
): Promise<{ archived: boolean; backupDir?: string; expiresAt?: string }> {
  const srcChatDir = chatStateDir(root, chatId)
  const srcManifest = join(srcChatDir, 'manifest.json')
  const srcBackups = join(srcChatDir, 'backups')
  if (!(await pathExists(srcManifest))) {
    await rm(srcBackups, { recursive: true, force: true }).catch(() => {})
    return { archived: false }
  }

  const nowDate = options.now ?? new Date()
  const ttlMs = Math.max(0, options.ttlMs ?? ARCHIVED_BACKUP_TTL_MS)
  const archivedAt = nowDate.toISOString()
  const expiresAt = new Date(nowDate.getTime() + ttlMs).toISOString()

  const baseDir = archivedBackupsRoot(root)
  await mkdir(baseDir, { recursive: true })
  const stagingDir = join(baseDir, `.tmp-${chatId}-${randomBytes(4).toString('hex')}`)
  const targetDir = archivedBackupDir(root, chatId)

  await mkdir(stagingDir, { recursive: true })
  try {
    await movePathAtomic(srcManifest, join(stagingDir, 'manifest.json'))
    if (await pathExists(srcBackups)) {
      await movePathAtomic(srcBackups, join(stagingDir, 'backups'))
    }
    const meta: ArchivedBackupMeta = {
      version: 1,
      chatId,
      ...(options.projectPath !== undefined ? { projectPath: options.projectPath } : {}),
      archivedAt,
      expiresAt,
    }
    await writeJsonAtomic(join(stagingDir, 'backup-meta.json'), meta)
    await rm(targetDir, { recursive: true, force: true }).catch(() => {})
    await rename(stagingDir, targetDir)
    return { archived: true, backupDir: targetDir, expiresAt }
  } catch (err) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

/**
 * 解析指定 Task 的非 Git 快照位置：优先读取活跃会话目录，若已自动归档则回退读取未过期的 24h 归档备份。
 */
export async function resolveNonGitSnapshotPaths(
  root: string,
  chatId: string,
  nowMs = Date.now(),
): Promise<{ manifestFile: string; backupsDir: string; fromArchivedBackup: boolean } | null> {
  const activeDir = chatStateDir(root, chatId)
  const activeManifest = join(activeDir, 'manifest.json')
  if (await pathExists(activeManifest)) {
    return {
      manifestFile: activeManifest,
      backupsDir: join(activeDir, 'backups'),
      fromArchivedBackup: false,
    }
  }
  const archDir = archivedBackupDir(root, chatId)
  const archManifest = join(archDir, 'manifest.json')
  if (!(await pathExists(archManifest))) return null
  const meta = await readArchivedBackupMeta(root, chatId)
  if (meta !== null) {
    const expiresMs = Date.parse(meta.expiresAt)
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return null
  }
  return {
    manifestFile: archManifest,
    backupsDir: join(archDir, 'backups'),
    fromArchivedBackup: true,
  }
}

/**
 * 将未过期的 24h 归档备份原子恢复回活跃会话目录（供 `task.reopen` 续聊复用原基线，避免被定时清理）。
 */
export async function restoreArchivedNonGitSnapshot(
  root: string,
  chatId: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const loc = await resolveNonGitSnapshotPaths(root, chatId, nowMs)
  if (loc === null || !loc.fromArchivedBackup) return false
  const activeDir = chatStateDir(root, chatId)
  await mkdir(activeDir, { recursive: true })
  const destManifest = join(activeDir, 'manifest.json')
  const destBackups = join(activeDir, 'backups')
  await movePathAtomic(loc.manifestFile, destManifest)
  if (await pathExists(loc.backupsDir)) {
    await rm(destBackups, { recursive: true, force: true }).catch(() => {})
    await movePathAtomic(loc.backupsDir, destBackups)
  }
  await rm(archivedBackupDir(root, chatId), { recursive: true, force: true }).catch(() => {})
  return true
}

/** 定期清理已超过 24h 保留期的归档快照目录（含遗留临时目录）。 */
export async function pruneExpiredArchivedBackups(
  root: string,
  nowMs = Date.now(),
): Promise<{ pruned: string[]; kept: string[] }> {
  const baseDir = archivedBackupsRoot(root)
  let entries
  try {
    entries = await readdir(baseDir, { withFileTypes: true })
  } catch {
    return { pruned: [], kept: [] }
  }
  const pruned: string[] = []
  const kept: string[] = []
  for (const item of entries) {
    if (!item.isDirectory()) continue
    const fullPath = join(baseDir, item.name)
    if (item.name.startsWith('.tmp-')) {
      const st = await lstat(fullPath).catch(() => null)
      if (st !== null && nowMs - st.mtimeMs >= STALE_TMP_MS) {
        await rm(fullPath, { recursive: true, force: true }).catch(() => {})
        pruned.push(item.name)
      }
      continue
    }
    const meta = await readArchivedBackupMeta(root, item.name)
    let expired = false
    if (meta !== null) {
      const expiresMs = Date.parse(meta.expiresAt)
      expired = Number.isFinite(expiresMs) && expiresMs <= nowMs
    } else {
      const st = await lstat(fullPath).catch(() => null)
      expired = st !== null && nowMs - st.mtimeMs >= ARCHIVED_BACKUP_TTL_MS
    }
    if (expired) {
      await rm(fullPath, { recursive: true, force: true }).catch(() => {})
      pruned.push(item.name)
    } else {
      kept.push(item.name)
    }
  }
  return { pruned, kept }
}

/** 空会话目录定期反熵清理宽限期（默认 1 小时，避免干扰正在创建中的任务目录）。 */
export const EMPTY_CHAT_DIR_GRACE_MS = 60 * 60 * 1000

export interface PruneEmptyChatDirsOptions {
  nowMs?: number
  graceMs?: number
  isActiveChat?: (chatId: string) => boolean
}

/**
 * 定期反熵清理 `state/chats/<chatId>` 下超过宽限期且非活跃的空目录（历史异常回滚或崩溃残留）。
 * 仅使用非递归 `rmdir`，若目录非空由 OS 原子返回 `ENOTEMPTY` 并安全忽略。
 */
export async function pruneEmptyChatDirs(
  root: string,
  options: PruneEmptyChatDirsOptions = {},
): Promise<{ pruned: string[]; kept: string[] }> {
  const chatsDir = join(root, 'state', 'chats')
  let entries
  try {
    entries = await readdir(chatsDir, { withFileTypes: true })
  } catch {
    return { pruned: [], kept: [] }
  }
  const nowMs = options.nowMs ?? Date.now()
  const graceMs = Math.max(0, options.graceMs ?? EMPTY_CHAT_DIR_GRACE_MS)
  const pruned: string[] = []
  const kept: string[] = []
  for (const item of entries) {
    if (!item.isDirectory() || item.isSymbolicLink()) continue
    const chatId = item.name
    if (options.isActiveChat?.(chatId) === true) {
      kept.push(chatId)
      continue
    }
    const dirPath = join(chatsDir, chatId)
    const st = await lstat(dirPath).catch(() => null)
    if (st === null || st.isSymbolicLink() || !st.isDirectory()) continue
    if (nowMs - st.mtimeMs < graceMs) {
      kept.push(chatId)
      continue
    }
    const children = await readdir(dirPath).catch(() => null)
    if (children === null || children.length > 0) {
      kept.push(chatId)
      continue
    }
    try {
      await rmdir(dirPath)
      pruned.push(chatId)
    } catch {
      kept.push(chatId)
    }
  }
  return { pruned, kept }
}

