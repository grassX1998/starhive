import {
  ENGINE_LOCK,
  engineStatusOf,
  type DeviceSummary,
  type EngineInstallPolicy,
  type ManagedEngine,
} from '@starhive/protocol'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import { SegControl } from '../AgentConfigFields'
import {
  ENGINE_LABEL,
  ENGINES,
  isGlobalScope,
  systemEngineDeviceChoice,
  systemEngineEnabledIn,
  systemEngineGlobalEnabled,
  withSystemEngineDevice,
  withSystemEngineEnabled,
  type SystemEngineDeviceChoice,
} from '../agentModel'
import type { AgentPanelContext } from './shared'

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
