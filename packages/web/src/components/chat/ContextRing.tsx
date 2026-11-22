import type { ChatUsageState } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { formatTokenCount } from './formatTokens'

export interface ContextRingProps {
  usage?: ChatUsageState
  /** catalog 里当前模型的 contextWindow；usage.context.limitTokens 优先。 */
  contextLimit?: number
  /** chat.v3 第三批：是否支持主动压缩（catalog.features 含 compact）。 */
  canCompact?: boolean
  compacting?: boolean
  onCompact?: () => void
}

function toneFor(percent: number | undefined): 'warn' | 'err' | '' {
  if (percent === undefined) return ''
  if (percent > 80) return 'err'
  if (percent >= 50) return 'warn'
  return ''
}

/** 上下文环：<50% 只画环不显示数字；上限未知时只显示 token 数；点开是详情。 */
export function ContextRing({
  usage,
  contextLimit,
  canCompact,
  compacting,
  onCompact,
}: ContextRingProps): ReactNode {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const used = usage?.context?.usedTokens

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent): void => {
      if (wrapRef.current?.contains(event.target as Node) === true) return
      setOpen(false)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  if (used === undefined || used === 0) return null

  const limit = usage?.context?.limitTokens ?? contextLimit
  const known = limit !== undefined && limit > 0
  const percent = known ? Math.min(100, Math.round((used / limit) * 100)) : undefined
  const tone = toneFor(percent)
  const turn = usage?.turn

  return (
    <div className="cpop-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`cpill cctx${tone === '' ? '' : ` ${tone}`}`}
        title={known ? CHAT_UI.contextUsage(percent ?? 0) : CHAT_UI.contextLimitUnknown}
        aria-label={CHAT_UI.contextTitle}
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        {known ? (
          <>
            <span className="cring" aria-hidden="true">
              <i style={{ background: `conic-gradient(currentColor ${percent ?? 0}%, var(--line) 0)` }} />
            </span>
            {percent !== undefined && percent >= 50 ? <span className="cring-t">{percent}%</span> : null}
          </>
        ) : (
          <span className="cring-t">{formatTokenCount(used)} tokens</span>
        )}
      </button>
      {open ? (
        <div className="menu cpop cctx-pop" role="dialog" aria-label={CHAT_UI.contextTitle}>
          <div className="mg">{CHAT_UI.contextTitle}</div>
          <div className="ctx-summary">
            <b>{known ? CHAT_UI.contextUsage(percent ?? 0) : CHAT_UI.contextUsageUnknown(formatTokenCount(used))}</b>
            <small>
              {known
                ? CHAT_UI.contextLimitKnown(formatTokenCount(used), formatTokenCount(limit))
                : CHAT_UI.contextLimitUnknown}
            </small>
          </div>
          {known ? (
            <div className="cbigbar" aria-hidden="true">
              <i style={{ width: `${percent ?? 0}%` }} />
            </div>
          ) : null}
          <dl className="cstat">
            <dt>{CHAT_UI.contextInput}</dt>
            <dd>{tokenText(turn?.inputTokens)}</dd>
            <dt>{CHAT_UI.contextOutput}</dt>
            <dd>{tokenText(turn?.outputTokens)}</dd>
            <dt>{CHAT_UI.contextThinking}</dt>
            <dd>{tokenText(turn?.thinkingTokens)}</dd>
            <dt>{CHAT_UI.contextCacheRead}</dt>
            <dd>{tokenText(turn?.cacheReadTokens)}</dd>
            <dt>{CHAT_UI.contextCacheWrite}</dt>
            <dd>{tokenText(turn?.cacheWriteTokens)}</dd>
            <dt>{CHAT_UI.contextCost}</dt>
            <dd>{usage?.costUsd === undefined ? '—' : CHAT_UI.contextCostValue(usage.costUsd)}</dd>
          </dl>
          <div className="ctx-foot">{CHAT_UI.contextCostNote}</div>
          {canCompact === true && onCompact !== undefined ? (
            <div className="ccard-acts" style={{ padding: '4px 6px 2px' }}>
              <button
                type="button"
                className="btn sm"
                disabled={compacting === true}
                onClick={() => {
                  setOpen(false)
                  onCompact()
                }}
              >
                {compacting === true ? CHAT_UI.contextCompactRunning : CHAT_UI.contextCompact}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function tokenText(value: number | undefined): string {
  return value === undefined ? '—' : formatTokenCount(value)
}
