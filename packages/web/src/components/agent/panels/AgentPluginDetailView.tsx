import {
  isManagedEngine,
  type ChatEngine,
  type DeviceSummary,
  type EngineName,
  type EngineStatus,
  type EngineVersionsCheckResponse,
  type ManagedEngine,
  type ProviderConfig,
  type SystemEngine,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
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
import type { AgentPanelContext } from './shared'

export type PluginDetailSubtab = 'config' | 'subagents' | 'devices'

export interface AgentPluginDetailViewProps {
  ctx: AgentPanelContext
  plugin: WebAgentPlugin
  providers: readonly ProviderConfig[]
  devices: readonly DeviceSummary[]
  updates: EngineVersionsCheckResponse | undefined
  checkingUpdates: boolean
  targetInputs: Partial<Record<ManagedEngine, string>>
  applyingEngine: ManagedEngine | undefined
  updatingAllAgy: boolean
  syncingModels: boolean
  probingDevice: Record<string, boolean>
  runningAutoUpdate: boolean
  lockedVersion: (engine: ManagedEngine) => string
  renderManagedCell: (device: DeviceSummary, engine: ManagedEngine) => ReactNode
  renderSystemCell: (device: DeviceSummary, engine: SystemEngine) => ReactNode
  onCheckUpdates: () => void
  onTargetInputChange: (engine: ManagedEngine, value: string) => void
  onApplyVersion: (engine: ManagedEngine) => void
  onUpdateAllSystem: (engine: SystemEngine) => void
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

  const subagentCount = managed
    ? subagentsForPlugin(ctx.config, ctx.scope, engine).length
    : 0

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
    const targetVer = managed
      ? (ctx.config.engineVersions?.[engine]?.version ?? props.lockedVersion(engine))
      : undefined
    const checkedItem = managed
      ? props.updates?.engines.find(item => item.engine === engine)
      : undefined
    const latest = checkedItem?.latestVersion
    const inputVal = managed ? (props.targetInputs[engine] ?? latest ?? targetVer ?? '') : ''
    const hasUpdate = latest !== undefined && targetVer !== undefined && latest !== targetVer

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
              {managed ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={props.checkingUpdates}
                  onClick={props.onCheckUpdates}
                >
                  <Icon name="refresh" />
                  {props.checkingUpdates
                    ? AGENT_UI.enginesV2.checkingUpdates
                    : AGENT_UI.enginesV2.checkUpdates}
                </button>
              ) : null}
            </div>
            <div className="grp">
              <div className="gi">
                <div className="l">
                  自动热更新策略
                  <small>
                    当前生效：
                    {autoEffective
                      ? '已开启（发现新版自动热更新并下发到在线与新上线设备，不中断进行中对话）'
                      : '已关闭（仅手动触发版本同步）'}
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

              {managed && targetVer !== undefined ? (
                <div className="gi version-row">
                  <div className="l">
                    目标锁定版本
                    <small>Hub 解析三平台 npm sha512 校验条目并平滑下发至全部在线设备</small>
                  </div>
                  <div className="ver-meta">
                    <span className="pill na">{AGENT_UI.enginesV2.currentLock(targetVer)}</span>
                    {checkedItem?.error !== undefined ? (
                      <span className="pill fail">{checkedItem.error}</span>
                    ) : latest !== undefined ? (
                      <span className={`pill ${hasUpdate ? 'run' : 'ok'}`}>
                        {hasUpdate
                          ? AGENT_UI.enginesV2.latestNpm(latest)
                          : AGENT_UI.enginesV2.upToDate}
                      </span>
                    ) : null}
                  </div>
                  {ctx.canWrite ? (
                    <div className="ver-apply">
                      <input
                        className="inp mono ver-inp"
                        aria-label={`${descriptor.label} 目标版本`}
                        value={inputVal}
                        onChange={event => props.onTargetInputChange(engine, event.target.value)}
                      />
                      <button
                        type="button"
                        className={`btn sm${hasUpdate ? ' pri' : ''}`}
                        disabled={props.applyingEngine === engine || inputVal.trim() === ''}
                        onClick={() => props.onApplyVersion(engine)}
                      >
                        {props.applyingEngine === engine
                          ? AGENT_UI.enginesV2.applyingVersion
                          : AGENT_UI.enginesV2.applyVersion}
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="gi">
                  <div className="l">
                    系统本机自更新（
                    <span className="mono">
                      {descriptor.lifecycle.kind === 'system-cli'
                        ? descriptor.lifecycle.updateCommandDisplay
                        : ''}
                    </span>
                    ）
                    <small>{AGENT_UI.engines.systemHint}</small>
                  </div>
                  {ctx.canWrite ? (
                    <div className="chips">
                      <button
                        type="button"
                        className="btn sm pri"
                        disabled={props.updatingAllAgy}
                        onClick={() => props.onUpdateAllSystem(engine as SystemEngine)}
                      >
                        <Icon name="up" />
                        {props.updatingAllAgy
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
              )}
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

  const renderDevicesTab = (): ReactNode => (
    <>
      <div className="sect">
        {descriptor.label} 在各设备的安装与登录态
        <span className="grow" />
      </div>
      <table className="vt">
        <thead>
          <tr>
            <th>{AGENT_UI.engines.tableDevice}</th>
            <th>
              <Icon name={plugin.icon} /> {descriptor.label}
            </th>
          </tr>
        </thead>
        <tbody>
          {devices.map(device => {
            const hasEngines =
              device.engines !== undefined || ctx.liveEngines[device.deviceId] !== undefined
            return (
              <tr key={device.deviceId}>
                <td className="dev">
                  <div>
                    <span
                      className={`dot${device.status === 'online' ? '' : ' off'}`}
                      style={{ display: 'inline-block', marginRight: 6 }}
                    />
                    {device.hostname}
                  </div>
                  <small>
                    {device.os}
                    {device.status === 'online'
                      ? ''
                      : ` · ${relativeTime(device.lastSeenAt)}在线`}
                  </small>
                  {device.status === 'online' && hasEngines ? (
                    <button
                      type="button"
                      className="btn sm ghost probe-btn"
                      disabled={props.probingDevice[device.deviceId] === true}
                      onClick={() => props.onProbeAuth(device)}
                    >
                      <Icon name="refresh" />
                      {props.probingDevice[device.deviceId] === true
                        ? AGENT_UI.enginesV2.probingAuth
                        : AGENT_UI.enginesV2.probeAuth}
                    </button>
                  ) : null}
                </td>
                <td>
                  {managed
                    ? props.renderManagedCell(device, engine)
                    : props.renderSystemCell(device, engine as SystemEngine)}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </>
  )

  return (
    <>
      <div className="plugin-head-row">
        <h2>
          <Icon name={plugin.icon} />
          {descriptor.label}
          <span className="pill na">
            {descriptor.lifecycle.kind === 'managed-npm' ? '托管引擎 · npm' : '系统自管 · CLI'}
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
      {subtab === 'devices' ? renderDevicesTab() : null}
    </>
  )
}

export type _EnsureUnusedTypes = ChatEngine | EngineStatus
