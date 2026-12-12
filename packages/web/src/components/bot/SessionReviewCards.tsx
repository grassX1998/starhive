import type { ScenarioFlowUpsertInput, SessionReviewSuggestion } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { Button } from '../../ui'
import { FlowDraftCard } from './FlowDraftCard'

export interface SessionReviewCardsProps {
  suggestions: readonly SessionReviewSuggestion[]
  currentMemory?: string
  disabled?: boolean
  /** overview: 仅静默展示待处理摘要卡片；panel: 展示全部状态并支持筛选。 */
  variant?: 'overview' | 'panel'
  onResolveSuggestion?: (fingerprint: string, decision: 'apply' | 'dismiss') => Promise<boolean>
  /** 兼容旧调用：无服务端 resolve 回调时直接采纳为记忆追加或新建 Flow。 */
  onApplyMemoryAddition?: (addition: string) => Promise<boolean>
  onUpsertFlow?: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
}

function statusMeta(status: SessionReviewSuggestion['status']): {
  label: string
  color: string
} {
  if (status === 'applied') return { label: '已采纳', color: 'var(--ok, #16a34a)' }
  if (status === 'dismissed') return { label: '已忽略', color: 'var(--muted, #94a3b8)' }
  return { label: '待处理', color: 'var(--pri, #6366f1)' }
}

function MemoryDiffPreview(props: { currentMemory: string; addition: string }): ReactNode {
  const existingLines = props.currentMemory
    .trimEnd()
    .split('\n')
    .filter(line => line.length > 0)
  const tailContext = existingLines.slice(-2)
  const addedLines = props.addition
    .trim()
    .split('\n')
    .filter(line => line.length > 0)

  return (
    <div
      data-testid="review-memory-diff"
      style={{
        fontFamily: 'var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
        fontSize: 11,
        lineHeight: 1.5,
        borderRadius: 6,
        border: '1px solid var(--border-subtle, rgba(127,127,127,0.18))',
        background: 'var(--panel, rgba(0,0,0,0.16))',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          padding: '3px 8px',
          fontSize: 10,
          opacity: 0.72,
          borderBottom: '1px solid var(--border-subtle, rgba(127,127,127,0.12))',
        }}
      >
        memory.md 变更预览
      </div>
      <div style={{ padding: '4px 0' }}>
        {tailContext.length === 0 ? (
          <div style={{ padding: '1px 8px', opacity: 0.55 }}>（当前记忆为空，将写入首条记录）</div>
        ) : (
          tailContext.map((line, i) => (
            <div key={`ctx-${i}`} style={{ padding: '1px 8px', opacity: 0.65, whiteSpace: 'pre-wrap' }}>
              {'  '}
              {line}
            </div>
          ))
        )}
        {addedLines.map((line, i) => (
          <div
            key={`add-${i}`}
            style={{
              padding: '1px 8px',
              background: 'rgba(34, 197, 94, 0.14)',
              color: 'var(--ok, #4ade80)',
              whiteSpace: 'pre-wrap',
            }}
          >
            + {line}
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * 持久化 Session Review 建议静默摘要卡片：
 * - 展示待处理 / 已采纳 / 已忽略状态；
 * - 为 `memory_update` 提供内联 `memory.md` Diff 预览；
 * - 支持一键采纳或忽略（状态持久化到服务端，不反复打扰）。
 */
export function SessionReviewCards(props: SessionReviewCardsProps): ReactNode {
  const { suggestions, currentMemory = '', disabled, variant = 'panel' } = props
  const [busyFp, setBusyFp] = useState<string | null>(null)
  const [showResolved, setShowResolved] = useState(variant === 'panel')

  const pendingCount = suggestions.filter(s => (s.status ?? 'pending') === 'pending').length
  const visible =
    variant === 'overview' && !showResolved
      ? suggestions.filter(s => (s.status ?? 'pending') === 'pending')
      : suggestions

  if (suggestions.length === 0 || (variant === 'overview' && pendingCount === 0 && !showResolved)) {
    return null
  }

  const handleResolve = async (
    s: SessionReviewSuggestion,
    decision: 'apply' | 'dismiss',
  ): Promise<void> => {
    setBusyFp(s.fingerprint)
    try {
      if (props.onResolveSuggestion !== undefined) {
        await props.onResolveSuggestion(s.fingerprint, decision)
      } else if (decision === 'apply') {
        if (s.kind === 'memory_update') {
          await props.onApplyMemoryAddition?.(s.memoryAddition)
        } else {
          await props.onUpsertFlow?.(s.draftFlow)
        }
      }
    } finally {
      setBusyFp(null)
    }
  }

  return (
    <div
      data-testid={variant === 'overview' ? 'overview-review-suggestions' : 'session-review-suggestions'}
      style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 600 }}>
          复盘沉淀建议（待处理 {pendingCount} / 共 {suggestions.length}）
        </span>
        {suggestions.length > pendingCount ? (
          <button
            type="button"
            className="linkbtn"
            style={{ fontSize: 11 }}
            onClick={() => setShowResolved(v => !v)}
          >
            {showResolved ? '仅看待处理' : `查看全部 (${suggestions.length})`}
          </button>
        ) : null}
      </div>

      {visible.map(s => {
        const st = s.status ?? 'pending'
        const meta = statusMeta(st)
        const isPending = st === 'pending'
        const isBusy = busyFp === s.fingerprint

        if (s.kind === 'flow_proposal' && props.onResolveSuggestion === undefined && props.onUpsertFlow !== undefined) {
          return (
            <FlowDraftCard
              key={s.fingerprint}
              flow={s.draftFlow}
              onConfirmEnable={props.onUpsertFlow}
              disabled={disabled}
            />
          )
        }

        return (
          <div
            key={s.fingerprint}
            data-testid={`review-suggestion-${s.fingerprint}`}
            data-status={st}
            style={{
              border: '1px solid var(--border-subtle, rgba(127,127,127,0.18))',
              borderRadius: 8,
              padding: 10,
              fontSize: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              opacity: isPending ? 1 : 0.72,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <span style={{ fontWeight: 600 }}>
                {s.kind === 'memory_update' ? '📝 ' : '⚡ '}
                {s.title}
              </span>
              <span
                className="hq-pill neutral"
                data-testid={`review-status-${s.fingerprint}`}
                style={{ color: meta.color, fontSize: 11 }}
              >
                {meta.label}
              </span>
            </div>
            <div style={{ fontSize: 11, opacity: 0.78 }}>{s.rationale}</div>

            {s.kind === 'memory_update' ? (
              <MemoryDiffPreview currentMemory={currentMemory} addition={s.memoryAddition} />
            ) : (
              <div style={{ fontSize: 11, opacity: 0.85 }}>
                自动化流程：<strong>{s.draftFlow.name}</strong> · {s.draftFlow.steps.length} 个步骤
              </div>
            )}

            {isPending ? (
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <Button
                  disabled={disabled || isBusy}
                  onClick={() => void handleResolve(s, 'dismiss')}
                  data-testid={`review-dismiss-${s.fingerprint}`}
                >
                  忽略
                </Button>
                <Button
                  variant="primary"
                  disabled={disabled || isBusy}
                  onClick={() => void handleResolve(s, 'apply')}
                  data-testid={`review-apply-${s.fingerprint}`}
                >
                  {isBusy ? '处理中…' : s.kind === 'memory_update' ? '一键采纳到记忆' : '一键创建流程'}
                </Button>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
