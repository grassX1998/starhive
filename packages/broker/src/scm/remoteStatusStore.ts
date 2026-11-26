import { readFile } from 'node:fs/promises'

import { taskRemoteStatusSchema, type TaskRemoteStatus } from '@starhive/protocol'

import { chatPaths, ensureChatDir, writeJsonAtomic } from '../chat/storage/paths.js'
import { normalizeIsoUtcTimestamp } from './monitorUtils.js'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeStoredTimestampField(obj: Record<string, unknown>, key: string): void {
  if (!(key in obj) || obj[key] === undefined) return
  const normalized = normalizeIsoUtcTimestamp(obj[key])
  if (normalized !== undefined) {
    obj[key] = normalized
  } else {
    delete obj[key]
  }
}

/** 兼容读取升级前已落盘的带时区偏移（如 `+08:00`）时间戳，避免解析失败返回 null。 */
function normalizeRawRemoteStatus(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw
  const copy: Record<string, unknown> = { ...raw }
  normalizeStoredTimestampField(copy, 'syncedAt')
  normalizeStoredTimestampField(copy, 'rateLimitedUntil')
  if (isPlainRecord(copy.pr)) {
    const prCopy: Record<string, unknown> = { ...copy.pr }
    normalizeStoredTimestampField(prCopy, 'mergedAt')
    normalizeStoredTimestampField(prCopy, 'updatedAt')
    copy.pr = prCopy
  }
  if (isPlainRecord(copy.delivery)) {
    const deliveryCopy: Record<string, unknown> = { ...copy.delivery }
    normalizeStoredTimestampField(deliveryCopy, 'startedAt')
    normalizeStoredTimestampField(deliveryCopy, 'updatedAt')
    copy.delivery = deliveryCopy
  }
  return copy
}

export async function readTaskRemoteStatus(
  brokerRoot: string,
  chatId: string,
): Promise<TaskRemoteStatus | null> {
  try {
    const raw = await readFile(chatPaths(brokerRoot, chatId).remoteStatusPath, 'utf8')
    const parsed = taskRemoteStatusSchema.safeParse(
      normalizeRawRemoteStatus(JSON.parse(raw) as unknown),
    )
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export async function writeTaskRemoteStatus(
  brokerRoot: string,
  chatId: string,
  status: TaskRemoteStatus,
): Promise<void> {
  const paths = await ensureChatDir(brokerRoot, chatId)
  await writeJsonAtomic(paths.remoteStatusPath, status)
}
