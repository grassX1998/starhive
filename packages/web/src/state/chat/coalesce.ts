import type { ChatStreamEvent } from '@starhive/protocol'

export interface SequencedChatEvent {
  seq: number
  event: ChatStreamEvent
}

/**
 * 合并连续的 `text_delta` 或同 `blockId` 的 `reasoning_delta`，
 * 供 `batch-events` 与 `prepend-history` 共用，避免回放大量逐字增量时产生 O(N^2) 数组拷贝。
 */
export function coalesceStreamEvents(
  events: readonly SequencedChatEvent[],
  minExclusiveSeq = 0,
): SequencedChatEvent[] {
  const result: SequencedChatEvent[] = []
  for (let i = 0; i < events.length; i += 1) {
    const entry = events[i]
    if (entry === undefined) continue
    if (entry.event.type === 'text_delta' && entry.seq > minExclusiveSeq) {
      let text = entry.event.text
      let endSeq = entry.seq
      while (i + 1 < events.length) {
        const next = events[i + 1]
        if (next === undefined || next.event.type !== 'text_delta' || next.seq <= endSeq) break
        text += next.event.text
        endSeq = next.seq
        i += 1
      }
      result.push({ seq: endSeq, event: { type: 'text_delta', text } })
      continue
    }
    if (entry.event.type === 'reasoning_delta' && entry.seq > minExclusiveSeq) {
      let text = entry.event.text
      let endSeq = entry.seq
      const blockId = entry.event.blockId
      while (i + 1 < events.length) {
        const next = events[i + 1]
        if (
          next === undefined ||
          next.event.type !== 'reasoning_delta' ||
          next.event.blockId !== blockId ||
          next.seq <= endSeq
        ) {
          break
        }
        text += next.event.text
        endSeq = next.seq
        i += 1
      }
      result.push({
        seq: endSeq,
        event: {
          type: 'reasoning_delta',
          text,
          ...(blockId === undefined ? {} : { blockId }),
        },
      })
      continue
    }
    result.push(entry)
  }
  return result
}
