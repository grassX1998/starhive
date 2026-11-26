import {
  ENGINE_NAMES,
  engineStatusOf as protocolEngineStatusOf,
  getAgentPlugin,
  isManagedEngine,
  type ChatEngine,
  type DeviceSummary,
  type EngineAutoUpdateStatusResponse,
  type EngineName,
  type EngineStatus,
  type ManagedEngine,
  type ProviderConfig,
  type SystemEngine,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import {
  ENGINE_LABEL,
  engineAuthInScope,
  engineAutoUpdateSummary,
  isGlobalScope,
  providersOf,
  subagentsForPlugin,
  systemEngineEnabledIn,
  withProviderModelsSynced,
} from '../agentModel'
import { getWebAgentPlugin, WEB_AGENT_PLUGINS } from '../plugins/registry'
import { AgentAutoUpdateCard } from './AgentAutoUpdateCard'
import { AgentPluginDetailView } from './AgentPluginDetailView'
import { EngineVersionsCard } from './EngineVersionsCard'
import type { AgentPanelContext } from './shared'

const OVERVIEW_ID = '__overview__'

function loginCommandFor(engine: ManagedEngine): string {
  return getWebAgentPlugin(engine).descriptor.auth.loginCommand ?? `${engine} auth login`
}

export function EnginesPanel(ctx: AgentPanelContext): ReactNode {
  const [selectedId, setSelectedId] = useState<string>(OVERVIEW_ID)
  const [pending, setPending] = useState<Record<string, boolean>>({})
  const [probingDevice, setProbingDevice] = useState<Record<string, boolean>>({})
  const [probedEngines, setProbedEngines] = useState<
    Record<string, Partial<Record<EngineName, EngineStatus>>>
  >({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [updatingAll, setUpdatingAll] = useState<Partial<Record<EngineName, boolean>>>({})
  const [syncingModels, setSyncingModels] = useState(false)
  const [autoUpdateStatus, setAutoUpdateStatus] = useState<
    EngineAutoUpdateStatusResponse | undefined
  >(undefined)
  const [runningAutoUpdate, setRunningAutoUpdate] = useState(false)

  useEffect(() => {
    let cancelled = false
    if (ctx.api.getEngineAutoUpdateStatus === undefined) return
    void ctx.api
      .getEngineAutoUpdateStatus()
      .then(res => {
        if (!cancelled) setAutoUpdateStatus(res)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [ctx.api, ctx.config.rev])

  const providers = providersOf(ctx.config)
  const autoUpdate = engineAutoUpdateSummary(ctx.config)
  const devices = isGlobalScope(ctx.scope)
    ? ctx.devices
    : ctx.devices.filter(device => device.deviceId === ctx.scope)

  const handleRunAutoUpdate = async (engine?: EngineName): Promise<void> => {
    if (runningAutoUpdate || ctx.api.runEngineAutoUpdate === undefined) return
    setRunningAutoUpdate(true)
    try {
      const res = await ctx.api.runEngineAutoUpdate(engine === undefined ? {} : { engine })
      setAutoUpdateStatus(prev => ({
        running: false,
        lastCheckedAt: res.checkedAt,
        ...(prev?.nextCheckAt !== undefined ? { nextCheckAt: prev.nextCheckAt } : {}),
        items: res.items,
      }))
      const updated = res.items.filter(item => item.status === 'updated')
      const failed = res.items.filter(item => item.status === 'failed')
      if (updated.length > 0) {
        if (!ctx.dirty) await ctx.onReloadConfig()
        ctx.onToast(`已自动热更新并下发 ${updated.length} 个 Agent 插件`)
      } else if (failed.length > 0) {
        ctx.onToast(`自动热更新检查完成，${failed.length} 项失败`)
      } else {
        ctx.onToast('自动热更新检查完成，当前均已是最新')
      }
    } catch {
      ctx.onToast('触发自动热更新失败')
    } finally {
      setRunningAutoUpdate(false)
    }
  }

  const handleUpdateAllSystem = async (engine: EngineName): Promise<void> => {
    if (updatingAll[engine] === true) return
    setUpdatingAll(prev => ({ ...prev, [engine]: true }))
    const cmd = getAgentPlugin(engine).lifecycle.updateCommandDisplay
    try {
      const res = await ctx.api.updateSystemEngineAll({ engine })
      const failed = res.results.filter(item => item.status === 'failed').length
      if (res.dispatched.length === 0 && failed === 0) {
        ctx.onToast(AGENT_UI.enginesV2.agyNoOnlineInstalled(ENGINE_LABEL[engine]))
      } else if (failed > 0) {
        ctx.onToast(AGENT_UI.enginesV2.agyUpdateAllPartial(res.dispatched.length, failed))
      } else {
        ctx.onToast(AGENT_UI.enginesV2.agyUpdateAllDone(res.dispatched.length, cmd))
      }
    } catch {
      ctx.onToast(AGENT_UI.engines.updateSystemFailed(cmd))
    } finally {
      setUpdatingAll(prev => ({ ...prev, [engine]: false }))
    }
  }

  const handleUpdateSystemEngine = async (
    device: DeviceSummary,
    engine: EngineName,
  ): Promise<void> => {
    const key = `${device.deviceId}:${engine}`
    if (pending[key] === true) return
    setPending(current => ({ ...current, [key]: true }))
    const cmd = getAgentPlugin(engine).lifecycle.updateCommandDisplay
    try {
      await ctx.api.updateDeviceSystemEngine(device.deviceId, engine)
      ctx.onToast(AGENT_UI.engines.updateSystemToast(device.hostname, cmd))
    } catch {
      ctx.onToast(AGENT_UI.engines.updateSystemFailed(cmd))
    } finally {
      setPending(current => ({ ...current, [key]: false }))
    }
  }

  const handleProbeAuth = async (device: DeviceSummary): Promise<void> => {
    setProbingDevice(prev => ({ ...prev, [device.deviceId]: true }))
    try {
      const res = await ctx.api.probeDeviceEngineAuth(device.deviceId)
      setProbedEngines(prev => ({ ...prev, [device.deviceId]: res.engines }))
      ctx.onToast(AGENT_UI.enginesV2.probeAuthDone(device.hostname))
    } catch {
      ctx.onToast(AGENT_UI.enginesV2.probeAuthFailed)
    } finally {
      setProbingDevice(prev => ({ ...prev, [device.deviceId]: false }))
    }
  }

  const handleSyncProviderModels = async (targetProvider?: ProviderConfig): Promise<void> => {
    if (syncingModels) return
    if (targetProvider !== undefined) {
      if (ctx.secrets[targetProvider.keySecret.secretId]?.set !== true) {
        ctx.onToast(AGENT_UI.model.testNoKey)
        return
      }
      if (!/^https?:\/\/\S+$/i.test(targetProvider.baseUrl.trim())) {
        ctx.onToast(AGENT_UI.model.testNoUrl)
        return
      }
    }
    setSyncingModels(true)
    try {
      const persist = !ctx.dirty
      const req =
        targetProvider !== undefined
          ? persist
            ? { providerId: targetProvider.id, persist: true }
            : {
                providerId: targetProvider.id,
                baseUrl: targetProvider.baseUrl,
                secretId: targetProvider.keySecret.secretId,
                persist: false,
              }
          : { persist }
      const res = await ctx.api.syncAgentConfigProviderModels(req)
      const results = [...res.results]
      if (!persist && targetProvider === undefined) {
        const covered = new Set(results.map(item => item.providerId))
        for (const extra of providers) {
          if (covered.has(extra.id) || !/^https?:\/\/\S+$/i.test(extra.baseUrl.trim())) continue
          const extraRes = await ctx.api.syncAgentConfigProviderModels({
            providerId: extra.id,
            baseUrl: extra.baseUrl,
            secretId: extra.keySecret.secretId,
            persist: false,
          })
          results.push(...extraRes.results)
        }
      }
      const okItems = results.filter(item => item.ok)
      const failItems = results.filter(item => !item.ok)
      if (okItems.length === 0) {
        ctx.onToast(AGENT_UI.providers.syncModelsFailed(failItems[0]?.error))
        return
      }
      const totalCount = okItems.reduce((sum, item) => sum + item.count, 0)
      if (persist) {
        if (res.changed) await ctx.onReloadConfig()
        ctx.onToast(
          res.changed
            ? AGENT_UI.providers.syncModelsOk(totalCount)
            : AGENT_UI.providers.syncModelsNoChange(totalCount),
        )
      } else {
        ctx.patch(draft => {
          let next = draft
          for (const item of okItems) {
            if (item.models !== undefined && item.models.length > 0) {
              next = withProviderModelsSynced(next, item.providerId, item.models)
            }
          }
          return next
        })
        ctx.onToast(AGENT_UI.providers.syncModelsOkDraft(totalCount))
      }
    } catch {
      ctx.onToast(AGENT_UI.providers.syncModelsFailed())
    } finally {
      setSyncingModels(false)
    }
  }

  const renderAuthStatus = (
    device: DeviceSummary,
    engine: ChatEngine,
    status: EngineStatus | undefined,
  ): ReactNode => {
    const effective = probedEngines[device.deviceId]?.[engine] ?? status
    const auth = effective?.auth
    const modeOnDevice = isManagedEngine(engine)
      ? engineAuthInScope(ctx.config, device.deviceId, engine).mode
      : 'subscription'

    if (auth === undefined && modeOnDevice !== 'subscription') return null
    if (auth?.loggedIn === true) {
      const detail = auth.account ?? auth.source
      return (
        <div className="auth-line">
          <span className="pill ok" title={auth.source}>
            {AGENT_UI.enginesV2.authLoggedIn(detail)}
          </span>
        </div>
      )
    }
    if (!isManagedEngine(engine)) {
      if (auth?.loggedIn === false) {
        return (
          <div className="auth-line">
            <span className="pill need" title={auth.source}>
              {AGENT_UI.enginesV2.authLoggedOut}
            </span>
          </div>
        )
      }
      return null
    }
    if (auth?.loggedIn === false || modeOnDevice === 'subscription') {
      return (
        <div className="auth-line">
          <span className="pill need" title={auth?.source}>
            {auth === undefined ? AGENT_UI.enginesV2.authUnknown : AGENT_UI.enginesV2.authLoggedOut}
          </span>
          {device.status === 'online' && ctx.onOpenLoginTerminal !== undefined ? (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() =>
                void ctx.onOpenLoginTerminal?.(device.deviceId, engine, loginCommandFor(engine))
              }
            >
              {AGENT_UI.enginesV2.loginAction}
            </button>
          ) : null}
        </div>
      )
    }
    return null
  }

  const systemCell = (device: DeviceSummary, engine: EngineName): ReactNode => {
    const live = ctx.liveEngines[device.deviceId] ?? device.engines
    if (live === undefined) {
      return (
        <>
          <span className="pill na">{AGENT_UI.engines.deviceOutdated}</span>
          <span className="sub">{AGENT_UI.engines.deviceOutdatedHint}</span>
        </>
      )
    }
    const status = protocolEngineStatusOf(live, engine) ?? { status: 'missing' as const }
    const enabled = isManagedEngine(engine)
      ? engineAuthInScope(ctx.config, device.deviceId, engine).enabled
      : systemEngineEnabledIn(ctx.config, engine as SystemEngine, device.deviceId)
    const disabledNote = enabled ? null : (
      <span className="sub">{AGENT_UI.engines.statusSystemDisabled}</span>
    )
    const updateCmd = getAgentPlugin(engine).lifecycle.updateCommandDisplay
    const key = `${device.deviceId}:${engine}`
    if (status.status === 'installing') {
      return (
        <>
          <span className="pill run">
            <span className="spin" />
            {AGENT_UI.engines.statusSystemUpdating}
          </span>
          <span className="sub mono">
            {status.activeVersion !== undefined
              ? `${AGENT_UI.engines.statusCurrent(status.activeVersion)} · ${updateCmd}`
              : updateCmd}
          </span>
          {renderAuthStatus(device, engine, status)}
          {disabledNote}
        </>
      )
    }
    if (status.status === 'ready') {
      return (
        <>
          <span className="pill ok">
            <Icon name="check" />
            {AGENT_UI.engines.statusSystem(status.activeVersion)}
          </span>
          {ctx.canWrite && device.status === 'online' ? (
            <div className="chips" style={{ marginTop: 4 }}>
              <button
                type="button"
                className="btn sm"
                aria-label={`更新 ${device.hostname} 上的 ${ENGINE_LABEL[engine]}`}
                disabled={pending[key] === true}
                onClick={() => void handleUpdateSystemEngine(device, engine)}
              >
                {pending[key] === true
                  ? AGENT_UI.engines.updatingSystem
                  : AGENT_UI.engines.updateSystem}
              </button>
            </div>
          ) : null}
          {renderAuthStatus(device, engine, status)}
          {disabledNote}
        </>
      )
    }
    if (status.status === 'failed') {
      const shortError =
        status.error !== undefined && status.error.length > 120
          ? `${status.error.slice(0, 119)}…`
          : status.error
      return (
        <>
          <span className="pill fail">
            <Icon name="warn" />
            {AGENT_UI.engines.statusSystemFailed}
          </span>
          {status.activeVersion !== undefined ? (
            <span className="sub mono">{AGENT_UI.engines.statusCurrent(status.activeVersion)}</span>
          ) : null}
          {shortError !== undefined && expanded[key] !== true ? (
            <span className="sub">{shortError}</span>
          ) : null}
          {ctx.canWrite && device.status === 'online' ? (
            <div className="chips" style={{ marginTop: 4 }}>
              <button
                type="button"
                className="btn sm"
                disabled={pending[key] === true}
                onClick={() => void handleUpdateSystemEngine(device, engine)}
              >
                {pending[key] === true ? AGENT_UI.engines.updatingSystem : AGENT_UI.engines.retry}
              </button>
              {status.error !== undefined ? (
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => setExpanded(current => ({ ...current, [key]: !current[key] }))}
                >
                  {expanded[key] === true ? AGENT_UI.common.collapse : AGENT_UI.engines.viewReason}
                </button>
              ) : null}
            </div>
          ) : null}
          {expanded[key] === true && status.error !== undefined ? (
            <div className="log">{status.error}</div>
          ) : null}
          {renderAuthStatus(device, engine, status)}
          {disabledNote}
        </>
      )
    }
    const binary = getAgentPlugin(engine).lifecycle.binary
    return (
      <>
        <span className="pill na">{AGENT_UI.engines.statusSystemMissing}</span>
        <span className="sub">{AGENT_UI.engines.statusSystemMissingHint(binary)}</span>
        {status.error !== undefined ? (
          <>
            <div className="chips" style={{ marginTop: 4 }}>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => setExpanded(current => ({ ...current, [key]: !current[key] }))}
              >
                {expanded[key] === true ? AGENT_UI.common.collapse : AGENT_UI.engines.viewReason}
              </button>
            </div>
            {expanded[key] === true ? <div className="log">{status.error}</div> : null}
          </>
        ) : null}
        {renderAuthStatus(device, engine, status)}
        {disabledNote}
      </>
    )
  }

  const selectedPlugin =
    selectedId === OVERVIEW_ID
      ? undefined
      : WEB_AGENT_PLUGINS.find(item => item.descriptor.id === selectedId)

  const readyCountFor = (engine: EngineName): number =>
    ctx.devices.filter(device => {
      const live = ctx.liveEngines[device.deviceId] ?? device.engines
      return live !== undefined && protocolEngineStatusOf(live, engine)?.status === 'ready'
    }).length

  return (
    <>
      <aside className="ilist" aria-label="Agent 插件列表">
        <div className="lh">
          <b>Agent 插件</b>
          <span className="muted small">{WEB_AGENT_PLUGINS.length}</span>
          <span className="grow" />
          {ctx.api.runEngineAutoUpdate !== undefined ? (
            <button
              type="button"
              className="btn sm"
              disabled={runningAutoUpdate}
              onClick={() => void handleRunAutoUpdate()}
            >
              <Icon name="refresh" />
              {runningAutoUpdate ? '检查中…' : '立即热更'}
            </button>
          ) : null}
        </div>
        <div className="lb">
          <button
            type="button"
            className={`it${selectedId === OVERVIEW_ID ? ' cur' : ''}`}
            aria-current={selectedId === OVERVIEW_ID}
            onClick={() => setSelectedId(OVERVIEW_ID)}
          >
            <div className="t">
              <Icon name="layers" />
              <span className="n">全部 Agent 与自动热更新</span>
            </div>
            <div className="d">
              {autoUpdate.globalEnabled ? '自动热更新已开启' : '系统引擎总览与设备矩阵'}
            </div>
          </button>

          <div className="plugin-list-group">
            <span>已注册插件</span>
            <span>{WEB_AGENT_PLUGINS.length}</span>
          </div>

          {WEB_AGENT_PLUGINS.map(plugin => {
            const id = plugin.descriptor.id
            const enabled = isManagedEngine(id)
              ? engineAuthInScope(ctx.config, ctx.scope, id).enabled
              : systemEngineEnabledIn(ctx.config, id as SystemEngine, ctx.scope)
            const readyCount = readyCountFor(id)
            const subCount = subagentsForPlugin(ctx.config, ctx.scope, id).length
            const autoEnabled = autoUpdate.effectiveFor(id)
            const descParts = [
              '系统自管',
              `${subCount} Subagents`,
              `${readyCount}/${ctx.devices.length} 就绪`,
            ]
            return (
              <button
                key={id}
                type="button"
                className={`it${selectedId === id ? ' cur' : ''}${enabled ? '' : ' off'}`}
                aria-current={selectedId === id}
                onClick={() => setSelectedId(id)}
              >
                <div className="t">
                  <Icon name={plugin.icon} />
                  <span className="n">{plugin.descriptor.label}</span>
                  {autoEnabled ? <span className="ovtag">自动</span> : null}
                </div>
                <div className="d">{descParts.join(' · ')}</div>
              </button>
            )
          })}
        </div>
      </aside>

      <div className="ed-body">
        <div className="ed-in wide">
          {selectedPlugin === undefined ? (
            <>
              <h2>
                <Icon name="agent" />
                全部 Agent 与版本自动热更新
              </h2>
              <p className="lead">
                全部四个 Agent 已统一为系统 CLI 引擎；点击左侧具体插件配置鉴权、默认模型、专属扩展与独立 Subagents。
              </p>

              {isGlobalScope(ctx.scope) ? (
                <>
                  <AgentAutoUpdateCard
                    ctx={ctx}
                    status={autoUpdateStatus}
                    running={runningAutoUpdate}
                    onRunNow={engine => void handleRunAutoUpdate(engine)}
                  />
                  <EngineVersionsCard
                    config={ctx.config}
                    devices={ctx.devices}
                    liveEngines={ctx.liveEngines}
                    canWrite={ctx.canWrite}
                    updatingAll={updatingAll}
                    onUpdateAllSystem={engine => void handleUpdateAllSystem(engine)}
                  />
                </>
              ) : null}

              <div className="sect">
                {AGENT_UI.engines.installStatus}
                <span className="grow" />
              </div>
              <table className="vt">
                <thead>
                  <tr>
                    <th>{AGENT_UI.engines.tableDevice}</th>
                    {ENGINE_NAMES.map(engine => (
                      <th key={engine}>
                        <Icon name={engine} /> {ENGINE_LABEL[engine]}
                        <small>{getAgentPlugin(engine).lifecycle.updateCommandDisplay}</small>
                      </th>
                    ))}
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
                              disabled={probingDevice[device.deviceId] === true}
                              onClick={() => void handleProbeAuth(device)}
                            >
                              <Icon name="refresh" />
                              {probingDevice[device.deviceId] === true
                                ? AGENT_UI.enginesV2.probingAuth
                                : AGENT_UI.enginesV2.probeAuth}
                            </button>
                          ) : null}
                        </td>
                        {ENGINE_NAMES.map(engine => (
                          <td key={engine}>{systemCell(device, engine)}</td>
                        ))}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <p className="muted small" style={{ marginTop: 10 }}>
                {AGENT_UI.engines.systemLegend}
                {AGENT_UI.enginesV2.agyAuthHint}
              </p>
            </>
          ) : (
            <AgentPluginDetailView
              ctx={ctx}
              plugin={selectedPlugin}
              providers={providers}
              devices={devices}
              updatingAll={updatingAll}
              syncingModels={syncingModels}
              probingDevice={probingDevice}
              runningAutoUpdate={runningAutoUpdate}
              renderSystemCell={systemCell}
              onUpdateAllSystem={engine => void handleUpdateAllSystem(engine)}
              onSyncProviderModels={provider => void handleSyncProviderModels(provider)}
              onProbeAuth={device => void handleProbeAuth(device)}
              onRunAutoUpdate={engine => void handleRunAutoUpdate(engine)}
            />
          )}
        </div>
      </div>
    </>
  )
}
