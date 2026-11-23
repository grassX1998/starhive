import {
  ENGINE_LOCK,
  engineStatusOf as protocolEngineStatusOf,
  type ChatEngine,
  type DeviceSummary,
  type EngineEnsureResponse,
  type EngineInstallPolicy,
  type EngineName,
  type EngineStatus,
  type EngineVersionsCheckResponse,
  type ManagedEngine,
} from '@starhive/protocol'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import { SegControl } from '../AgentConfigFields'
import {
  ENGINE_LABEL,
  ENGINES,
  engineAuthInScope,
  isGlobalScope,
  providersOf,
  systemEngineDeviceChoice,
  systemEngineEnabledIn,
  systemEngineGlobalEnabled,
  withEngineAuthDeviceMode,
  withEngineAuthInScope,
  withSystemEngineDevice,
  withSystemEngineEnabled,
  type SystemEngineDeviceChoice,
} from '../agentModel'
import type { AgentPanelContext } from './shared'

function lockedVersion(engine: ManagedEngine): string {
  return ENGINE_LOCK[engine]['linux-x64'].version
}

function loginCommandFor(engine: ManagedEngine): string {
  if (engine === 'claude') return 'claude auth login'
  if (engine === 'codex') return 'codex login'
  return 'opencode auth login'
}

