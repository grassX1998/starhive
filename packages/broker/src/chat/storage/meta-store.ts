import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, readdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  CHAT_ENGINES, TASK_INTENTS, TASK_RECYCLE_POLICIES, chatWorktreeSchema, chatTaskWorkspaceSchema,
  isChatModeFor, isSystemEngine, linkedSubtaskRefSchema, parentTaskLinkSchema, taskOrchestratorRefSchema,
  type ChatEngine, type LinkedSubtaskRef, type TaskIntent, type TaskRecyclePolicy,
} from '@starhive/protocol'

import { KeyedLock } from '../shared/keyed-lock.js'
import {
  chatPaths,
  ensureChatDir,
  isWinTransientFsError,
  parseTaskGovernanceMetaFields,
  readRawObject,
  unlinkWithWinRetry,
  writeJsonAtomic,
  type ChatHostInstanceRecord,
  type ChatMeta,
} from './paths.js'

/** 进程内按目标路径串行化「读-改-写」，避免并发调用互相覆盖。 */
const metaWriteLock = new KeyedLock()

/** 当前异步调用链已持有的 metaPath 锁集合，支持同链可重入（例如 withChatMetaLock 内调 writeChatMeta）。 */
const heldMetaLocks = new AsyncLocalStorage<ReadonlySet<string>>()

/** 跨进程 meta 锁文件判定陈旧的阈值与等待超时（等待上限必须大于陈旧阈值，确保可触发陈旧锁回收）。 */
const META_LOCK_STALE_MS = 10_000
const META_LOCK_TIMEOUT_MS = 15_000

/** 进程内按 OpenCode fork 家族（`<root>::<familyRoot>`）串行化成员增删与目录清理（V10）。 */
const familyLock = new KeyedLock()

/** Broker 托管的 ChatMeta 字段列表：AgentHost 写盘绝不覆写这些字段，只从磁盘同步最新值。 */
const BROKER_OWNED_META_FIELDS = [
  'subtasks',
  'archived',
  'archiveReason',
  'worktree',
  'workspace',
  'parentTask',
  'orchestrator',
  'remoteIdempotencyKey',
  'kind',
  'taskKind',
  'projectPath',
  'configRev',
  'engineVersion',
  'authMode',
  'providerId',
  'title',
  'cronScout', 'cronActionMode', 'deliveryOverride', 'triggerOrigin', 'notifyOn', 'taskIntent', 'recyclePolicy', 'managedMissionId', 'pendingMissionStartAuth', 'missionId', 'findingMeta', 'blueprintRef', 'sourceTrust', 'taintSources', 'stagingDrafts',
] as const

export interface PersistHostMetaOptions {
  /**
   * AgentHost 写回 `title` 的策略：
   * - `preserve`（默认）：不覆写磁盘已有标题，防止覆盖 Broker 回退重命名；
   * - `if-unset`：仅当磁盘无标题（或为旧版分支占位标题）时写入（供引擎自动标题使用）；
   * - `overwrite`：显式覆盖磁盘标题（供 `opRename` 使用）。
   */
  readonly titlePolicy?: 'preserve' | 'if-unset' | 'overwrite'
}

export interface PatchChatMetaOptions {
  /** 显式从磁盘 meta.json 删除的可选键（如 `providerId`、`forkFrom`）。 */
  readonly unset?: readonly (keyof ChatMeta)[]
}

