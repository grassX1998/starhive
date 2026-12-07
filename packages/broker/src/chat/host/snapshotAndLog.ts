import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { ChatMessage } from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { isHostLockConflict, type HostLockFile } from '../approvals.js'
import { ChatOpError } from '../errors.js'
import {
  HISTORY_PAGE_DEFAULT_BYTES,
  HISTORY_PAGE_DEFAULT_TURNS,
  buildChatSnapshot,
  buildChatSummary,
  chatLogSize,
  compactChatLog,
  ensureChatDir,
  readChatLog,
  readChatLogPage,
  unsupportedEventGap,
  type ChatMeta,
  type LoggedChatEvent,
  type ReconstructedChat,
} from '../log.js'
import {
  MAX_SNAPSHOT_REPLAY_BYTES,
  isRecord,
  type ChatReplayEvent,
  type ChatSnapshotResult,
} from '../wire.js'
import { HOST_LOCK_FILE } from './types.js'

export function hostLockPath(root: string, chatId: string): string {
  return join(root, 'state', 'chats', chatId, HOST_LOCK_FILE)
}

export async function readHostLock(root: string, chatId: string): Promise<HostLockFile | null> {
  try {
    const raw = JSON.parse(await readFile(hostLockPath(root, chatId), 'utf8')) as unknown
    if (!isRecord(raw)) return null
    if (typeof raw.pid !== 'number' || typeof raw.instance !== 'string') return null
    if (typeof raw.startedAt !== 'string') return null
    return { pid: raw.pid, instance: raw.instance, startedAt: raw.startedAt }
  } catch {
    return null
  }
}

export async function checkHostLock(
  root: string,
  chatId: string,
  freshLockMs: number,
  checkLock = true,
): Promise<void> {
  if (!checkLock) return
  const lock = await readHostLock(root, chatId)
  if (isHostLockConflict(lock, process.pid, Date.now(), freshLockMs)) {
    throw new Error(`another agent-host is alive for ${chatId}`)
  }
}

export async function writeHostLock(
  root: string,
  chatId: string,
  instance: string,
): Promise<void> {
  await ensureChatDir(root, chatId)
  const path = hostLockPath(root, chatId)
  const temp = `${path}.tmp-${process.pid}`
  const lock: HostLockFile = {
    pid: process.pid,
    instance,
    startedAt: new Date().toISOString(),
  }
  await writeFile(temp, `${JSON.stringify(lock)}\n`, { mode: 0o600 })
  await rename(temp, path)
}

export async function removeHostLock(
  root: string,
  chatId: string,
  logger: Logger,
): Promise<void> {
  try {
    await unlink(hostLockPath(root, chatId))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(`failed to remove host lock: ${(error as Error).message}`)
    }
  }
}

export async function maybeCompactChatLog(options: {
  root: string
  chatId: string
  meta: ChatMeta | null
  state: ReconstructedChat | null
  compactBytes?: number
}): Promise<ChatMeta | null> {
  const { root, chatId, meta, state } = options
  if (meta === null || state === null) return null
  // 读到未来格式时不压缩：旧形状快照会覆盖新版本写下的状态。
  if (state.unknownFormat) return null
  if (state.turnState !== 'idle' || state.runningTools.size > 0) return null
  const size = await chatLogSize(root, chatId)
  if (size < (options.compactBytes ?? 32 * 1024 * 1024)) return null
  return compactChatLog(root, meta, state)
}

export interface HostSnapshotContext {
  root: string
  chatId: string
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getLastSeq: () => number
  runInWriteBarrier: <T>(action: () => Promise<T>) => Promise<T>
  ensureAdapterCatalog: () => Promise<void>
  refreshStateMessageActions: () => void
  refreshMessageAction: (message: ChatMessage) => ChatMessage
}

/**
 * 回放数据与屏障一次性捕获。
 *
 * host 是日志唯一写者：这里在写屏障内同步读取，拿到的是截止 `replayTo` 的一致前缀，
 * 不会与自己的压缩（写快照 → 写 meta → 截断）交错，因此 manager 无需二次读盘。
 * 尾部事件超过 IPC 余量时改发快照（快照受消息预算约束，体积有界）。
 */
/** 快照阶段等待 adapter.catalog() 的软上限：避免引擎忙碌或冷启动卡住 chat.subscribe 首屏。 */
const SNAPSHOT_CATALOG_WAIT_MS = 250

