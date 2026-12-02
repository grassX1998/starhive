import {
  MODEL_PROTOCOLS,
  type ModelEntry,
  type ModelProtocol,
  type ProviderConfig,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import {
  defaultProviderSecretId,
  ENGINES,
  nextProviderId,
  providerProtocolsOf,
  providersOf,
  withoutProvider,
  withProviderModelsSynced,
  withUpsertedProvider,
} from '../../../state/agent'
import { ItemList, type ItemListRow } from '../fields/chrome'
import { FieldRow, SecretField } from '../fields/primitives'
import { ProviderCatalogSection } from './ProviderCatalogSection'
import type { AgentPanelContext } from './shared'

type TestState =
  | { state: 'idle' }
  | { state: 'running'; message: string }
  | { state: 'ok'; message: string }
  | { state: 'fail'; message: string }

function isValidUrl(url: string): boolean {
  if (url === '') return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function endpointUrlForProtocol(baseUrl: string, proto: ModelProtocol): string {
  const path = AGENT_UI.providers.protocolPaths[proto]
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (trimmed === '') return path
  if (/\/v1$/i.test(trimmed)) return `${trimmed}${path.replace(/^\/v1/, '')}`
  return `${trimmed}${path}`
}

function nativeProtocolCounts(provider: ProviderConfig): Record<ModelProtocol, number> {
  const seen = new Map<string, ModelEntry>()
  for (const engine of ENGINES) {
    for (const entry of provider.models?.[engine] ?? []) {
      const id = entry.id.trim()
      if (id !== '' && !seen.has(id)) seen.set(id, entry)
    }
  }
  const counts: Record<ModelProtocol, number> = {
    'anthropic-messages': 0,
    'openai-responses': 0,
    'openai-chat': 0,
  }
  for (const entry of seen.values()) {
    for (const proto of entry.protocols ?? []) {
      counts[proto] += 1
    }
  }
  return counts
}

function modelTotal(provider: ProviderConfig): number {
  if (provider.models === undefined) return 0
  const ids = new Set<string>()
  for (const engine of ENGINES) {
    for (const entry of provider.models[engine] ?? []) {
      const id = entry.id.trim()
      if (id !== '') ids.add(id)
    }
  }
  return ids.size
}

export function ProvidersPanel(ctx: AgentPanelContext): ReactNode {
  const providers = providersOf(ctx.config)
  const [selectedId, setSelectedId] = useState<string | undefined>(providers[0]?.id)
  const [testById, setTestById] = useState<Record<string, TestState>>({})
  const [syncingById, setSyncingById] = useState<Record<string, boolean>>({})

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

  const syncModels = async (provider: ProviderConfig): Promise<void> => {
    if (syncingById[provider.id] === true) return
    if (ctx.secrets[provider.keySecret.secretId]?.set !== true) {
      ctx.onToast(AGENT_UI.model.testNoKey)
      return
    }
    if (!isValidUrl(provider.baseUrl) || provider.baseUrl.trim() === '') {
      ctx.onToast(AGENT_UI.model.testNoUrl)
      return
    }
    setSyncingById(prev => ({ ...prev, [provider.id]: true }))
    try {
      const persist = !ctx.dirty
      const res = await ctx.api.syncAgentConfigProviderModels(
        persist
          ? { providerId: provider.id, persist: true }
          : {
              providerId: provider.id,
              baseUrl: provider.baseUrl,
              secretId: provider.keySecret.secretId,
              persist: false,
            },
      )
      const item = res.results.find(r => r.providerId === provider.id) ?? res.results[0]
      if (item === undefined || !item.ok) {
        ctx.onToast(AGENT_UI.providers.syncModelsFailed(item?.error))
        return
      }
      if (persist) {
        if (res.changed) await ctx.onReloadConfig()
        ctx.onToast(
          res.changed
            ? AGENT_UI.providers.syncModelsOk(item.count)
            : AGENT_UI.providers.syncModelsNoChange(item.count),
        )
      } else {
        const models = item.models ?? []
        ctx.patch(draft => withProviderModelsSynced(draft, provider.id, models))
        ctx.onToast(AGENT_UI.providers.syncModelsOkDraft(item.count))
      }
    } catch {
      ctx.onToast(AGENT_UI.providers.syncModelsFailed())
    } finally {
      setSyncingById(prev => ({ ...prev, [provider.id]: false }))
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
    const protos = providerProtocolsOf(provider)
    return {
      id: provider.id,
      name: displayName,
      description: hostDesc,
      tags: (
        <>
          {index === 0 ? (
            <span className="ovtag only">{AGENT_UI.providers.primaryBadge}</span>
          ) : null}
          {protos.length === MODEL_PROTOCOLS.length ? (
            <span className="proto-pill all">{AGENT_UI.providers.protocolAllBadge}</span>
          ) : (
            protos.map(proto => (
              <span className={`proto-pill ${proto}`} key={proto}>
                {AGENT_UI.providers.protocolShort[proto]}
              </span>
            ))
          )}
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
  const enabledProtocols = providerProtocolsOf(active)
  const protoCounts = nativeProtocolCounts(active)
  const toggleProtocol = (proto: ModelProtocol): void => {
    const nextSet = new Set(enabledProtocols)
    if (nextSet.has(proto)) {
      if (nextSet.size <= 1) return
      nextSet.delete(proto)
    } else {
      nextSet.add(proto)
    }
    const ordered = MODEL_PROTOCOLS.filter(item => nextSet.has(item))
    updateProvider({ ...active, protocols: ordered })
  }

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

          <FieldRow label={AGENT_UI.providers.protocolsLabel} hint={AGENT_UI.providers.protocolsHint}>
            <div className="prov-proto-list" role="group" aria-label={AGENT_UI.providers.protocolsLabel}>
              {MODEL_PROTOCOLS.map(proto => {
                const checked = enabledProtocols.includes(proto)
                const nativeCount = protoCounts[proto]
                const endpoint = endpointUrlForProtocol(active.baseUrl, proto)
                return (
                  <div className={`prov-proto-row${checked ? '' : ' off'}`} key={proto}>
                    <div className="prov-proto-left">
                      <label className="prov-proto-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!ctx.canWrite || (checked && enabledProtocols.length <= 1)}
                          aria-label={AGENT_UI.providers.protocolNames[proto]}
                          onChange={() => toggleProtocol(proto)}
                        />
                        <span>{AGENT_UI.providers.protocolNames[proto]}</span>
                      </label>
                      <span className={`proto-pill ${proto}`}>
                        {AGENT_UI.providers.protocolEngines[proto]}
                      </span>
                      {nativeCount > 0 ? (
                        <span className="ovtag">{AGENT_UI.providers.protocolNativeCount(nativeCount)}</span>
                      ) : null}
                    </div>
                    <div className="prov-proto-right">
                      <span className="prov-proto-url mono" title={endpoint}>
                        {endpoint}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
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

          <ProviderCatalogSection
            models={active.models}
            editable={ctx.canWrite}
            syncing={syncingById[active.id] === true}
            onSync={() => void syncModels(active)}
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
