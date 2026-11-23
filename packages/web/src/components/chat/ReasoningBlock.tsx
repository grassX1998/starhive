import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

/**
 * 思考块。`durationMs` 是协议 `reasoning.durationMs` 的占位；
 * 协议到位前由 MessageList 按增量到达时间估算。没有正文时只显示标签、不可展开。
 */
export function ReasoningBlock({
  text,
  draft,
  durationMs,
}: {
  text: string
  draft: boolean
  durationMs?: number
}): ReactNode {
  const [open, setOpen] = useState(false)
  const hasText = text.trim() !== ''

  if (draft) {
    return (
      <div className="creason">
        <span className="creason-h">
          <span className="spin" aria-hidden="true" />
          {CHAT_UI.thinking}
        </span>
      </div>
    )
  }

  const seconds = durationMs === undefined ? undefined : Math.max(1, Math.round(durationMs / 1000))
  const label = seconds === undefined ? CHAT_UI.reasoning : CHAT_UI.reasoned(seconds)

  if (!hasText) {
    return (
      <div className="creason">
        <span className="creason-h">{label}</span>
      </div>
    )
  }

  return (
    <div className="creason">
      <button
        type="button"
        className="creason-h"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <Icon name="info" />
        <span className="creason-label">{label}</span>
        <span className="ccode-grow" />
        <Icon name="chev" className={open ? 'chev open' : 'chev'} />
      </button>
      {open ? <div className="creason-body">{text}</div> : null}
    </div>
  )
}

export interface ReasoningRoundEntry {
  id: string
  text: string
  draft: boolean
  durationMs?: number
}

/**
 * 同一工作段内多轮思考的聚合上栏：
 * - 单轮直接退化为 ReasoningBlock，不显示冗余「1 轮」文案；
 * - 多轮合并展示总轮数与累计耗时，展开后按轮次逐条查看。
 */
export function ReasoningGroup({ entries }: { entries: readonly ReasoningRoundEntry[] }): ReactNode {
  const [open, setOpen] = useState(false)
  if (entries.length === 0) return null
  if (entries.length === 1) {
    const only = entries[0]!
    return (
      <ReasoningBlock
        text={only.text}
        draft={only.draft}
        {...(only.durationMs === undefined ? {} : { durationMs: only.durationMs })}
      />
    )
  }

  const isDraft = entries.some(entry => entry.draft)
  let totalMs = 0
  let hasDuration = false
  for (const entry of entries) {
    if (entry.durationMs !== undefined) {
      totalMs += entry.durationMs
      hasDuration = true
    }
  }
  const totalSeconds = hasDuration ? Math.max(1, Math.round(totalMs / 1000)) : undefined
  const label = CHAT_UI.reasoningSummary(entries.length, totalSeconds, isDraft)
  const nonEmptyRounds = entries
    .map((entry, index) => ({ entry, round: index + 1 }))
    .filter(({ entry }) => entry.text.trim() !== '')

  if (nonEmptyRounds.length === 0) {
    return (
      <div className="creason creason-group">
        <span className="creason-h">
          {isDraft ? <span className="spin" aria-hidden="true" /> : <Icon name="info" />}
          <span className="creason-label">{label}</span>
        </span>
      </div>
    )
  }

  return (
    <div className="creason creason-group">
      <button
        type="button"
        className="creason-h"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        {isDraft ? <span className="spin" aria-hidden="true" /> : <Icon name="info" />}
        <span className="creason-label">{label}</span>
        <span className="ccode-grow" />
        <Icon name="chev" className={open ? 'chev open' : 'chev'} />
      </button>
      {open ? (
        <div className="creason-body creason-rounds">
          {nonEmptyRounds.map(({ entry, round }) => {
            const roundSeconds =
              entry.durationMs === undefined
                ? undefined
                : Math.max(1, Math.round(entry.durationMs / 1000))
            return (
              <div className="creason-round" key={entry.id}>
                <div className="creason-round-h">
                  {CHAT_UI.reasoningRoundLabel(round, roundSeconds, entry.draft)}
                </div>
                <div className="creason-round-text">{entry.text}</div>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