async function waitForCatalogSoft(ensureAdapterCatalog: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      ensureAdapterCatalog().catch(() => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, SNAPSHOT_CATALOG_WAIT_MS)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function buildOpSnapshot(
  ctx: HostSnapshotContext,
  body: unknown,
): Promise<ChatSnapshotResult> {
  if (ctx.getMeta() === null || ctx.getState() === null) {
    throw new ChatOpError('INTERNAL', 'chat state missing')
  }
  const fromSeq =
    isRecord(body) && typeof body.fromSeq === 'number' && Number.isFinite(body.fromSeq)
      ? body.fromSeq
      : 0
  // 在进入写屏障前带软超时按需拉取 adapter.catalog()，既避免阻塞事件持久化 writeChain，又防止慢引擎卡住首屏。
  await waitForCatalogSoft(ctx.ensureAdapterCatalog)
  return ctx.runInWriteBarrier(async () => {
    ctx.refreshStateMessageActions()
    const meta = ctx.getMeta()
    const state = ctx.getState()
    if (meta === null || state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    const summary = buildChatSummary(meta, state, { hostAlive: true })
    const replayTo = ctx.getLastSeq()
    const snapshot = (): ChatSnapshotResult => ({
      summary,
      replayTo,
      // 快照代表「到当前 lastSeq 为止」的内存状态：标 baseSeq = lastSeq，
      // 这样 manager 不会再从旧 baseSeq 重放尾部（那会重复已含在快照里的内容）。
      snapshot: buildChatSnapshot(meta, state, { baseSeq: replayTo }),
    })
    const refreshEntry = (entry: LoggedChatEvent): ChatReplayEvent =>
      entry.event.type === 'message'
        ? {
            seq: entry.seq,
            event: {
              type: 'message',
              message: ctx.refreshMessageAction(entry.event.message),
            },
          }
        : entry
    const tailPageResult = async (): Promise<ChatSnapshotResult> => {
      const page = await readChatLogPage(ctx.root, ctx.chatId, {
        beforeSeq: replayTo + 1,
        minSeq: meta.baseSeq + 1,
        maxTurns: HISTORY_PAGE_DEFAULT_TURNS,
        maxBytes: HISTORY_PAGE_DEFAULT_BYTES,
      })
      const events: ChatReplayEvent[] = [
        ...page.events.map(refreshEntry),
        ...page.unknownSeqs.map(seq => ({ seq, event: unsupportedEventGap(seq) })),
      ]
      events.sort((left, right) => left.seq - right.seq)
      if (!page.hasMore || page.oldestSeq === undefined || page.oldestSeq <= meta.baseSeq + 1) {
        return { summary, replayTo, events }
      }
      // 只回放最近若干轮完整事件，并在前缘下发不含重复 messages 的状态边界快照；
      // 前端识别 baseSeq > 0 且 messages 为空时，可通过 chat.history 向上按页加载更早历史。
      const pageToolIds = new Set<string>()
      for (const entry of events) {
        if (entry.event.type === 'tool_call') pageToolIds.add(entry.event.id)
      }
      return {
        summary,
        replayTo,
        snapshot: buildChatSnapshot(meta, state, {
          baseSeq: page.oldestSeq - 1,
          omitMessages: true,
          excludeToolIds: pageToolIds,
        }),
        events,
      }
    }

    if (fromSeq < meta.baseSeq) return snapshot()
    // 已追平屏障：无需读盘（常见于重连时 fromSeq = lastSeq）。
    if (fromSeq >= replayTo) return { summary, replayTo, events: [] }
    // 从头订阅（首次打开或刷新页面）：优先逆向取尾部完整事件页，既快又不丢工具卡/改动/思考块。
    if (fromSeq === 0) {
      const size = await chatLogSize(ctx.root, ctx.chatId)
      if (size > HISTORY_PAGE_DEFAULT_BYTES) return tailPageResult()
    }

    const log = await readChatLog(ctx.root, ctx.chatId)
    const events: ChatReplayEvent[] = []
    let bytes = 0
    const push = (entry: ChatReplayEvent): boolean => {
      bytes += Buffer.byteLength(JSON.stringify(entry), 'utf8')
      if (bytes > MAX_SNAPSHOT_REPLAY_BYTES) return false
      events.push(entry)
      return true
    }
    for (const entry of log.events) {
      if (entry.seq <= fromSeq || entry.seq > replayTo) continue
      if (!push(refreshEntry(entry))) return tailPageResult()
    }
    // 未来格式事件在回放里以同 seq 的 gap 出现，保证 Web 端 seq 连续。
    for (const seq of log.unknownSeqs) {
      if (seq <= fromSeq || seq > replayTo) continue
      if (!push({ seq, event: unsupportedEventGap(seq) })) return tailPageResult()
    }
    events.sort((left, right) => left.seq - right.seq)
    return { summary, replayTo, events }
  })
}
