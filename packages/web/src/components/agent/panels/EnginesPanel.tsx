import {
  ENGINE_LOCK,
  engineStatusOf as protocolEngineStatusOf,
  isManagedEngine,
  type ChatEngine,
  type DeviceSummary,
  type EngineAutoUpdateStatusResponse,
  type EngineEnsureResponse,
  type EngineInstallPolicy,
  type EngineName,
  type EngineStatus,
  type EngineVersionsCheckResponse,
  type ManagedEngine,
  type ProviderConfig,
  type SystemEngine,
} from '@starhive/protocol'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import { SegControl } from '../AgentConfigFields'
import {
  ENGINE_LABEL,
  ENGINES,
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

function lockedVersion(engine: ManagedEngine): string {
  return ENGINE_LOCK[engine]['linux-x64'].version
}

function loginCommandFor(engine: ManagedEngine): string {
  return getWebAgentPlugin(engine).descriptor.auth.loginCommand ?? `${engine} auth login`
}

export function EnginesPanel(ctx: AgentPanelContext): ReactNode {
  const [selectedId, setSelectedId] = useState<string>(OVERVIEW_ID)
  const [policies, setPolicies] = useState<Record<string, EngineInstallPolicy>>({})
  const [pending, setPending] = useState<Record<string, boolean>>({})
  const [probingDevice, setProbingDevice] = useState<Record<string, boolean>>({})
  const [probedEngines, setProbedEngines] = useState<
    Record<string, Partial<Record<EngineName, EngineStatus>>>
  >({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [installResults, setInstallResults] = useState<Record<string, EngineEnsureResponse>>({})
  const [loadFailed, setLoadFailed] = useState(false)
  const [updates, setUpdates] = useState<EngineVersionsCheckResponse | undefined>(undefined)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [checkError, setCheckError] = useState('')
  const [targetInputs, setTargetInputs] = useState<Partial<Record<ManagedEngine, string>>>({})
  const [applyingEngine, setApplyingEngine] = useState<ManagedEngine | undefined>(undefined)
  const [updatingAllAgy, setUpdatingAllAgy] = useState(false)
  const [syncingModels, setSyncingModels] = useState(false)
  const [autoUpdateStatus, setAutoUpdateStatus] = useState<
    EngineAutoUpdateStatusResponse | undefined
  >(undefined)
  const [runningAutoUpdate, setRunningAutoUpdate] = useState(false)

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

  const autoOn = useMemo(() => {
    if (ctx.devices.length === 0) return false
    return ctx.devices.every(device => (policies[device.deviceId] ?? 'auto') === 'auto')
  }, [ctx.devices, policies])

  const providers = providersOf(ctx.config)
  const autoUpdate = engineAutoUpdateSummary(ctx.config)
  const devices = isGlobalScope(ctx.scope)
    ? ctx.devices
    : ctx.devices.filter(device => device.deviceId === ctx.scope)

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
      const result = await ctx.api.ensureDeviceEngine(device.deviceId, engine)
      setInstallResults(current => ({ ...current, [key]: result }))
      ctx.onToast(AGENT_UI.engines.installToast(device.hostname, ENGINE_LABEL[engine]))
    } catch {
      ctx.onToast(AGENT_UI.errors.loadBody)
    } finally {
      setPending(current => ({ ...current, [key]: false }))
    }
  }

  const handleCheckUpdates = async (): Promise<void> => {
    setCheckingUpdates(true)
    setCheckError('')
    try {
      const res = await ctx.api.checkEngineUpdates()
      setUpdates(res)
      const nextInputs: Partial<Record<ManagedEngine, string>> = {}
      for (const item of res.engines) {
        if (item.latestVersion !== undefined) nextInputs[item.engine] = item.latestVersion
      }
      setTargetInputs(prev => ({ ...nextInputs, ...prev }))
    } catch {
      setCheckError(AGENT_UI.enginesV2.checkError)
    } finally {
      setCheckingUpdates(false)
    }
  }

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

  const handleApplyVersion = async (engine: ManagedEngine): Promise<void> => {
    const target = (
      targetInputs[engine] ??
      updates?.engines.find(item => item.engine === engine)?.latestVersion ??
      ctx.config.engineVersions?.[engine]?.version ??
      lockedVersion(engine)
    ).trim()
    if (target === '') return
    setApplyingEngine(engine)
    try {
      await ctx.api.updateEngineVersions({ targets: { [engine]: target }, applyOnline: true })
      await ctx.onReloadConfig()
      ctx.onToast(AGENT_UI.enginesV2.applyDone(ENGINE_LABEL[engine], target))
    } catch {
      ctx.onToast(AGENT_UI.enginesV2.applyFailed)
    } finally {
      setApplyingEngine(undefined)
    }
  }

  const handleUpdateAllSystem = async (engine: SystemEngine = 'agy'): Promise<void> => {
    if (updatingAllAgy) return
    setUpdatingAllAgy(true)
    try {
      const res = await ctx.api.updateSystemEngineAll({ engine })
      const failed = res.results.filter(item => item.status === 'failed').length
      if (res.dispatched.length === 0 && failed === 0) {
        ctx.onToast(AGENT_UI.enginesV2.agyNoOnlineInstalled)
      } else if (failed > 0) {
        ctx.onToast(AGENT_UI.enginesV2.agyUpdateAllPartial(res.dispatched.length, failed))
      } else {
        ctx.onToast(AGENT_UI.enginesV2.agyUpdateAllDone(res.dispatched.length))
      }
    } catch {
      ctx.onToast(AGENT_UI.engines.updateSystemFailed)
    } finally {
      setUpdatingAllAgy(false)
    }
  }

  const handleUpdateSystemEngine = async (
    device: DeviceSummary,
    engine: SystemEngine = 'agy',
  ): Promise<void> => {
    const key = `${device.deviceId}:${engine}`
    if (pending[key] === true) return
    setPending(current => ({ ...current, [key]: true }))
    try {
      await ctx.api.updateDeviceSystemEngine(device.deviceId, engine)
      ctx.onToast(AGENT_UI.engines.updateSystemToast(device.hostname))
    } catch {
      ctx.onToast(AGENT_UI.engines.updateSystemFailed)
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
              className="btn sm"
              onClick={() =>
                void ctx.onOpenLoginTerminal?.(device.deviceId, engine, loginCommandFor(engine))
              }
            >
              <Icon name="shell" />
              {AGENT_UI.enginesV2.loginAction}
            </button>
          ) : null}
        </div>
      )
    }
    return null
  }

  const cell = (device: DeviceSummary, engine: ManagedEngine): ReactNode => {
    const policy = policies[device.deviceId] ?? 'auto'
    const status = (ctx.liveEngines[device.deviceId] ?? device.engines)?.[engine]
    const authCfg = engineAuthInScope(ctx.config, device.deviceId, engine)
    const installResult = installResults[`${device.deviceId}:${engine}`]

    if (!authCfg.enabled) {
      return <span className="pill na">{AGENT_UI.enginesV2.deviceDisabled}</span>
    }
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
      const version = status?.activeVersion ?? installResult?.version
      return (
        <>
          <span className="pill need">{AGENT_UI.engines.statusMissing}</span>
          <span className="sub">
            {version === undefined
              ? AGENT_UI.engines.statusNotInstalled
              : AGENT_UI.engines.statusCurrent(version)}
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
          {renderAuthStatus(device, engine, status)}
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
          {renderAuthStatus(device, engine, status)}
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
          {renderAuthStatus(device, engine, status)}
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
          {status.activeVersion ?? ctx.config.engineVersions?.[engine]?.version ?? lockedVersion(engine)}
          {device.status === 'online' ? '' : ` · ${AGENT_UI.engines.statusLastReport}`}
        </span>
        {renderAuthStatus(device, engine, status)}
      </>
    )
  }

  const systemCell = (device: DeviceSummary, engine: SystemEngine = 'agy'): ReactNode => {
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
    const enabled = systemEngineEnabledIn(ctx.config, engine, device.deviceId)
    const disabledNote = enabled ? null : (
      <span className="sub">{AGENT_UI.engines.statusSystemDisabled}</span>
    )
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
              ? `${AGENT_UI.engines.statusCurrent(status.activeVersion)} · agy update`
              : 'agy update'}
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
      return (
        <>
          <span className="pill fail">
            <Icon name="warn" />
            {AGENT_UI.engines.statusSystemFailed}
          </span>
          {status.activeVersion !== undefined ? (
            <span className="sub mono">{AGENT_UI.engines.statusCurrent(status.activeVersion)}</span>
          ) : null}
          {status.error !== undefined ? <span className="sub">{status.error}</span> : null}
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
    return (
      <>
        <span className="pill na">{AGENT_UI.engines.statusSystemMissing}</span>
        <span className="sub">{AGENT_UI.engines.statusSystemMissingHint}</span>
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
          <button
            type="button"
            className="btn sm"
            disabled={checkingUpdates}
            onClick={() => void handleCheckUpdates()}
          >
            <Icon name="refresh" />
            {checkingUpdates ? '检查中…' : '检查更新'}
          </button>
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
              {autoUpdate.globalEnabled ? '自动热更新已开启' : '版本总览与设备矩阵'}
            </div>
          </button>

          <div className="plugin-list-group">
            <span>已注册插件</span>
            <span>{WEB_AGENT_PLUGINS.length}</span>
          </div>

          {WEB_AGENT_PLUGINS.map(plugin => {
            const id = plugin.descriptor.id
            const managed = isManagedEngine(id)
            const enabled = managed
              ? engineAuthInScope(ctx.config, ctx.scope, id).enabled
              : systemEngineEnabledIn(ctx.config, id as SystemEngine, ctx.scope)
            const ver = managed
              ? (ctx.config.engineVersions?.[id]?.version ?? lockedVersion(id))
              : undefined
            const latest = managed
              ? updates?.engines.find(item => item.engine === id)?.latestVersion
              : undefined
            const hasUpdate = latest !== undefined && ver !== undefined && latest !== ver
            const readyCount = readyCountFor(id)
            const subCount = managed ? subagentsForPlugin(ctx.config, ctx.scope, id).length : 0
            const autoEnabled = autoUpdate.effectiveFor(id)
            const descParts = [
              ver !== undefined ? `v${ver}` : '系统自管',
              managed ? `${subCount} Subagents` : '原生自管',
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
                  {hasUpdate ? (
                    <span className="ovtag sys">可热更</span>
                  ) : autoEnabled ? (
                    <span className="ovtag">自动</span>
                  ) : null}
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
                每个 Agent 以独立插件接入；点击左侧具体插件配置鉴权、默认模型、专属扩展与独立 Subagents。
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
                    updates={updates}
                    checkingUpdates={checkingUpdates}
                    checkError={checkError}
                    targetInputs={targetInputs}
                    applyingEngine={applyingEngine}
                    updatingAllAgy={updatingAllAgy}
                    lockedVersion={lockedVersion}
                    onCheckUpdates={() => void handleCheckUpdates()}
                    onTargetInputChange={(engine, value) =>
                      setTargetInputs(prev => ({ ...prev, [engine]: value }))
                    }
                    onApplyVersion={engine => void handleApplyVersion(engine)}
                    onUpdateAllAgy={() => void handleUpdateAllSystem('agy')}
                  />
                  <div className="grp">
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
                        disabled={!ctx.canWrite || ctx.devices.length === 0}
                        label={AGENT_UI.engines.autoInstall}
                        onChange={value => void toggleAuto(value === 'on')}
                      />
                    </div>
                  </div>
                </>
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
                        <small>
                          {ctx.config.engineVersions?.[engine]?.version ?? lockedVersion(engine)}
                        </small>
                      </th>
                    ))}
                    <th>
                      <Icon name="agy" /> {ENGINE_LABEL.agy}
                      <small>{AGENT_UI.engines.systemColumn}</small>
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
                        {ENGINES.map(engine => (
                          <td key={engine}>{cell(device, engine)}</td>
                        ))}
                        <td>{systemCell(device, 'agy')}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <p className="muted small" style={{ marginTop: 10 }}>
                {AGENT_UI.engines.legend}
                {AGENT_UI.engines.systemLegend}
                {AGENT_UI.enginesV2.agyAuthHint}
                {loadFailed ? ' 安装策略暂时读不到，显示默认值。' : ''}
              </p>
            </>
          ) : (
            <AgentPluginDetailView
              ctx={ctx}
              plugin={selectedPlugin}
              providers={providers}
              devices={devices}
              updates={updates}
              checkingUpdates={checkingUpdates}
              targetInputs={targetInputs}
              applyingEngine={applyingEngine}
              updatingAllAgy={updatingAllAgy}
              syncingModels={syncingModels}
              probingDevice={probingDevice}
              runningAutoUpdate={runningAutoUpdate}
              lockedVersion={lockedVersion}
              renderManagedCell={cell}
              renderSystemCell={systemCell}
              onCheckUpdates={() => void handleCheckUpdates()}
              onTargetInputChange={(engine, value) =>
                setTargetInputs(prev => ({ ...prev, [engine]: value }))
              }
              onApplyVersion={engine => void handleApplyVersion(engine)}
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
