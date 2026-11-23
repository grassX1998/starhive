import type {
  AgentConfig,
  AgentConfigSecretStatus,
  AgentConfigValue,
  DeviceOverride,
  DeviceSummary,
  EngineInstallPolicy,
  EngineStatusMap,
  EngineUseMap,
  ManagedEngine,
  McpServer,
  McpTransport,
  ModelEntry,
  Skill,
  Subagent,
} from '@starhive/protocol'
import { ENGINE_LOCK, engineCompat, engineStatusOf } from '@starhive/protocol'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../copy'
import { Icon } from '../../icons'
import { fileToBase64 } from '../../api/client'
import type { AgentConfigApi } from './agentApi'
import {
  AliasSelect,
  ArgList,
  AttachmentList,
  CompatCard,
  EngineRow,
  FieldRow,
  ItemList,
  KeyValueTable,
  MarkdownField,
  OverrideBar,
  SecretField,
  SegControl,
  ToolPicker,
  type CompatView,
  type ItemListRow,
} from './AgentConfigFields'
import {
  ENGINE_LABEL,
  ENGINES,
  fieldValue,
  findItem,
  isFieldOverridden,
  isGlobalScope,
  listFor,
  mergedItem,
  nameError,
  nextItemId,
  overrideFor,
  recordToRows,
  rowsToRecord,
  systemEngineDeviceChoice,
  systemEngineEnabledIn,
  systemEngineGlobalEnabled,
  textValue,
  withDefaultModel,
  withEngineToggle,
  withInstructionEngineAppend,
  withInstructions,
  withItemField,
  withModelCatalog,
  withModelField,
  withNewItem,
  withOnlyDevice,
  withOverrideField,
  withOverrideMode,
  withoutItem,
  withoutOverrideField,
  withSystemEngineDevice,
  withSystemEngineEnabled,
  type AgentItem,
  type AgentSection,
  type EffectiveMode,
  type Scope,
  type SystemEngineDeviceChoice,
} from './agentModel'

export interface AgentPanelContext {
  api: AgentConfigApi
  config: AgentConfig
  scope: Scope
  host: string
  devices: DeviceSummary[]
  canWrite: boolean
  readOnly: boolean
  secrets: Record<string, AgentConfigSecretStatus>
  deviceStatus: Record<string, { appliedRev?: number; pendingRev?: number; error?: unknown }>
  liveEngines: Record<string, EngineStatusMap>
  selection: Partial<Record<'skill' | 'mcp' | 'agent', string>>
  onSelect: (kind: 'skill' | 'mcp' | 'agent', id: string) => void
  patch: (mutate: (draft: AgentConfig) => AgentConfig | void) => void
  saveSecret: (secretId: string, value: string) => Promise<boolean>
  deleteSecret: (secretId: string) => Promise<boolean>
  onToast: (message: string) => void
  onOpenWizard: () => void
  onRetryLoad: () => void
}

function overrideOf(ctx: AgentPanelContext, key: string): DeviceOverride | undefined {
  return overrideFor(ctx.config, ctx.scope, key)
}

function itemEditable(ctx: AgentPanelContext, item: AgentItem, key: string): boolean {
  if (!ctx.canWrite) return false
  if (isGlobalScope(ctx.scope)) return true
  if (item.onlyDevice !== undefined) return item.onlyDevice === ctx.scope
  return overrideOf(ctx, key)?.mode === 'custom'
}

export function itemMode(
  ctx: AgentPanelContext,
  item: AgentItem,
  key: string,
): EffectiveMode {
  if (item.onlyDevice !== undefined) return 'only'
  return overrideOf(ctx, key)?.mode ?? 'global'
}

export function compatFor(
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
  override: DeviceOverride | undefined,
): Record<ManagedEngine, CompatView> {
  const merged = mergedItem(item, override)
  const result = {} as Record<ManagedEngine, CompatView>
  for (const engine of ENGINES) {
    result[engine] = engineCompat(kind, merged, engine)
  }
  return result
}

function setItemField(
  ctx: AgentPanelContext,
  key: string,
  field: string,
  value: unknown,
): void {
  if (isGlobalScope(ctx.scope)) {
    ctx.patch(draft => withItemField(draft, key, field, value))
    return
  }
  ctx.patch(draft => withOverrideField(draft, ctx.scope, key, field, value))
}

function modelMode(ctx: AgentPanelContext): EffectiveMode {
  if (isGlobalScope(ctx.scope)) return 'global'
  return overrideOf(ctx, 'model')?.mode ?? 'inherit'
}

function itemTags(ctx: AgentPanelContext, kind: 'skill' | 'mcp' | 'agent', item: AgentItem): ReactNode {
  const key = `${kind}:${item.id}`
  const mode = itemMode(ctx, item, key)
  const compat =
    mode === 'off' ? undefined : compatFor(kind, item, overrideOf(ctx, key))
  const tags: ReactNode[] = []
  if (item.onlyDevice !== undefined) {
    tags.push(
      <span className="ovtag only" key="only">
        {AGENT_UI.override.onlyTag(deviceHost(ctx, item.onlyDevice))}
      </span>,
    )
  } else if (mode === 'custom') {
    tags.push(<span className="ovtag c" key="custom">{AGENT_UI.override.customTag}</span>)
  } else if (mode === 'off') {
    tags.push(<span className="ovtag x" key="off">{AGENT_UI.override.offTag}</span>)
  }
  if (compat !== undefined) {
    for (const engine of ENGINES) {
      const level = compat[engine].level
      if (level === 'full') continue
      tags.push(
        <span className={`em ${level === 'confirm' ? 'ask' : level === 'partial' ? 'part' : 'off'}`} key={engine}>
          <Icon name={engine} />
          {level === 'confirm'
            ? AGENT_UI.compat.confirm
            : level === 'partial'
              ? AGENT_UI.compat.partial
              : AGENT_UI.compat.off}
        </span>,
      )
    }
  }
  return tags.length === 0 ? undefined : <>{tags}</>
}

function missingSecret(ctx: AgentPanelContext, kind: 'skill' | 'mcp' | 'agent', item: AgentItem): boolean {
  if (kind !== 'mcp') return false
  const mcp = item as McpServer
  const values = mcp.transport.type === 'stdio' ? mcp.transport.env : mcp.transport.headers
  if (values === undefined) return false
  return Object.values(values).some(
    value => 'secret' in value && ctx.secrets[value.secret.secretId]?.set !== true,
  )
}

function deviceHost(ctx: AgentPanelContext, deviceId: string): string {
  return ctx.devices.find(device => device.deviceId === deviceId)?.hostname ?? deviceId
}

