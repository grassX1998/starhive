import type { AgentConfig, ModelEntry } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { AliasSelect, FieldRow, OverrideBar, SecretField } from '../AgentConfigFields'
import {
  ENGINE_LABEL,
  ENGINES,
  isFieldOverridden,
  isGlobalScope,
  withDefaultModel,
  withModelCatalog,
  withModelField,
  withOverrideField,
  withOverrideMode,
  withoutOverrideField,
  type EffectiveMode,
} from '../agentModel'
import { overrideOf, type AgentPanelContext } from './shared'

function modelMode(ctx: AgentPanelContext): EffectiveMode {
  if (isGlobalScope(ctx.scope)) return 'global'
  return overrideOf(ctx, 'model')?.mode ?? 'inherit'
}

function modelField<T>(ctx: AgentPanelContext, field: keyof AgentConfig['model']): T {
  const override = overrideOf(ctx, 'model')
  if (override?.mode === 'custom' && override.fields !== undefined) {
    const fields = override.fields as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(fields, field)) return fields[field] as T
  }
  return ctx.config.model[field] as T
}

function modelOverridden(ctx: AgentPanelContext, field: string): boolean {
  return isFieldOverridden(overrideOf(ctx, 'model'), field)
}

function setModelField(ctx: AgentPanelContext, field: string, value: unknown): void {
  if (isGlobalScope(ctx.scope)) {
    ctx.patch(draft => withModelField(draft, field, value))
    return
  }
  ctx.patch(draft => withOverrideField(draft, ctx.scope, 'model', field, value))
}

function resetModelField(ctx: AgentPanelContext, field: string): void {
  ctx.patch(draft => withoutOverrideField(draft, ctx.scope, 'model', field))
}

function modelList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  const list = value
    .split(',')
    .map(item => item.trim())
    .filter(item => item !== '')
  return list.length === 0 ? undefined : list
}

/** agentConfig.v2：可选模型目录；只在全局维护，设备范围只改默认模型。 */
function ModelCatalogSection({ ctx }: { ctx: AgentPanelContext }): ReactNode {
  const editable = ctx.canWrite && isGlobalScope(ctx.scope)
  const models = ctx.config.model.models ?? {}
  return (
    <>
      <div className="sect">
        {AGENT_UI.model.catalogTitle}
        <span className="grow" />
      </div>
      <p className="lead">{AGENT_UI.model.catalogLead}</p>
      {ENGINES.map(engine => {
        const entries = models[engine] ?? []
        const ids = entries.map(entry => entry.id)
        const duplicates = new Set(ids.filter((id, index) => id !== '' && ids.indexOf(id) !== index))
        const update = (next: readonly ModelEntry[]): void => {
          ctx.patch(draft => withModelCatalog(draft, engine, next))
        }
        const patchEntry = (index: number, patch: Partial<ModelEntry>): void => {
          update(entries.map((entry, cursor) => (cursor === index ? { ...entry, ...patch } : entry)))
        }
        return (
          <div key={engine} className="sect-card">
            <div className="sect">
              <Icon name={engine} />
              {ENGINE_LABEL[engine]}
              <span className="grow" />
              <button
                type="button"
                className="btn sm"
                disabled={!editable}
                onClick={() => update([...entries, { id: '' }])}
              >
                {AGENT_UI.model.catalogAdd(ENGINE_LABEL[engine])}
              </button>
            </div>
            {entries.length === 0 ? (
              <p className="lead muted">{AGENT_UI.model.catalogEmpty}</p>
            ) : (
              entries.map((entry, index) => (
                <FieldRow
                  key={`${engine}-${index}`}
                  label={
                    duplicates.has(entry.id) ? (
                      <span style={{ color: 'var(--err)' }}>{AGENT_UI.model.catalogDuplicate}</span>
                    ) : (
                      entry.label ?? entry.id
                    )
                  }
                >
                  <div className="catalog-row">
                    <input
                      className="inp mono"
                      aria-label={`${ENGINE_LABEL[engine]} ${AGENT_UI.model.catalogId}`}
                      placeholder={AGENT_UI.model.catalogIdPlaceholder}
                      value={entry.id}
                      disabled={!editable}
                      onChange={event => patchEntry(index, { id: event.target.value })}
                    />
                    <input
                      className="inp"
                      aria-label={`${ENGINE_LABEL[engine]} ${AGENT_UI.model.catalogLabel}`}
                      placeholder={AGENT_UI.model.catalogLabelPlaceholder}
                      value={entry.label ?? ''}
                      disabled={!editable}
                      onChange={event =>
                        patchEntry(
                          index,
                          event.target.value === ''
                            ? { label: undefined }
                            : { label: event.target.value },
                        )
                      }
                    />
                    <input
                      className="inp mono"
                      aria-label={`${ENGINE_LABEL[engine]} ${AGENT_UI.model.catalogVariants}`}
                      placeholder={AGENT_UI.model.catalogVariantsHint}
                      value={(entry.variants ?? []).join(',')}
                      disabled={!editable}
                      onChange={event =>
                        patchEntry(index, { variants: modelList(event.target.value) })
                      }
                    />
                    <input
                      className="inp mono"
                      aria-label={`${ENGINE_LABEL[engine]} ${AGENT_UI.model.catalogEfforts}`}
                      placeholder={AGENT_UI.model.catalogEffortsHint}
                      value={(entry.efforts ?? []).join(',')}
                      disabled={!editable}
                      onChange={event =>
                        patchEntry(index, { efforts: modelList(event.target.value) })
                      }
                    />
                    <input
                      className="inp mono"
                      aria-label={`${ENGINE_LABEL[engine]} ${AGENT_UI.model.catalogContext}`}
                      placeholder={AGENT_UI.model.catalogContextPlaceholder}
                      value={entry.contextWindow === undefined ? '' : String(entry.contextWindow)}
                      disabled={!editable}
                      onChange={event => {
                        const value = Number(event.target.value)
                        patchEntry(index, {
                          contextWindow:
                            event.target.value === '' || !Number.isFinite(value) || value <= 0
                              ? undefined
                              : Math.round(value),
                        })
                      }}
                    />
                    <label className="small">
                      <input
                        type="checkbox"
                        checked={entry.thinking === true}
                        disabled={!editable}
                        onChange={event =>
                          patchEntry(
                            index,
                            event.target.checked ? { thinking: true } : { thinking: undefined },
                          )
                        }
                      />
                      {AGENT_UI.model.catalogThinking}
                    </label>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!editable}
                      onClick={() => update(entries.filter((_, cursor) => cursor !== index))}
                    >
                      {AGENT_UI.model.catalogRemove}
                    </button>
                  </div>
                </FieldRow>
              ))
            )}
          </div>
        )
      })}
    </>
  )
}