function metaLockPath(metaPath: string): string {
  return `${metaPath}.lock`
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

interface InspectedMetaLock {
  stale: boolean
  ownerToken?: string
}

async function inspectMetaLock(
  lockPath: string,
  staleMs: number,
): Promise<InspectedMetaLock | null> {
  try {
    const [info, raw] = await Promise.all([stat(lockPath), readFile(lockPath, 'utf8')])
    let ownerToken: string | undefined
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown; ownerToken?: unknown }
      if (typeof parsed.ownerToken === 'string' && parsed.ownerToken.length > 0) {
        ownerToken = parsed.ownerToken
      }
      if (
        typeof parsed.pid === 'number' &&
        Number.isSafeInteger(parsed.pid) &&
        parsed.pid > 0 &&
        parsed.pid !== process.pid &&
        !isPidAlive(parsed.pid)
      ) {
        return { stale: true, ...(ownerToken !== undefined ? { ownerToken } : {}) }
      }
    } catch {
      // 刚创建还未写完内容的锁文件不立刻判陈旧，交由 mtime 兜底。
    }
    return {
      stale: Date.now() - info.mtimeMs >= staleMs,
      ...(ownerToken !== undefined ? { ownerToken } : {}),
    }
  } catch (error) {
    // 锁文件已被持有者释放，立刻重试获取。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
}

