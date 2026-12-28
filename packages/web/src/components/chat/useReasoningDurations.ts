import { useEffect, useRef, useState } from 'react'

import type { ChatItem } from '../../state/chatStore'

type ReasoningTiming = {
  start: number
  last: number
  trusted: boolean
  length: number
  ended: boolean
}

/**
 * 协议还没有 reasoning_end：用首次看到（或首个增量）到最后一个增量/结束的时间估算。
 * 从历史里一次性载入的思考块没有可观测的增量，不显示秒数。
 */
export function useReasoningDurations(items: readonly ChatItem[]): Record<string, number> {
  const timings = useRef(new Map<string, ReasoningTiming>())
  const [durations, setDurations] = useState<Record<string, number>>({})

  useEffect(() => {
    const now = Date.now()
    const tracked = timings.current
    const seen = new Set<string>()
    for (const item of items) {
      if (item.kind !== 'reasoning') continue
      seen.add(item.id)
      const timing = tracked.get(item.id)
      if (timing === undefined) {
        tracked.set(item.id, {
          start: now,
          last: now,
          trusted: item.draft,
          length: item.text.length,
          ended: !item.draft,
        })
        continue
      }
      if (item.text.length !== timing.length) {
        timing.length = item.text.length
        timing.last = now
        timing.trusted = true
      }
      if (!item.draft && !timing.ended) {
        timing.ended = true
        timing.last = now
      }
    }
    for (const id of tracked.keys()) {
      if (!seen.has(id)) tracked.delete(id)
    }
    setDurations(previous => {
      const next: Record<string, number> = {}
      let changed = false
      for (const [id, timing] of tracked) {
        if (timing.trusted) next[id] = Math.max(0, timing.last - timing.start)
        if (previous[id] !== next[id]) changed = true
      }
      if (Object.keys(previous).length !== Object.keys(next).length) changed = true
      return changed ? next : previous
    })
  }, [items])

  return durations
}
