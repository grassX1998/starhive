import {
  MODEL_PROTOCOLS,
  type ManagedEngine,
  type ModelCatalog,
  type ModelEntry,
  type ModelPricing,
  type ModelProtocol,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { ENGINE_LABEL, ENGINES } from '../../../state/agent'

const EMPTY_ENTRY: ModelEntry = { id: '' }

function splitCsv(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of text.split(/[,，\s]+/)) {
    const v = raw.trim()
    if (v === '' || seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out
}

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
  models: ModelCatalog | undefined
  editable: boolean
  syncing: boolean
  onSync: () => void
  onChange: (next: ModelCatalog | undefined) => void
}): ReactNode {
  const [tab, setTab] = useState<ManagedEngine>('claude')
  const [editing, setEditing] = useState<Record<string, boolean>>({})
  const entries = props.models?.[tab] ?? []

  const replaceEngineList = (nextList: ModelEntry[]): void => {
    const cleaned = { ...(props.models ?? {}) }
    if (nextList.length === 0) delete cleaned[tab]
    else cleaned[tab] = nextList
    props.onChange(Object.keys(cleaned).length === 0 ? undefined : cleaned)
  }

  const patchEntry = (index: number, nextEntry: ModelEntry): void => {
    replaceEngineList(entries.map((item, idx) => (idx === index ? nextEntry : item)))
  }

  const toggleEntryProtocol = (index: number, entry: ModelEntry, proto: ModelProtocol): void => {
    const current = new Set(entry.protocols ?? [])
    if (current.has(proto)) current.delete(proto)
    else current.add(proto)
    const ordered = MODEL_PROTOCOLS.filter(item => current.has(item))
    const next = { ...entry }
    if (ordered.length === 0) delete next.protocols
    else next.protocols = ordered
    patchEntry(index, next)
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
      </div>
      <p className="lead">{AGENT_UI.providers.catalogLead}</p>
      <div className="etabs" role="tablist" aria-label={AGENT_UI.providers.catalogTitle}>
        {ENGINES.map(engine => {
          const count = props.models?.[engine]?.length ?? 0
          return (
            <button
              key={engine}
              type="button"
              role="tab"
              aria-selected={tab === engine}
              className={`etab${tab === engine ? ' on' : ''}`}
              onClick={() => setTab(engine)}
            >
              <Icon name={engine} />
              <span>{ENGINE_LABEL[engine]}</span>
              {count > 0 ? <span className="cnt">{count}</span> : null}
            </button>
          )
        })}
      </div>

      <div className="prov-model-list">
        <div className="prov-model-actions">
          <button
            type="button"
            className="btn sm"
            disabled={!props.editable || props.syncing}
            onClick={props.onSync}
          >
            <Icon name="refresh" />
            {props.syncing ? AGENT_UI.providers.syncingModels : AGENT_UI.providers.syncModelsButton}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={!props.editable}
            onClick={() => {
              const newKey = `${tab}:${entries.length}`
              setEditing(prev => ({ ...prev, [newKey]: true }))
              replaceEngineList([...entries, { ...EMPTY_ENTRY }])
            }}
          >
            <Icon name="plus" />
            {AGENT_UI.model.catalogAdd(ENGINE_LABEL[tab])}
          </button>
        </div>

        {entries.length === 0 ? (
          <div className="prov-empty-catalog">
            <p className="lead muted">{AGENT_UI.model.catalogEmpty}</p>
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
        ) : (
          entries.map((entry, index) => {
            const idTrimmed = entry.id.trim()
            const isDup = idTrimmed !== '' && duplicateIds.has(idTrimmed)
            const rowKey = `${tab}:${index}`
            const isEditing = editing[rowKey] ?? idTrimmed === ''
            const displayTitle =
              entry.label !== undefined && entry.label.trim() !== '' ? entry.label.trim() : idTrimmed
            const showSubId =
              displayTitle !== '' && idTrimmed !== '' && displayTitle !== idTrimmed

            return (
              <div className={`prov-model-row${isDup ? ' bad' : ''}`} key={rowKey}>
                <div className="prov-model-summary">
                  <div className="prov-model-main">
                    <div className="prov-model-title">
                      <span className="prov-model-name">
                        {displayTitle === '' ? AGENT_UI.model.catalogIdPlaceholder : displayTitle}
                      </span>
                      {showSubId ? <span className="prov-model-id mono">{idTrimmed}</span> : null}
                      {isDup ? (
                        <span className="ovtag x">{AGENT_UI.model.catalogDuplicate}</span>
                      ) : null}
                    </div>
                    <div className="prov-model-badges">
                      {entry.protocols !== undefined && entry.protocols.length > 0 ? (
                        entry.protocols.map(proto => (
                          <span className={`proto-pill ${proto}`} key={proto}>
                            {AGENT_UI.providers.protocolShort[proto]}
                          </span>
                        ))
                      ) : (
                        <span className="proto-pill all">{AGENT_UI.providers.protocolAllBadge}</span>
                      )}
                      {entry.contextWindow !== undefined ? (
                        <span className="ovtag">{formatContextCompact(entry.contextWindow)}</span>
                      ) : null}
                      {entry.thinking === true ? (
                        <span className="ovtag">{AGENT_UI.model.catalogThinking}</span>
                      ) : null}
                      {entry.efforts !== undefined && entry.efforts.length > 0 ? (
                        <span className="ovtag mono">{entry.efforts.join('/')}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="prov-model-right">
                    <span className={`prov-model-price mono${entry.pricing === undefined ? ' muted' : ''}`}>
                      {entry.pricing === undefined
                        ? AGENT_UI.providers.pricingUnset
                        : `${AGENT_UI.providers.pricingSummary(
                            Number(formatUsdPrice(entry.pricing.inputPer1M)),
                            Number(formatUsdPrice(entry.pricing.outputPer1M)),
                          )}`}
                    </span>
                    <button
                      type="button"
                      className="btn sm ghost"
                      onClick={() =>
                        setEditing(prev => ({ ...prev, [rowKey]: !isEditing }))
                      }
                    >
                      {isEditing ? AGENT_UI.providers.doneEditModel : AGENT_UI.providers.editModel}
                    </button>
                    <button
                      type="button"
                      className="btn sm ghost dang"
                      disabled={!props.editable}
                      aria-label={`${AGENT_UI.model.catalogRemove} ${displayTitle || index + 1}`}
                      onClick={() => {
                        setEditing(prev => {
                          const next = { ...prev }
                          delete next[rowKey]
                          return next
                        })
                        replaceEngineList(entries.filter((_, i) => i !== index))
                      }}
                    >
                      <Icon name="trash" />
                      {AGENT_UI.model.catalogRemove}
                    </button>
                  </div>
                </div>

                {isEditing ? (
                  <div className="prov-model-edit">
                    <div className="prov-model-grid">
                      <label className="prov-model-field">
                        <span className="muted small">
                          {AGENT_UI.model.catalogId}
                          {isDup ? (
                            <span style={{ color: 'var(--err)' }}> · {AGENT_UI.model.catalogDuplicate}</span>
                          ) : null}
                        </span>
                        <input
                          className={`inp${isDup ? ' bad' : ''}`}
                          aria-label={`${ENGINE_LABEL[tab]} ${AGENT_UI.model.catalogId} ${index + 1}`}
                          placeholder={AGENT_UI.model.catalogIdPlaceholder}
                          value={entry.id}
                          disabled={!props.editable}
                          onChange={event => patchEntry(index, { ...entry, id: event.target.value })}
                        />
                      </label>
                      <label className="prov-model-field">
                        <span className="muted small">{AGENT_UI.model.catalogLabel}</span>
                        <input
                          className="inp"
                          aria-label={`${ENGINE_LABEL[tab]} ${AGENT_UI.model.catalogLabel} ${index + 1}`}
                          placeholder={AGENT_UI.model.catalogLabelPlaceholder}
                          value={entry.label ?? ''}
                          disabled={!props.editable}
                          onChange={event => {
                            const v = event.target.value.trim()
                            const next = { ...entry }
                            if (v === '') delete next.label
                            else next.label = v
                            patchEntry(index, next)
                          }}
                        />
                      </label>
                      <label className="prov-model-field">
                        <span className="muted small">{AGENT_UI.model.catalogContext}</span>
                        <input
                          className="inp"
                          type="number"
                          min={1}
                          aria-label={`${ENGINE_LABEL[tab]} ${AGENT_UI.model.catalogContext} ${index + 1}`}
                          placeholder={AGENT_UI.model.catalogContextPlaceholder}
                          value={entry.contextWindow ?? ''}
                          disabled={!props.editable}
                          onChange={event => {
                            const n = Number(event.target.value)
                            const next = { ...entry }
                            if (!event.target.value || !Number.isFinite(n) || n <= 0) {
                              delete next.contextWindow
                            } else {
                              next.contextWindow = Math.floor(n)
                            }
                            patchEntry(index, next)
                          }}
                        />
                      </label>
                    </div>

                    <div className="prov-model-grid">
                      <label className="prov-model-field">
                        <span className="muted small">{AGENT_UI.model.catalogVariants}</span>
                        <input
                          className="inp"
                          aria-label={`${ENGINE_LABEL[tab]} ${AGENT_UI.model.catalogVariants} ${index + 1}`}
                          placeholder={AGENT_UI.model.catalogVariantsHint}
                          value={entry.variants?.join(', ') ?? ''}
                          disabled={!props.editable}
                          onChange={event => {
                            const list = splitCsv(event.target.value)
                            const next = { ...entry }
                            if (list.length === 0) delete next.variants
                            else next.variants = list
                            patchEntry(index, next)
                          }}
                        />
                      </label>
                      <label className="prov-model-field">
                        <span className="muted small">{AGENT_UI.model.catalogEfforts}</span>
                        <input
                          className="inp"
                          aria-label={`${ENGINE_LABEL[tab]} ${AGENT_UI.model.catalogEfforts} ${index + 1}`}
                          placeholder={AGENT_UI.model.catalogEffortsHint}
                          value={entry.efforts?.join(', ') ?? ''}
                          disabled={!props.editable}
                          onChange={event => {
                            const list = splitCsv(event.target.value)
                            const next = { ...entry }
                            if (list.length === 0) delete next.efforts
                            else next.efforts = list
                            patchEntry(index, next)
                          }}
                        />
                      </label>
                      <label className="prov-model-check">
                        <input
                          type="checkbox"
                          checked={entry.thinking === true}
                          disabled={!props.editable}
                          onChange={event => {
                            const next = { ...entry }
                            if (event.target.checked) next.thinking = true
                            else delete next.thinking
                            patchEntry(index, next)
                          }}
                        />
                        <span>{AGENT_UI.model.catalogThinking}</span>
                      </label>
                    </div>

                    <div className="prov-model-proto-edit">
                      <span className="muted small">{AGENT_UI.providers.modelProtocolsLabel}</span>
                      <div className="prov-model-proto-checks">
                        {MODEL_PROTOCOLS.map(proto => (
                          <label className="prov-proto-check" key={proto}>
                            <input
                              type="checkbox"
                              checked={entry.protocols?.includes(proto) === true}
                              disabled={!props.editable}
                              onChange={() => toggleEntryProtocol(index, entry, proto)}
                            />
                            <span>{AGENT_UI.providers.protocolNames[proto]}</span>
                          </label>
                        ))}
                        <span className="muted small">{AGENT_UI.providers.modelProtocolsAllHint}</span>
                      </div>
                    </div>

                    <div className="pricing-grid">
                      <label className="prov-model-field">
                        <span className="muted small">{AGENT_UI.providers.pricingInput}</span>
                        <input
                          className="inp mono"
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder="3.00"
                          aria-label={`${ENGINE_LABEL[tab]} ${AGENT_UI.providers.pricingInput} ${index + 1}`}
                          value={entry.pricing?.inputPer1M ?? ''}
                          disabled={!props.editable}
                          onChange={event => {
                            const pricing = buildPricing(entry.pricing, 'inputPer1M', event.target.value)
                            const next = { ...entry }
                            if (pricing === undefined) delete next.pricing
                            else next.pricing = pricing
                            patchEntry(index, next)
                          }}
                        />
                      </label>
                      <label className="prov-model-field">
                        <span className="muted small">{AGENT_UI.providers.pricingOutput}</span>
                        <input
                          className="inp mono"
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder="15.00"
                          aria-label={`${ENGINE_LABEL[tab]} ${AGENT_UI.providers.pricingOutput} ${index + 1}`}
                          value={entry.pricing?.outputPer1M ?? ''}
                          disabled={!props.editable}
                          onChange={event => {
                            const pricing = buildPricing(entry.pricing, 'outputPer1M', event.target.value)
                            const next = { ...entry }
                            if (pricing === undefined) delete next.pricing
                            else next.pricing = pricing
                            patchEntry(index, next)
                          }}
                        />
                      </label>
                      <label className="prov-model-field">
                        <span className="muted small">{AGENT_UI.providers.pricingCacheRead}</span>
                        <input
                          className="inp mono"
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder="0.30"
                          aria-label={`${ENGINE_LABEL[tab]} ${AGENT_UI.providers.pricingCacheRead} ${index + 1}`}
                          value={entry.pricing?.cacheReadPer1M ?? ''}
                          disabled={!props.editable}
                          onChange={event => {
                            const pricing = buildPricing(entry.pricing, 'cacheReadPer1M', event.target.value)
                            const next = { ...entry }
                            if (pricing === undefined) delete next.pricing
                            else next.pricing = pricing
                            patchEntry(index, next)
                          }}
                        />
                      </label>
                      <label className="prov-model-field">
                        <span className="muted small">{AGENT_UI.providers.pricingCacheWrite}</span>
                        <input
                          className="inp mono"
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder="3.75"
                          aria-label={`${ENGINE_LABEL[tab]} ${AGENT_UI.providers.pricingCacheWrite} ${index + 1}`}
                          value={entry.pricing?.cacheWritePer1M ?? ''}
                          disabled={!props.editable}
                          onChange={event => {
                            const pricing = buildPricing(entry.pricing, 'cacheWritePer1M', event.target.value)
                            const next = { ...entry }
                            if (pricing === undefined) delete next.pricing
                            else next.pricing = pricing
                            patchEntry(index, next)
                          }}
                        />
                      </label>
                    </div>
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>
    </>
  )
}
