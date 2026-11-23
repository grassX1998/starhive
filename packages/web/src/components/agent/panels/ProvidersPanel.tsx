import type {
  ManagedEngine,
  ModelCatalog,
  ModelEntry,
  ModelPricing,
  ProviderConfig,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import {
  defaultProviderSecretId,
  ENGINE_LABEL,
  ENGINES,
  nextProviderId,
  providersOf,
  withoutProvider,
  withUpsertedProvider,
} from '../agentModel'
import { ItemList, type ItemListRow } from '../fields/chrome'
import { FieldRow, SecretField } from '../fields/primitives'
import type { AgentPanelContext } from './shared'

type TestState =
  | { state: 'idle' }
  | { state: 'running'; message: string }
  | { state: 'ok'; message: string }
  | { state: 'fail'; message: string }

const EMPTY_ENTRY: ModelEntry = { id: '' }

function isValidUrl(url: string): boolean {
  if (url === '') return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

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

function CatalogSection(props: {
  models: ModelCatalog | undefined
  editable: boolean
  onChange: (next: ModelCatalog | undefined) => void
}): ReactNode {
  const [tab, setTab] = useState<ManagedEngine>('claude')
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
            disabled={!props.editable}
            onClick={() => replaceEngineList([...entries, { ...EMPTY_ENTRY }])}
          >
            <Icon name="plus" />
            {AGENT_UI.model.catalogAdd(ENGINE_LABEL[tab])}
          </button>
        </div>

        {entries.length === 0 ? (
          <p className="lead muted">{AGENT_UI.model.catalogEmpty}</p>
        ) : (
          entries.map((entry, index) => {
            const idTrimmed = entry.id.trim()
            const isDup = idTrimmed !== '' && duplicateIds.has(idTrimmed)
            return (
              <div className="prov-model-row" key={`${tab}-${index}`}>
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
                  <div className="pricing-rm">
                    <button
                      type="button"
                      className="btn sm ghost dang"
                      disabled={!props.editable}
                      onClick={() => replaceEngineList(entries.filter((_, i) => i !== index))}
                    >
                      <Icon name="trash" />
                      {AGENT_UI.model.catalogRemove}
                    </button>
                  </div>
                </div>
              </div>
            )
          })
        )}
      </div>
    </>
  )
}

function modelTotal(provider: ProviderConfig): number {
  if (provider.models === undefined) return 0
  return ENGINES.reduce((sum, engine) => sum + (provider.models?.[engine]?.length ?? 0), 0)
}

export function ProvidersPanel(ctx: AgentPanelContext): ReactNode {
  const providers = providersOf(ctx.config)
  const [selectedId, setSelectedId] = useState<string | undefined>(providers[0]?.id)
  const [testById, setTestById] = useState<Record<string, TestState>>({})

  const active = providers.find(item => item.id === selectedId) ?? providers[0]

  const addProvider = (): void => {
    const baseName = providers.length === 0 ? 'magpie' : 'provider'
    const id = nextProviderId(providers, baseName)
    const created: ProviderConfig = {
      id,
      name: id,
      baseUrl: '',
      keySecret: { secretId: defaultProviderSecretId(id) },
    }
    ctx.patch(draft => withUpsertedProvider(draft, created))
    setSelectedId(id)
  }

  const updateProvider = (nextProvider: ProviderConfig): void => {
    ctx.patch(draft => withUpsertedProvider(draft, nextProvider))
  }

  const runTest = async (provider: ProviderConfig): Promise<void> => {
    const anyOnline = ctx.devices.some(d => d.status === 'online')
    if (!anyOnline) {
      setTestById(prev => ({
        ...prev,
        [provider.id]: { state: 'fail', message: AGENT_UI.model.testOffline('设备') },
      }))
      return
    }
    if (ctx.secrets[provider.keySecret.secretId]?.set !== true) {
      setTestById(prev => ({
        ...prev,
        [provider.id]: { state: 'fail', message: AGENT_UI.model.testNoKey },
      }))
      return
    }
    if (!isValidUrl(provider.baseUrl) || provider.baseUrl.trim() === '') {
      setTestById(prev => ({
        ...prev,
        [provider.id]: { state: 'fail', message: AGENT_UI.model.testNoUrl },
      }))
      return
    }
    setTestById(prev => ({
      ...prev,
      [provider.id]: { state: 'running', message: AGENT_UI.model.testRunning },
    }))
    try {
      const result = await ctx.api.testAgentConfigModel({ providerId: provider.id })
      setTestById(prev => ({
        ...prev,
        [provider.id]: result.ok
          ? { state: 'ok', message: AGENT_UI.model.testOk(result.latencyMs ?? 0) }
          : { state: 'fail', message: result.message ?? AGENT_UI.errors.loadBody },
      }))
    } catch {
      setTestById(prev => ({
        ...prev,
        [provider.id]: { state: 'fail', message: AGENT_UI.errors.loadBody },
      }))
    }
  }

  const rows: ItemListRow[] = providers.map((provider, index) => {
    const hasSecret = ctx.secrets[provider.keySecret.secretId]?.set === true
    const displayName = provider.name.trim() === '' ? provider.id : provider.name
    const count = modelTotal(provider)
    const hostDesc =
      provider.baseUrl !== ''
        ? `${provider.baseUrl.replace(/^https?:\/\//, '')}${count > 0 ? ` · ${AGENT_UI.providers.modelCount(count)}` : ''}`
        : count > 0
          ? AGENT_UI.providers.modelCount(count)
          : AGENT_UI.providers.baseUrlPlaceholder
    return {
      id: provider.id,
      name: displayName,
      description: hostDesc,
      tags: (
        <>
          {index === 0 ? (
            <span className="ovtag only">{AGENT_UI.providers.primaryBadge}</span>
          ) : null}
          {!hasSecret ? <span className="em ask">缺 Key</span> : null}
        </>
      ),
    }
  })

  const list = (
    <ItemList
      title={AGENT_UI.providers.listTitle}
      newLabel={AGENT_UI.providers.addButton}
      rows={rows}
      selectedId={active?.id}
      disabled={!ctx.canWrite}
      onSelect={id => setSelectedId(id)}
      onNew={addProvider}
    />
  )

  if (active === undefined) {
    return (
      <>
        {list}
        <div className="pempty">
          <Icon name="server" />
          <b>{AGENT_UI.providers.emptyTitle}</b>
          <p className="small" style={{ margin: 0, maxWidth: 360 }}>
            {AGENT_UI.providers.emptyBody}
          </p>
          <button
            type="button"
            className="btn sm pri"
            disabled={!ctx.canWrite}
            onClick={addProvider}
          >
            <Icon name="plus" />
            {AGENT_UI.providers.addButton}
          </button>
        </div>
      </>
    )
  }

  const test = testById[active.id] ?? { state: 'idle' }
  const addressBad = active.baseUrl !== '' && !isValidUrl(active.baseUrl)
  const nameBad = active.name.trim() === ''
  const isFirst = providers[0]?.id === active.id

  return (
    <>
      {list}
      <div className="ed-body">
        <div className="ed-in">
          <h2>
            <Icon name="server" />
            {active.name.trim() === '' ? active.id : active.name}
            {isFirst ? <span className="ovtag only">{AGENT_UI.providers.primaryBadge}</span> : null}
          </h2>
          <p className="lead">{AGENT_UI.providers.lead}</p>

          <FieldRow
            label={AGENT_UI.providers.nameLabel}
            extra={nameBad ? <div className="ferr">{AGENT_UI.providers.nameError}</div> : null}
          >
            <input
              className={`inp${nameBad ? ' bad' : ''}`}
              aria-label={AGENT_UI.providers.nameLabel}
              placeholder={AGENT_UI.providers.namePlaceholder}
              value={active.name}
              disabled={!ctx.canWrite}
              onChange={event => updateProvider({ ...active, name: event.target.value })}
            />
          </FieldRow>

          <FieldRow
            label={AGENT_UI.providers.baseUrlLabel}
            hint={AGENT_UI.model.addressHint}
            extra={addressBad ? <div className="ferr">{AGENT_UI.providers.baseUrlError}</div> : null}
          >
            <input
              className={`inp mono${addressBad ? ' bad' : ''}`}
              aria-label={AGENT_UI.providers.baseUrlLabel}
              placeholder={AGENT_UI.providers.baseUrlPlaceholder}
              value={active.baseUrl}
              disabled={!ctx.canWrite}
              onChange={event => updateProvider({ ...active, baseUrl: event.target.value })}
            />
          </FieldRow>

          <FieldRow
            label={AGENT_UI.providers.secretLabel}
            hint={AGENT_UI.providers.secretHint}
          >
            <SecretField
              secretId={active.keySecret.secretId}
              status={ctx.secrets[active.keySecret.secretId]}
              editable={ctx.canWrite}
              required
              onSave={ctx.saveSecret}
              onDelete={ctx.deleteSecret}
            />
          </FieldRow>

          <FieldRow label={AGENT_UI.providers.testButton} hint={AGENT_UI.providers.testHint}>
            <div className="test">
              <button
                type="button"
                className="btn sm"
                disabled={test.state === 'running'}
                onClick={() => void runTest(active)}
              >
                <Icon name="run" />
                {AGENT_UI.providers.testButton}
              </button>
              {test.state !== 'idle' ? (
                <span className={`test-res ${test.state === 'ok' ? 'ok' : test.state === 'fail' ? 'err' : ''}`}>
                  {test.message}
                </span>
              ) : null}
            </div>
          </FieldRow>

          <CatalogSection
            models={active.models}
            editable={ctx.canWrite}
            onChange={nextModels => {
              const next = { ...active }
              if (nextModels === undefined) delete next.models
              else next.models = nextModels
              updateProvider(next)
            }}
          />

          <div style={{ marginTop: 26, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
            <button
              type="button"
              className="btn sm dang"
              disabled={!ctx.canWrite || providers.length <= 1}
              title={providers.length <= 1 ? AGENT_UI.providers.deleteLastBlocked : undefined}
              onClick={() => {
                const remaining = providers.filter(item => item.id !== active.id)
                ctx.patch(draft => withoutProvider(draft, active.id))
                setSelectedId(remaining[0]?.id)
              }}
            >
              <Icon name="trash" />
              {AGENT_UI.providers.deleteProvider}
            </button>
          </div>
        </div>
      </div>
    </>
  )
}
