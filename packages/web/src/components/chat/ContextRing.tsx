import type { ChatUsageState } from '@starhive/protocol'
import { useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { FloatingMenu, type FloatingRectAnchor } from '../../layout'
import { Button } from '../../ui'
import { formatTokenCount } from './formatTokens'

export interface ContextRingCompactionStats {
  /** 已自动/手动压缩的段数（常规 Chat 的 DCP/compaction 次数或 Host Agent compressedSpans）。 */
  compressedSpans: number
  /** 估算累计节省 Token（如有）。 */
  savedTokens?: number
  /** 已裁剪工具输出条数（Host Agent）。 */
  prunedToolResults?: number
  /** 已归档里程碑条数（Host Agent）。 */
  archiveDigestCount?: number
  /** 长期记忆字节数（Host Agent）。 */
  memoryBytes?: number
}

export interface ContextRingTurnStats {
  /** 本轮末步单次上下文输入（含缓存，统一 Anthropic / OpenAI 口径）。 */
  lastInputTokens?: number
  /** 本轮累计执行的 LLM 请求步数。 */
  steps?: number
  /** 本轮累计输入 Token（已按含缓存总输入口径统一）。 */
  cumulativeInputTokens?: number
}

export interface ContextRingProps {
  usage?: ChatUsageState
  /** Host Agent / Bot 观测口径：区分末步单次上下文与本轮多步累计输入。 */
  turnStats?: ContextRingTurnStats
  /** catalog 里当前模型的 contextWindow；usage.context.limitTokens 优先。 */
  contextLimit?: number
  /** 自动压缩（DCP / Host Agent）统计反馈。 */
  compaction?: ContextRingCompactionStats
  /** chat.v3 第三批 / Host Agent：是否支持主动压缩。 */
  canCompact?: boolean
  compacting?: boolean
  /** 外部禁用压缩按钮（例如运行中或离线）。 */
  compactDisabled?: boolean
  /** 当 usedTokens 为 0 时是否仍显示环（Host Agent 统一入口用）。 */
  showWhenZero?: boolean
  onCompact?: () => void
  /** Host Agent / Bot Agent：是否支持清空会话上下文。 */
  canClear?: boolean
  clearing?: boolean
  clearDisabled?: boolean
  onClear?: () => void
}

function toneFor(percent: number | undefined): 'warn' | 'err' | '' {
  if (percent === undefined) return ''
  if (percent > 80) return 'err'
  if (percent >= 50) return 'warn'
  return ''
}

/** 统一上下文环：常规 Chat 与 Host Agent 共享；展示容量占用、DCP/自动压缩反馈与唯一手动压缩入口。 */
export function ContextRing({
  usage,
  turnStats,
  contextLimit,
  compaction,
  canCompact,
  compacting,
  compactDisabled,
  showWhenZero,
  onCompact,
  canClear,
  clearing,
  clearDisabled,
  onClear,
}: ContextRingProps): ReactNode {
  const [anchor, setAnchor] = useState<FloatingRectAnchor | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const used = usage?.context?.usedTokens

  if (used === undefined || (used === 0 && showWhenZero !== true)) return null

  const open = anchor !== null
  const limit = usage?.context?.limitTokens ?? contextLimit
  const known = limit !== undefined && limit > 0
  const percent = known ? Math.min(100, Math.round((used / limit) * 100)) : undefined
  const tone = toneFor(percent)
  const turn = usage?.turn
  const hasCompactionFeedback =
    compaction !== undefined &&
    (compaction.compressedSpans > 0 ||
      (compaction.savedTokens ?? 0) > 0 ||
      (compaction.prunedToolResults ?? 0) > 0 ||
      compaction.archiveDigestCount !== undefined ||
      compaction.memoryBytes !== undefined)
  const titleParts: string[] = [
    known ? CHAT_UI.contextUsage(percent ?? 0) : CHAT_UI.contextLimitUnknown,
  ]
  if (compaction !== undefined && compaction.compressedSpans > 0) {
    titleParts.push(
      compaction.savedTokens !== undefined && compaction.savedTokens > 0
        ? `已自动压缩 ${compaction.compressedSpans} 段（省 ~${formatTokenCount(compaction.savedTokens)}）`
        : `已自动压缩 ${compaction.compressedSpans} 段`,
    )
  }

  return (
    <div className="cpop-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`cpill cctx${tone === '' ? '' : ` ${tone}`}`}
        title={titleParts.join(' · ')}
        aria-label={CHAT_UI.contextTitle}
        aria-expanded={open}
        data-testid="context-ring-trigger"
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
        estimatedHeight={280}
        role="dialog"
        label={CHAT_UI.contextTitle}
        className="cctx-pop cctx-ring-pop"
        onClose={() => setAnchor(null)}
      >
        <div className="cctx-pop-body">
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
            {hasCompactionFeedback && compaction !== undefined ? (
              <>
                <dt>自动压缩</dt>
                <dd data-testid="context-ring-compressed-spans">{compaction.compressedSpans} 段</dd>
                {compaction.savedTokens !== undefined && compaction.savedTokens > 0 ? (
                  <>
                    <dt>节省 Token</dt>
                    <dd data-testid="context-ring-saved-tokens">
                      ~{formatTokenCount(compaction.savedTokens)}
                    </dd>
                  </>
                ) : null}
                {compaction.prunedToolResults !== undefined && compaction.prunedToolResults > 0 ? (
                  <>
                    <dt>裁剪工具输出</dt>
                    <dd>{compaction.prunedToolResults} 条</dd>
                  </>
                ) : null}
                {compaction.archiveDigestCount !== undefined ? (
                  <>
                    <dt>归档里程碑</dt>
                    <dd>{compaction.archiveDigestCount} 条</dd>
                  </>
                ) : null}
                {compaction.memoryBytes !== undefined ? (
                  <>
                    <dt>长期记忆</dt>
                    <dd>{compaction.memoryBytes} B</dd>
                  </>
                ) : null}
              </>
            ) : null}
            {turnStats !== undefined ? (
              <>
                {turnStats.lastInputTokens !== undefined ? (
                  <>
                    <dt>{CHAT_UI.contextLastInput}</dt>
                    <dd data-testid="context-ring-last-input">
                      {formatTokenCount(turnStats.lastInputTokens)}
                    </dd>
                  </>
                ) : null}
                <dt>{CHAT_UI.contextCumulativeInput(turnStats.steps)}</dt>
                <dd data-testid="context-ring-cumulative-input">
                  {tokenText(turnStats.cumulativeInputTokens ?? turn?.inputTokens)}
                </dd>
              </>
            ) : (
              <>
                <dt>{CHAT_UI.contextInput}</dt>
                <dd>{tokenText(turn?.inputTokens)}</dd>
              </>
            )}
            <dt>{CHAT_UI.contextOutput}</dt>
            <dd>{tokenText(turn?.outputTokens)}</dd>
            {turn?.thinkingTokens !== undefined ? (
              <>
                <dt>{CHAT_UI.contextThinking}</dt>
                <dd>{tokenText(turn.thinkingTokens)}</dd>
              </>
            ) : null}
            <dt>{CHAT_UI.contextCacheRead}</dt>
            <dd>{tokenText(turn?.cacheReadTokens)}</dd>
            {turn?.cacheWriteTokens !== undefined ? (
              <>
                <dt>{CHAT_UI.contextCacheWrite}</dt>
                <dd>{tokenText(turn.cacheWriteTokens)}</dd>
              </>
            ) : null}
            {usage?.costUsd !== undefined ? (
              <>
                <dt>{CHAT_UI.contextCost}</dt>
                <dd>{CHAT_UI.contextCostValue(usage.costUsd)}</dd>
              </>
            ) : null}
          </dl>
          <div className="ctx-foot">
            {turnStats !== undefined && usage?.costUsd === undefined
              ? CHAT_UI.contextHostUsageNote
              : CHAT_UI.contextCostNote}
          </div>
        </div>
        {(canCompact === true && onCompact !== undefined) || (canClear === true && onClear !== undefined) ? (
          <div className="ccard-acts cctx-pop-foot" data-testid="context-ring-foot">
            {canCompact === true && onCompact !== undefined ? (
              <Button
                size="sm"
                disabled={compacting === true || compactDisabled === true}
                data-testid="context-ring-compact-btn"
                onClick={() => {
                  setAnchor(null)
                  onCompact()
                }}
              >
                {compacting === true ? CHAT_UI.contextCompactRunning : CHAT_UI.contextCompact}
              </Button>
            ) : null}
            {canClear === true && onClear !== undefined ? (
              <Button
                size="sm"
                disabled={clearing === true || clearDisabled === true}
                data-testid="context-ring-clear-btn"
                onClick={() => {
                  setAnchor(null)
                  onClear()
                }}
              >
                {clearing === true ? '清空中…' : '清空上下文'}
              </Button>
            ) : null}
          </div>
        ) : null}
      </FloatingMenu>
    </div>
  )
}

function tokenText(value: number | undefined): string {
  return value === undefined ? '—' : formatTokenCount(value)
}
