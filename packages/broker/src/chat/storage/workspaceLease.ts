import { createHash } from 'node:crypto'
import { mkdir, open, readFile, rm, stat, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { ProjectActiveInplaceTask } from '@starhive/protocol'

import { KeyedLock } from '../../shared/keyedLock.js'
import { readChatMeta } from './meta-store.js'
import { writeJsonAtomic } from './paths.js'

const leaseMemLock = new KeyedLock()
const LEASE_LOCK_STALE_MS = 15_000
const LEASE_LOCK_TIMEOUT_MS = 8_000

export interface WorkspaceLeaseHolder {
  chatId: string
  readonly: boolean
  shared?: boolean
  acquiredAt: string
}

interface WorkspaceLeaseFile {
  projectPath: string
  holders: WorkspaceLeaseHolder[]
}

/** 跨平台路径规范化（保留 POSIX `/` 与 Windows 盘符根，win32 转小写避免大小写绕过锁）。 */
export function normalizeWorkspacePath(
  inputPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = resolve(inputPath)
  const stripped =
    resolved.length > 1 && !/^[A-Za-z]:[\\/]?$/.test(resolved)
      ? resolved.replace(/[\\/]+$/, '')
      : resolved
  return platform === 'win32' ? stripped.toLowerCase() : stripped
}

function leaseFilePath(root: string, projectPath: string): string {
  const norm = normalizeWorkspacePath(projectPath)
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 24)
  return join(root, 'state', 'workspace-locks', `${hash}.json`)
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function withLeaseFileLock<T>(targetPath: string, action: () => Promise<T>): Promise<T> {
  return leaseMemLock.run(targetPath, async () => {
    await mkdir(join(targetPath, '..'), { recursive: true })
    const lockPath = `${targetPath}.lock`
    const deadline = Date.now() + LEASE_LOCK_TIMEOUT_MS
    let acquired = false
    while (!acquired) {
      try {
        const fh = await open(lockPath, 'wx', 0o600)
        try {
          await fh.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8')
        } finally {
          await fh.close()
        }
        acquired = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        // 清理陈旧锁（进程已死或超时）
        const stale = await (async () => {
          try {
            const [info, raw] = await Promise.all([stat(lockPath), readFile(lockPath, 'utf8')])
            try {
              const parsed = JSON.parse(raw) as { pid?: unknown }
              if (
                typeof parsed.pid === 'number' &&
                parsed.pid > 0 &&
                parsed.pid !== process.pid &&
                !isPidAlive(parsed.pid)
              ) {
                return true
              }
            } catch {
              // ignore half-written lock
            }
            return Date.now() - info.mtimeMs >= LEASE_LOCK_STALE_MS
          } catch {
            return false
          }
        })()
        if (stale) {
          await unlink(lockPath).catch(() => {})
          continue
        }
        if (Date.now() >= deadline) {
          await unlink(lockPath).catch(() => {})
          continue
        }
        await new Promise(r => setTimeout(r, 25))
      }
    }
    try {
      return await action()
    } finally {
      await unlink(lockPath).catch(() => {})
    }
  })
}

async function readLeaseFile(path: string): Promise<WorkspaceLeaseFile | null> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw) as Partial<WorkspaceLeaseFile>
    if (typeof parsed.projectPath !== 'string' || !Array.isArray(parsed.holders)) return null
    const holders: WorkspaceLeaseHolder[] = []
    for (const item of parsed.holders) {
      if (
        typeof item === 'object' &&
        item !== null &&
        typeof item.chatId === 'string' &&
        typeof item.readonly === 'boolean' &&
        typeof item.acquiredAt === 'string'
      ) {
        holders.push({
          chatId: item.chatId,
          readonly: item.readonly,
          ...(item.shared === true ? { shared: true } : {}),
          acquiredAt: item.acquiredAt,
        })
      }
    }
    return { projectPath: parsed.projectPath, holders }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
}

