import { createHash, randomBytes } from 'node:crypto'
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  isSystemEngine,
  usageLedgerRecordSchema,
  type UsageLedgerRecord,
  type UsageReportResponse,
} from '@starhive/protocol'

import { readChatMeta } from '../chat/storage/meta-store.js'
import { chatPaths } from '../chat/storage/paths.js'
import { silentLogger, type Logger } from '../log.js'

const DEFAULT_FLUSH_DEBOUNCE_MS = 500
const DEFAULT_MAX_BATCH_SIZE = 100
const DEFAULT_RETRY_MIN_MS = 2_000
const DEFAULT_RETRY_MAX_MS = 60_000
const MAX_BACKFILL_BYTES_PER_FILE = 64 * 1024 * 1024
const MAX_TOKEN_COUNT = 1_000_000_000

export interface UsageReporterOptions {
  root: string
  logger?: Logger
  canReport: () => boolean
  sendBatch: (records: UsageLedgerRecord[]) => Promise<UsageReportResponse>
  flushDebounceMs?: number
  maxBatchSize?: number
  retryMinMs?: number
  retryMaxMs?: number
}

export interface UsageReporter {
  record(entry: UsageLedgerRecord): void
  flush(): Promise<void>
  backfillOnce(): Promise<void>
  stop(): Promise<void>
  pendingCount(): number
}

function usageKey(chatId: string, seq: number): string {
  return `${chatId}\u0000${seq}`
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0
}

function clampUsageInt(value: number): number {
  return Math.min(MAX_TOKEN_COUNT, Math.max(0, Math.floor(value)))
}

function isNotConnectedUsageError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    if (String((error as { code?: unknown }).code) === 'BROKER_DISCONNECTED') return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /\bnot connected\b/i.test(msg)
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  await writeFile(tmp, content, { mode: 0o600 })
  await rename(tmp, filePath)
}