export function EnginesPanel(ctx: AgentPanelContext): ReactNode {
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

  const providers = providersOf(ctx.config)
  const globalSystemEnabled = systemEngineGlobalEnabled(ctx.config, 'agy')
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

  const renderAuthStatus = (
    device: DeviceSummary,
    engine: ChatEngine,
    status: EngineStatus | undefined,
  ): ReactNode => {
    const effective = probedEngines[device.deviceId]?.[engine] ?? status
    const auth = effective?.auth
    const modeOnDevice =
      engine === 'agy' ? 'subscription' : engineAuthInScope(ctx.config, device.deviceId, engine).mode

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

    if (engine === 'agy') {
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
    const status = protocolEngineStatusOf(live, 'agy') ?? { status: 'missing' as const }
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
          {renderAuthStatus(device, 'agy', status)}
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
          {renderAuthStatus(device, 'agy', status)}
          {disabledNote}
        </>
      )
    }
    return (
      <>
        <span className="pill na">{AGENT_UI.engines.statusSystemMissing}</span>
        <span className="sub">{AGENT_UI.engines.statusSystemMissingHint}</span>
        {renderAuthStatus(device, 'agy', status)}
        {disabledNote}
      </>
    )
  }

  return (
    <>
      <h2>
        <Icon name="up" />
        {AGENT_UI.engines.title}
      </h2>
      <p className="lead">{AGENT_UI.engines.lead}</p>

      {isGlobalScope(ctx.scope) ? (
        <div className="grp version-card">
          <div className="gi version-hd-row">
            <div className="l">
              {AGENT_UI.enginesV2.versionTitle}
              <small>{AGENT_UI.engines.lockHint}</small>
            </div>
            <button
              type="button"
              className="btn sm"
              disabled={checkingUpdates}
              onClick={() => void handleCheckUpdates()}
            >
              <Icon name="refresh" />
              {checkingUpdates
                ? AGENT_UI.enginesV2.checkingUpdates
                : AGENT_UI.enginesV2.checkUpdates}
            </button>
          </div>
          {checkError !== '' ? (
            <div className="gi">
              <div className="ferr">{checkError}</div>
            </div>
          ) : null}
          {ENGINES.map(engine => {
            const targetVer =
              ctx.config.engineVersions?.[engine]?.version ?? lockedVersion(engine)
            const checkedItem = updates?.engines.find(item => item.engine === engine)
            const latest = checkedItem?.latestVersion
            const inputVal = targetInputs[engine] ?? latest ?? targetVer
            const hasUpdate = latest !== undefined && latest !== targetVer
            return (
              <div className="gi version-row" key={engine}>
                <div className="ver-engine">
                  <Icon name={engine} />
                  <span>{ENGINE_LABEL[engine]}</span>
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
                      aria-label={`${ENGINE_LABEL[engine]} 目标版本`}
                      value={inputVal}
                      onChange={event =>
                        setTargetInputs(prev => ({ ...prev, [engine]: event.target.value }))
                      }
                    />
                    <button
                      type="button"
                      className={`btn sm${hasUpdate ? ' pri' : ''}`}
                      disabled={applyingEngine === engine || inputVal.trim() === ''}
                      onClick={() => void handleApplyVersion(engine)}
                    >
                      {applyingEngine === engine
                        ? AGENT_UI.enginesV2.applyingVersion
                        : AGENT_UI.enginesV2.applyVersion}
                    </button>
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}

      <div className="sect">
        {AGENT_UI.enginesV2.authTitle}
        <span className="grow" />
      </div>
      <p className="lead">{AGENT_UI.enginesV2.authLead}</p>

      <div className="auth-grid">
        {ENGINES.map(engine => {
          const auth = engineAuthInScope(ctx.config, ctx.scope, engine)
          const globalAuth = engineAuthInScope(ctx.config, 'global', engine)
          const selectedProvider =
            providers.find(item => item.id === auth.providerId) ?? providers[0]
          const globalProvider =
            providers.find(item => item.id === globalAuth.providerId) ?? providers[0]
          const catalogModels = selectedProvider?.models?.[engine] ?? []
          const datalistId = `eng-models-${engine}-${ctx.scope}`
          const globalSummary =
            globalAuth.mode === 'subscription'
              ? AGENT_UI.enginesV2.modeSubscription
              : (globalProvider?.name.trim() || globalAuth.providerId || 'Provider')

          return (
            <div className="grp auth-card" key={engine}>
              <div className="gi">
                <Icon name={engine} />
                <div className="l">
                  {ENGINE_LABEL[engine]}
                  <small>
                    {isGlobalScope(ctx.scope)
                      ? auth.mode === 'subscription'
                        ? AGENT_UI.enginesV2.modeSubscription
                        : `${AGENT_UI.enginesV2.modeProvider} · ${globalSummary}`
                      : `${ctx.host} · ${AGENT_UI.enginesV2.authTitle}`}
                  </small>
                </div>
                {isGlobalScope(ctx.scope) ? (
                  <div className="auth-controls">
                    <SegControl
                      value={auth.enabled ? 'on' : 'off'}
                      options={[
                        ['on', AGENT_UI.engines.systemOn],
                        ['off', AGENT_UI.engines.systemOff],
                      ]}
                      disabled={!ctx.canWrite}
                      label={`${ENGINE_LABEL[engine]} 启用状态`}
                      onChange={choice =>
                        ctx.patch(draft =>
                          withEngineAuthInScope(draft, ctx.scope, engine, {
                            enabled: choice === 'on',
                          }),
                        )
                      }
                    />
                    <SegControl
                      value={auth.mode}
                      options={[
                        ['provider', AGENT_UI.enginesV2.modeProvider],
                        ['subscription', AGENT_UI.enginesV2.modeSubscription],
                      ]}
                      disabled={!ctx.canWrite || !auth.enabled}
                      label={`${ENGINE_LABEL[engine]} 鉴权方式`}
                      onChange={mode =>
                        ctx.patch(draft =>
                          withEngineAuthInScope(draft, ctx.scope, engine, { mode }),
                        )
                      }
                    />
                  </div>
                ) : (
                  <SegControl
                    value={auth.overrideMode}
                    options={[
                      ['inherit', AGENT_UI.enginesV2.deviceInherit(globalSummary)],
                      ['custom', AGENT_UI.enginesV2.deviceCustom],
                      ['off', AGENT_UI.enginesV2.deviceOff],
                    ]}
                    disabled={!ctx.canWrite}
                    label={`${ENGINE_LABEL[engine]} 在 ${ctx.host} 上`}
                    onChange={overrideMode =>
                      ctx.patch(draft =>
                        withEngineAuthDeviceMode(draft, ctx.scope, engine, overrideMode),
                      )
                    }
                  />
                )}
              </div>

              {auth.overrideMode !== 'off' &&
              auth.enabled &&
              (isGlobalScope(ctx.scope) || auth.overrideMode === 'custom') ? (
                <div className="gi auth-fields-gi">
                  {!isGlobalScope(ctx.scope) ? (
                    <div className="auth-subrow">
                      <span className="muted small">{AGENT_UI.enginesV2.authTitle}</span>
                      <SegControl
                        value={auth.mode}
                        options={[
                          ['provider', AGENT_UI.enginesV2.modeProvider],
                          ['subscription', AGENT_UI.enginesV2.modeSubscription],
                        ]}
                        disabled={!ctx.canWrite}
                        label={`${ENGINE_LABEL[engine]} 设备鉴权方式`}
                        onChange={mode =>
                          ctx.patch(draft =>
                            withEngineAuthInScope(draft, ctx.scope, engine, { mode }),
                          )
                        }
                      />
                    </div>
                  ) : null}

                  <div className="auth-fields">
                    {auth.mode === 'provider' ? (
                      <label className="auth-field">
                        <span className="muted small">{AGENT_UI.enginesV2.providerSelect}</span>
                        <select
                          className="sel"
                          aria-label={`${ENGINE_LABEL[engine]} ${AGENT_UI.enginesV2.providerSelect}`}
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
                    ) : null}

                    <label className="auth-field">
                      <span className="muted small">{AGENT_UI.enginesV2.defaultModelSelect}</span>
                      <input
                        className="inp mono"
                        list={datalistId}
                        aria-label={`${ENGINE_LABEL[engine]} ${AGENT_UI.enginesV2.defaultModelSelect}`}
                        placeholder={AGENT_UI.enginesV2.defaultModelPlaceholder}
                        value={auth.defaultModel ?? ''}
                        disabled={!ctx.canWrite}
                        onChange={event => {
                          const v = event.target.value
                          ctx.patch(draft =>
                            withEngineAuthInScope(draft, ctx.scope, engine, {
                              defaultModel: v === '' ? undefined : v,
                            }),
                          )
                        }}
                      />
                      <datalist id={datalistId}>
                        {catalogModels.map(m => (
                          <option key={m.id} value={m.id}>
                            {m.label ?? m.id}
                          </option>
                        ))}
                      </datalist>
                    </label>
                  </div>
                </div>
              ) : null}
            </div>
          )
        })}
      </div>

      {isGlobalScope(ctx.scope) ? (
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
          <div className="gi">
            <Icon name="agy" />
            <div className="l">
              <span className="auth-title-row">
                {AGENT_UI.engines.systemTitle}
                <span className="ovtag only">{AGENT_UI.enginesV2.modeSystemSub}</span>
              </span>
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
              <span className="auth-title-row">
                {AGENT_UI.engines.systemDevice(ctx.host)}
                <span className="ovtag only">{AGENT_UI.enginesV2.modeSystemSub}</span>
              </span>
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
                <small>{ctx.config.engineVersions?.[engine]?.version ?? lockedVersion(engine)}</small>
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
                <td>{systemCell(device)}</td>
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
  )
}
