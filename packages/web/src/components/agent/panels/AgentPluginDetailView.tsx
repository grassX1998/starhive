import {
  isManagedEngine,
  type DeviceSummary,
  type EngineInstallPolicy,
  type EngineName,
  type EngineStatus,
  type EngineVersionCheckItem,
  type ProviderConfig,
  type SystemEngine,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { SegControl } from '../AgentConfigFields'
import {
  defaultModelOptionsFor,
  engineAuthInScope,
  isGlobalScope,
  subagentsForPlugin,
  systemEngineDeviceChoice,
  systemEngineEnabledIn,
  systemEngineGlobalEnabled,
  withEngineAuthDeviceMode,
  withEngineAuthInScope,
  withSystemEngineDevice,
  withSystemEngineEnabled,
  type SystemEngineDeviceChoice,
} from '../../../state/agent'
import type { WebAgentPlugin } from '../plugins/types'
import { AgentPluginVersionSection } from './AgentPluginVersionSection'
import { PluginDevicesTab } from './PluginDevicesTab'
import type { AgentPanelContext } from './shared'

export type PluginDetailSubtab = 'config' | 'subagents' | 'devices'

export interface AgentPluginDetailViewProps {
  ctx: AgentPanelContext
  plugin: WebAgentPlugin
  providers: readonly ProviderConfig[]
  devices: readonly DeviceSummary[]
  targetVersion: string
  versionCheckItem?: EngineVersionCheckItem
  checkingUpdates: boolean
  applyingVersion: boolean
  devicePolicies?: Record<string, EngineInstallPolicy>
  probedEngines: Record<string, Partial<Record<EngineName, EngineStatus>>>
  pending: Record<string, boolean>
  openLogs: Record<string, boolean>
  updatingAll: Partial<Record<EngineName, boolean>>
  syncingModels: boolean
  probingDevice: Record<string, boolean>
  runningAutoUpdate: boolean
  onToggleLog: (rowKey: string) => void
  onUpdateDeviceEngine: (device: DeviceSummary, engine: EngineName) => void
  onUpdateAllSystem: (engine: EngineName) => void
  onCheckEngineUpdates: () => void
  onApplyEngineVersion: (engine: EngineName, version: string | null) => void
  onSyncProviderModels: (provider?: ProviderConfig) => void
  onProbeAuth: (device: DeviceSummary) => void
  onWebLogin?: (device: DeviceSummary, plugin: WebAgentPlugin) => void
  onRunAutoUpdate: (engine: EngineName) => void
}

export function AgentPluginDetailView(props: AgentPluginDetailViewProps): ReactNode {
  const { ctx, plugin, providers, devices } = props
  const descriptor = plugin.descriptor
  const engine = descriptor.id
  const managed = isManagedEngine(engine)
  const ExtensionsSection = plugin.ExtensionsSection
  const SubagentsSection = plugin.SubagentsSection
  const hasSubagents = SubagentsSection !== undefined

  const [subtab, setSubtab] = useState<PluginDetailSubtab>('config')
  useEffect(() => {
    if (!hasSubagents && subtab === 'subagents') setSubtab('config')
  }, [hasSubagents, subtab])

  const subagentCount = subagentsForPlugin(ctx.config, ctx.scope, engine).length

  const isGlobal = isGlobalScope(ctx.scope)
  const managedAuth = managed ? engineAuthInScope(ctx.config, ctx.scope, engine) : undefined
  const managedGlobalAuth = managed ? engineAuthInScope(ctx.config, 'global', engine) : undefined
  const globalSystemEnabled = !managed
    ? systemEngineGlobalEnabled(ctx.config, engine as SystemEngine)
    : true
  const systemEnabledInScope = !managed
    ? systemEngineEnabledIn(ctx.config, engine as SystemEngine, ctx.scope)
    : true

  const headerToggle = (): ReactNode => {
    if (managed && managedAuth !== undefined && managedGlobalAuth !== undefined) {
      const globalProvider =
        providers.find(item => item.id === managedGlobalAuth.providerId) ?? providers[0]
      const globalSummary =
        managedGlobalAuth.mode === 'subscription'
          ? AGENT_UI.enginesV2.modeSubscription
          : (globalProvider?.name.trim() || managedGlobalAuth.providerId || 'Provider')
      if (isGlobal) {
        return (
          <SegControl
            value={managedAuth.enabled ? 'on' : 'off'}
            options={[
              ['on', AGENT_UI.engines.systemOn],
              ['off', AGENT_UI.engines.systemOff],
            ]}
            disabled={!ctx.canWrite}
            label={`${descriptor.label} 启用状态`}
            onChange={choice =>
              ctx.patch(draft =>
                withEngineAuthInScope(draft, ctx.scope, engine, {
                  enabled: choice === 'on',
                }),
              )
            }
          />
        )
      }
      return (
        <SegControl
          value={managedAuth.overrideMode}
          options={[
            ['inherit', AGENT_UI.enginesV2.deviceInherit(globalSummary)],
            ['custom', AGENT_UI.enginesV2.deviceCustom],
            ['off', AGENT_UI.enginesV2.deviceOff],
          ]}
          disabled={!ctx.canWrite}
          label={`${descriptor.label} 在 ${ctx.host} 上`}
          onChange={overrideMode =>
            ctx.patch(draft => withEngineAuthDeviceMode(draft, ctx.scope, engine, overrideMode))
          }
        />
      )
    }

    const sysEngine = engine as SystemEngine
    if (isGlobal) {
      return (
        <SegControl
          value={globalSystemEnabled ? 'on' : 'off'}
          options={[
            ['on', AGENT_UI.engines.systemOn],
            ['off', AGENT_UI.engines.systemOff],
          ]}
          disabled={!ctx.canWrite}
          label={`${descriptor.label} 启用状态`}
          onChange={value =>
            ctx.patch(draft => withSystemEngineEnabled(draft, sysEngine, value === 'on'))
          }
        />
      )
    }
    return (
      <SegControl<SystemEngineDeviceChoice>
        value={systemEngineDeviceChoice(ctx.config, sysEngine, ctx.scope)}
        options={[
          ['inherit', AGENT_UI.engines.systemInherit(globalSystemEnabled)],
          ['on', AGENT_UI.engines.systemOn],
          ['off', AGENT_UI.engines.systemOff],
        ]}
        disabled={!ctx.canWrite}
        label={`${descriptor.label} 在 ${ctx.host} 上`}
        onChange={value =>
          ctx.patch(draft => withSystemEngineDevice(draft, sysEngine, ctx.scope, value))
        }
      />
    )
  }

  const renderConfigTab = (): ReactNode => {
    const updatingEngine = props.updatingAll[engine] === true

    const selectedProvider =
      managedAuth !== undefined
        ? (providers.find(item => item.id === managedAuth.providerId) ?? providers[0])
        : undefined
    const selectValue =
      managedAuth === undefined
        ? ''
        : isGlobal
          ? (managedAuth.defaultModel ?? '')
          : (managedAuth.ownDefaultModel ?? '')
    const emptyOptionLabel =
      managed &&
      managedAuth !== undefined &&
      managedGlobalAuth !== undefined &&
      !isGlobal &&
      managedAuth.mode === managedGlobalAuth.mode &&
      managedGlobalAuth.defaultModel !== undefined
        ? AGENT_UI.enginesV2.defaultModelInheritGlobal(managedGlobalAuth.defaultModel)
        : AGENT_UI.enginesV2.defaultModelPlaceholder
    const modelChoice =
      managed && managedAuth !== undefined
        ? defaultModelOptionsFor({
            mode: managedAuth.mode,
            engine,
            provider: selectedProvider,
            currentModel: selectValue === '' ? undefined : selectValue,
          })
        : undefined

    return (
      <>
        {isGlobal ? (
          <AgentPluginVersionSection
            ctx={ctx}
            descriptor={descriptor}
            targetVersion={props.targetVersion}
            versionCheckItem={props.versionCheckItem}
            checkingUpdates={props.checkingUpdates}
            applyingVersion={props.applyingVersion}
            updatingEngine={updatingEngine}
            runningAutoUpdate={props.runningAutoUpdate}
            onCheckEngineUpdates={props.onCheckEngineUpdates}
            onApplyEngineVersion={props.onApplyEngineVersion}
            onUpdateAllSystem={props.onUpdateAllSystem}
            onRunAutoUpdate={props.onRunAutoUpdate}
          />
        ) : null}

        <div className="sect">
          {AGENT_UI.enginesV2.authTitle}
          <span className="grow" />
          {managed && ctx.canWrite && providers.length > 0 ? (
            <button
              type="button"
              className="btn sm"
              disabled={props.syncingModels}
              onClick={() => props.onSyncProviderModels()}
            >
              <Icon name="refresh" />
              {props.syncingModels
                ? AGENT_UI.enginesV2.syncingAllModels
                : AGENT_UI.enginesV2.syncAllModelsButton}
            </button>
          ) : null}
        </div>

        <div className="grp">
          {managed && managedAuth !== undefined && modelChoice !== undefined ? (
            <>
              <div className="gi">
                <div className="l">
                  接入方式
                  <small>
                    选择走共享 Provider（同 Key 统一计费与模型目录）或设备本机官方订阅登录
                  </small>
                </div>
                <SegControl
                  value={managedAuth.mode}
                  options={[
                    ['provider', AGENT_UI.enginesV2.modeProvider],
                    ['subscription', AGENT_UI.enginesV2.modeSubscription],
                  ]}
                  disabled={
                    !ctx.canWrite ||
                    !managedAuth.enabled ||
                    (!isGlobal && managedAuth.overrideMode !== 'custom')
                  }
                  label={`${descriptor.label} 鉴权方式`}
                  onChange={mode =>
                    ctx.patch(draft =>
                      withEngineAuthInScope(draft, ctx.scope, engine, { mode }),
                    )
                  }
                />
              </div>

              {managedAuth.overrideMode !== 'off' &&
              managedAuth.enabled &&
              (isGlobal || managedAuth.overrideMode === 'custom') ? (
                <div className="gi auth-fields-gi">
                  <div className="auth-fields">
                    {managedAuth.mode === 'provider' ? (
                      <label className="auth-field">
                        <span className="muted small">{AGENT_UI.enginesV2.providerSelect}</span>
                        <select
                          className="sel"
                          aria-label={`${descriptor.label} ${AGENT_UI.enginesV2.providerSelect}`}
                          value={selectedProvider?.id ?? ''}
                          disabled={!ctx.canWrite || providers.length === 0}
                          onChange={event =>
                            ctx.patch(draft =>
                              withEngineAuthInScope(draft, ctx.scope, engine, {
                                providerId: event.target.value,
                              }),
                            )
                          }
                        >
                          {providers.map(p => (
                            <option key={p.id} value={p.id}>
                              {p.name.trim() === '' ? p.id : p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : descriptor.auth.loginCommand !== undefined ? (
                      <label className="auth-field">
                        <span className="muted small">本机登录命令</span>
                        <input
                          className="inp mono"
                          value={descriptor.auth.loginCommand}
                          disabled
                        />
                      </label>
                    ) : null}

                    <label className="auth-field">
                      <span className="muted small">{AGENT_UI.enginesV2.defaultModelSelect}</span>
                      <select
                        className="sel mono"
                        aria-label={`${descriptor.label} ${AGENT_UI.enginesV2.defaultModelSelect}`}
                        value={selectValue}
                        disabled={!ctx.canWrite}
                        onChange={event => {
                          const v = event.target.value
                          ctx.patch(draft =>
                            withEngineAuthInScope(draft, ctx.scope, engine, {
                              defaultModel: v === '' ? undefined : v,
                            }),
                          )
                        }}
                      >
                        <option value="">{emptyOptionLabel}</option>
                        {modelChoice.currentOutsideList && selectValue !== '' ? (
                          <option value={selectValue}>
                            {modelChoice.hasCatalog
                              ? AGENT_UI.enginesV2.defaultModelOutsideCatalog(selectValue)
                              : selectValue}
                          </option>
                        ) : null}
                        {modelChoice.options.map(opt => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      {managedAuth.mode === 'provider' && !modelChoice.hasCatalog ? (
                        <span className="auth-field-hint muted small">
                          {AGENT_UI.enginesV2.defaultModelEmptyCatalogHint}
                          {ctx.canWrite && selectedProvider !== undefined ? (
                            <>
                              {' · '}
                              <button
                                type="button"
                                className="lnk"
                                disabled={props.syncingModels}
                                onClick={() => props.onSyncProviderModels(selectedProvider)}
                              >
                                {AGENT_UI.enginesV2.syncModelsNow}
                              </button>
                            </>
                          ) : null}
                          {ctx.onGoProviders !== undefined ? (
                            <>
                              {' · '}
                              <button
                                type="button"
                                className="lnk"
                                onClick={() => ctx.onGoProviders?.()}
                              >
                                {AGENT_UI.enginesV2.goConfigProviderModels}
                              </button>
                            </>
                          ) : null}
                        </span>
                      ) : null}
                    </label>
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <div className="gi">
              <div className="l">
                <span className="auth-title-row">
                  {AGENT_UI.enginesV2.systemLabel}
                  <span className="ovtag only">{AGENT_UI.enginesV2.modeSystemSub}</span>
                </span>
                <small>{AGENT_UI.enginesV2.agyAuthHint}</small>
              </div>
              <span className={`pill ${systemEnabledInScope ? 'ok' : 'na'}`}>
                {systemEnabledInScope ? '已启用' : '已停用'}
              </span>
            </div>
          )}
        </div>

        {isGlobal && ExtensionsSection !== undefined ? (
          <ExtensionsSection key={`ext:${engine}`} ctx={ctx} providers={providers} />
        ) : null}
      </>
    )
  }

  return (
    <>
      <div className="plugin-head-row">
        <h2>
          <Icon name={plugin.icon} />
          {descriptor.label}
          <span className="pill ok">
            {props.targetVersion === 'system'
              ? 'Broker 托管 · 本机自管'
              : `Broker 托管 · v${props.targetVersion.replace(/^v/i, '')}`}
          </span>
        </h2>
        <span className="grow" />
        {headerToggle()}
      </div>
      <p className="lead">{descriptor.description}</p>
      <div className="cap-strip">
        <span className="pill sys">
          AGENTS.md → {descriptor.capabilities.instructions.targetDisplay}
        </span>
        <span className="pill sys">
          Skills → {descriptor.capabilities.skills.targetDisplay}
        </span>
        <span className="pill na">MCP：{descriptor.capabilities.mcp.targetDisplay}</span>
        <span className="pill na">
          Subagents：{descriptor.capabilities.subagents.targetDisplay}
        </span>
      </div>

      <div className="plugin-subtabs" role="tablist" aria-label={`${descriptor.label} 配置分区`}>
        <button
          type="button"
          role="tab"
          aria-selected={subtab === 'config'}
          className={`plugin-subtab${subtab === 'config' ? ' on' : ''}`}
          onClick={() => setSubtab('config')}
        >
          配置与版本
        </button>
        {hasSubagents ? (
          <button
            type="button"
            role="tab"
            aria-selected={subtab === 'subagents'}
            className={`plugin-subtab${subtab === 'subagents' ? ' on' : ''}`}
            onClick={() => setSubtab('subagents')}
          >
            Subagents
            <span className="ovtag">{subagentCount}</span>
          </button>
        ) : null}
        <button
          type="button"
          role="tab"
          aria-selected={subtab === 'devices'}
          className={`plugin-subtab${subtab === 'devices' ? ' on' : ''}`}
          onClick={() => setSubtab('devices')}
        >
          设备状态
        </button>
      </div>

      {subtab === 'config' ? renderConfigTab() : null}
      {subtab === 'subagents' && SubagentsSection !== undefined ? (
        <SubagentsSection key={`sub:${engine}`} ctx={ctx} providers={providers} />
      ) : null}
      {subtab === 'devices' ? (
        <PluginDevicesTab
          ctx={ctx}
          plugin={plugin}
          devices={devices}
          targetVersion={props.targetVersion}
          isGlobal={isGlobal}
          {...(props.devicePolicies !== undefined ? { devicePolicies: props.devicePolicies } : {})}
          probedEngines={props.probedEngines}
          pending={props.pending}
          probingDevice={props.probingDevice}
          openLogs={props.openLogs}
          updatingAll={props.updatingAll}
          onToggleLog={props.onToggleLog}
          onUpdateDeviceEngine={props.onUpdateDeviceEngine}
          onUpdateAllSystem={props.onUpdateAllSystem}
          onProbeAuth={props.onProbeAuth}
          {...(props.onWebLogin !== undefined ? { onWebLogin: props.onWebLogin } : {})}
        />
      ) : null}
    </>
  )
}