function parseBackfillLine(
  line: string,
  meta: {
    chatId: string
    cwd: string
    engine: UsageLedgerRecord['engine']
    authMode: UsageLedgerRecord['authMode']
    providerId?: string
    fallbackTs: string
  },
): UsageLedgerRecord | null {
  let raw: unknown
  try {
    raw = JSON.parse(line) as unknown
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const seq = typeof record.seq === 'number' && Number.isSafeInteger(record.seq) && record.seq > 0 ? record.seq : 0
  if (seq === 0) return null
  const event = record.event
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return null
  const eventObj = event as Record<string, unknown>
  if (eventObj.type !== 'usage') return null
  const turn = eventObj.turn
  if (typeof turn !== 'object' || turn === null || Array.isArray(turn)) return null
  const turnObj = turn as Record<string, unknown>

  const inputTokens = clampUsageInt(nonNegInt(turnObj.inputTokens))
  const outputTokens = clampUsageInt(nonNegInt(turnObj.outputTokens))
  const reasoningTokens = clampUsageInt(nonNegInt(turnObj.thinkingTokens ?? turnObj.reasoningTokens))
  const cacheReadTokens = clampUsageInt(nonNegInt(turnObj.cacheReadTokens))
  const cacheWriteTokens = clampUsageInt(nonNegInt(turnObj.cacheWriteTokens))
  const totalRaw = clampUsageInt(nonNegInt(turnObj.totalTokens))
  const totalTokens =
    totalRaw > 0
      ? totalRaw
      : clampUsageInt(inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens)

  const tsCandidate = typeof record.ts === 'string' && !Number.isNaN(Date.parse(record.ts)) ? record.ts : meta.fallbackTs
  const model =
    typeof eventObj.model === 'string' && eventObj.model.trim().length > 0
      ? eventObj.model.trim().slice(0, 200)
      : undefined
  const nativeCostUsd =
    typeof eventObj.costUsd === 'number' && Number.isFinite(eventObj.costUsd) && eventObj.costUsd >= 0
      ? eventObj.costUsd
      : undefined

  const candidate: UsageLedgerRecord = {
    chatId: meta.chatId,
    seq,
    ts: tsCandidate,
    cwd: meta.cwd,
    engine: meta.engine,
    authMode: meta.authMode,
    ...(meta.authMode === 'provider' && meta.providerId !== undefined ? { providerId: meta.providerId } : {}),
    ...(model !== undefined ? { model } : {}),
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(nativeCostUsd !== undefined ? { nativeCostUsd } : {}),
  }
  const validated = usageLedgerRecordSchema.safeParse(candidate)
  return validated.success ? validated.data : null
}

/**
 * Token 用量缓冲队列与一次性历史回补（usage.v1）。
 * - 实时记录追加入 `<root>/state/usage-spool.jsonl` 并防抖批量上报；
 * - 上报失败保留本地 spool 并指数退避重试，连接恢复后自动续传；
 * - 首次启动扫描 `<root>/state/chats/<chatId>/events.jsonl` 回补历史用量，成功后落 `.done` 标记。
 */
export function createUsageReporter(options: UsageReporterOptions): UsageReporter {
  const logger = options.logger ?? silentLogger
  const stateDir = join(options.root, 'state')
  const spoolPath = join(stateDir, 'usage-spool.jsonl')
  const donePath = join(stateDir, 'usage-backfill-v1.done')
  const flushDebounceMs = options.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS
  const maxBatchSize = Math.min(200, Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE))
  const retryMinMs = options.retryMinMs ?? DEFAULT_RETRY_MIN_MS
  const retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS

  const queue: UsageLedgerRecord[] = []
  const seenKeys = new Set<string>()
  let loaded = false
  let loadPromise: Promise<void> | null = null
  let diskChain: Promise<void> = Promise.resolve()
  let flushPromise: Promise<void> | null = null
  let backfillPromise: Promise<void> | null = null
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let retryDelayMs = retryMinMs
  let stopping = false

  async function ensureLoaded(): Promise<void> {
    if (loaded) return
    if (loadPromise !== null) return loadPromise
    loadPromise = (async () => {
      try {
        const text = await readFile(spoolPath, 'utf8')
        const existing: UsageLedgerRecord[] = []
        for (const line of text.split('\n')) {
          const trimmed = line.trim()
          if (trimmed.length === 0) continue
          try {
            const parsed = usageLedgerRecordSchema.safeParse(JSON.parse(trimmed) as unknown)
            if (!parsed.success) continue
            const key = usageKey(parsed.data.chatId, parsed.data.seq)
            if (seenKeys.has(key)) continue
            seenKeys.add(key)
            existing.push(parsed.data)
          } catch {
            // ignore corrupted line
          }
        }
        // 已落盘的旧记录排在本次启动后内存新增的记录之前。
        if (existing.length > 0) queue.unshift(...existing)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.warn(`failed to load usage spool: ${String(error)}`)
        }
      } finally {
        loaded = true
      }
    })()
    return loadPromise
  }

  function scheduleFlush(delayMs = flushDebounceMs): void {
    if (stopping || flushTimer !== null || !options.canReport() || queue.length === 0) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      void flush()
    }, delayMs)
    flushTimer.unref?.()
  }

  function enqueueDiskAppend(line: string): void {
    diskChain = diskChain
      .then(async () => {
        await mkdir(stateDir, { recursive: true, mode: 0o700 })
        await appendFile(spoolPath, `${line}\n`, { mode: 0o600 })
      })
      .catch(error => {
        logger.warn(`usage spool append failed: ${String(error)}`)
      })
  }

  function enqueueDiskRewrite(): Promise<void> {
    const content = queue.map(item => JSON.stringify(item)).join('\n')
    const nextContent = content.length > 0 ? `${content}\n` : ''
    diskChain = diskChain
      .then(async () => {
        await writeFileAtomic(spoolPath, nextContent)
      })
      .catch(error => {
        logger.warn(`usage spool rewrite failed: ${String(error)}`)
      })
    return diskChain
  }

  function record(entry: UsageLedgerRecord): void {
    if (stopping) return
    const parsed = usageLedgerRecordSchema.safeParse(entry)
    if (!parsed.success) return
    const key = usageKey(parsed.data.chatId, parsed.data.seq)
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    queue.push(parsed.data)
    enqueueDiskAppend(JSON.stringify(parsed.data))
    scheduleFlush()
  }

  async function flush(): Promise<void> {
    if (stopping) return
    if (flushPromise !== null) return flushPromise
    flushPromise = (async () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      await ensureLoaded()
      await diskChain
      while (!stopping && options.canReport() && queue.length > 0) {
        const batch = queue.slice(0, maxBatchSize)
        try {
          await options.sendBatch(batch)
          queue.splice(0, batch.length)
          await enqueueDiskRewrite()
          retryDelayMs = retryMinMs
        } catch (error) {
          if (!isNotConnectedUsageError(error)) {
            logger.warn(`usage batch report failed: ${String(error)}`)
          }
          if (!stopping && options.canReport() && queue.length > 0) {
            const delay = retryDelayMs
            retryDelayMs = Math.min(retryMaxMs, retryDelayMs * 2)
            scheduleFlush(delay)
          }
          break
        }
      }
    })().finally(() => {
      flushPromise = null
    })
    return flushPromise
  }

  async function backfillOnce(): Promise<void> {
    if (stopping) return
    if (backfillPromise !== null) return backfillPromise
    backfillPromise = (async () => {
      await ensureLoaded()
      const alreadyDone = await stat(donePath).then(
        () => true,
        () => false,
      )
      if (alreadyDone) return

      const chatsDir = join(stateDir, 'chats')
      let entries
      try {
        entries = await readdir(chatsDir, { withFileTypes: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          await writeFileAtomic(
            donePath,
            `${JSON.stringify({ completedAt: new Date().toISOString(), count: 0 })}\n`,
          )
          return
        }
        throw error
      }

      let addedCount = 0
      for (const dirEntry of entries) {
        if (stopping) return
        if (!dirEntry.isDirectory()) continue
        const chatId = dirEntry.name
        const meta = await readChatMeta(options.root, chatId)
        if (meta === null) continue
        const eventsFile = chatPaths(options.root, chatId).eventsPath
        let size = 0
        try {
          size = (await stat(eventsFile)).size
        } catch {
          continue
        }
        if (size === 0 || size > MAX_BACKFILL_BYTES_PER_FILE) continue
        let content: string
        try {
          content = await readFile(eventsFile, 'utf8')
        } catch {
          continue
        }
        const fallbackTs = !Number.isNaN(Date.parse(meta.updatedAt))
          ? meta.updatedAt
          : meta.createdAt
        const authMode: UsageLedgerRecord['authMode'] =
          meta.authMode ?? (isSystemEngine(meta.engine) ? 'subscription' : 'unknown')
        for (const line of content.split('\n')) {
          const trimmed = line.trim()
          if (trimmed.length === 0) continue
          const parsed = parseBackfillLine(trimmed, {
            chatId: meta.chatId,
            cwd: meta.cwd,
            engine: meta.engine,
            authMode,
            ...(meta.providerId !== undefined ? { providerId: meta.providerId } : {}),
            fallbackTs,
          })
          if (parsed === null) continue
          const key = usageKey(parsed.chatId, parsed.seq)
          if (seenKeys.has(key)) continue
          seenKeys.add(key)
          queue.push(parsed)
          addedCount += 1
        }
      }

      if (addedCount > 0) {
        await enqueueDiskRewrite()
      }
      if (stopping) return
      const digest = createHash('sha256')
        .update(`${addedCount}:${Date.now()}`)
        .digest('hex')
        .slice(0, 12)
      await writeFileAtomic(
        donePath,
        `${JSON.stringify({ completedAt: new Date().toISOString(), count: addedCount, digest })}\n`,
      )
      if (queue.length > 0 && options.canReport()) {
        void flush()
      }
    })().finally(() => {
      backfillPromise = null
    })
    return backfillPromise
  }

  async function stop(): Promise<void> {
    stopping = true
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    await Promise.allSettled([
      loadPromise ?? Promise.resolve(),
      backfillPromise ?? Promise.resolve(),
      flushPromise ?? Promise.resolve(),
      diskChain,
    ])
  }

  return {
    record,
    flush,
    backfillOnce,
    stop,
    pendingCount: () => queue.length,
  }
}