/** 交叉核对持有者的 meta.json，自动回收已归档、已删除或已清理的过期租约（防死锁）。 */
async function pruneDeadHolders(
  root: string,
  holders: WorkspaceLeaseHolder[],
): Promise<{
  alive: WorkspaceLeaseHolder[]
  activeDetails: ProjectActiveInplaceTask[]
  changed: boolean
}> {
  const alive: WorkspaceLeaseHolder[] = []
  const activeDetails: ProjectActiveInplaceTask[] = []
  let changed = false
  for (const h of holders) {
    const meta = await readChatMeta(root, h.chatId)
    if (
      meta === null ||
      meta.archived === true ||
      meta.workspace?.cleanedAt !== undefined ||
      meta.kind !== 'task'
    ) {
      changed = true
      continue
    }
    alive.push(h)
    activeDetails.push({
      chatId: h.chatId,
      ...(meta.title !== undefined ? { title: meta.title } : {}),
      readonly: h.readonly,
    })
  }
  return { alive, activeDetails, changed }
}

export interface AcquireLeaseResult {
  acquired: boolean
  holders: ProjectActiveInplaceTask[]
}

/**
 * 尝试为 `inplace` Task 申请目录写租约（支持只读任务并发与 `allowShared` 显式绕过）。
 * 若 `chatId` 已持有租约则幂等返回成功。
 */
export async function acquireInplaceLease(
  root: string,
  projectPath: string,
  chatId: string,
  options: { readonly?: boolean; allowShared?: boolean } = {},
): Promise<AcquireLeaseResult> {
  const filePath = leaseFilePath(root, projectPath)
  const readonly = options.readonly === true
  const allowShared = options.allowShared === true

  return withLeaseFileLock(filePath, async () => {
    const existing = await readLeaseFile(filePath)
    const { alive, activeDetails } = await pruneDeadHolders(root, existing?.holders ?? [])

    const alreadyIdx = alive.findIndex(h => h.chatId === chatId)
    if (alreadyIdx >= 0) {
      return { acquired: true, holders: activeDetails }
    }

    const activeWriters = alive.filter(h => !h.readonly)
    if (!readonly && !allowShared && activeWriters.length > 0) {
      const writerDetails = activeDetails.filter(d => !d.readonly)
      if (alive.length !== (existing?.holders.length ?? 0)) {
        await writeJsonAtomic(filePath, { projectPath, holders: alive })
      }
      return { acquired: false, holders: writerDetails }
    }

    const next: WorkspaceLeaseHolder[] = [
      ...alive,
      {
        chatId,
        readonly,
        ...(allowShared ? { shared: true } : {}),
        acquiredAt: new Date().toISOString(),
      },
    ]
    await writeJsonAtomic(filePath, { projectPath, holders: next })
    return { acquired: true, holders: activeDetails }
  })
}

/**
 * 预检目录是否存在冲突的独占写租约（在分配 chatId 前调用）。
 */
export async function checkInplaceWriteConflict(
  root: string,
  projectPath: string,
): Promise<ProjectActiveInplaceTask[]> {
  const holders = await listActiveInplaceHolders(root, projectPath)
  return holders.filter(h => !h.readonly)
}

/** 释放指定 `chatId` 持有的目录租约。 */
export async function releaseInplaceLease(
  root: string,
  projectPath: string,
  chatId: string,
): Promise<boolean> {
  const filePath = leaseFilePath(root, projectPath)
  return withLeaseFileLock(filePath, async () => {
    const existing = await readLeaseFile(filePath)
    if (existing === null) return false
    const before = existing.holders.length
    const remaining = existing.holders.filter(h => h.chatId !== chatId)
    const released = remaining.length < before
    if (remaining.length === 0) {
      await rm(filePath, { force: true }).catch(() => {})
    } else if (released) {
      await writeJsonAtomic(filePath, { projectPath: existing.projectPath, holders: remaining })
    }
    return released
  })
}

/** 列出指定目录当前存活的 `inplace` Task（供 `project.inspect` 使用，并顺带清理失效租约）。 */
export async function listActiveInplaceHolders(
  root: string,
  projectPath: string,
): Promise<ProjectActiveInplaceTask[]> {
  const filePath = leaseFilePath(root, projectPath)
  const existing = await readLeaseFile(filePath)
  if (existing === null || existing.holders.length === 0) return []
  const { alive, activeDetails, changed } = await pruneDeadHolders(root, existing.holders)
  if (changed) {
    await withLeaseFileLock(filePath, async () => {
      if (alive.length === 0) {
        await rm(filePath, { force: true }).catch(() => {})
      } else {
        await writeJsonAtomic(filePath, { projectPath: existing.projectPath, holders: alive })
      }
    }).catch(() => {})
  }
  return activeDetails
}
