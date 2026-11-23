import { createHash, randomUUID } from 'node:crypto'
import { copyFile, link, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  MAX_CHAT_BLOB_BYTES,
  MAX_CHAT_BLOB_CHUNK_BYTES,
  MAX_CHAT_BLOBS_BYTES_PER_CHAT,
  type ChatBlobRef,
} from '@starhive/protocol'

import { ChatOpError } from '../errors.js'
import { chatPaths, ensureChatDir } from './paths.js'

/** `<chatDir>/blobs/index.jsonl` 的一行：按对话授权，知道 sha256 不等于能读。 */
export interface ChatBlobIndexEntry {
  blobId: string
  sha256: string
  bytes: number
  mime: string
  seq?: number
  requestId?: string
}

export interface ChatBlobLimits {
  maxBlobBytes: number
  maxTotalBytes: number
}

const DEFAULT_CHAT_BLOB_LIMITS: ChatBlobLimits = {
  maxBlobBytes: MAX_CHAT_BLOB_BYTES,
  maxTotalBytes: MAX_CHAT_BLOBS_BYTES_PER_CHAT,
}

/** 配额判定（纯函数，便于用小阈值测试）：'blob-too-large' | 'chat-quota-exceeded' | null。 */
export function blobQuotaViolation(
  newBytes: number,
  existingUniqueBytes: number,
  limits: ChatBlobLimits = DEFAULT_CHAT_BLOB_LIMITS,
): 'blob-too-large' | 'chat-quota-exceeded' | null {
  if (newBytes > limits.maxBlobBytes) return 'blob-too-large'
  if (existingUniqueBytes + newBytes > limits.maxTotalBytes) return 'chat-quota-exceeded'
  return null
}

