import { type ModelEntry, type ModelPricing } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'

const EMPTY_ENTRY: ModelEntry = { id: '' }

function parsePrice(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function buildPricing(
  current: ModelPricing | undefined,
  field: keyof ModelPricing,
  raw: string,
): ModelPricing | undefined {
  const val = parsePrice(raw)
  if (current === undefined && val === undefined) return undefined
  const next = {
    inputPer1M: current?.inputPer1M ?? 0,
    outputPer1M: current?.outputPer1M ?? 0,
    ...(current?.cacheReadPer1M !== undefined ? { cacheReadPer1M: current.cacheReadPer1M } : {}),
    ...(current?.cacheWritePer1M !== undefined ? { cacheWritePer1M: current.cacheWritePer1M } : {}),
  }
  if (field === 'inputPer1M') next.inputPer1M = val ?? 0
  else if (field === 'outputPer1M') next.outputPer1M = val ?? 0
  else if (field === 'cacheReadPer1M') {
    if (val === undefined) delete next.cacheReadPer1M
    else next.cacheReadPer1M = val
  } else if (field === 'cacheWritePer1M') {
    if (val === undefined) delete next.cacheWritePer1M
    else next.cacheWritePer1M = val
  }
  if (
    val === undefined &&
    next.inputPer1M === 0 &&
    next.outputPer1M === 0 &&
    next.cacheReadPer1M === undefined &&
    next.cacheWritePer1M === undefined
  ) {
    return undefined
  }
  return next
}

function formatContextCompact(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
  return String(tokens)
}

function formatUsdPrice(n: number): string {
  return Number.isInteger(n) ? String(n) : Number(n.toFixed(4)).toString()
}

export function ProviderCatalogSection(props: {
  models: ModelEntry[] | undefined
  editable: boolean
  syncing: boolean
  onSync: () => void
  onChange: (next: ModelEntry[] | undefined) => void
}): ReactNode {
  const [editing, setEditing] = useState<Record<number, boolean>>({})
  const entries = props.models ?? []

  const replaceList = (nextList: ModelEntry[]): void => {
    props.onChange(nextList.length === 0 ? undefined : nextList)
  }

  const patchEntry = (index: number, nextEntry: ModelEntry): void => {
    replaceList(entries.map((item, idx) => (idx === index ? nextEntry : item)))
  }

  const seenIds = new Set<string>()
  const duplicateIds = new Set<string>()
  for (const item of entries) {
    const id = item.id.trim()
    if (id === '') continue
    if (seenIds.has(id)) duplicateIds.add(id)
    seenIds.add(id)
  }

  return (
    <>
      <div className="sect">
        {AGENT_UI.providers.catalogTitle}
        <span className="grow" />
        <button
          type="button"
          className="btn sm"
          disabled={!props.editable || props.syncing}
          onClick={props.onSync}
        >
          <Icon name="refresh" />
          {props.syncing ? AGENT_UI.providers.syncingModels : AGENT_UI.providers.syncModelsButton}
        </button>
      </div>
      <p className="lead">{AGENT_UI.providers.catalogLead}</p>
      <div className="grp" style={{ marginTop: 10 }}>
        {entries.length === 0 ? (
          <div className="gi">
            <span className="muted small">暂无模型条目，可点击右上角同步或手动添加。</span>
          </div>
        ) : (
          entries.map((entry, index) => {
            const isOpen = editing[index] === true || entry.id === ''
            const dup = entry.id.trim() !== '' && duplicateIds.has(entry.id.trim())
            return (
              <div key={index} className="gi" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="mono">{entry.id || '（未命名模型）'}</span>
                  {entry.label !== undefined && entry.label !== '' && entry.label !== entry.id ? (
                    <span className="muted small">{entry.label}</span>
                  ) : null}
                  {entry.contextWindow !== undefined ? (
                    <span className="pill na">{formatContextCompact(entry.contextWindow)}</span>
                  ) : null}
                  {entry.pricing !== undefined ? (
                    <span className="pill na">
                      ${formatUsdPrice(entry.pricing.inputPer1M)} / ${formatUsdPrice(entry.pricing.outputPer1M)}
                    </span>
                  ) : null}
                  {dup ? <span className="pill err">重复 ID</span> : null}
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn sm ghost"
                    onClick={() => setEditing(prev => ({ ...prev, [index]: !isOpen }))}
                  >
                    {isOpen ? AGENT_UI.common.collapse : '编辑'}
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={!props.editable}
                    onClick={() => replaceList(entries.filter((_, i) => i !== index))}
                  >
                    <Icon name="trash" />
                  </button>
                </div>
                {isOpen ? (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <input
                      className="inp mono"
                      placeholder="模型 ID"
                      disabled={!props.editable}
                      value={entry.id}
                      onChange={e => patchEntry(index, { ...entry, id: e.target.value })}
                    />
                    <input
                      className="inp"
                      placeholder="显示名（可选）"
                      disabled={!props.editable}
                      value={entry.label ?? ''}
                      onChange={e => {
                        const v = e.target.value
                        const next = { ...entry }
                        if (v === '') delete next.label
                        else next.label = v
                        patchEntry(index, next)
                      }}
                    />
                    <input
                      className="inp mono"
                      type="number"
                      min={1}
                      placeholder="上下文窗口（tokens，可选）"
                      disabled={!props.editable}
                      value={entry.contextWindow ?? ''}
                      onChange={e => {
                        const n = Number(e.target.value)
                        const next = { ...entry }
                        if (!Number.isInteger(n) || n <= 0) delete next.contextWindow
                        else next.contextWindow = n
                        patchEntry(index, next)
                      }}
                    />
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="inp mono"
                        type="number"
                        min={0}
                        step="any"
                        placeholder="输入 $/1M"
                        disabled={!props.editable}
                        value={entry.pricing?.inputPer1M ?? ''}
                        onChange={e => {
                          const pricing = buildPricing(entry.pricing, 'inputPer1M', e.target.value)
                          const next = { ...entry }
                          if (pricing === undefined) delete next.pricing
                          else next.pricing = pricing
                          patchEntry(index, next)
                        }}
                      />
                      <input
                        className="inp mono"
                        type="number"
                        min={0}
                        step="any"
                        placeholder="输出 $/1M"
                        disabled={!props.editable}
                        value={entry.pricing?.outputPer1M ?? ''}
                        onChange={e => {
                          const pricing = buildPricing(entry.pricing, 'outputPer1M', e.target.value)
                          const next = { ...entry }
                          if (pricing === undefined) delete next.pricing
                          else next.pricing = pricing
                          patchEntry(index, next)
                        }}
                      />
                    </div>
                  </div>
                ) : null}
              </div>
            )
          })
        )}
        <div className="gi">
          <button
            type="button"
            className="btn sm"
            disabled={!props.editable}
            onClick={() => {
              setEditing(prev => ({ ...prev, [entries.length]: true }))
              replaceList([...entries, { ...EMPTY_ENTRY }])
            }}
          >
            <Icon name="plus" />
            添加模型
          </button>
        </div>
      </div>
    </>
  )
}
