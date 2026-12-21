import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rm, stat, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { ProjectActiveInplaceTask } from '@starhive/protocol'

import { KeyedLock } from '../../shared/keyedLock.js'
import { ChatOpError } from '../errors.js'
import { readChatMeta } from './meta-store.js'
import { writeJsonAtomic } from './paths.js'

const leaseMemLock = new KeyedLock()
const LEASE_LOCK_STALE_MS = 15_000
const LEASE_LOCK_TIMEOUT_MS = 8_000
export const DEFAULT_PENDING_META_GRACE_MS = 30_000

export interface WorkspaceLeaseHolder {
  chatId: string
  readonly: boolean
  shared?: boolean
  acquiredAt: string
  pid?: number
  pendingUntil?: string
  title?: string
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

export interface LeaseLockOptions {
  timeoutMs?: number
  staleMs?: number
}

export async function withLeaseFileLock<T>(
  targetPath: string,
  action: () => Promise<T>,
  options: LeaseLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? LEASE_LOCK_TIMEOUT_MS
  const staleMs = options.staleMs ?? LEASE_LOCK_STALE_MS
  return leaseMemLock.run(targetPath, async () => {
    await mkdir(join(targetPath, '..'), { recursive: true })
    const lockPath = `${targetPath}.lock`
    const deadline = Date.now() + timeoutMs
    const ownerToken = `${process.pid}:${randomUUID()}`
    let acquired = false
    while (!acquired) {
      try {
        const fh = await open(lockPath, 'wx', 0o600)
        try {
          await fh.writeFile(
            JSON.stringify({ pid: process.pid, ownerToken, createdAt: Date.now() }),
            'utf8',
          )
        } finally {
          await fh.close()
        }
        acquired = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        // 清理陈旧锁（仅限已死亡 PID，或损坏/无有效 PID 且超时的锁；禁止强制 unlink 仍存活 PID 的锁）
        const stale = await (async () => {
          try {
            const [info, raw] = await Promise.all([stat(lockPath), readFile(lockPath, 'utf8')])
            try {
              const parsed = JSON.parse(raw) as { pid?: unknown }
              if (
                typeof parsed.pid === 'number' &&
                Number.isSafeInteger(parsed.pid) &&
                parsed.pid > 0
              ) {
                return parsed.pid !== process.pid && !isPidAlive(parsed.pid)
              }
            } catch {
              // ignore half-written lock, fall back to mtime check
            }
            return Date.now() - info.mtimeMs >= staleMs
          } catch {
            return false
          }
        })()
        if (stale) {
          await unlink(lockPath).catch(() => {})
          continue
        }
        if (Date.now() >= deadline) {
          throw new Error(`timed out acquiring workspace lease lock: ${lockPath}`)
        }
        await new Promise(r => setTimeout(r, 25))
      }
    }
    try {
      return await action()
    } finally {
      try {
        const raw = await readFile(lockPath, 'utf8')
        const parsed = JSON.parse(raw) as { ownerToken?: unknown }
        if (parsed.ownerToken === ownerToken) {
          await unlink(lockPath).catch(() => {})
        }
      } catch {
        // 锁已被释放或不可读时不再强制删除
      }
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
          ...(typeof item.pid === 'number' && Number.isSafeInteger(item.pid) && item.pid > 0
            ? { pid: item.pid }
            : {}),
          ...(typeof item.pendingUntil === 'string' ? { pendingUntil: item.pendingUntil } : {}),
          ...(typeof item.title === 'string' && item.title.length > 0 ? { title: item.title } : {}),
        })
      }
    }
    return { projectPath: parsed.projectPath, holders }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
}

