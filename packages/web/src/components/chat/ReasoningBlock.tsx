import type { ChatBlobRef } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { BlobLoader } from './ToolBlobOutput'
import { useLazyBlob } from './useLazyBlob'

function LazyReasoningBody({
  textRef,
  loadBlob,
}: {
  textRef: ChatBlobRef
  loadBlob?: BlobLoader
}): ReactNode {
  const { status, start } = useLazyBlob(textRef, loadBlob, true)
  if (status.state === 'ready') {
    return <div className="creason-body">{status.text}</div>
  }
  if (status.state === 'error') {
    return (
      <div className="creason-body">
        <span>{CHAT_UI.toolOutputFailed}</span>{' '}
        <button type="button" className="btn sm" disabled={loadBlob === undefined} onClick={start}>
          {CHAT_UI.toolOutputRetry}
        </button>
      </div>
    )
  }
  const pct =
    status.state === 'loading' && status.total > 0
      ? Math.min(100, Math.round((status.received / status.total) * 100))
      : 0
  return (
    <div className="creason-body">
      <span className="spin" aria-hidden="true" /> {CHAT_UI.toolOutputLoading(pct)}
    </div>
  )
}

function LazyReasoningRound({
  entry,
  round,
  loadBlob,
}: {
  entry: ReasoningRoundEntry
  round: number
  loadBlob?: BlobLoader
}): ReactNode {
  const needsBlob = entry.text.trim() === '' && entry.textRef !== undefined
  const { status, start } = useLazyBlob(needsBlob ? entry.textRef : undefined, loadBlob, needsBlob)
  const roundSeconds =
    entry.durationMs === undefined ? undefined : Math.max(1, Math.round(entry.durationMs / 1000))

  return (
    <div className="creason-round">
      <div className="creason-round-h">
        {CHAT_UI.reasoningRoundLabel(round, roundSeconds, entry.draft)}
      </div>
      {!needsBlob ? (
        <div className="creason-round-text">{entry.text}</div>
      ) : status.state === 'ready' ? (
        <div className="creason-round-text">{status.text}</div>
      ) : status.state === 'error' ? (
        <div className="creason-round-text">
          <span>{CHAT_UI.toolOutputFailed}</span>{' '}
          <button type="button" className="btn sm" disabled={loadBlob === undefined} onClick={start}>
            {CHAT_UI.toolOutputRetry}
          </button>
        </div>
      ) : (
        <div className="creason-round-text">
          <span className="spin" aria-hidden="true" />{' '}
          {CHAT_UI.toolOutputLoading(
            status.state === 'loading' && status.total > 0
              ? Math.min(100, Math.round((status.received / status.total) * 100))
              : 0,
          )}
        </div>
      )}
    </div>
  )
}

/**
 * 思考块。`durationMs` 是协议 `reasoning.durationMs` 的占位；
 * 协议到位前由 MessageList 按增量到达时间估算。
 * 支持 `textRef`：默认保持折叠不请求 blob，点击展开后按需加载。
 */
export function ReasoningBlock({
  text,
  textRef,
  draft,
  durationMs,
  loadBlob,
  defaultOpen = false,
  onOpenChange,
}: {
  text: string
  textRef?: ChatBlobRef
  draft: boolean
  durationMs?: number
  loadBlob?: BlobLoader
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  const hasInlineText = text.trim() !== ''
  const hasContent = hasInlineText || textRef !== undefined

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

  if (!hasContent) {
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
        onClick={() =>
          setOpen(value => {
            const next = !value
            onOpenChange?.(next)
            return next
          })
        }
      >
        <Icon name="info" />
        <span className="creason-label">{label}</span>
        <span className="ccode-grow" />
        <Icon name="chev" className={open ? 'chev open' : 'chev'} />
      </button>
      {open ? (
        hasInlineText ? (
          <div className="creason-body">{text}</div>
        ) : textRef !== undefined ? (
          <LazyReasoningBody
            textRef={textRef}
            {...(loadBlob === undefined ? {} : { loadBlob })}
          />
        ) : null
      ) : null}
    </div>
  )
}

export interface ReasoningRoundEntry {
  id: string
  text: string
  textRef?: ChatBlobRef
  draft: boolean
  durationMs?: number
}

/**
 * 同一工作段内多轮思考的聚合上栏：
 * - 单轮直接退化为 ReasoningBlock，不显示冗余「1 轮」文案；
 * - 多轮合并展示总轮数与累计耗时，展开后再按轮次按需加载思考正文。
 */
export function ReasoningGroup({
  entries,
  loadBlob,
  defaultOpen = false,
  onOpenChange,
}: {
  entries: readonly ReasoningRoundEntry[]
  loadBlob?: BlobLoader
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  if (entries.length === 0) return null
  if (entries.length === 1) {
    const only = entries[0]!
    return (
      <ReasoningBlock
        text={only.text}
        {...(only.textRef === undefined ? {} : { textRef: only.textRef })}
        draft={only.draft}
        {...(only.durationMs === undefined ? {} : { durationMs: only.durationMs })}
        {...(loadBlob === undefined ? {} : { loadBlob })}
        defaultOpen={open}
        onOpenChange={next => {
          setOpen(next)
          onOpenChange?.(next)
        }}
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
  const expandableRounds = entries
    .map((entry, index) => ({ entry, round: index + 1 }))
    .filter(({ entry }) => entry.text.trim() !== '' || entry.textRef !== undefined)

  if (expandableRounds.length === 0) {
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
        onClick={() =>
          setOpen(value => {
            const next = !value
            onOpenChange?.(next)
            return next
          })
        }
      >
        {isDraft ? <span className="spin" aria-hidden="true" /> : <Icon name="info" />}
        <span className="creason-label">{label}</span>
        <span className="ccode-grow" />
        <Icon name="chev" className={open ? 'chev open' : 'chev'} />
      </button>
      {open ? (
        <div className="creason-body creason-rounds">
          {expandableRounds.map(({ entry, round }) => (
            <LazyReasoningRound
              key={entry.id}
              entry={entry}
              round={round}
              {...(loadBlob === undefined ? {} : { loadBlob })}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}
