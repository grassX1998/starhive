import { mkdir, readFile, readdir, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import {
  CHAT_ENGINES,
  chatWorktreeSchema,
  isSystemEngine,
  linkedSubtaskRefSchema,
  parentTaskLinkSchema,
  type ChatEngine,
  type LinkedSubtaskRef,
} from '@starhive/protocol'

import { KeyedLock } from '../shared/keyed-lock.js'
import {
  chatPaths,
  ensureChatDir,
  readRawObject,
  writeJsonAtomic,
  type ChatHostInstanceRecord,
  type ChatMeta,
} from './paths.js'

/** 进程内按目标路径串行化「读-改-写」，避免并发调用互相覆盖。 */
const metaWriteLock = new KeyedLock()

/** 进程内按 OpenCode fork 家族（`<root>::<familyRoot>`）串行化成员增删与目录清理（V10）。 */
const familyLock = new KeyedLock()

/**
 * meta 落盘形状（A4 broker 回滚保护）：系统引擎（agy）**不写** `engine` 键，改写
 * `engineExt`。旧 broker 的 normalizeMeta 因缺 `engine` 跳过该对话，不会在
 * `isChatModeFor` 上崩溃。三个托管引擎的形状不变。
 */
export function serializeChatMeta(meta: ChatMeta): Record<string, unknown> {
  if (!isSystemEngine(meta.engine)) return { ...meta }
  const { engine, ...rest } = meta
  return { ...rest, engineExt: engine }
}

/**
 * 写 meta。先读磁盘上的原始对象，再把已知字段覆盖上去，从而保留未来版本写入的
 * 未知字段——回滚到本版本后再升级，这些字段不会丢失。
 *
 * 读改写按 metaPath 串行化：并发调用（例如 host 内 engine_session 与 setMode）的
 * 后者一定在前者落盘之后才读盘，不会用旧快照覆盖先写的字段。
 *
 * 引擎键互斥：系统引擎显式删掉磁盘上已有的 `engine`（合并不得把它带回），
 * 托管引擎删掉残留的 `engineExt`。
 */
export async function writeChatMeta(root: string, meta: ChatMeta): Promise<void> {
  const paths = await ensureChatDir(root, meta.chatId)
  await metaWriteLock.run(paths.metaPath, async () => {
    const existing = await readRawObject(paths.metaPath)
    const serialized = serializeChatMeta(meta)
    const merged: Record<string, unknown> =
      existing === null ? serialized : { ...existing, ...serialized }
    if (isSystemEngine(meta.engine)) delete merged.engine
    else delete merged.engineExt
    await writeJsonAtomic(paths.metaPath, merged)
  })
}

export async function readChatMeta(root: string, chatId: string): Promise<ChatMeta | null> {
  try {
    const raw = await readFile(chatPaths(root, chatId).metaPath, 'utf8')
    return normalizeMeta(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

function normalizeMeta(value: unknown): ChatMeta | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const required = ['chatId', 'cwd', 'mode', 'createdAt', 'updatedAt']
  for (const key of required) {
    if (typeof record[key] !== 'string' || (record[key] as string).length === 0) return null
  }
  // A4：系统引擎写在 engineExt；只接受已知引擎（未知引擎的对话跳过）。
  const engine = record.engine ?? record.engineExt
  if (typeof engine !== 'string' || !(CHAT_ENGINES as readonly string[]).includes(engine)) {
    return null
  }
  const baseSeq = typeof record.baseSeq === 'number' ? record.baseSeq : 0
  const hostInstances = Array.isArray(record.hostInstances)
    ? record.hostInstances.filter((item): item is ChatHostInstanceRecord => {
        if (typeof item !== 'object' || item === null) return false
        const entry = item as Record<string, unknown>
        return typeof entry.instance === 'string' && typeof entry.startedAt === 'string'
      })
    : []
  const pendingNativeConfirms = Array.isArray(record.pendingNativeConfirms)
    ? record.pendingNativeConfirms.filter((item): item is string => typeof item === 'string')
    : []
  const meta: ChatMeta = {
    chatId: record.chatId as string,
    engine: engine as ChatEngine,
    cwd: record.cwd as string,
    mode: record.mode as string,
    createdAt: record.createdAt as string,
    updatedAt: record.updatedAt as string,
    configRev: typeof record.configRev === 'number' ? record.configRev : 0,
    baseSeq: Number.isSafeInteger(baseSeq) && baseSeq >= 0 ? baseSeq : 0,
    hostInstances,
    pendingNativeConfirms,
  }
  if (typeof record.title === 'string') meta.title = record.title
  if (typeof record.closedAt === 'string') meta.closedAt = record.closedAt
  if (typeof record.archived === 'boolean') meta.archived = record.archived
  if (record.kind === 'session' || record.kind === 'task') meta.kind = record.kind
  if (typeof record.projectPath === 'string' && record.projectPath.length > 0) {
    meta.projectPath = record.projectPath
  }
  if (record.worktree !== undefined) {
    const parsedWorktree = chatWorktreeSchema.safeParse(record.worktree)
    if (parsedWorktree.success) meta.worktree = parsedWorktree.data
  }
  if (record.archiveReason === 'merged' || record.archiveReason === 'abandoned') {
    meta.archiveReason = record.archiveReason
  }
  if (record.parentTask !== undefined) {
    const parsedParent = parentTaskLinkSchema.safeParse(record.parentTask)
    if (parsedParent.success) meta.parentTask = parsedParent.data
  }
  if (Array.isArray(record.subtasks)) {
    const parsedSubtasks: LinkedSubtaskRef[] = []
    for (const item of record.subtasks) {
      const parsedItem = linkedSubtaskRefSchema.safeParse(item)
      if (parsedItem.success) parsedSubtasks.push(parsedItem.data)
    }
    if (parsedSubtasks.length > 0) meta.subtasks = parsedSubtasks
  }
  if (typeof record.resumeId === 'string') meta.resumeId = record.resumeId
  if (typeof record.engineVersion === 'string') meta.engineVersion = record.engineVersion
  if (record.authMode === 'provider' || record.authMode === 'subscription') {
    meta.authMode = record.authMode
  }
  if (typeof record.providerId === 'string' && record.providerId.length > 0) {
    meta.providerId = record.providerId
  }
  if (typeof record.familyRoot === 'string' && record.familyRoot.length > 0) {
    meta.familyRoot = record.familyRoot
  }
  if (
    typeof record.forkFrom === 'object' &&
    record.forkFrom !== null &&
    !Array.isArray(record.forkFrom)
  ) {
    const forkObj = record.forkFrom as Record<string, unknown>
    if (typeof forkObj.resumeId === 'string' && forkObj.resumeId.length > 0) {
      meta.forkFrom = {
        resumeId: forkObj.resumeId,
        ...(typeof forkObj.prevUuid === 'string' ? { prevUuid: forkObj.prevUuid } : {}),
        ...(typeof forkObj.messageId === 'string' ? { messageId: forkObj.messageId } : {}),
      }
    }
  }
  if (
    typeof record.opRecords === 'object' &&
    record.opRecords !== null &&
    !Array.isArray(record.opRecords)
  ) {
    meta.opRecords = { ...(record.opRecords as Record<string, unknown>) }
  }
  if (Array.isArray(record.planFiles)) {
    const planFiles: string[] = []
    const seen = new Set<string>()
    for (const item of record.planFiles) {
      if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
        seen.add(item)
        planFiles.push(item)
        if (planFiles.length >= 32) break
      }
    }
    if (planFiles.length > 0) meta.planFiles = planFiles
  }
  return meta
}

export async function listChatMetas(root: string): Promise<ChatMeta[]> {
  const chatsDir = join(root, 'state', 'chats')
  let entries
  try {
    entries = await readdir(chatsDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const metas: ChatMeta[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const meta = await readChatMeta(root, entry.name)
    if (meta !== null) metas.push(meta)
  }
  return metas
}

export async function withFamilyLock<T>(
  root: string,
  familyRoot: string,
  action: () => Promise<T>,
): Promise<T> {
  return familyLock.run(`${root}::${familyRoot}`, action)
}

export function opencodeFamilyDir(root: string, familyRoot: string): string {
  return join(chatPaths(root, familyRoot).dir, 'opencode')
}

export async function ensureOpencodeFamilyDir(root: string, familyRoot: string): Promise<string> {
  const dir = opencodeFamilyDir(root, familyRoot)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await Promise.all(
    ['config', 'data', 'state', 'cache'].map(sub =>
      mkdir(join(dir, sub), { recursive: true, mode: 0o700 }),
    ),
  )
  return dir
}

export async function removeChatFiles(root: string, chatId: string): Promise<void> {
  const meta = await readChatMeta(root, chatId)
  const familyRoot = meta?.familyRoot ?? chatId
  await withFamilyLock(root, familyRoot, async () => {
    const paths = chatPaths(root, chatId)
    for (const path of [paths.eventsPath, paths.snapshotPath, paths.metaPath, paths.anchorsPath]) {
      try {
        await unlink(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    await rm(paths.blobsDir, { recursive: true, force: true })
    await rm(paths.planDir, { recursive: true, force: true })

    // OpenCode fork 家族数据：只有当家族内已无任何成员（meta.json）时才清理 <familyRoot>/opencode/。
    const remaining = await listChatMetas(root)
    const familyStillActive = remaining.some(item => (item.familyRoot ?? item.chatId) === familyRoot)
    if (!familyStillActive) {
      await rm(opencodeFamilyDir(root, familyRoot), { recursive: true, force: true })
    }
  })
}
