import type { ChatUsageState } from '@starhive/protocol'
import { useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { FloatingMenu, type FloatingRectAnchor } from '../../layout'
import { Button } from '../../ui'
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
  const [anchor, setAnchor] = useState<FloatingRectAnchor | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const used = usage?.context?.usedTokens

  if (used === undefined || used === 0) return null

  const open = anchor !== null
  const limit = usage?.context?.limitTokens ?? contextLimit
  const known = limit !== undefined && limit > 0
  const percent = known ? Math.min(100, Math.round((used / limit) * 100)) : undefined
  const tone = toneFor(percent)
  const turn = usage?.turn

  return (
    <div className="cpop-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`cpill cctx${tone === '' ? '' : ` ${tone}`}`}
        title={known ? CHAT_UI.contextUsage(percent ?? 0) : CHAT_UI.contextLimitUnknown}
        aria-label={CHAT_UI.contextTitle}
        aria-expanded={open}
        onClick={event => {
          if (open) {
            setAnchor(null)
            return
          }
          const rect = event.currentTarget.getBoundingClientRect()
          setAnchor({
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
          })
        }}
      >
        {known ? (
          <>
            <span className="cring" aria-hidden="true">
              <i
                style={{
                  background: `conic-gradient(currentColor ${percent ?? 0}%, var(--line) 0)`,
                }}
              />
            </span>
            {percent !== undefined && percent >= 50 ? (
              <span className="cring-t">{percent}%</span>
            ) : null}
          </>
        ) : (
          <span className="cring-t">{formatTokenCount(used)} tokens</span>
        )}
      </button>
      <FloatingMenu
        open={open}
        anchor={anchor}
        anchorEl={triggerRef.current}
        placement="top-end"
        width={280}
        estimatedHeight={260}
        role="dialog"
        label={CHAT_UI.contextTitle}
        className="cctx-pop"
        onClose={() => setAnchor(null)}
      >
        <div className="mg">{CHAT_UI.contextTitle}</div>
        <div className="ctx-summary">
          <b>
            {known
              ? CHAT_UI.contextUsage(percent ?? 0)
              : CHAT_UI.contextUsageUnknown(formatTokenCount(used))}
          </b>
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
            <Button
              size="sm"
              disabled={compacting === true}
              onClick={() => {
                setAnchor(null)
                onCompact()
              }}
            >
              {compacting === true ? CHAT_UI.contextCompactRunning : CHAT_UI.contextCompact}
            </Button>
          </div>
        ) : null}
      </FloatingMenu>
    </div>
  )
}

function tokenText(value: number | undefined): string {
  return value === undefined ? '—' : formatTokenCount(value)
}
