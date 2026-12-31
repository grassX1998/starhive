import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

import {
  hostAgentTranscriptEntrySchema,
  type HostAgentTranscriptEntry,
} from '@starhive/protocol'

const TRANSCRIPT_TAIL_CHUNK_BYTES = 64 * 1024

/**
 * 尾部逆向分块扫描 JSONL transcript（按 0x0a 字节切分保证多字节 UTF-8 零截断）：
 * - 每解析出一条有效记录即回调 visitor；返回 true 立即停止读盘并关闭 fd；
 * - 忽略空行与损坏单行，与全量解析行为保持一致。
 */
export function scanTranscriptReverse(
  filePath: string,
  visitor: (entry: HostAgentTranscriptEntry) => boolean,
  chunkBytes = TRANSCRIPT_TAIL_CHUNK_BYTES,
): void {
  let fd: number
  try {
    fd = openSync(filePath, 'r')
  } catch {
    return
  }
  try {
    const size = fstatSync(fd).size
    if (size <= 0) return
    const step = Math.max(256, Math.floor(chunkBytes))
    let pos = size
    let remainder: Buffer = Buffer.alloc(0)

    const processLinesBlock = (block: Buffer): boolean => {
      if (block.length === 0) return false
      const lines = block.toString('utf8').split('\n')
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const trimmed = lines[i]!.trim()
        if (trimmed.length === 0) continue
        try {
          const parsed = hostAgentTranscriptEntrySchema.safeParse(JSON.parse(trimmed))
          if (!parsed.success) continue
          if (visitor(parsed.data)) return true
        } catch {
          // 忽略损坏单行，与全量解析行为保持一致
        }
      }
      return false
    }

    while (pos > 0) {
      const readSize = Math.min(step, pos)
      pos -= readSize
      const chunk = Buffer.allocUnsafe(readSize)
      let offset = 0
      while (offset < readSize) {
        const n = readSync(fd, chunk, offset, readSize - offset, pos + offset)
        if (n <= 0) break
        offset += n
      }
      const validChunk = offset === readSize ? chunk : chunk.subarray(0, offset)
      const combined = remainder.length > 0 ? Buffer.concat([validChunk, remainder]) : validChunk
      if (pos > 0) {
        const firstNl = combined.indexOf(0x0a)
        if (firstNl === -1) {
          remainder = combined
          continue
        }
        remainder = combined.subarray(0, firstNl)
        if (processLinesBlock(combined.subarray(firstNl + 1))) return
      } else {
        remainder = Buffer.alloc(0)
        if (processLinesBlock(combined)) return
      }
    }
    if (remainder.length > 0) {
      processLinesBlock(remainder)
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * 尾部逆向分块读取 JSONL transcript：
 * 支持默认尾读与 `beforeSeq` 向前翻页，遇到足够条数且确认更早仍有至少一条有效记录时立即停止读盘。
 */
export function readTranscriptTailPage(
  filePath: string,
  limit: number,
  beforeSeq?: number,
  chunkBytes = TRANSCRIPT_TAIL_CHUNK_BYTES,
  minAfterSeq = 0,
): { entries: HostAgentTranscriptEntry[]; hasMore: boolean } {
  const collectedRev: HostAgentTranscriptEntry[] = []
  let hasMore = false
  scanTranscriptReverse(
    filePath,
    entry => {
      if (entry.seq <= minAfterSeq) return true
      if (beforeSeq !== undefined && entry.seq >= beforeSeq) return false
      if (collectedRev.length < limit) {
        collectedRev.push(entry)
        return false
      }
      hasMore = true
      return true
    },
    chunkBytes,
  )
  return { entries: collectedRev.reverse(), hasMore }
}

/** 尾部逆向按 seq 精确查找单条记录（遇到 seq < targetSeq 立即提前停止）。 */
export function readTranscriptEntryBySeqFromFile(
  filePath: string,
  targetSeq: number,
  chunkBytes = TRANSCRIPT_TAIL_CHUNK_BYTES,
): HostAgentTranscriptEntry | null {
  let found: HostAgentTranscriptEntry | null = null
  scanTranscriptReverse(
    filePath,
    entry => {
      if (entry.seq === targetSeq) {
        found = entry
        return true
      }
      return entry.seq < targetSeq
    },
    chunkBytes,
  )
  return found
}

/** 尾部逆向查找 seq > minAfterSeq 的最新一条 assistant 回复（命中立即停止读盘，避免仅读尾页 8 条截断）。 */
export function readLatestAssistantTranscriptEntry(
  filePath: string,
  minAfterSeq = 0,
  chunkBytes = TRANSCRIPT_TAIL_CHUNK_BYTES,
): Extract<HostAgentTranscriptEntry, { kind: 'assistant' }> | null {
  let found: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }> | null = null
  scanTranscriptReverse(
    filePath,
    entry => {
      if (entry.seq <= minAfterSeq) return true
      if (entry.kind === 'assistant') {
        found = entry
        return true
      }
      return false
    },
    chunkBytes,
  )
  return found
}

/** 尾部逆向读取所有 seq > afterSeq 的记录（遇到 seq <= afterSeq 立即停止读盘）。 */
export function readTranscriptSinceSeqFromFile(
  filePath: string,
  afterSeq: number,
  limit?: number,
  chunkBytes = TRANSCRIPT_TAIL_CHUNK_BYTES,
): { entries: HostAgentTranscriptEntry[]; hasMore: boolean } {
  const collectedRev: HostAgentTranscriptEntry[] = []
  scanTranscriptReverse(
    filePath,
    entry => {
      if (entry.seq <= afterSeq) return true
      collectedRev.push(entry)
      return false
    },
    chunkBytes,
  )
  const ordered = collectedRev.reverse()
  if (limit === undefined) {
    return { entries: ordered, hasMore: false }
  }
  const slice = ordered.slice(0, limit)
  return { entries: slice, hasMore: ordered.length > slice.length }
}

/** 尾部逆向读取区间 [startSeq..endSeq] 的记录（遇到 seq < startSeq 立即停止读盘）。 */
export function readTranscriptRangeFromFile(
  filePath: string,
  startSeq: number,
  endSeq: number,
  chunkBytes = TRANSCRIPT_TAIL_CHUNK_BYTES,
): HostAgentTranscriptEntry[] {
  if (endSeq < startSeq) return []
  const collectedRev: HostAgentTranscriptEntry[] = []
  scanTranscriptReverse(
    filePath,
    entry => {
      if (entry.seq < startSeq) return true
      if (entry.seq <= endSeq) collectedRev.push(entry)
      return false
    },
    chunkBytes,
  )
  return collectedRev.reverse()
}

/** 尾部逆向读取以 aroundSeq 为中心的分页窗口（无需全量读盘，结果与全量定位完全等价）。 */
export function readTranscriptAroundSeqFromFile(
  filePath: string,
  aroundSeq: number,
  limit: number,
  chunkBytes = TRANSCRIPT_TAIL_CHUNK_BYTES,
  minAfterSeq = 0,
): { entries: HostAgentTranscriptEntry[]; hasMore: boolean } {
  const half = Math.floor(limit / 2)
  const afterOrAtRev: HostAgentTranscriptEntry[] = []
  const beforeRev: HostAgentTranscriptEntry[] = []
  let hasEarlierBeyondBefore = false

  scanTranscriptReverse(
    filePath,
    entry => {
      if (entry.seq <= minAfterSeq) return true
      if (entry.seq >= aroundSeq) {
        afterOrAtRev.push(entry)
        return false
      }
      // 当 afterOrAtRev 为空时，aroundSeq 超过最大 seq，退化为取尾部 limit 条；
      // 否则我们最多需要 limit - min(afterCount, limit - half) + 1 条更早记录以判断是否 hasMore。
      const maxBeforeNeeded =
        afterOrAtRev.length === 0
          ? limit
          : Math.max(half, limit - Math.min(afterOrAtRev.length, limit))
      if (beforeRev.length < maxBeforeNeeded) {
        beforeRev.push(entry)
        return false
      }
      hasEarlierBeyondBefore = true
      return true
    },
    chunkBytes,
  )

  const before = beforeRev.reverse()
  const afterOrAt = afterOrAtRev.reverse()
  if (afterOrAt.length === 0) {
    const tail = before.slice(-limit)
    const droppedFromBefore = before.length - tail.length
    return { entries: tail, hasMore: hasEarlierBeyondBefore || droppedFromBefore > 0 }
  }
  const combined = [...before, ...afterOrAt]
  const targetIdx = before.length
  const start = Math.max(0, targetIdx - half)
  const end = Math.min(combined.length, start + limit)
  const adjustedStart = Math.max(0, end - limit)
  return {
    entries: combined.slice(adjustedStart, end),
    hasMore: hasEarlierBeyondBefore || adjustedStart > 0,
  }
}

/** 计算从 `minSeq + 1` 起已被压缩段连续覆盖的最大 endSeq，供热路径跳过已压缩或已清空的历史原始行。 */
export function computeContiguousCompressedEndSeq(
  spans: ReadonlyArray<{ startSeq: number; endSeq: number }>,
  minSeq = 0,
): number {
  const floor = Math.max(0, Math.floor(minSeq))
  const relevant = spans
    .filter(s => s.endSeq > floor)
    .sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
  if (relevant.length === 0) return floor
  if (relevant[0]!.startSeq > floor + 1) return floor
  let coveredEnd = Math.max(floor, relevant[0]!.endSeq)
  for (let i = 1; i < relevant.length; i += 1) {
    const span = relevant[i]!
    if (span.startSeq <= coveredEnd + 1) {
      coveredEnd = Math.max(coveredEnd, span.endSeq)
    } else {
      break
    }
  }
  return coveredEnd
}
