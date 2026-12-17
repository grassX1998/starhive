import {
  ENGINE_LOCK,
  engineStatusOf as protocolEngineStatusOf,
  type DeviceSummary,
  type EngineInstallPolicy,
  type EngineName,
  type EngineStatus,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import { SegControl } from '../AgentConfigFields'
import {
  deviceEngineEnabled,
  engineAutoUpdateSummary,
  isGlobalScope,
} from '../../../state/agent'
import { WEB_AGENT_PLUGINS, type WebAgentPlugin } from '../plugins/registry'
import {
  renderPluginFleetBadge,
  RuntimeStatusTable,
  summarizeDeviceFleet,
  summarizePluginFleet,
} from './RuntimeStatusTable'
import type { AgentPanelContext } from './shared'

export type RuntimeGroupBy = 'plugin' | 'device'
export type RuntimeFilter = 'all' | 'error' | 'installed'

export interface AgentRuntimeOverviewProps {
  ctx: AgentPanelContext
  devices: readonly DeviceSummary[]
  targetVersions?: Partial<Record<EngineName, string>>
  latestVersions?: Partial<Record<EngineName, string>>
  devicePolicies?: Record<string, EngineInstallPolicy>
  probedEngines: Record<string, Partial<Record<EngineName, EngineStatus>>>
  pending: Record<string, boolean>
  probingDevice: Record<string, boolean>
  updatingAll: Partial<Record<EngineName, boolean>>
  openLogs: Record<string, boolean>
  onToggleLog: (rowKey: string) => void
  onUpdateAllSystem: (engine: EngineName) => void
  onUpdateDeviceEngine: (device: DeviceSummary, engine: EngineName) => void
  onUpdateDevicePolicy?: (device: DeviceSummary, policy: EngineInstallPolicy) => void
  onProbeAuth: (device: DeviceSummary) => void
  onWebLogin?: (device: DeviceSummary, plugin: WebAgentPlugin) => void
  onSelectPlugin: (engine: EngineName) => void
}

export function AgentRuntimeOverview(props: AgentRuntimeOverviewProps): ReactNode {
  const { ctx, devices } = props
  const isGlobal = isGlobalScope(ctx.scope)
  const autoUpdate = engineAutoUpdateSummary(ctx.config)

  const [groupBy, setGroupBy] = useState<RuntimeGroupBy>('plugin')
  const [filter, setFilter] = useState<RuntimeFilter>('all')
  const [search, setSearch] = useState('')
  const [openCards, setOpenCards] = useState<Record<string, boolean>>({})
  const [showMissingInCard, setShowMissingInCard] = useState<Record<string, boolean>>({})

  const totalErrorCount = useMemo(() => {
    let count = 0
    for (const device of devices) {
      const live = ctx.liveEngines[device.deviceId] ?? device.engines
      if (live === undefined) continue
      for (const plugin of WEB_AGENT_PLUGINS) {
        if (protocolEngineStatusOf(live, plugin.descriptor.id)?.status === 'failed') {
          count += 1
        }
      }
    }
    return count
  }, [devices, ctx.liveEngines])

  const query = search.trim().toLowerCase()

  const toggleCard = (id: string, currentlyOpen: boolean): void => {
    setOpenCards(prev => ({ ...prev, [id]: !currentlyOpen }))
  }

  const toggleMissingInCard = (id: string): void => {
    setShowMissingInCard(prev => ({ ...prev, [id]: prev[id] !== true }))
  }

  const renderDeviceCard = (device: DeviceSummary, forceOpen: boolean): ReactNode => {
    const summary = summarizeDeviceFleet(device, WEB_AGENT_PLUGINS, ctx.liveEngines)
    const live = ctx.liveEngines[device.deviceId] ?? device.engines
    const devMatches =
      query === '' ||
      device.hostname.toLowerCase().includes(query) ||
      device.os.toLowerCase().includes(query)

    const matchedPlugins = WEB_AGENT_PLUGINS.filter(plugin => {
      const status =
        live === undefined ? undefined : protocolEngineStatusOf(live, plugin.descriptor.id)
      const st = status?.status ?? 'missing'
      if (filter === 'error' && st !== 'failed') return false
      if (filter === 'installed' && st === 'missing') return false
      if (
        !devMatches &&
        !plugin.descriptor.label.toLowerCase().includes(query) &&
        !plugin.descriptor.id.toLowerCase().includes(query)
      ) {
        return false
      }
      return true
    })

    if (filter !== 'all' && matchedPlugins.length === 0) return null
    if (query !== '' && !devMatches && matchedPlugins.length === 0) return null

    const defaultOpen = forceOpen || filter === 'error' || summary.failedCount > 0 || query !== ''
    const isOpen = forceOpen ? true : (openCards[device.deviceId] ?? defaultOpen)
    const isOnline = device.status === 'online'

    const activePlugins = matchedPlugins.filter(plugin => {
      if (live === undefined) return true
      const status = protocolEngineStatusOf(live, plugin.descriptor.id)
      return (status?.status ?? 'missing') !== 'missing' || status?.error !== undefined
    })
    const missingPlugins =
      live === undefined
        ? []
        : matchedPlugins.filter(plugin => {
            const status = protocolEngineStatusOf(live, plugin.descriptor.id)
            return (status?.status ?? 'missing') === 'missing' && status?.error === undefined
          })
    const showMissingRows = showMissingInCard[device.deviceId] === true || activePlugins.length === 0
    const visiblePlugins = showMissingRows ? matchedPlugins : activePlugins
    const devicePolicy: EngineInstallPolicy = props.devicePolicies?.[device.deviceId] ?? 'auto'

    const disabledCount = WEB_AGENT_PLUGINS.filter(
      plugin => !deviceEngineEnabled(ctx.config, device.deviceId, plugin.descriptor.id),
    ).length

    const previewPlugins =
      live === undefined
        ? []
        : WEB_AGENT_PLUGINS.filter(
            plugin =>
              (protocolEngineStatusOf(live, plugin.descriptor.id)?.status ?? 'missing') !==
              'missing',
          )

    return (
      <div
        key={device.deviceId}
        className={`rt-card${isOpen ? ' open' : ''}${summary.failedCount > 0 ? ' has-err' : ''}`}
      >
        <div className="rt-head">
          {forceOpen ? (
            <div className="rt-head-toggle static">
              <span className={`dot${isOnline ? '' : ' off'}`} />
              <Icon name={device.os === 'darwin' ? 'laptop' : 'server'} />
              <span className="rt-title-text">{device.hostname}</span>
              <span className="rt-sub-tag">{device.os}</span>
            </div>
          ) : (
            <button
              type="button"
              className="rt-head-toggle"
              aria-expanded={isOpen}
              onClick={() => toggleCard(device.deviceId, isOpen)}
            >
              <span className="rt-chev">
                <Icon name="chev" />
              </span>
              <span className={`dot${isOnline ? '' : ' off'}`} />
              <Icon name={device.os === 'darwin' ? 'laptop' : 'server'} />
              <span className="rt-title-text">{device.hostname}</span>
              <span className="rt-sub-tag">{device.os}</span>
            </button>
          )}

          <div className="rt-metrics">
            {!summary.hasEngines ? (
              <span className="pill na">{AGENT_UI.engines.deviceOutdated}</span>
            ) : (
              <>
                <span className="pill ok">{`${summary.readyCount} 就绪`}</span>
                {summary.updatingCount > 0 ? (
                  <span className="pill run">
                    <span className="spin" />
                    {`${summary.updatingCount} 更新中`}
                  </span>
                ) : null}
                {summary.failedCount > 0 ? (
                  <span className="pill fail">
                    <Icon name="warn" />
                    {`${summary.failedCount} 异常`}
                  </span>
                ) : null}
                {summary.missingCount > 0 ? (
                  <span className="pill na">{`${summary.missingCount} 未安装`}</span>
                ) : null}
                {disabledCount > 0 ? (
                  <span className="pill na">{`${disabledCount} 已停用`}</span>
                ) : null}
              </>
            )}
            {!isOnline ? (
              <span className="rt-sub">{`${relativeTime(device.lastSeenAt)}在线`}</span>
            ) : null}
          </div>

          <div className="rt-actions">
            {isOnline &&
            summary.hasEngines &&
            ctx.canWrite &&
            props.onUpdateDevicePolicy !== undefined ? (
              <SegControl<EngineInstallPolicy>
                value={devicePolicy}
                options={[
                  ['auto', AGENT_UI.enginesV2.policyAuto],
                  ['manual', AGENT_UI.enginesV2.policyManual],
                  ['off', AGENT_UI.enginesV2.policyOff],
                ]}
                label={`${device.hostname} 安装策略`}
                onChange={policy => props.onUpdateDevicePolicy?.(device, policy)}
              />
            ) : null}
            {isOnline && summary.hasEngines ? (
              <button
                type="button"
                className="btn sm ghost"
                disabled={props.probingDevice[device.deviceId] === true}
                onClick={() => props.onProbeAuth(device)}
              >
                <Icon name="refresh" />
                {props.probingDevice[device.deviceId] === true
                  ? AGENT_UI.enginesV2.probingAuth
                  : AGENT_UI.enginesV2.probeAuth}
              </button>
            ) : null}
          </div>
        </div>

        {!isOpen && previewPlugins.length > 0 ? (
          <div className="rt-preview-strip">
            {previewPlugins.map(plugin => {
              const id = plugin.descriptor.id
              const enabled = deviceEngineEnabled(ctx.config, device.deviceId, id)
              const st = protocolEngineStatusOf(live!, id)
              const cls = !enabled
                ? ' off'
                : st?.status === 'failed'
                  ? ' fail'
                  : st?.status === 'ready'
                    ? ' ok'
                    : ''
              return (
                <button
                  key={id}
                  type="button"
                  className={`rt-mini-chip${cls}`}
                  onClick={() => props.onSelectPlugin(id)}
                >
                  <Icon name={plugin.icon} />
                  <span>{plugin.descriptor.label}</span>
                  {!enabled ? (
                    <span>· 已停用</span>
                  ) : st?.status === 'failed' ? (
                    <span>· 失败</span>
                  ) : st?.activeVersion !== undefined ? (
                    <span className="mono">{`v${st.activeVersion.replace(/^v/i, '')}`}</span>
                  ) : null}
                </button>
              )
            })}
          </div>
        ) : null}

        {isOpen ? (
          <div className="rt-body">
            {visiblePlugins.length > 0 ? (
              <RuntimeStatusTable
                ctx={ctx}
                perspective="device"
                rows={visiblePlugins.map(plugin => ({ device, plugin }))}
                {...(props.targetVersions !== undefined ? { targetVersions: props.targetVersions } : {})}
                {...(props.devicePolicies !== undefined ? { devicePolicies: props.devicePolicies } : {})}
                probedEngines={props.probedEngines}
                pending={props.pending}
                probingDevice={props.probingDevice}
                openLogs={props.openLogs}
                onToggleLog={props.onToggleLog}
                onUpdateDeviceEngine={props.onUpdateDeviceEngine}
                onProbeAuth={props.onProbeAuth}
                {...(props.onWebLogin !== undefined ? { onWebLogin: props.onWebLogin } : {})}
                onSelectPlugin={props.onSelectPlugin}
              />
            ) : null}

            {missingPlugins.length > 0 && !showMissingRows ? (
              <div className="rt-missing-footer">
                <span>{`未安装 (${missingPlugins.length})：`}</span>
                {missingPlugins.map(plugin => {
                  const id = plugin.descriptor.id
                  const targetVer =
                    props.targetVersions?.[id] ??
                    ctx.config.engineVersions?.[id]?.version ??
                    ENGINE_LOCK[id]?.['linux-x64'].version ?? 'system'
                  const eff =
                    props.probedEngines[device.deviceId]?.[id] ??
                    (live === undefined ? undefined : protocolEngineStatusOf(live, id))
                  const enabled = deviceEngineEnabled(ctx.config, device.deviceId, id)
                  return (
                    <button
                      key={id}
                      type="button"
                      className="rt-missing-chip"
                      title={AGENT_UI.engines.statusSystemMissingHint(targetVer)}
                      onClick={() => props.onSelectPlugin(id)}
                    >
                      <Icon name={plugin.icon} />
                      <span>{plugin.descriptor.label}</span>
                      {!enabled ? <span>· 已停用</span> : null}
                      {eff?.auth?.loggedIn === true ? (
                        <span className="rt-chip-ok">· 已登录</span>
                      ) : null}
                    </button>
                  )
                })}
                <span className="grow" />
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => toggleMissingInCard(device.deviceId)}
                >
                  {AGENT_UI.engines.expandMissing}
                </button>
              </div>
            ) : missingPlugins.length > 0 && showMissingRows && activePlugins.length > 0 ? (
              <div className="rt-missing-footer">
                <span className="grow" />
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => toggleMissingInCard(device.deviceId)}
                >
                  {AGENT_UI.engines.collapseMissing}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  const renderPluginCard = (plugin: WebAgentPlugin): ReactNode => {
    const engine = plugin.descriptor.id
    const summary = summarizePluginFleet(engine, devices, ctx.liveEngines)
    const autoEnabled = autoUpdate.effectiveFor(engine)
    const busy = props.updatingAll[engine] === true || summary.updatingCount > 0
    const targetVersion =
      props.targetVersions?.[engine] ??
      ctx.config.engineVersions?.[engine]?.version ??
      ENGINE_LOCK[engine]?.['linux-x64'].version ?? 'system'
    const latestVersion = props.latestVersions?.[engine]
    const hasNewerVersion =
      latestVersion !== undefined &&
      latestVersion.replace(/^v/i, '') !== targetVersion.replace(/^v/i, '')
    const onlineNeedsSyncCount = devices.filter(device => {
      if (device.status !== 'online') return false
      const live = ctx.liveEngines[device.deviceId] ?? device.engines
      if (live === undefined) return false
      if (props.devicePolicies?.[device.deviceId] === 'off') return false
      if (!deviceEngineEnabled(ctx.config, device.deviceId, engine)) return false
      const st = protocolEngineStatusOf(live, engine)
      return (
        st?.status !== 'ready' ||
        st.activeVersion?.replace(/^v/i, '') !== targetVersion.replace(/^v/i, '')
      )
    }).length
    const disabledDeviceCount = devices.filter(
      device => !deviceEngineEnabled(ctx.config, device.deviceId, engine),
    ).length

    const pluginMatches =
      query === '' ||
      plugin.descriptor.label.toLowerCase().includes(query) ||
      engine.toLowerCase().includes(query)

    const matchedDevices = devices.filter(device => {
      const live = ctx.liveEngines[device.deviceId] ?? device.engines
      const st =
        live === undefined
          ? 'missing'
          : (protocolEngineStatusOf(live, engine)?.status ?? 'missing')
      if (filter === 'error' && st !== 'failed') return false
      if (filter === 'installed' && st === 'missing') return false
      if (!pluginMatches && !device.hostname.toLowerCase().includes(query)) return false
      return true
    })

    if (filter !== 'all' && matchedDevices.length === 0) return null
    if (query !== '' && !pluginMatches && matchedDevices.length === 0) return null

    const hasProbeError = matchedDevices.some(device => {
      const live = ctx.liveEngines[device.deviceId] ?? device.engines
      return live !== undefined && protocolEngineStatusOf(live, engine)?.error !== undefined
    })
    const defaultOpen = filter === 'error' || summary.failedCount > 0 || hasProbeError || query !== ''
    const isOpen = openCards[engine] ?? defaultOpen

    const activeDevices = matchedDevices.filter(device => {
      const live = ctx.liveEngines[device.deviceId] ?? device.engines
      if (live === undefined) return true
      const status = protocolEngineStatusOf(live, engine)
      return (status?.status ?? 'missing') !== 'missing' || status?.error !== undefined
    })
    const missingDevices = matchedDevices.filter(device => {
      const live = ctx.liveEngines[device.deviceId] ?? device.engines
      if (live === undefined) return false
      const status = protocolEngineStatusOf(live, engine)
      return (status?.status ?? 'missing') === 'missing' && status?.error === undefined
    })
    const showMissingRows = showMissingInCard[engine] === true || activeDevices.length === 0
    const visibleDevices = showMissingRows ? matchedDevices : activeDevices

    return (
      <div
        key={engine}
        className={`rt-card${isOpen ? ' open' : ''}${summary.failedCount > 0 ? ' has-err' : ''}`}
      >
        <div className="rt-head">
          <button
            type="button"
            className="rt-head-toggle"
            aria-expanded={isOpen}
            onClick={() => toggleCard(engine, isOpen)}
          >
            <span className="rt-chev">
              <Icon name="chev" />
            </span>
            <Icon name={plugin.icon} />
            <span className="rt-title-text">{plugin.descriptor.label}</span>
            <span className="rt-sub-tag mono">{AGENT_UI.engines.targetVersionTag(targetVersion)}</span>
          </button>

          <div className="rt-metrics">
            {renderPluginFleetBadge(summary)}
            {hasNewerVersion ? (
              <span className="pill need">{AGENT_UI.enginesV2.latestNpm(latestVersion)}</span>
            ) : null}
            {summary.failedCount > 0 ? (
              <span className="pill fail">
                <Icon name="warn" />
                {`${summary.failedCount} 台安装失败`}
              </span>
            ) : null}
            {disabledDeviceCount > 0 ? (
              <span className="pill na">{`${disabledDeviceCount} 台停用`}</span>
            ) : null}
            {autoEnabled ? <span className="ovtag">自动热更</span> : null}
          </div>

          <div className="rt-actions">
            {ctx.canWrite ? (
              <button
                type="button"
                className="btn sm"
                aria-label={`全部同步 ${plugin.descriptor.label}`}
                disabled={busy || onlineNeedsSyncCount === 0}
                onClick={() => props.onUpdateAllSystem(engine)}
              >
                <Icon name="up" />
                {busy ? AGENT_UI.enginesV2.agyUpdatingAll : AGENT_UI.enginesV2.agyUpdateAll}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => props.onSelectPlugin(engine)}
            >
              {AGENT_UI.engines.openPluginConfig}
            </button>
          </div>
        </div>

        {isOpen ? (
          <div className="rt-body">
            {visibleDevices.length > 0 ? (
              <RuntimeStatusTable
                ctx={ctx}
                perspective="plugin"
                rows={visibleDevices.map(device => ({ device, plugin }))}
                {...(props.targetVersions !== undefined ? { targetVersions: props.targetVersions } : {})}
                {...(props.devicePolicies !== undefined ? { devicePolicies: props.devicePolicies } : {})}
                probedEngines={props.probedEngines}
                pending={props.pending}
                probingDevice={props.probingDevice}
                openLogs={props.openLogs}
                showProbePerRow
                onToggleLog={props.onToggleLog}
                onUpdateDeviceEngine={props.onUpdateDeviceEngine}
                onProbeAuth={props.onProbeAuth}
                {...(props.onWebLogin !== undefined ? { onWebLogin: props.onWebLogin } : {})}
                onSelectPlugin={props.onSelectPlugin}
              />
            ) : null}

            {missingDevices.length > 0 && !showMissingRows ? (
              <div className="rt-missing-footer">
                <span>{`未安装 (${missingDevices.length} 台)：`}</span>
                {missingDevices.map(device => {
                  const live = ctx.liveEngines[device.deviceId] ?? device.engines
                  const eff =
                    props.probedEngines[device.deviceId]?.[engine] ??
                    (live === undefined ? undefined : protocolEngineStatusOf(live, engine))
                  const enabled = deviceEngineEnabled(ctx.config, device.deviceId, engine)
                  return (
                    <span
                      key={device.deviceId}
                      className="rt-missing-chip"
                      title={AGENT_UI.engines.statusSystemMissingHint(targetVersion)}
                    >
                      <span
                        className={`dot${device.status === 'online' ? '' : ' off'}`}
                        style={{ width: 6, height: 6 }}
                      />
                      <span>{device.hostname}</span>
                      {!enabled ? <span>· 已停用</span> : null}
                      {eff?.auth?.loggedIn === true ? (
                        <span className="rt-chip-ok">· 已登录</span>
                      ) : null}
                    </span>
                  )
                })}
                <span className="grow" />
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => toggleMissingInCard(engine)}
                >
                  {AGENT_UI.engines.expandMissing}
                </button>
              </div>
            ) : missingDevices.length > 0 && showMissingRows && activeDevices.length > 0 ? (
              <div className="rt-missing-footer">
                <span className="grow" />
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => toggleMissingInCard(engine)}
                >
                  {AGENT_UI.engines.collapseMissing}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  const cards = !isGlobal
    ? devices.map(device => renderDeviceCard(device, true)).filter(Boolean)
    : groupBy === 'plugin'
      ? WEB_AGENT_PLUGINS.map(plugin => renderPluginCard(plugin)).filter(Boolean)
      : devices.map(device => renderDeviceCard(device, false)).filter(Boolean)

  return (
    <>
      <div className="rt-toolbar">
        <span className="rt-toolbar-title">{AGENT_UI.engines.installStatus}</span>
        {isGlobal ? (
          <SegControl<RuntimeGroupBy>
            value={groupBy}
            options={[
              ['plugin', `按插件 (${WEB_AGENT_PLUGINS.length})`],
              ['device', `按设备 (${devices.length})`],
            ]}
            label="运行状态分组视角"
            onChange={setGroupBy}
          />
        ) : null}

        <div className="rt-filters" role="group" aria-label="状态筛选">
          <button
            type="button"
            className={`rt-fpill${filter === 'all' ? ' on' : ''}`}
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
          >
            全部
          </button>
          <button
            type="button"
            className={`rt-fpill err-filter${filter === 'error' ? ' on' : ''}`}
            aria-pressed={filter === 'error'}
            onClick={() => setFilter('error')}
          >
            {totalErrorCount > 0 ? <span className="dot err" /> : null}
            {`仅看异常 (${totalErrorCount})`}
          </button>
          <button
            type="button"
            className={`rt-fpill${filter === 'installed' ? ' on' : ''}`}
            aria-pressed={filter === 'installed'}
            onClick={() => setFilter('installed')}
          >
            仅看已安装
          </button>
        </div>

        <span className="grow" />

        <div className="rt-search">
          <Icon name="search" />
          <input
            type="search"
            className="inp rt-search-inp"
            placeholder={AGENT_UI.engines.searchPlaceholder}
            aria-label={AGENT_UI.engines.searchPlaceholder}
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
        </div>
      </div>

      {devices.length === 0 ? (
        <div className="rt-empty">{AGENT_UI.engines.noDevices}</div>
      ) : cards.length === 0 ? (
        <div className="rt-empty">{AGENT_UI.engines.noMatches}</div>
      ) : (
        <div className="rt-stack">{cards}</div>
      )}
    </>
  )
}