function isPendingMetaHolderAlive(holder: WorkspaceLeaseHolder, nowMs: number): boolean {
  if (holder.pid !== undefined && !isPidAlive(holder.pid)) {
    return false
  }
  const pendingDeadlineMs =
    holder.pendingUntil !== undefined ? Date.parse(holder.pendingUntil) : Number.NaN
  if (Number.isFinite(pendingDeadlineMs)) {
    return nowMs < pendingDeadlineMs
  }
  const acquiredMs = Date.parse(holder.acquiredAt)
  return Number.isFinite(acquiredMs) && nowMs < acquiredMs + DEFAULT_PENDING_META_GRACE_MS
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
  const nowMs = Date.now()
  for (const h of holders) {
    const meta = await readChatMeta(root, h.chatId)
    if (meta === null) {
      if (isPendingMetaHolderAlive(h, nowMs)) {
        alive.push(h)
        activeDetails.push({
          chatId: h.chatId,
          ...(h.title !== undefined ? { title: h.title } : {}),
          readonly: h.readonly,
        })
      } else {
        changed = true
      }
      continue
    }
    if (
      meta.archived === true ||
      meta.workspace?.cleanedAt !== undefined ||
      meta.kind !== 'task'
    ) {
      changed = true
      continue
    }
    alive.push(h)
    const displayTitle = meta.title ?? h.title
    activeDetails.push({
      chatId: h.chatId,
      ...(displayTitle !== undefined ? { title: displayTitle } : {}),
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
  options: {
    readonly?: boolean
    allowShared?: boolean
    pendingGraceMs?: number
    title?: string
  } = {},
): Promise<AcquireLeaseResult> {
  const filePath = leaseFilePath(root, projectPath)
  const readonly = options.readonly === true
  const allowShared = options.allowShared === true
  const pendingGraceMs = Math.max(0, options.pendingGraceMs ?? DEFAULT_PENDING_META_GRACE_MS)
  const title =
    options.title !== undefined && options.title.length > 0 ? options.title : undefined

  return withLeaseFileLock(filePath, async () => {
    const existing = await readLeaseFile(filePath)
    const { alive, activeDetails, changed } = await pruneDeadHolders(root, existing?.holders ?? [])

    const alreadyIdx = alive.findIndex(h => h.chatId === chatId)
    if (alreadyIdx >= 0) {
      if (changed) {
        await writeJsonAtomic(filePath, { projectPath, holders: alive })
      }
      return { acquired: true, holders: activeDetails }
    }

    const activeWriters = alive.filter(h => !h.readonly)
    if (!readonly && !allowShared && activeWriters.length > 0) {
      const writerDetails = activeDetails.filter(d => !d.readonly)
      if (changed) {
        await writeJsonAtomic(filePath, { projectPath, holders: alive })
      }
      return { acquired: false, holders: writerDetails }
    }

    const nowMs = Date.now()
    const next: WorkspaceLeaseHolder[] = [
      ...alive,
      {
        chatId,
        readonly,
        ...(allowShared ? { shared: true } : {}),
        acquiredAt: new Date(nowMs).toISOString(),
        pid: process.pid,
        pendingUntil: new Date(nowMs + pendingGraceMs).toISOString(),
        ...(title !== undefined ? { title } : {}),
      },
    ]
    await writeJsonAtomic(filePath, { projectPath, holders: next })
    return { acquired: true, holders: activeDetails }
  })
}

/**
 * 将已持有（或缺失）租约的 `inplace` Task 原子升级为独占写租约（`readonly: false`）。
 * 若存在其他活跃写者且未显式允许共享，抛出 `ChatOpError('CONFLICT', 'INPLACE_LOCKED:...')`。
 */
export async function upgradeInplaceLeaseToWrite(
  root: string,
  projectPath: string,
  chatId: string,
  options: { allowShared?: boolean } = {},
): Promise<void> {
  const filePath = leaseFilePath(root, projectPath)
  const allowShared = options.allowShared === true

  await withLeaseFileLock(filePath, async () => {
    const existing = await readLeaseFile(filePath)
    const { alive, activeDetails, changed } = await pruneDeadHolders(root, existing?.holders ?? [])

    const alreadyIdx = alive.findIndex(h => h.chatId === chatId)
    if (alreadyIdx >= 0 && !alive[alreadyIdx]!.readonly) {
      if (changed) {
        await writeJsonAtomic(filePath, { projectPath, holders: alive })
      }
      return
    }

    const otherWriters = alive.filter(h => h.chatId !== chatId && !h.readonly)
    if (!allowShared && otherWriters.length > 0) {
      if (changed) {
        await writeJsonAtomic(filePath, { projectPath, holders: alive })
      }
      const writerDetail = activeDetails.find(d => d.chatId === otherWriters[0]!.chatId)
      const holderId = writerDetail?.chatId ?? otherWriters[0]!.chatId
      const holderTitle = writerDetail?.title ?? holderId
      throw new ChatOpError('CONFLICT', `INPLACE_LOCKED:${holderId}:${holderTitle}`)
    }

    const next: WorkspaceLeaseHolder[] =
      alreadyIdx >= 0
        ? alive.map((h, idx) =>
            idx === alreadyIdx
              ? {
                  ...h,
                  readonly: false,
                  ...(allowShared ? { shared: true } : {}),
                }
              : h,
          )
        : [
            ...alive,
            {
              chatId,
              readonly: false,
              ...(allowShared ? { shared: true } : {}),
              acquiredAt: new Date().toISOString(),
            },
          ]
    await writeJsonAtomic(filePath, { projectPath, holders: next })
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

/**
 * 将已持有独占写租约的 `inplace` Task 原子降级为只读租约（`readonly: true`）。
 * 用于 Mission 串行非 Git `inplace` 阶段交接：Stage A 完成后释锁给 Stage B，同时保留 Stage A 只读待回收态。
 */
export async function downgradeInplaceLeaseToReadonly(
  root: string,
  projectPath: string,
  chatId: string,
): Promise<boolean> {
  const filePath = leaseFilePath(root, projectPath)
  return withLeaseFileLock(filePath, async () => {
    const existing = await readLeaseFile(filePath)
    if (existing === null) return false
    const { alive, changed } = await pruneDeadHolders(root, existing.holders)
    const idx = alive.findIndex(h => h.chatId === chatId)
    if (idx < 0) {
      if (changed) {
        if (alive.length === 0) {
          await rm(filePath, { force: true }).catch(() => {})
        } else {
          await writeJsonAtomic(filePath, { projectPath: existing.projectPath, holders: alive })
        }
      }
      return false
    }
    const target = alive[idx]!
    if (target.readonly) {
      if (changed) {
        await writeJsonAtomic(filePath, { projectPath: existing.projectPath, holders: alive })
      }
      return true
    }
    const next: WorkspaceLeaseHolder[] = alive.map((h, i) =>
      i === idx ? { chatId: h.chatId, readonly: true, acquiredAt: h.acquiredAt } : h,
    )
    await writeJsonAtomic(filePath, { projectPath: existing.projectPath, holders: next })
    return true
  })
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
  return withLeaseFileLock(filePath, async () => {
    const existing = await readLeaseFile(filePath)
    if (existing === null || existing.holders.length === 0) return []
    const { alive, activeDetails, changed } = await pruneDeadHolders(root, existing.holders)
    if (changed) {
      if (alive.length === 0) {
        await rm(filePath, { force: true }).catch(() => {})
      } else {
        await writeJsonAtomic(filePath, { projectPath: existing.projectPath, holders: alive })
      }
    }
    return activeDetails
  })
}