export function ModelPanel(ctx: AgentPanelContext): ReactNode {
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [test, setTest] = useState<{ state: 'idle' | 'running' | 'ok' | 'fail'; message: string }>({
    state: 'idle',
    message: '',
  })
  const mode = modelMode(ctx)
  const model = ctx.config.model
  const name = modelField<string>(ctx, 'name')
  const baseUrl = modelField<string>(ctx, 'baseUrl')
  const keySecret = modelField<{ secretId: string }>(ctx, 'keySecret')
  const defaultModels = modelField<Record<string, string | undefined>>(ctx, 'defaultModels')
  const addressBad = baseUrl !== '' && !/^https?:\/\/\S+$/.test(baseUrl)
  const editable = ctx.canWrite && (isGlobalScope(ctx.scope) || mode === 'custom')
  const secretStatus = ctx.secrets[keySecret?.secretId ?? model.keySecret.secretId]

  const runTest = async (): Promise<void> => {
    if (!isGlobalScope(ctx.scope)) {
      const device = ctx.devices.find(item => item.deviceId === ctx.scope)
      if (device?.status !== 'online') {
        setTest({ state: 'fail', message: AGENT_UI.model.testOffline(ctx.host) })
        return
      }
    }
    if (ctx.secrets[keySecret?.secretId ?? model.keySecret.secretId]?.set !== true) {
      setTest({ state: 'fail', message: AGENT_UI.model.testNoKey })
      return
    }
    if (baseUrl === '') {
      setTest({ state: 'fail', message: AGENT_UI.model.testNoUrl })
      return
    }
    setTest({ state: 'running', message: AGENT_UI.model.testRunning })
    try {
      const result = await ctx.api.testAgentConfigModel(
        isGlobalScope(ctx.scope) ? {} : { deviceId: ctx.scope },
      )
      if (result.ok) {
        setTest({ state: 'ok', message: AGENT_UI.model.testOk(result.latencyMs ?? 0) })
      } else {
        setTest({ state: 'fail', message: result.message ?? AGENT_UI.common.saveFailed })
      }
    } catch {
      setTest({ state: 'fail', message: AGENT_UI.errors.loadBody })
    }
  }

  if (mode === 'off') {
    return (
      <>
        <OverrideBar
          title={AGENT_UI.model.title}
          host={ctx.host}
          mode={mode}
          disabled={!ctx.canWrite}
          onChange={next => ctx.patch(draft => withOverrideMode(draft, ctx.scope, 'model', next))}
        />
        <div className="cc err">
          <div className="h">
            <Icon name="warn" />
            {AGENT_UI.model.disabledTitle(ctx.host)}
          </div>
          {AGENT_UI.model.disabledBody}
        </div>
      </>
    )
  }

  return (
    <>
      <h2>
        <Icon name="server" />
        {AGENT_UI.model.title}
      </h2>
      <p className="lead">{AGENT_UI.model.lead}</p>
      {isGlobalScope(ctx.scope) ? null : (
        <OverrideBar
          title={AGENT_UI.model.title}
          host={ctx.host}
          mode={mode}
          disabled={!ctx.canWrite}
          onChange={next => ctx.patch(draft => withOverrideMode(draft, ctx.scope, 'model', next))}
        />
      )}
      <div className="sect">
        服务
        <span className="grow" />
      </div>
      <FieldRow
        label={AGENT_UI.model.name}
        overridden={modelOverridden(ctx, 'name')}
        onReset={() => resetModelField(ctx, 'name')}
      >
        <input
          className="inp"
          aria-label={AGENT_UI.model.name}
          placeholder={AGENT_UI.model.namePlaceholder}
          value={name}
          disabled={!editable}
          onChange={event => setModelField(ctx, 'name', event.target.value)}
        />
      </FieldRow>
      <FieldRow
        label={AGENT_UI.model.address}
        hint={AGENT_UI.model.addressHint}
        extra={addressBad ? <div className="ferr">{AGENT_UI.model.addressError}</div> : null}
        overridden={modelOverridden(ctx, 'baseUrl')}
        onReset={() => resetModelField(ctx, 'baseUrl')}
      >
        <input
          className={`inp mono${addressBad ? ' bad' : ''}`}
          aria-label={AGENT_UI.model.address}
          placeholder="http://…"
          value={baseUrl}
          disabled={!editable}
          onChange={event => setModelField(ctx, 'baseUrl', event.target.value)}
        />
        <div style={{ marginTop: 4 }}>
          <button type="button" className="lnk" onClick={() => setShowAdvanced(value => !value)}>
            {showAdvanced ? AGENT_UI.model.advancedHide : AGENT_UI.model.advancedShow}
          </button>
        </div>
        {showAdvanced ? (
          <table className="adv">
            <tbody>
              <tr>
                <td>
                  <Icon name="claude" /> Claude
                </td>
                <td>Anthropic 接口</td>
                <td className="mono">{baseUrl}</td>
              </tr>
              <tr>
                <td>
                  <Icon name="opencode" /> OpenCode
                </td>
                <td>Anthropic 接口</td>
                <td className="mono">{baseUrl}</td>
              </tr>
              <tr>
                <td>
                  <Icon name="codex" /> Codex
                </td>
                <td>OpenAI Responses 接口</td>
                <td className="mono">{`${baseUrl.replace(/\/$/, '')}/v1`}</td>
              </tr>
            </tbody>
          </table>
        ) : null}
      </FieldRow>
      <FieldRow
        label={AGENT_UI.model.secret}
        small={
          isGlobalScope(ctx.scope)
            ? AGENT_UI.model.secretHintGlobal
            : AGENT_UI.model.secretHintDevice
        }
        overridden={modelOverridden(ctx, 'keySecret')}
        onReset={() => resetModelField(ctx, 'keySecret')}
      >
        <SecretField
          secretId={keySecret?.secretId ?? model.keySecret.secretId}
          status={secretStatus}
          editable={editable}
          required
          onSave={ctx.saveSecret}
          onDelete={ctx.deleteSecret}
        />
      </FieldRow>
      <FieldRow
        label={AGENT_UI.model.test}
        small={
          isGlobalScope(ctx.scope)
            ? AGENT_UI.model.testGlobal
            : AGENT_UI.model.testDevice(ctx.host)
        }
      >
        <div className="sec">
          <button
            type="button"
            className="btn sm"
            disabled={!ctx.canWrite || test.state === 'running'}
            onClick={() => void runTest()}
          >
            {test.state === 'running' ? <span className="spin" /> : <Icon name="run" />}
            {AGENT_UI.model.test}
          </button>
          {test.message === '' ? null : (
            <span
              className="small"
              style={{
                color:
                  test.state === 'ok'
                    ? 'var(--ok)'
                    : test.state === 'fail'
                      ? 'var(--err)'
                      : undefined,
              }}
            >
              {test.message}
            </span>
          )}
        </div>
      </FieldRow>
      <div className="sect">
        {AGENT_UI.model.defaults}
        <span className="grow" />
      </div>
      {ENGINES.map(engine => (
        <FieldRow
          key={engine}
          label={
            <>
              <Icon name={engine} />
              {ENGINE_LABEL[engine]}
            </>
          }
          small={AGENT_UI.model.defaultFor(ENGINE_LABEL[engine])}
          overridden={modelOverridden(ctx, 'defaultModels')}
          onReset={() => resetModelField(ctx, 'defaultModels')}
        >
          <AliasSelect
            label={`${ENGINE_LABEL[engine]} ${AGENT_UI.model.defaults}`}
            value={defaultModels?.[engine]}
            disabled={!editable}
            allowEmpty
            emptyLabel="跟随引擎默认"
            onChange={value => {
              if (isGlobalScope(ctx.scope)) {
                ctx.patch(draft => withDefaultModel(draft, engine, value))
              } else {
                const next = { ...(defaultModels ?? {}), [engine]: value }
                if (value === undefined) delete next[engine]
                setModelField(ctx, 'defaultModels', next)
              }
            }}
          />
        </FieldRow>
      ))}
      <ModelCatalogSection ctx={ctx} />
    </>
  )
}