function titleWithOnly(
  ctx: AgentPanelContext,
  item: AgentItem,
  key: string,
  title: string,
): ReactNode {
  return (
    <>
      {title}
      {item.onlyDevice !== undefined && isGlobalScope(ctx.scope) ? (
        <div className="ovbar">
          <div className="l">
            {AGENT_UI.override.onlyLead(deviceHost(ctx, item.onlyDevice))}
            <small>{AGENT_UI.override.onlySub}</small>
          </div>
          <button
            type="button"
            className="btn sm"
            disabled={!ctx.canWrite}
            onClick={() => ctx.patch(draft => withOnlyDevice(draft, key, undefined))}
          >
            {AGENT_UI.override.promote}
          </button>
        </div>
      ) : null}
    </>
  )
}

// ---------------------------------------------------------------------------
// 1. 模型服务
// ---------------------------------------------------------------------------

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
                        patchEntry(index, event.target.value === '' ? { label: undefined } : { label: event.target.value })
                      }
                    />
                    <input
                      className="inp mono"
                      aria-label={`${ENGINE_LABEL[engine]} ${AGENT_UI.model.catalogVariants}`}
                      placeholder={AGENT_UI.model.catalogVariantsHint}
                      value={(entry.variants ?? []).join(',')}
                      disabled={!editable}
                      onChange={event => patchEntry(index, { variants: modelList(event.target.value) })}
                    />
                    <input
                      className="inp mono"
                      aria-label={`${ENGINE_LABEL[engine]} ${AGENT_UI.model.catalogEfforts}`}
                      placeholder={AGENT_UI.model.catalogEffortsHint}
                      value={(entry.efforts ?? []).join(',')}
                      disabled={!editable}
                      onChange={event => patchEntry(index, { efforts: modelList(event.target.value) })}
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
                          patchEntry(index, event.target.checked ? { thinking: true } : { thinking: undefined })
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
              style={{ color: test.state === 'ok' ? 'var(--ok)' : test.state === 'fail' ? 'var(--err)' : undefined }}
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

// ---------------------------------------------------------------------------
// 2. 全局指令
// ---------------------------------------------------------------------------

