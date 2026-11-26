import {
  isManagedEngine,
  type DeviceSummary,
  type EngineName,
  type EngineStatus,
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
  engineAutoUpdateSummary,
  isGlobalScope,
  subagentsForPlugin,
  systemEngineDeviceChoice,
  systemEngineEnabledIn,
  systemEngineGlobalEnabled,
  withEngineAuthDeviceMode,
  withEngineAuthInScope,
  withEngineAutoUpdatePluginChoice,
  withSystemEngineDevice,
  withSystemEngineEnabled,
  type PluginAutoUpdateChoice,
  type SystemEngineDeviceChoice,
} from '../agentModel'
import type { WebAgentPlugin } from '../plugins/types'
import { RuntimeStatusTable, summarizePluginFleet } from './RuntimeStatusTable'
import type { AgentPanelContext } from './shared'

export type PluginDetailSubtab = 'config' | 'subagents' | 'devices'

export interface AgentPluginDetailViewProps {
  ctx: AgentPanelContext
  plugin: WebAgentPlugin
  providers: readonly ProviderConfig[]
  devices: readonly DeviceSummary[]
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
  onSyncProviderModels: (provider?: ProviderConfig) => void
  onProbeAuth: (device: DeviceSummary) => void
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

  const autoUpdate = engineAutoUpdateSummary(ctx.config)
  const autoChoice = autoUpdate.choiceFor(engine)
  const autoEffective = autoUpdate.effectiveFor(engine)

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
          <>
            <div className="sect">
              版本与自动热更新
              <span className="grow" />
            </div>
            <div className="grp">
              <div className="gi">
                <div className="l">
                  自动热更新策略
                  <small>
                    当前生效：
                    {autoEffective
                      ? '已开启（按周期触发在线已安装设备的原生自更新，不中断进行中对话）'
                      : '已关闭（仅手动触发设备自更新）'}
                  </small>
                </div>
                <SegControl<PluginAutoUpdateChoice>
                  value={autoChoice}
                  options={[
                    ['inherit', `跟随全局（${autoUpdate.globalEnabled ? '开' : '关'}）`],
                    ['on', '开启'],
                    ['off', '关闭'],
                  ]}
                  disabled={!ctx.canWrite}
                  label={`${descriptor.label} 自动热更新策略`}
                  onChange={choice =>
                    ctx.patch(draft => withEngineAutoUpdatePluginChoice(draft, engine, choice))
                  }
                />
              </div>

              <div className="gi">
                <div className="l">
                  系统本机自更新（
                  <span className="mono">{descriptor.lifecycle.updateCommandDisplay}</span>）
                  <small>
                    {AGENT_UI.engines.systemHint(
                      descriptor.label,
                      descriptor.lifecycle.updateCommandDisplay,
                    )}
                  </small>
                </div>
                {ctx.canWrite ? (
                  <div className="chips">
                    <button
                      type="button"
                      className="btn sm pri"
                      disabled={updatingEngine}
                      onClick={() => props.onUpdateAllSystem(engine)}
                    >
                      <Icon name="up" />
                      {updatingEngine
                        ? AGENT_UI.enginesV2.agyUpdatingAll
                        : AGENT_UI.enginesV2.agyUpdateAll}
                    </button>
                    {ctx.api.runEngineAutoUpdate !== undefined ? (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={props.runningAutoUpdate}
                        onClick={() => props.onRunAutoUpdate(engine)}
                      >
                        <Icon name="refresh" />
                        立即热更检查
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          </>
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

  const renderDevicesTab = (): ReactNode => {
    const fleet = summarizePluginFleet(engine, devices, ctx.liveEngines)
    const busy = props.updatingAll[engine] === true || fleet.updatingCount > 0
    return (
      <>
        <div className="rt-toolbar" style={{ marginTop: 14 }}>
          <span className="rt-toolbar-title">
            {`${descriptor.label} 在各设备的安装与登录态`}
          </span>
          <span className="grow" />
          {ctx.canWrite && isGlobal ? (
            <button
              type="button"
              className="btn sm"
              aria-label={`全部更新 ${descriptor.label}`}
              disabled={busy || fleet.onlineInstalledCount === 0}
              onClick={() => props.onUpdateAllSystem(engine)}
            >
              <Icon name="up" />
              {busy ? AGENT_UI.enginesV2.agyUpdatingAll : AGENT_UI.enginesV2.agyUpdateAll}
            </button>
          ) : null}
        </div>
        {devices.length === 0 ? (
          <div className="rt-empty">{AGENT_UI.engines.noDevices}</div>
        ) : (
          <div className={`rt-card open${fleet.failedCount > 0 ? ' has-err' : ''}`}>
            <RuntimeStatusTable
              ctx={ctx}
              perspective="plugin"
              rows={devices.map(device => ({ device, plugin }))}
              probedEngines={props.probedEngines}
              pending={props.pending}
              probingDevice={props.probingDevice}
              openLogs={props.openLogs}
              showProbePerRow
              onToggleLog={props.onToggleLog}
              onUpdateDeviceEngine={props.onUpdateDeviceEngine}
              onProbeAuth={props.onProbeAuth}
            />
          </div>
        )}
        {descriptor.auth.loginCommand === undefined ? (
          <p className="muted small" style={{ marginTop: 10 }}>
            {AGENT_UI.enginesV2.agyAuthHint}
          </p>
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
          <span className="pill na">系统自管 · CLI</span>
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
      {subtab === 'devices' ? renderDevicesTab() : null}
    </>
  )
}