async function reclaimStaleMetaLock(
  lockPath: string,
  expectedOwnerToken: string | undefined,
  staleMs: number,
): Promise<boolean> {
  const reclaimGuardPath = `${lockPath}.reclaim`
  try {
    const handle = await open(reclaimGuardPath, 'wx', 0o600)
    try {
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
        'utf8',
      )
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const guardState = await inspectMetaLock(reclaimGuardPath, staleMs)
      if (guardState?.stale === true) {
        await unlink(reclaimGuardPath).catch(() => undefined)
      }
    }
    return false
  }

  try {
    // 持有回收守卫后复查目标锁，避免在多竞争者同时检测到陈旧锁时误将新持有者的活锁 rename 移走。
    const rechecked = await inspectMetaLock(lockPath, staleMs)
    if (
      rechecked === null ||
      !rechecked.stale ||
      (expectedOwnerToken !== undefined && rechecked.ownerToken !== expectedOwnerToken)
    ) {
      return false
    }
    const stalePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`
    try {
      await rename(lockPath, stalePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      return false
    }
    const isolated = await inspectMetaLock(stalePath, staleMs)
    if (
      isolated !== null &&
      !isolated.stale &&
      (expectedOwnerToken === undefined || isolated.ownerToken !== expectedOwnerToken)
    ) {
      // 极端调度下 rename 碰巧移走了新持有者刚建的活锁：尝试原位无覆盖恢复后再清理隔离名。
      await link(stalePath, lockPath).catch(() => undefined)
    }
    await unlink(stalePath).catch(() => undefined)
    return true
  } finally {
    await unlink(reclaimGuardPath).catch(() => undefined)
  }
}

export async function acquireMetaFileLock(
  lockPath: string,
  options: { staleMs?: number; timeoutMs?: number } = {},
): Promise<() => Promise<void>> {
  const staleMs = options.staleMs ?? META_LOCK_STALE_MS
  const timeoutMs = options.timeoutMs ?? META_LOCK_TIMEOUT_MS
  const deadline = performance.now() + timeoutMs
  for (;;) {
    try {
      const ownerToken = `${process.pid}:${randomUUID()}`
      const handle = await open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, ownerToken, createdAt: Date.now() }),
          'utf8',
        )
      } finally {
        await handle.close()
      }
      return async () => {
        try {
          const raw = await readFile(lockPath, 'utf8')
          const parsed = JSON.parse(raw) as { ownerToken?: unknown }
          if (parsed.ownerToken !== ownerToken) return
        } catch {
          return
        }
        await unlinkWithWinRetry(lockPath)
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
        continue
      }
      if (code !== 'EEXIST') {
        if (!isWinTransientFsError(error) || performance.now() >= deadline) throw error
        await new Promise(resolve => setTimeout(resolve, 5 + Math.floor(Math.random() * 15)))
        continue
      }
      const inspected = await inspectMetaLock(lockPath, staleMs)
      if (inspected === null) continue
      if (inspected.stale) {
        const reclaimed = await reclaimStaleMetaLock(lockPath, inspected.ownerToken, staleMs)
        if (reclaimed) continue
      }
      if (performance.now() >= deadline) throw new Error(`timed out acquiring chat meta lock: ${lockPath}`)
      await new Promise(resolve => setTimeout(resolve, 5 + Math.floor(Math.random() * 15)))
    }
  }
}

async function withMetaPathLock<T>(metaPath: string, action: () => Promise<T>): Promise<T> {
  const held = heldMetaLocks.getStore()
  if (held?.has(metaPath) === true) {
    return action()
  }
  return metaWriteLock.run(metaPath, async () => {
    const release = await acquireMetaFileLock(metaLockPath(metaPath))
    const nextHeld = new Set(held)
    nextHeld.add(metaPath)
    try {
      return await heldMetaLocks.run(nextHeld, action)
    } finally {
      await release()
    }
  })
}

/**
 * 按 `(root, chatId)` 跨进程串行化 `meta.json` 读-改-写（进程内 KeyedLock + 磁盘原子锁文件），
 * 且支持同一异步调用链可重入，避免 Broker 与 AgentHost 并发写盘发生 Lost Update。
 */
export async function withChatMetaLock<T>(
  root: string,
  chatId: string,
  action: () => Promise<T>,
): Promise<T> {
  const paths = await ensureChatDir(root, chatId)
  return withMetaPathLock(paths.metaPath, action)
}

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
 * 读改写按 metaPath 跨进程串行化：并发调用（含 Broker 与 AgentHost 跨进程）的
 * 后者一定在前者落盘之后才读盘，不会用旧快照覆盖先写的字段。
 *
 * 引擎键互斥：系统引擎显式删掉磁盘上已有的 `engine`（合并不得把它带回），
 * 托管引擎删掉残留的 `engineExt`。
 */
export async function writeChatMeta(root: string, meta: ChatMeta): Promise<void> {
  const paths = await ensureChatDir(root, meta.chatId)
  await withMetaPathLock(paths.metaPath, async () => {
    const existing = await readRawObject(paths.metaPath)
    const serialized = serializeChatMeta(meta)
    const merged: Record<string, unknown> =
      existing === null ? serialized : { ...existing, ...serialized }
    if (isSystemEngine(meta.engine)) delete merged.engine
    else delete merged.engineExt
    await writeJsonAtomic(paths.metaPath, merged)
  })
}

/**
 * 按字段局部更新已存在的 `meta.json`（跨进程加锁读-改-写）。
 * 仅覆盖 `patch` 中显式提供的已定义键，并删除 `options.unset` 中指定的键，
 * 绝不回写调用方未改动的其他进程托管字段。
 */
export async function patchChatMeta(
  root: string,
  chatId: string,
  patch: Partial<Omit<ChatMeta, 'chatId' | 'engine'>>,
  options: PatchChatMetaOptions = {},
): Promise<ChatMeta | null> {
  const paths = await ensureChatDir(root, chatId)
  return withMetaPathLock(paths.metaPath, async () => {
    const existing = await readRawObject(paths.metaPath)
    if (existing === null) return null
    const merged: Record<string, unknown> = { ...existing }
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue
      if (
        key === 'updatedAt' &&
        typeof value === 'string' &&
        typeof merged.updatedAt === 'string' &&
        merged.updatedAt > value
      ) {
        continue
      }
      merged[key] = value
    }
    for (const key of options.unset ?? []) {
      delete merged[key]
    }
    await writeJsonAtomic(paths.metaPath, merged)
    return normalizeMeta(merged)
  })
}

/**
 * 将磁盘最新的 Broker 托管字段同步到内存 `ChatMeta`（不碰 AgentHost 自身维护的字段）。
 */
export function syncBrokerOwnedMeta(target: ChatMeta, latest: ChatMeta): void {
  const targetRecord = target as unknown as Record<string, unknown>
  const latestRecord = latest as unknown as Record<string, unknown>
  for (const field of BROKER_OWNED_META_FIELDS) {
    const value = latestRecord[field]
    if (value === undefined) {
      delete targetRecord[field]
    } else {
      targetRecord[field] = value
    }
  }
}

/**
 * AgentHost 专用持久化入口：仅向磁盘写入 AgentHost 拥有写所有权的字段，
 * 严禁将启动时缓存的旧 Broker 托管字段（`subtasks`、`archived`、`configRev` 等）覆盖回磁盘；
 * 返回落盘后的最新规范化 `ChatMeta` 以便调用方同步 Broker 字段。
 */
export async function persistHostChatMeta(
  root: string,
  hostMeta: ChatMeta,
  options: PersistHostMetaOptions = {},
): Promise<ChatMeta> {
  const paths = chatPaths(root, hostMeta.chatId)
  // 若对话目录/meta.json 已被 removeChatFiles 删除，禁止退出中的 AgentHost 幽灵重建。
  if ((await readRawObject(paths.metaPath)) === null) return hostMeta
  return withMetaPathLock(paths.metaPath, async () => {
    const existing = await readRawObject(paths.metaPath)
    if (existing === null) return hostMeta
    const merged: Record<string, unknown> = { ...existing }
    const existingBaseSeq = typeof existing.baseSeq === 'number' ? existing.baseSeq : 0
    merged.mode = hostMeta.mode
    merged.baseSeq = Math.max(existingBaseSeq, hostMeta.baseSeq)
    merged.hostInstances = hostMeta.hostInstances
    merged.pendingNativeConfirms = hostMeta.pendingNativeConfirms
    merged.updatedAt =
      typeof existing.updatedAt === 'string' && existing.updatedAt > hostMeta.updatedAt
        ? existing.updatedAt
        : hostMeta.updatedAt
    const titlePolicy = options.titlePolicy ?? 'preserve'
    if (hostMeta.title !== undefined) {
      if (titlePolicy === 'overwrite') {
        merged.title = hostMeta.title
      } else if (titlePolicy === 'if-unset') {
        const existingTitle = typeof existing.title === 'string' ? existing.title : undefined
        const existingBranch =
          typeof existing.worktree === 'object' &&
          existing.worktree !== null &&
          typeof (existing.worktree as Record<string, unknown>).branch === 'string'
            ? ((existing.worktree as Record<string, unknown>).branch as string)
            : undefined
        if (existingTitle === undefined || (existingBranch !== undefined && existingTitle === existingBranch)) {
          merged.title = hostMeta.title
        }
      } else if (typeof existing.title !== 'string') {
        merged.title = hostMeta.title
      }
    }
    if (hostMeta.closedAt !== undefined) merged.closedAt = hostMeta.closedAt
    if (hostMeta.resumeId !== undefined) merged.resumeId = hostMeta.resumeId
    if (hostMeta.familyRoot !== undefined) merged.familyRoot = hostMeta.familyRoot
    if (hostMeta.opRecords !== undefined) merged.opRecords = hostMeta.opRecords
    if (hostMeta.planFiles !== undefined) merged.planFiles = hostMeta.planFiles
    if (hostMeta.forkFrom !== undefined) merged.forkFrom = hostMeta.forkFrom
    else delete merged.forkFrom
    if (isSystemEngine(hostMeta.engine)) {
      merged.engineExt = hostMeta.engine
      delete merged.engine
    } else {
      merged.engine = hostMeta.engine
      delete merged.engineExt
    }
    await writeJsonAtomic(paths.metaPath, merged)
    return normalizeMeta(merged) ?? hostMeta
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
  const rawMode = record.mode as string
  const mode = !isChatModeFor(engine as ChatEngine, rawMode) ? (engine === 'dsh' ? 'default' : engine === 'omo' ? 'full-access' : rawMode) : rawMode
  const meta: ChatMeta = {
    chatId: record.chatId as string,
    engine: engine as ChatEngine,
    cwd: record.cwd as string,
    mode,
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
  if (record.taskKind === 'execution' || record.taskKind === 'orchestrator') meta.taskKind = record.taskKind
  if (typeof record.taskIntent === 'string' && (TASK_INTENTS as readonly string[]).includes(record.taskIntent)) meta.taskIntent = record.taskIntent as TaskIntent
  if (typeof record.recyclePolicy === 'string' && (TASK_RECYCLE_POLICIES as readonly string[]).includes(record.recyclePolicy)) meta.recyclePolicy = record.recyclePolicy as TaskRecyclePolicy
  if (typeof record.projectPath === 'string' && record.projectPath.length > 0) {
    meta.projectPath = record.projectPath
  }
  if (record.worktree !== undefined) {
    const parsedWorktree = chatWorktreeSchema.safeParse(record.worktree)
    if (parsedWorktree.success) meta.worktree = parsedWorktree.data
  }
  if (record.workspace !== undefined) {
    const parsedWorkspace = chatTaskWorkspaceSchema.safeParse(record.workspace)
    if (parsedWorkspace.success) meta.workspace = parsedWorkspace.data
  }
  if (
    record.archiveReason === 'merged' ||
    record.archiveReason === 'completed' ||
    record.archiveReason === 'abandoned'
  ) {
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
  if (record.orchestrator !== undefined) {
    const parsedOrch = taskOrchestratorRefSchema.safeParse(record.orchestrator)
    if (parsedOrch.success) meta.orchestrator = parsedOrch.data
  }
  if (typeof record.remoteIdempotencyKey === 'string' && record.remoteIdempotencyKey.length > 0) {
    meta.remoteIdempotencyKey = record.remoteIdempotencyKey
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
  if (record.cronScout === true) meta.cronScout = true
  if (record.cronActionMode === 'plan' || record.cronActionMode === 'report_only' || record.cronActionMode === 'task') {
    meta.cronActionMode = record.cronActionMode
  } else if (record.cronActionMode === 'proposal') {
    meta.cronActionMode = 'plan'
  }
  if (record.notifyOn === 'terminal' || record.notifyOn === 'every_turn' || record.notifyOn === 'silent') meta.notifyOn = record.notifyOn
  if (record.deliveryOverride !== null && typeof record.deliveryOverride === 'object') meta.deliveryOverride = record.deliveryOverride as ChatMeta['deliveryOverride']
  if (record.triggerOrigin === 'local' || record.triggerOrigin === 'external') meta.triggerOrigin = record.triggerOrigin
  if (typeof record.managedMissionId === 'string' && record.managedMissionId.length > 0) meta.managedMissionId = record.managedMissionId
  if (typeof record.missionId === 'string' && record.missionId.length > 0) meta.missionId = record.missionId
  Object.assign(meta, parseTaskGovernanceMetaFields(record))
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
    let dirExists = true
    try {
      await stat(paths.dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') dirExists = false
      else throw error
    }
    const removeFiles = async (): Promise<void> => {
      for (const path of [
        paths.eventsPath,
        paths.snapshotPath,
        paths.metaPath,
        paths.anchorsPath,
        `${metaLockPath(paths.metaPath)}.evict`,
      ]) {
        try {
          await unlink(path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      await rm(paths.blobsDir, { recursive: true, force: true })
      await rm(paths.planDir, { recursive: true, force: true })
    }
    if (dirExists) {
      await withMetaPathLock(paths.metaPath, removeFiles)
    }

    // OpenCode fork 家族数据：只有当家族内已无任何成员（meta.json）时才清理 <familyRoot>/opencode/。
    const remaining = await listChatMetas(root)
    const familyStillActive = remaining.some(item => (item.familyRoot ?? item.chatId) === familyRoot)
    if (!familyStillActive) {
      await rm(opencodeFamilyDir(root, familyRoot), { recursive: true, force: true })
    }
  })
}