export function InstructionsPanel(ctx: AgentPanelContext): ReactNode {
  const override = overrideOf(ctx, 'instructions')
  const mode = override?.mode ?? 'global'
  const [tab, setTab] = useState<'common' | ManagedEngine>('common')
  const [showGlobal, setShowGlobal] = useState(false)
  const editable =
    ctx.canWrite &&
    (isGlobalScope(ctx.scope) || mode === 'custom')
  const operation =
    !isGlobalScope(ctx.scope) && mode === 'custom' && override?.fields?.operation === 'replace'
      ? 'replace'
      : 'append'

  const disabled = mode === 'off'

  if (disabled) {
    return (
      <>
        <OverrideBar
          title={AGENT_UI.instructions.title}
          host={ctx.host}
          mode={mode}
          disabled={!ctx.canWrite}
          onChange={next =>
            ctx.patch(draft => withOverrideMode(draft, ctx.scope, 'instructions', next))
          }
        />
        <div className="cc err">
          <div className="h">
            <Icon name="warn" />
            {AGENT_UI.instructions.disabledTitle(ctx.host)}
          </div>
          {AGENT_UI.instructions.disabledBody}
        </div>
      </>
    )
  }

  return (
    <>
      <h2>
        <Icon name="book" />
        {AGENT_UI.instructions.title}
      </h2>
      <p className="lead">{AGENT_UI.instructions.lead}</p>
      {isGlobalScope(ctx.scope) ? null : (
        <OverrideBar
          title={AGENT_UI.instructions.title}
          host={ctx.host}
          mode={mode}
          disabled={!ctx.canWrite}
          onChange={next =>
            ctx.patch(draft => withOverrideMode(draft, ctx.scope, 'instructions', next))
          }
        />
      )}
      {!isGlobalScope(ctx.scope) && mode === 'custom' ? (
        <div style={{ marginTop: 12 }}>
          <FieldRow label={AGENT_UI.instructions.method}>
            <SegControl
              value={operation}
              options={[
                ['append', AGENT_UI.instructions.append],
                ['replace', AGENT_UI.instructions.replace],
              ]}
              disabled={!editable}
              label={AGENT_UI.instructions.method}
              onChange={value =>
                ctx.patch(draft => withInstructions(draft, ctx.scope, { operation: value }))
              }
            />
          </FieldRow>
          <MarkdownField
            label={AGENT_UI.instructions.title}
            value={textValue((override?.fields?.text as string | undefined) ?? '')}
            disabled={!editable}
            placeholder={
              operation === 'replace'
                ? AGENT_UI.instructions.replacePlaceholder
                : AGENT_UI.instructions.appendPlaceholder
            }
            onChange={value => ctx.patch(draft => withInstructions(draft, ctx.scope, { text: value }))}
          />
          <div className="sect">
            {AGENT_UI.instructions.globalReference}
            <span className="grow" />
            <button type="button" className="lnk" onClick={() => setShowGlobal(v => !v)}>
              {showGlobal ? AGENT_UI.common.collapse : AGENT_UI.common.expand}
            </button>
          </div>
          {showGlobal ? (
            <div className="log">{textValue(ctx.config.instructions.text) || AGENT_UI.instructions.empty}</div>
          ) : (
            <p className="muted small" style={{ margin: 0 }}>
              {textValue(ctx.config.instructions.text).split('\n')[0] ?? AGENT_UI.instructions.empty} ·{' '}
              {AGENT_UI.common.charCount(textValue(ctx.config.instructions.text).length)}
            </p>
          )}
        </div>
      ) : (
        <div style={{ marginTop: 12 }}>
          <div className="etabs">
            <button
              type="button"
              className={`etab${tab === 'common' ? ' on' : ''}`}
              aria-pressed={tab === 'common'}
              onClick={() => setTab('common')}
            >
              {AGENT_UI.instructions.commonTab}
            </button>
            {ENGINES.map(engine => {
              const append = ctx.config.instructions.byEngine?.[engine]?.append
              return (
                <button
                  key={engine}
                  type="button"
                  className={`etab${tab === engine ? ' on' : ''}`}
                  aria-pressed={tab === engine}
                  onClick={() => setTab(engine)}
                >
                  <Icon name={engine} />
                  {AGENT_UI.instructions.engineAppend(ENGINE_LABEL[engine])}
                  {textValue(append ?? '') !== '' ? <span className="d" title="有内容" /> : null}
                </button>
              )
            })}
          </div>
          <p className="muted small" style={{ margin: '8px 0' }}>
            {tab === 'common'
              ? AGENT_UI.instructions.commonHint
              : AGENT_UI.instructions.engineHint(ENGINE_LABEL[tab])}
          </p>
          <MarkdownField
            key={tab}
            label={
              tab === 'common'
                ? AGENT_UI.instructions.title
                : AGENT_UI.instructions.engineAppend(ENGINE_LABEL[tab])
            }
            value={
              tab === 'common'
                ? textValue(ctx.config.instructions.text)
                : textValue(ctx.config.instructions.byEngine?.[tab]?.append ?? '')
            }
            disabled={!editable}
            placeholder={
              tab === 'common'
                ? AGENT_UI.instructions.commonPlaceholder
                : AGENT_UI.instructions.enginePlaceholder(ENGINE_LABEL[tab])
            }
            onChange={value => {
              if (tab === 'common') {
                ctx.patch(draft => withInstructions(draft, 'global', { text: value }))
              } else {
                ctx.patch(draft => withInstructionEngineAppend(draft, tab, value))
              }
            }}
          />
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// 3 / 4 / 5. Skills / MCP / Subagents 共用列表与引擎行
// ---------------------------------------------------------------------------

function engineSection(
  ctx: AgentPanelContext,
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
): ReactNode {
  const key = `${kind}:${item.id}`
  const override = overrideOf(ctx, key)
  const compat = compatFor(kind, item, override)
  const editable = itemEditable(ctx, item, key)
  const engines = (override?.mode === 'custom' && override.fields?.engines !== undefined
    ? mergedItem(item, override).engines
    : item.engines) as EngineUseMap
  return (
    <>
      <div className="sect">
        在这些引擎中使用
        <span className="grow" />
      </div>
      <EngineRow
        itemKey={key}
        engines={engines}
        compat={compat}
        disabled={!editable || itemMode(ctx, item, key) === 'off'}
        onToggle={engine =>
          ctx.patch(draft =>
            withEngineToggle(
              draft,
              ctx.scope,
              key,
              engine,
              engines[engine].enabled !== true,
            ),
          )
        }
      />
      <CompatCard
        kind={kind}
        compat={compat}
        engines={engines}
        editable={editable}
        onChoose={choice => {
          if (choice === 'instr') {
            ctx.patch(draft => withEngineToggle(draft, ctx.scope, key, 'codex', true, true))
          } else if (choice === 'off') {
            ctx.patch(draft => withEngineToggle(draft, ctx.scope, key, 'codex', false))
          } else {
            ctx.patch(draft => withEngineToggle(draft, ctx.scope, key, 'codex', true, false))
          }
        }}
      />
      {systemEngineCompatNote(ctx, kind, item, override)}
    </>
  )
}

/**
 * 系统引擎 agy 不在按引擎开关里（A3）：它的 MCP 集合由托管引擎的开关派生，Skills / Subagents
 * 本期不下发。这里只给只读提示，且只在本范围启用了 Antigravity 时出现。
 */
function systemEngineCompatNote(
  ctx: AgentPanelContext,
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
  override: DeviceOverride | undefined,
): ReactNode {
  if (!systemEngineEnabledIn(ctx.config, 'agy', ctx.scope)) return null
  const compat = engineCompat(kind, mergedItem(item, override), 'agy')
  if (compat.level === 'full') return null
  const reasons = compat.reasons.map(code => AGENT_UI.compat.reasons[code] ?? code).join('；')
  return (
    <p className="muted small sysnote" role="note">
      <Icon name="agy" /> {reasons}
    </p>
  )
}

function withPanelEditor(
  ctx: AgentPanelContext,
  key: string,
  item: AgentItem,
  title: ReactNode,
  name: string,
  body: ReactNode,
): ReactNode {
  const mode = itemMode(ctx, item, key)
  return (
    <>
      <h2>{title}</h2>
      {titleWithOnly(ctx, item, key, '')}
      {!isGlobalScope(ctx.scope) && item.onlyDevice === undefined ? (
        <OverrideBar
          title={name}
          host={ctx.host}
          mode={mode}
          disabled={!ctx.canWrite}
          onChange={next => ctx.patch(draft => withOverrideMode(draft, ctx.scope, key, next))}
        />
      ) : null}
      {mode === 'off' ? (
        <div className="cc err">
          <div className="h">
            <Icon name="warn" />
            {AGENT_UI.override.offSub(name, ctx.host)}
          </div>
        </div>
      ) : (
        body
      )}
    </>
  )
}

function deleteButton(
  ctx: AgentPanelContext,
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
): ReactNode {
  const allowed =
    ctx.canWrite && (isGlobalScope(ctx.scope) || item.onlyDevice === ctx.scope)
  return (
    <div style={{ marginTop: 26, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
      <button
        type="button"
        className="btn sm dang"
        disabled={!allowed}
        title={AGENT_UI.common.deleteHint}
        onClick={() => {
          ctx.patch(draft => withoutItem(draft, kind, item.id))
          ctx.onToast(`已删除「${item.name}」，点「放弃更改」可以恢复`)
        }}
      >
        <Icon name="trash" />
        {AGENT_UI.common.delete}
        {isGlobalScope(ctx.scope) && item.onlyDevice === undefined
          ? AGENT_UI.common.deleteAll
          : ''}
      </button>
    </div>
  )
}

function ListPanel(props: {
  ctx: AgentPanelContext
  kind: 'skill' | 'mcp' | 'agent'
  title: string
  newLabel: string
  baseId: string
  emptyIcon: 'flask' | 'plug' | 'agent'
  emptyTitle: string
  emptyBody: string
  render: (item: AgentItem, key: string) => ReactNode
  icon: 'flask' | 'plug' | 'agent'
  description: (item: AgentItem) => string
}): ReactNode {
  const { ctx, kind } = props
  const items = listFor(ctx.config, kind)
  const visible = items.filter(
    item =>
      item.onlyDevice === undefined ||
      isGlobalScope(ctx.scope) ||
      item.onlyDevice === ctx.scope,
  )
  const selectedId =
    visible.find(item => item.id === ctx.selection[kind])?.id ?? visible[0]?.id
  const selected = selectedId === undefined ? undefined : visible.find(item => item.id === selectedId)
  const rows: ItemListRow[] = visible.map(item => ({
    id: item.id,
    name: item.name,
    description: props.description(item),
    tags: (
      <>
        {itemTags(ctx, kind, item)}
        {missingSecret(ctx, kind, item) ? (
          <span className="em ask" key="missing">
            缺少密钥
          </span>
        ) : null}
      </>
    ),
    off: itemMode(ctx, item, `${kind}:${item.id}`) === 'off',
  }))
  const list = (
    <ItemList
      title={props.title}
      newLabel={props.newLabel}
      rows={rows}
      selectedId={selectedId}
      disabled={!ctx.canWrite}
      onSelect={id => ctx.onSelect(kind, id)}
      onNew={() => {
        const id = nextItemId(ctx.config, kind, props.baseId)
        ctx.patch(draft => withNewItem(draft, kind, ctx.scope, id))
        ctx.onSelect(kind, id)
        ctx.onToast(
          isGlobalScope(ctx.scope)
            ? '已新建，保存后同步到所有设备'
            : `已新建，只在 ${ctx.host} 上使用`,
        )
      }}
    />
  )
  if (selected === undefined) {
    return (
      <>
        {list}
        <div className="pempty">
          <Icon name={props.emptyIcon} />
          <b>{props.emptyTitle}</b>
          <p className="small" style={{ margin: 0, maxWidth: 320 }}>{props.emptyBody}</p>
          <div className="chips">
            <button
              type="button"
              className="btn sm pri"
              disabled={!ctx.canWrite}
              onClick={() => {
                const id = nextItemId(ctx.config, kind, props.baseId)
                ctx.patch(draft => withNewItem(draft, kind, ctx.scope, id))
                ctx.onSelect(kind, id)
              }}
            >
              <Icon name="plus" />
              {props.newLabel}
            </button>
            <button type="button" className="btn sm" onClick={ctx.onOpenWizard}>
              {AGENT_UI.common.fromDevice}
            </button>
          </div>
        </div>
      </>
    )
  }
  const key = `${kind}:${selected.id}`
  const title = (
    <>
      <Icon name={props.icon} />
      {selected.name}
    </>
  )
  return (
    <>
      {list}
      <div className="ed-body">
        {withPanelEditor(ctx, key, selected, title, selected.name, props.render(selected, key))}
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export function SkillsPanel(ctx: AgentPanelContext): ReactNode {
  return (
    <ListPanel
      ctx={ctx}
      kind="skill"
      title={AGENT_UI.skills.title}
      newLabel={AGENT_UI.skills.newSkill}
      baseId="new-skill"
      icon="flask"
      emptyIcon="flask"
      emptyTitle={AGENT_UI.skills.emptyTitle}
      emptyBody={AGENT_UI.skills.emptyBody}
      description={item => (item as Skill).description}
      render={(raw, key) => {
        const item = raw as Skill
        const override = overrideOf(ctx, key)
        const editable = itemEditable(ctx, item, key)
        const name = fieldValue(item, override, 'name')
        const description = fieldValue(item, override, 'description')
        const body = textValue(fieldValue(item, override, 'body'))
        const files = fieldValue(item, override, 'files')
        const error = nameError('skill', name, listFor(ctx.config, 'skill'), item.id, {
          empty: AGENT_UI.skills.nameErrorEmpty,
          format: AGENT_UI.skills.nameErrorFormat,
          duplicate: AGENT_UI.skills.nameErrorDuplicate,
        })
        const attachmentsEditable =
          editable && (isGlobalScope(ctx.scope) || item.onlyDevice === ctx.scope)
        return (
          <>
            {engineSection(ctx, 'skill', item)}
            <div className="sect">
              基本信息
              <span className="grow" />
            </div>
            <FieldRow
              label={AGENT_UI.skills.name}
              extra={error === '' ? null : <div className="ferr">{error}</div>}
              overridden={isFieldOverridden(override, 'name')}
              onReset={() => ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'name'))}
            >
              <input
                className={`inp mono${error === '' ? '' : ' bad'}`}
                aria-label={AGENT_UI.skills.name}
                value={name}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'name', event.target.value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.skills.description}
              hint={AGENT_UI.skills.descriptionHint}
              overridden={isFieldOverridden(override, 'description')}
              onReset={() =>
                ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'description'))
              }
            >
              <input
                className="inp"
                aria-label={AGENT_UI.skills.description}
                placeholder={AGENT_UI.skills.descriptionPlaceholder}
                value={description}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'description', event.target.value)}
              />
            </FieldRow>
            <div className="sect">
              {AGENT_UI.skills.body}
              <span className="grow" />
            </div>
            <MarkdownField
              label={AGENT_UI.skills.body}
              value={body}
              disabled={!editable}
              placeholder={AGENT_UI.skills.bodyPlaceholder}
              onChange={value => setItemField(ctx, key, 'body', value)}
            />
            <div className="sect">
              {AGENT_UI.skills.attachments(files.length)}
              <span className="grow" />
            </div>
            <AttachmentList
              files={files}
              editable={attachmentsEditable}
              onAdd={incoming => {
                void (async () => {
                  for (const file of Array.from(incoming)) {
                    const dataBase64 = await fileToBase64(file)
                    const executable = /\.(sh|py|mjs)$/i.test(file.name)
                    try {
                      const response = await ctx.api.uploadAgentConfigSkillFile(item.id, {
                        relativePath: file.name,
                        dataBase64,
                        executable,
                      })
                      ctx.patch(draft => {
                        const current = findItem(draft, key) as Skill | undefined
                        if (current === undefined) return
                        current.files = [
                          ...current.files.filter(entry => entry.path !== response.file.path),
                          response.file,
                        ]
                      })
                    } catch {
                      ctx.onToast('附件没有上传成功，请稍后再试')
                    }
                  }
                })()
              }}
              onRemove={index =>
                ctx.patch(draft => {
                  const current = findItem(draft, key) as Skill | undefined
                  if (current === undefined) return
                  current.files = current.files.filter((_, i) => i !== index)
                })
              }
              onToggleExecutable={index =>
                ctx.patch(draft => {
                  const current = findItem(draft, key) as Skill | undefined
                  if (current === undefined) return
                  current.files = current.files.map((file, i) =>
                    i === index ? { ...file, executable: !file.executable } : file,
                  )
                })
              }
            />
            {deleteButton(ctx, 'skill', item)}
          </>
        )
      }}
    />
  )
}

// ---------------------------------------------------------------------------
// MCP 服务
// ---------------------------------------------------------------------------

export function McpPanel(ctx: AgentPanelContext): ReactNode {
  return (
    <ListPanel
      ctx={ctx}
      kind="mcp"
      title={AGENT_UI.mcp.title}
      newLabel={AGENT_UI.mcp.newMcp}
      baseId="new-server"
      icon="plug"
      emptyIcon="plug"
      emptyTitle={AGENT_UI.mcp.emptyTitle}
      emptyBody={AGENT_UI.mcp.emptyBody}
      description={item => {
        const mcp = item as McpServer
        return mcp.transport.type === 'stdio'
          ? `${AGENT_UI.mcp.localTag} · ${mcp.transport.command || '未填写'}`
          : AGENT_UI.mcp.remoteTag
      }}
      render={(raw, key) => {
        const item = raw as McpServer
        const override = overrideOf(ctx, key)
        const editable = itemEditable(ctx, item, key)
        const name = fieldValue(item, override, 'name')
        const transport = fieldValue(item, override, 'transport')
        const startup = fieldValue(item, override, 'startupTimeoutSec') ?? 30
        const call = fieldValue(item, override, 'toolTimeoutSec') ?? 120
        const error = nameError('mcp', name, listFor(ctx.config, 'mcp'), item.id, {
          empty: AGENT_UI.skills.nameErrorEmpty,
          format: AGENT_UI.skills.nameErrorFormat,
          duplicate: AGENT_UI.skills.nameErrorDuplicate,
        })
        const setTransport = (next: McpTransport): void =>
          setItemField(ctx, key, 'transport', next)
        const secretRows = (
          field: 'env' | 'headers',
          values: Record<string, AgentConfigValue> | undefined,
          placeholder: string,
        ): ReactNode => (
          <KeyValueTable
            key={field}
            label={field === 'env' ? AGENT_UI.mcp.env : AGENT_UI.mcp.headers}
            rows={recordToRows(values, `${item.id}:${field}`) ?? []}
            secretIdFor={rowKey => `${item.id}:${field}:${rowKey}`}
            onChange={rows =>
              setTransport({
                ...transport,
                [field]: rowsToRecord(rows),
              } as McpTransport)
            }
            disabled={!editable}
            keyPlaceholder={placeholder}
            secretStatus={ctx.secrets}
            onSaveSecret={ctx.saveSecret}
            onDeleteSecret={ctx.deleteSecret}
          />
        )
        return (
          <>
            {engineSection(ctx, 'mcp', item)}
            <div className="sect">
              连接
              <span className="grow" />
            </div>
            <FieldRow
              label={AGENT_UI.mcp.name}
              extra={error === '' ? null : <div className="ferr">{error}</div>}
              overridden={isFieldOverridden(override, 'name')}
              onReset={() => ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'name'))}
            >
              <input
                className={`inp mono${error === '' ? '' : ' bad'}`}
                aria-label={AGENT_UI.mcp.name}
                value={name}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'name', event.target.value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.mcp.type}
              small={
                transport.type === 'stdio' ? AGENT_UI.mcp.localHint : AGENT_UI.mcp.remoteHint
              }
              overridden={isFieldOverridden(override, 'transport')}
              onReset={() =>
                ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'transport'))
              }
            >
              <SegControl
                value={transport.type === 'stdio' ? 'local' : 'remote'}
                options={[
                  ['local', AGENT_UI.mcp.local],
                  ['remote', AGENT_UI.mcp.remote],
                ]}
                disabled={!editable}
                label={AGENT_UI.mcp.type}
                onChange={value =>
                  setTransport(
                    value === 'local'
                      ? { type: 'stdio', command: '' }
                      : { type: 'http', url: '' },
                  )
                }
              />
            </FieldRow>
            {transport.type === 'stdio' ? (
              <>
                <FieldRow
                  label={AGENT_UI.mcp.command}
                  extra={
                    transport.command === '' ? (
                      <div className="ferr">{AGENT_UI.mcp.commandError}</div>
                    ) : null
                  }
                >
                  <input
                    className={`inp mono${transport.command === '' ? ' bad' : ''}`}
                    aria-label={AGENT_UI.mcp.command}
                    placeholder={AGENT_UI.mcp.commandPlaceholder}
                    value={transport.command}
                    disabled={!editable}
                    onChange={event => setTransport({ ...transport, command: event.target.value })}
                  />
                </FieldRow>
                <FieldRow label={AGENT_UI.mcp.args} hint={AGENT_UI.mcp.argsHint}>
                  <ArgList
                    args={transport.args ?? []}
                    disabled={!editable}
                    label={AGENT_UI.mcp.args}
                    onChange={args => setTransport({ ...transport, args })}
                  />
                </FieldRow>
                <FieldRow
                  label={AGENT_UI.mcp.cwd}
                  small={AGENT_UI.mcp.cwdSub}
                  extra={
                    <div className="fhint">
                      <Icon name="warn" />
                      <span>{AGENT_UI.mcp.cwdHint}</span>
                    </div>
                  }
                >
                  <input
                    className="inp mono"
                    aria-label={AGENT_UI.mcp.cwd}
                    placeholder={AGENT_UI.mcp.cwdPlaceholder}
                    value={transport.cwd ?? ''}
                    disabled={!editable}
                    onChange={event => {
                      const cwd = event.target.value
                      const next = { ...transport }
                      if (cwd === '') delete next.cwd
                      else next.cwd = cwd
                      setTransport(next)
                    }}
                  />
                </FieldRow>
                <FieldRow label={AGENT_UI.mcp.env} small={AGENT_UI.mcp.envSub}>
                  {secretRows('env', transport.env, AGENT_UI.mcp.envPlaceholder)}
                </FieldRow>
              </>
            ) : (
              <>
                <FieldRow label={AGENT_UI.model.address}>
                  <input
                    className="inp mono"
                    aria-label={AGENT_UI.model.address}
                    placeholder="https://…"
                    value={transport.url}
                    disabled={!editable}
                    onChange={event => setTransport({ ...transport, url: event.target.value })}
                  />
                </FieldRow>
                <FieldRow
                  label={AGENT_UI.mcp.transport}
                  hint={transport.type === 'http' ? AGENT_UI.mcp.transportHint : undefined}
                  extra={
                    transport.type === 'sse' ? (
                      <div className="fhint err">
                        <Icon name="warn" />
                        <span>{AGENT_UI.mcp.sseHint}</span>
                      </div>
                    ) : null
                  }
                >
                  <SegControl
                    value={transport.type}
                    options={[
                      ['http', AGENT_UI.mcp.http],
                      ['sse', AGENT_UI.mcp.sse],
                    ]}
                    disabled={!editable}
                    label={AGENT_UI.mcp.transport}
                    onChange={value =>
                      setTransport(
                        value === 'http'
                          ? { type: 'http', url: transport.url, headers: transport.headers }
                          : { type: 'sse', url: transport.url, headers: transport.headers },
                      )
                    }
                  />
                </FieldRow>
                <FieldRow label={AGENT_UI.mcp.headers} small={AGENT_UI.mcp.headersSub}>
                  {secretRows('headers', transport.headers, AGENT_UI.mcp.headersPlaceholder)}
                </FieldRow>
              </>
            )}
            <div className="sect">
              {AGENT_UI.mcp.timeout}
              <span className="grow" />
            </div>
            <FieldRow
              label={AGENT_UI.mcp.startup}
              small={AGENT_UI.mcp.startupHint}
              overridden={isFieldOverridden(override, 'startupTimeoutSec')}
              onReset={() =>
                ctx.patch(draft =>
                  withoutOverrideField(draft, ctx.scope, key, 'startupTimeoutSec'),
                )
              }
            >
              <input
                className="num"
                type="number"
                min="1"
                aria-label={AGENT_UI.mcp.startup}
                value={startup}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'startupTimeoutSec', Number(event.target.value))}
              />{' '}
              {AGENT_UI.mcp.seconds}
            </FieldRow>
            <FieldRow
              label={AGENT_UI.mcp.call}
              small={AGENT_UI.mcp.callHint}
              overridden={isFieldOverridden(override, 'toolTimeoutSec')}
              onReset={() =>
                ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'toolTimeoutSec'))
              }
            >
              <input
                className="num"
                type="number"
                min="1"
                aria-label={AGENT_UI.mcp.call}
                value={call}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'toolTimeoutSec', Number(event.target.value))}
              />{' '}
              {AGENT_UI.mcp.seconds}
            </FieldRow>
            {deleteButton(ctx, 'mcp', item)}
          </>
        )
      }}
    />
  )
}

