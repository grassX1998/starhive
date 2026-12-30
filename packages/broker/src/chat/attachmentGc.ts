import { lstat, readdir, rmdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

import { CHAT_ATTACHMENT_DIR } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'

/** 附件缓存默认 TTL：14 天。 */
export const DEFAULT_ATTACHMENT_TTL_MS = 14 * 24 * 60 * 60 * 1000

/** 附件缓存总目录默认 LRU 配额：2 GiB。 */
export const DEFAULT_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024 * 1024

/** Broker 启动后延迟多久执行首次 GC：60 秒。 */
export const DEFAULT_ATTACHMENT_GC_INITIAL_DELAY_MS = 60 * 1000

/** 定期 GC 周期：每 6 小时。 */
export const DEFAULT_ATTACHMENT_GC_INTERVAL_MS = 6 * 60 * 60 * 1000

const SAFE_SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

interface ScannedAttachmentFile {
  path: string
  size: number
  lastUsedMs: number
}

export interface AttachmentGcOptions {
  home?: string
  /** 测试覆盖根目录（省略时默认 `<home>/.cache/starhive/chat-attachments`）。 */
  baseDir?: string
  nowMs?: number
  ttlMs?: number
  maxBytes?: number
  logger?: Logger
}

export interface AttachmentGcResult {
  scannedFiles: number
  expiredDeleted: number
  lruDeleted: number
  freedBytes: number
  remainingBytes: number
}

export interface ScopeCleanupResult {
  deletedFiles: number
  freedBytes: number
}

export interface AttachmentGcController {
  start(): void
  stop(): void
  runNow(): Promise<AttachmentGcResult>
}

function resolveAttachmentBaseDir(options?: { home?: string; baseDir?: string }): string {
  if (options?.baseDir !== undefined) return resolve(options.baseDir)
  return resolve(options?.home ?? homedir(), CHAT_ATTACHMENT_DIR)
}

/** 严格确认 candidate 位于 baseDir 内部（不等于 baseDir 且无 `..` 穿越）。 */
function isStrictlyWithin(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * 递归扫描目录中非 symlink 的常规文件，遇到符号链接立即跳过，绝不跟随。
 */
async function collectSafeFiles(
  baseDir: string,
  currentDir: string,
  files: ScannedAttachmentFile[],
  dirs: string[],
): Promise<void> {
  let names: string[]
  try {
    names = await readdir(currentDir)
  } catch (error) {
    if (isMissingError(error)) return
    throw error
  }

  for (const name of names) {
    const full = join(currentDir, name)
    if (!isStrictlyWithin(baseDir, full)) continue
    let st
    try {
      st = await lstat(full)
    } catch (error) {
      if (isMissingError(error)) continue
      throw error
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      dirs.push(full)
      await collectSafeFiles(baseDir, full, files, dirs)
    } else if (st.isFile()) {
      files.push({
        path: full,
        size: st.size,
        lastUsedMs: Math.max(st.mtimeMs, st.atimeMs),
      })
    }
  }
}

async function safeUnlinkRegularFile(baseDir: string, targetPath: string): Promise<boolean> {
  if (!isStrictlyWithin(baseDir, targetPath)) return false
  let st
  try {
    st = await lstat(targetPath)
  } catch (error) {
    if (isMissingError(error)) return false
    throw error
  }
  if (st.isSymbolicLink() || !st.isFile()) return false
  try {
    await unlink(targetPath)
    return true
  } catch (error) {
    if (isMissingError(error)) return false
    throw error
  }
}

async function pruneEmptyDirs(baseDir: string, dirs: readonly string[]): Promise<void> {
  // 按路径深度降序，先删最深子目录
  const sorted = [...dirs].sort((a, b) => b.length - a.length)
  for (const dir of sorted) {
    if (!isStrictlyWithin(baseDir, dir)) continue
    try {
      const st = await lstat(dir)
      if (st.isSymbolicLink() || !st.isDirectory()) continue
      await rmdir(dir)
    } catch {
      // 目录非空或已不存在，忽略
    }
  }
}

/**
 * 扫描 `~/.cache/starhive/chat-attachments/` 执行 14 天 TTL 与 2 GiB LRU 自动回收。
 * 严格使用 `lstat().isFile()` 与 `relative()` 边界校验，拒绝跟随或误删符号链接目标。
 */
export async function runAttachmentGc(
  options?: AttachmentGcOptions,
): Promise<AttachmentGcResult> {
  const baseDir = resolveAttachmentBaseDir(options)
  const nowMs = options?.nowMs ?? Date.now()
  const ttlMs = options?.ttlMs ?? DEFAULT_ATTACHMENT_TTL_MS
  const maxBytes = options?.maxBytes ?? DEFAULT_ATTACHMENT_MAX_BYTES
  const logger = options?.logger ?? silentLogger

  let rootStats
  try {
    rootStats = await lstat(baseDir)
  } catch (error) {
    if (isMissingError(error)) {
      return { scannedFiles: 0, expiredDeleted: 0, lruDeleted: 0, freedBytes: 0, remainingBytes: 0 }
    }
    throw error
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    return { scannedFiles: 0, expiredDeleted: 0, lruDeleted: 0, freedBytes: 0, remainingBytes: 0 }
  }

  const files: ScannedAttachmentFile[] = []
  const dirs: string[] = []
  await collectSafeFiles(baseDir, baseDir, files, dirs)

  let expiredDeleted = 0
  let lruDeleted = 0
  let freedBytes = 0
  const surviving: ScannedAttachmentFile[] = []

  // 第一阶段：按 TTL 淘汰过期文件
  for (const file of files) {
    if (nowMs - file.lastUsedMs > ttlMs) {
      try {
        if (await safeUnlinkRegularFile(baseDir, file.path)) {
          expiredDeleted += 1
          freedBytes += file.size
        }
      } catch (error) {
        logger.warn(`attachment gc unlink failed (${file.path}): ${(error as Error).message}`)
      }
    } else {
      surviving.push(file)
    }
  }

  // 第二阶段：超过总目录配额时按 lastUsedMs 升序（LRU）淘汰
  let remainingBytes = surviving.reduce((sum, item) => sum + item.size, 0)
  if (remainingBytes > maxBytes) {
    surviving.sort((a, b) => a.lastUsedMs - b.lastUsedMs)
    for (const file of surviving) {
      if (remainingBytes <= maxBytes) break
      try {
        if (await safeUnlinkRegularFile(baseDir, file.path)) {
          lruDeleted += 1
          freedBytes += file.size
          remainingBytes = Math.max(0, remainingBytes - file.size)
        }
      } catch (error) {
        logger.warn(`attachment gc lru unlink failed (${file.path}): ${(error as Error).message}`)
      }
    }
  }

  await pruneEmptyDirs(baseDir, dirs)

  return {
    scannedFiles: files.length,
    expiredDeleted,
    lruDeleted,
    freedBytes,
    remainingBytes,
  }
}

/**
 * 会话/Task 删除或关闭时联动清理对应 scopeId 子目录（`<baseDir>/<scopeId>`）。
 * 严禁路径穿越，严禁跟随符号链接。
 */
export async function cleanupScopeAttachments(
  scopeId: string,
  options?: { home?: string; baseDir?: string; logger?: Logger },
): Promise<ScopeCleanupResult> {
  if (!SAFE_SCOPE_ID_RE.test(scopeId)) {
    return { deletedFiles: 0, freedBytes: 0 }
  }
  const baseDir = resolveAttachmentBaseDir(options)
  const scopeDir = resolve(baseDir, scopeId)
  if (!isStrictlyWithin(baseDir, scopeDir)) {
    return { deletedFiles: 0, freedBytes: 0 }
  }

  let rootStats
  try {
    rootStats = await lstat(baseDir)
  } catch (error) {
    if (isMissingError(error)) return { deletedFiles: 0, freedBytes: 0 }
    throw error
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    return { deletedFiles: 0, freedBytes: 0 }
  }

  let scopeStats
  try {
    scopeStats = await lstat(scopeDir)
  } catch (error) {
    if (isMissingError(error)) return { deletedFiles: 0, freedBytes: 0 }
    throw error
  }
  if (scopeStats.isSymbolicLink() || !scopeStats.isDirectory()) {
    return { deletedFiles: 0, freedBytes: 0 }
  }

  const logger = options?.logger ?? silentLogger
  const files: ScannedAttachmentFile[] = []
  const dirs: string[] = [scopeDir]
  await collectSafeFiles(baseDir, scopeDir, files, dirs)

  let deletedFiles = 0
  let freedBytes = 0
  for (const file of files) {
    try {
      if (await safeUnlinkRegularFile(baseDir, file.path)) {
        deletedFiles += 1
        freedBytes += file.size
      }
    } catch (error) {
      logger.warn(`scope attachment cleanup failed (${file.path}): ${(error as Error).message}`)
    }
  }
  await pruneEmptyDirs(baseDir, dirs)
  return { deletedFiles, freedBytes }
}

/** 创建周期性附件 GC 控制器：启动延迟后运行一次，之后每 6 小时运行一次。 */
export function createAttachmentGcController(options?: {
  home?: string
  baseDir?: string
  now?: () => number
  ttlMs?: number
  maxBytes?: number
  initialDelayMs?: number
  intervalMs?: number
  logger?: Logger
}): AttachmentGcController {
  const logger = options?.logger ?? silentLogger
  const initialDelayMs = options?.initialDelayMs ?? DEFAULT_ATTACHMENT_GC_INITIAL_DELAY_MS
  const intervalMs = options?.intervalMs ?? DEFAULT_ATTACHMENT_GC_INTERVAL_MS
  let initialTimer: NodeJS.Timeout | null = null
  let periodicTimer: NodeJS.Timeout | null = null
  let running = false

  async function runNow(): Promise<AttachmentGcResult> {
    if (running) {
      return { scannedFiles: 0, expiredDeleted: 0, lruDeleted: 0, freedBytes: 0, remainingBytes: 0 }
    }
    running = true
    try {
      return await runAttachmentGc({
        ...(options?.home !== undefined ? { home: options.home } : {}),
        ...(options?.baseDir !== undefined ? { baseDir: options.baseDir } : {}),
        nowMs: options?.now !== undefined ? options.now() : Date.now(),
        ...(options?.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
        logger,
      })
    } finally {
      running = false
    }
  }

  const trigger = (): void => {
    void runNow().catch(error => {
      logger.warn(`attachment gc run failed: ${(error as Error).message}`)
    })
  }

  return {
    start(): void {
      if (initialTimer !== null || periodicTimer !== null) return
      initialTimer = setTimeout(() => {
        initialTimer = null
        trigger()
        periodicTimer = setInterval(trigger, intervalMs)
        periodicTimer.unref?.()
      }, initialDelayMs)
      initialTimer.unref?.()
    },
    stop(): void {
      if (initialTimer !== null) {
        clearTimeout(initialTimer)
        initialTimer = null
      }
      if (periodicTimer !== null) {
        clearInterval(periodicTimer)
        periodicTimer = null
      }
    },
    runNow,
  }
}