function parseBlobIndexLine(line: string): ChatBlobIndexEntry | null {
  let raw: unknown
  try {
    raw = JSON.parse(line) as unknown
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (
    typeof record.blobId !== 'string' ||
    record.blobId.length === 0 ||
    typeof record.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(record.sha256) ||
    typeof record.bytes !== 'number' ||
    !Number.isSafeInteger(record.bytes) ||
    record.bytes < 0 ||
    typeof record.mime !== 'string' ||
    record.mime.length === 0
  ) {
    return null
  }
  const entry: ChatBlobIndexEntry = {
    blobId: record.blobId,
    sha256: record.sha256,
    bytes: record.bytes,
    mime: record.mime,
  }
  if (typeof record.seq === 'number' && Number.isSafeInteger(record.seq)) entry.seq = record.seq
  if (typeof record.requestId === 'string' && record.requestId.length > 0) {
    entry.requestId = record.requestId
  }
  return entry
}

export async function readChatBlobIndex(root: string, chatId: string): Promise<ChatBlobIndexEntry[]> {
  let text: string
  try {
    text = await readFile(chatPaths(root, chatId).blobsIndexPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const entries: ChatBlobIndexEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    const entry = parseBlobIndexLine(line)
    if (entry !== null) entries.push(entry)
  }
  return entries
}

function uniqueBlobBytes(entries: readonly ChatBlobIndexEntry[]): number {
  const seen = new Map<string, number>()
  for (const entry of entries) seen.set(entry.sha256, entry.bytes)
  let total = 0
  for (const bytes of seen.values()) total += bytes
  return total
}

/**
 * 写入一个内容寻址 blob：`blobs/<sha256>`（0600）+ `blobs/index.jsonl` 一行。
 * 同 sha256 已存在时复用其文件与 blobId，不重复计费。配额不足时抛
 * `ChatOpError('BAD_REQUEST')`。
 */
export async function putChatBlob(
  root: string,
  chatId: string,
  bytes: Uint8Array,
  mime: string,
  source: { seq?: number; requestId?: string } = {},
  limits: ChatBlobLimits = DEFAULT_CHAT_BLOB_LIMITS,
): Promise<ChatBlobRef> {
  if (mime.length === 0 || mime.length > 200) {
    throw new ChatOpError('BAD_REQUEST', 'blob mime 必须为 1..200 字符')
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const paths = chatPaths(root, chatId)
  const entries = await readChatBlobIndex(root, chatId)
  const existing = entries.find(entry => entry.sha256 === sha256)
  if (existing !== undefined) {
    return { blobId: existing.blobId, bytes: existing.bytes, sha256, mime: existing.mime }
  }

  const violation = blobQuotaViolation(bytes.byteLength, uniqueBlobBytes(entries), limits)
  if (violation === 'blob-too-large') {
    throw new ChatOpError('BAD_REQUEST', `单个 blob 超过上限 ${limits.maxBlobBytes} 字节`)
  }
  if (violation === 'chat-quota-exceeded') {
    throw new ChatOpError('BAD_REQUEST', `对话 blob 总量超过上限 ${limits.maxTotalBytes} 字节`)
  }

  await mkdir(paths.blobsDir, { recursive: true, mode: 0o700 })
  const blobPath = join(paths.blobsDir, sha256)
  try {
    await stat(blobPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    // 内容寻址：临时名 + rename，写失败不会留下半截文件。
    const temp = `${blobPath}.tmp-${process.pid}-${randomUUID()}`
    await writeFile(temp, bytes, { mode: 0o600 })
    await rename(temp, blobPath)
  }

  const blobId = `bl${randomUUID().replace(/-/g, '')}`
  const entry: ChatBlobIndexEntry = {
    blobId,
    sha256,
    bytes: bytes.byteLength,
    mime,
    ...(source.seq !== undefined ? { seq: source.seq } : {}),
    ...(source.requestId !== undefined ? { requestId: source.requestId } : {}),
  }
  const handle = await open(paths.blobsIndexPath, 'a', 0o600)
  try {
    await handle.write(`${JSON.stringify(entry)}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
  return { blobId, bytes: bytes.byteLength, sha256, mime }
}

/**
 * 读取 blob 分块。只接受本对话 index 里的 blobId；offset 越界或单块超限返回
 * `BAD_REQUEST`，未知 blobId 返回 `NOT_FOUND`。
 */
export async function readChatBlobChunk(
  root: string,
  chatId: string,
  blobId: string,
  offset: number,
  length: number,
): Promise<{ data: Buffer; eof: boolean }> {
  const entry = (await readChatBlobIndex(root, chatId)).find(item => item.blobId === blobId)
  if (entry === undefined) throw new ChatOpError('NOT_FOUND', `blob 不存在：${blobId}`)
  const blobPath = join(chatPaths(root, chatId).blobsDir, entry.sha256)
  const handle = await open(blobPath, 'r')
  try {
    const { size } = await handle.stat()
    if (offset > size) throw new ChatOpError('BAD_REQUEST', `blob offset 越界：${offset} > ${size}`)
    const requested = Math.min(length, MAX_CHAT_BLOB_CHUNK_BYTES)
    const end = Math.min(offset + requested, size)
    const data = Buffer.alloc(end - offset)
    if (data.length > 0) await handle.read(data, 0, data.length, offset)
    return { data, eof: end >= size }
  } finally {
    await handle.close()
  }
}

/**
 * fork 继承 blob（V3）：在子 chat 对外可见之前，把父 chat 的全部 blob 硬链接
 * （跨文件系统 EXDEV 时退回复制）进子 chat 的 blobs/ 并写入子 chat 的 index.jsonl。
 */
export async function inheritChatBlobs(
  root: string,
  parentChatId: string,
  childChatId: string,
): Promise<void> {
  const entries = await readChatBlobIndex(root, parentChatId)
  if (entries.length === 0) return
  const parentPaths = chatPaths(root, parentChatId)
  const childPaths = await ensureChatDir(root, childChatId)
  await mkdir(childPaths.blobsDir, { recursive: true, mode: 0o700 })
  const linked = new Set<string>()
  for (const entry of entries) {
    if (linked.has(entry.sha256)) continue
    linked.add(entry.sha256)
    const src = join(parentPaths.blobsDir, entry.sha256)
    const dst = join(childPaths.blobsDir, entry.sha256)
    try {
      await link(src, dst)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') continue
      if (code === 'EXDEV') {
        await copyFile(src, dst)
        continue
      }
      if (code === 'ENOENT') continue
      throw error
    }
  }
  const handle = await open(childPaths.blobsIndexPath, 'w', 0o600)
  try {
    for (const entry of entries) {
      await handle.write(`${JSON.stringify(entry)}\n`)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
}