// ---------------------------------------------------------------------------
// Subagents
// ---------------------------------------------------------------------------

export function SubagentsPanel(ctx: AgentPanelContext): ReactNode {
  return (
    <ListPanel
      ctx={ctx}
      kind="agent"
      title={AGENT_UI.agents.title}
      newLabel={AGENT_UI.agents.newAgent}
      baseId="new-agent"
      icon="agent"
      emptyIcon="agent"
      emptyTitle={AGENT_UI.agents.emptyTitle}
      emptyBody={AGENT_UI.agents.emptyBody}
      description={item => (item as Subagent).description}
      render={(raw, key) => {
        const item = raw as Subagent
        const override = overrideOf(ctx, key)
        const editable = itemEditable(ctx, item, key)
        const name = fieldValue(item, override, 'name')
        const description = fieldValue(item, override, 'description')
        const model = fieldValue(item, override, 'model')
        const modelByEngine = fieldValue(item, override, 'modelByEngine') ?? {}
        const tools = fieldValue(item, override, 'tools')
        const prompt = textValue(fieldValue(item, override, 'prompt'))
        const perEngineSet = ENGINES.some(engine => modelByEngine?.[engine] !== undefined)
        const error = nameError('agent', name, listFor(ctx.config, 'agent'), item.id, {
          empty: AGENT_UI.skills.nameErrorEmpty,
          format: AGENT_UI.skills.nameErrorFormat,
          duplicate: AGENT_UI.skills.nameErrorDuplicate,
        })
        return (
          <>
            {engineSection(ctx, 'agent', item)}
            <div className="sect">
              基本信息
              <span className="grow" />
            </div>
            <FieldRow
              label={AGENT_UI.agents.name}
              extra={error === '' ? null : <div className="ferr">{error}</div>}
              overridden={isFieldOverridden(override, 'name')}
              onReset={() => ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'name'))}
            >
              <input
                className={`inp mono${error === '' ? '' : ' bad'}`}
                aria-label={AGENT_UI.agents.name}
                value={name}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'name', event.target.value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.agents.description}
              hint={AGENT_UI.agents.descriptionHint}
              overridden={isFieldOverridden(override, 'description')}
              onReset={() =>
                ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'description'))
              }
            >
              <input
                className="inp"
                aria-label={AGENT_UI.agents.description}
                placeholder={AGENT_UI.agents.descriptionPlaceholder}
                value={description}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'description', event.target.value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.agents.model}
              overridden={isFieldOverridden(override, 'model')}
              onReset={() => ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'model'))}
              extra={
                <>
                  <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
                    {ENGINES.map(engine => (
                      <div
                        key={engine}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '110px 1fr',
                          gap: 8,
                          alignItems: 'center',
                        }}
                      >
                        <span className="small">
                          <Icon name={engine} /> {ENGINE_LABEL[engine]}
                        </span>
                        <AliasSelect
                          label={`${ENGINE_LABEL[engine]} ${AGENT_UI.agents.model}`}
                          value={modelByEngine?.[engine]}
                          disabled={!editable}
                          allowEmpty
                          emptyLabel={AGENT_UI.agents.modelByEngineSame}
                          onChange={value => {
                            const next = { ...(modelByEngine ?? {}) }
                            if (value === undefined) delete next[engine]
                            else next[engine] = value
                            setItemField(ctx, key, 'modelByEngine', next)
                          }}
                        />
                      </div>
                    ))}
                  </div>
                  {perEngineSet ? <div className="hint">{AGENT_UI.agents.modelByEngineSet}</div> : null}
                </>
              }
            >
              <AliasSelect
                label={AGENT_UI.agents.model}
                value={model}
                disabled={!editable}
                allowEmpty
                emptyLabel={AGENT_UI.agents.modelFollow}
                onChange={value => setItemField(ctx, key, 'model', value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.agents.tools}
              small={AGENT_UI.agents.toolsSub}
              hint={tools !== 'all' ? AGENT_UI.agents.toolsLimitHint : undefined}
              overridden={isFieldOverridden(override, 'tools')}
              onReset={() => ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'tools'))}
            >
              <SegControl
                value={tools === 'all' ? 'all' : 'some'}
                options={[
                  ['all', AGENT_UI.agents.toolAll],
                  ['some', AGENT_UI.agents.toolSome],
                ]}
                disabled={!editable}
                label={AGENT_UI.agents.tools}
                onChange={value =>
                  setItemField(ctx, key, 'tools', value === 'all' ? 'all' : [])
                }
              />
              <ToolPicker
                value={tools}
                disabled={!editable}
                onChange={value => setItemField(ctx, key, 'tools', value)}
              />
            </FieldRow>
            <div className="sect">
              {AGENT_UI.agents.prompt}
              <span className="grow" />
            </div>
            <MarkdownField
              label={AGENT_UI.agents.prompt}
              value={prompt}
              disabled={!editable}
              placeholder={AGENT_UI.agents.promptPlaceholder}
              onChange={value => setItemField(ctx, key, 'prompt', value)}
            />
            {deleteButton(ctx, 'agent', item)}
          </>
        )
      }}
    />
  )
}

// ---------------------------------------------------------------------------
// 6. 引擎版本
// ---------------------------------------------------------------------------

function lockedVersion(engine: ManagedEngine): string {
  const entry = ENGINE_LOCK[engine]['linux-x64']
  return entry.version
}

export function EnginesPanel(ctx: AgentPanelContext): ReactNode {
  const [policies, setPolicies] = useState<Record<string, EngineInstallPolicy>>({})
  const [pending, setPending] = useState<Record<string, boolean>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [loadFailed, setLoadFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const next: Record<string, EngineInstallPolicy> = {}
      let failed = false
      for (const device of ctx.devices) {
        try {
          const response = await ctx.api.getDeviceEngines(device.deviceId)
          next[device.deviceId] = response.policy
        } catch {
          failed = true
        }
      }
      if (cancelled) return
      setPolicies(next)
      setLoadFailed(failed)
    })()
    return () => {
      cancelled = true
    }
  }, [ctx.api, ctx.devices])

  const autoOn = useMemo(() => {
    if (ctx.devices.length === 0) return false
    return ctx.devices.every(device => (policies[device.deviceId] ?? 'auto') === 'auto')
  }, [ctx.devices, policies])

  const setPolicy = async (deviceId: string, policy: EngineInstallPolicy): Promise<void> => {
    const previous = policies[deviceId] ?? 'auto'
    setPolicies(current => ({ ...current, [deviceId]: policy }))
    try {
      await ctx.api.updateDeviceEnginePolicy(deviceId, policy)
      ctx.onToast(policy === 'auto' ? AGENT_UI.engines.autoOnToast : AGENT_UI.engines.autoOffToast)
    } catch {
      setPolicies(current => ({ ...current, [deviceId]: previous }))
      ctx.onToast(AGENT_UI.errors.loadBody)
    }
  }

  const toggleAuto = async (on: boolean): Promise<void> => {
    await Promise.all(ctx.devices.map(device => setPolicy(device.deviceId, on ? 'auto' : 'off')))
  }

  const ensure = async (device: DeviceSummary, engine: ManagedEngine): Promise<void> => {
    const key = `${device.deviceId}:${engine}`
    setPending(current => ({ ...current, [key]: true }))
    try {
      await ctx.api.ensureDeviceEngine(device.deviceId, engine)
      ctx.onToast(AGENT_UI.engines.installToast(device.hostname, ENGINE_LABEL[engine]))
    } catch {
      ctx.onToast(AGENT_UI.errors.loadBody)
    } finally {
      setPending(current => ({ ...current, [key]: false }))
    }
  }

  const devices = isGlobalScope(ctx.scope)
    ? ctx.devices
    : ctx.devices.filter(device => device.deviceId === ctx.scope)

  const cell = (device: DeviceSummary, engine: ManagedEngine): ReactNode => {
    const policy = policies[device.deviceId] ?? 'auto'
    const status = (ctx.liveEngines[device.deviceId] ?? device.engines)?.[engine]
    if (device.engines === undefined && ctx.liveEngines[device.deviceId] === undefined) {
      return (
        <>
          <span className="pill na">{AGENT_UI.engines.deviceOutdated}</span>
          <span className="sub">{AGENT_UI.engines.deviceOutdatedHint}</span>
        </>
      )
    }
    if (policy === 'off') {
      return (
        <>
          <span className="pill na">{AGENT_UI.engines.notInstallCell}</span>
          <span className="sub">{AGENT_UI.engines.notInstallHint}</span>
        </>
      )
    }
    if (device.status !== 'online' && status?.status !== 'ready') {
      return (
        <>
          <span className="pill need">{AGENT_UI.engines.statusMissing}</span>
          <span className="sub">{AGENT_UI.engines.offlineInstall}</span>
        </>
      )
    }
    if (status === undefined || status.status === 'missing') {
      return (
        <>
          <span className="pill need">{AGENT_UI.engines.statusMissing}</span>
          <span className="sub">
            {status?.activeVersion === undefined
              ? AGENT_UI.engines.statusNotInstalled
              : AGENT_UI.engines.statusCurrent(status.activeVersion)}
          </span>
          <button
            type="button"
            className="btn sm"
            style={{ marginTop: 4 }}
            disabled={!ctx.canWrite || pending[`${device.deviceId}:${engine}`] === true}
            onClick={() => void ensure(device, engine)}
          >
            {AGENT_UI.engines.installNow}
          </button>
        </>
      )
    }
    if (status.status === 'installing') {
      return (
        <>
          <span className="pill run">
            <span className="spin" />
            {AGENT_UI.engines.statusInstalling(status.progress ?? 0)}
          </span>
          <span className="sub">{AGENT_UI.engines.installingHint}</span>
        </>
      )
    }
    if (status.status === 'failed') {
      const key = `${device.deviceId}:${engine}`
      return (
        <>
          <span className="pill fail">
            <Icon name="warn" />
            {AGENT_UI.engines.statusFailed}
          </span>
          <span className="sub">{status.error ?? ''}</span>
          <div className="chips" style={{ marginTop: 4 }}>
            <button
              type="button"
              className="btn sm"
              disabled={!ctx.canWrite || pending[key] === true}
              onClick={() => void ensure(device, engine)}
            >
              {AGENT_UI.engines.retry}
            </button>
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => setExpanded(current => ({ ...current, [key]: !current[key] }))}
            >
              {expanded[key] === true ? AGENT_UI.common.collapse : AGENT_UI.engines.viewReason}
            </button>
          </div>
          {expanded[key] === true && status.error !== undefined ? (
            <div className="log">{status.error}</div>
          ) : null}
        </>
      )
    }
    return (
      <>
        <span className="pill ok">
          <Icon name="check" />
          {AGENT_UI.engines.statusReady}
        </span>
        <span className="sub mono">
          {status.activeVersion ?? lockedVersion(engine)}
          {device.status === 'online' ? '' : ` · ${AGENT_UI.engines.statusLastReport}`}
        </span>
      </>
    )
  }

  /** 系统引擎：只显示检测结果，没有安装/更新按钮（A1）。 */
  const systemCell = (device: DeviceSummary): ReactNode => {
    const live = ctx.liveEngines[device.deviceId] ?? device.engines
    if (live === undefined) {
      return (
        <>
          <span className="pill na">{AGENT_UI.engines.deviceOutdated}</span>
          <span className="sub">{AGENT_UI.engines.deviceOutdatedHint}</span>
        </>
      )
    }
    const status = engineStatusOf(live, 'agy') ?? { status: 'missing' as const }
    const enabled = systemEngineEnabledIn(ctx.config, 'agy', device.deviceId)
    const disabledNote = enabled ? null : (
      <span className="sub">{AGENT_UI.engines.statusSystemDisabled}</span>
    )
    if (status.status === 'ready') {
      return (
        <>
          <span className="pill ok">
            <Icon name="check" />
            {AGENT_UI.engines.statusSystem(status.activeVersion)}
          </span>
          {disabledNote}
        </>
      )
    }
    if (status.status === 'failed') {
      return (
        <>
          <span className="pill fail">
            <Icon name="warn" />
            {AGENT_UI.engines.statusSystemFailed}
          </span>
          <span className="sub">{status.error ?? AGENT_UI.engines.statusSystemMissingHint}</span>
          {disabledNote}
        </>
      )
    }
    return (
      <>
        <span className="pill na">{AGENT_UI.engines.statusSystemMissing}</span>
        <span className="sub">{AGENT_UI.engines.statusSystemMissingHint}</span>
        {disabledNote}
      </>
    )
  }

  const globalSystemEnabled = systemEngineGlobalEnabled(ctx.config, 'agy')

  return (
    <>
      <h2>
        <Icon name="up" />
        {AGENT_UI.engines.title}
      </h2>
      <p className="lead">{AGENT_UI.engines.lead}</p>
      {isGlobalScope(ctx.scope) ? (
        <div className="grp">
          {ENGINES.map(engine => (
            <div className="gi" key={engine}>
              <Icon name={engine} />
              <div className="l">
                {ENGINE_LABEL[engine]} <span className="mono">{lockedVersion(engine)}</span>
                <small>{AGENT_UI.engines.lockHint}</small>
              </div>
            </div>
          ))}
          <div className="gi">
            <div className="l">
              {AGENT_UI.engines.autoInstall}
              <small>{AGENT_UI.engines.autoInstallHint}</small>
            </div>
            <SegControl
              value={autoOn ? 'on' : 'off'}
              options={[
                ['on', AGENT_UI.engines.autoOn],
                ['off', AGENT_UI.engines.autoOff],
              ]}
              disabled={!ctx.canWrite}
              label={AGENT_UI.engines.autoInstall}
              onChange={value => void toggleAuto(value === 'on')}
            />
          </div>
          <div className="gi">
            <Icon name="agy" />
            <div className="l">
              {AGENT_UI.engines.systemTitle}
              <small>{AGENT_UI.engines.systemHint}</small>
            </div>
            <SegControl
              value={globalSystemEnabled ? 'on' : 'off'}
              options={[
                ['on', AGENT_UI.engines.systemOn],
                ['off', AGENT_UI.engines.systemOff],
              ]}
              disabled={!ctx.canWrite}
              label={AGENT_UI.engines.systemTitle}
              onChange={value =>
                ctx.patch(draft => withSystemEngineEnabled(draft, 'agy', value === 'on'))
              }
            />
          </div>
        </div>
      ) : (
        <div className="grp">
          <div className="gi">
            <div className="l">
              {AGENT_UI.engines.devicePolicy(ctx.host)}
              <small>{AGENT_UI.engines.devicePolicyHint}</small>
            </div>
            <SegControl
              value={policies[ctx.scope] ?? 'auto'}
              options={[
                ['auto', AGENT_UI.engines.install],
                ['manual', AGENT_UI.engines.manual],
                ['off', AGENT_UI.engines.dontInstall],
              ]}
              disabled={!ctx.canWrite}
              label={AGENT_UI.engines.devicePolicy(ctx.host)}
              onChange={value => void setPolicy(ctx.scope, value)}
            />
          </div>
          <div className="gi">
            <Icon name="agy" />
            <div className="l">
              {AGENT_UI.engines.systemDevice(ctx.host)}
              <small>{AGENT_UI.engines.systemDeviceHint}</small>
            </div>
            <SegControl<SystemEngineDeviceChoice>
              value={systemEngineDeviceChoice(ctx.config, 'agy', ctx.scope)}
              options={[
                ['inherit', AGENT_UI.engines.systemInherit(globalSystemEnabled)],
                ['on', AGENT_UI.engines.systemOn],
                ['off', AGENT_UI.engines.systemOff],
              ]}
              disabled={!ctx.canWrite}
              label={AGENT_UI.engines.systemDevice(ctx.host)}
              onChange={value =>
                ctx.patch(draft => withSystemEngineDevice(draft, 'agy', ctx.scope, value))
              }
            />
          </div>
        </div>
      )}
      <div className="sect">
        {AGENT_UI.engines.installStatus}
        <span className="grow" />
      </div>
      <table className="vt">
        <thead>
          <tr>
            <th>{AGENT_UI.engines.tableDevice}</th>
            {ENGINES.map(engine => (
              <th key={engine}>
                <Icon name={engine} /> {ENGINE_LABEL[engine]}
                <small>{lockedVersion(engine)}</small>
              </th>
            ))}
            <th>
              <Icon name="agy" /> {ENGINE_LABEL.agy}
              <small>{AGENT_UI.engines.systemColumn}</small>
            </th>
          </tr>
        </thead>
        <tbody>
          {devices.map(device => (
            <tr key={device.deviceId}>
              <td className="dev">
                <span
                  className={`dot${device.status === 'online' ? '' : ' off'}`}
                  style={{ display: 'inline-block', marginRight: 6 }}
                />
                {device.hostname}
                <small>
                  {device.os}
                  {device.status === 'online'
                    ? ''
                    : ` · ${relativeTime(device.lastSeenAt)}在线`}
                </small>
              </td>
              {ENGINES.map(engine => (
                <td key={engine}>{cell(device, engine)}</td>
              ))}
              <td>{systemCell(device)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small" style={{ marginTop: 10 }}>
        {AGENT_UI.engines.legend}
        {AGENT_UI.engines.systemLegend}
        {loadFailed ? ' 安装策略暂时读不到，显示默认值。' : ''}
      </p>
    </>
  )
}

export const PANEL_BY_SECTION: Record<
  AgentSection,
  (ctx: AgentPanelContext) => ReactNode
> = {
  model: ModelPanel,
  instructions: InstructionsPanel,
  skills: SkillsPanel,
  mcp: McpPanel,
  agents: SubagentsPanel,
  engines: EnginesPanel,
}
