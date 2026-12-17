import {
  ENGINE_LOCK,
  engineStatusOf as protocolEngineStatusOf,
  isManagedEngine,
  type ChatEngine,
  type DeviceSummary,
  type EngineInstallPolicy,
  type EngineName,
  type EngineStatus,
  type EngineStatusMap,
} from '@starhive/protocol'
import { Fragment, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import { copyTextToClipboard } from '../../../lib/clipboard'
import {
  deviceEngineEnabled,
  engineAuthInScope,
  withDeviceEngineEnabled,
} from '../../../state/agent'
import type { WebAgentPlugin } from '../plugins/registry'
import type { AgentPanelContext } from './shared'

export interface PluginFleetSummary {
  onlineCount: number
  onlineInstalledCount: number
  readyCount: number
  failedCount: number
  updatingCount: number
  missingCount: number
  installedCount: number
  onlineVersions: string[]
  offlineInstalledCount: number
  offlineVersions: string[]
}

export interface DeviceFleetSummary {
  hasEngines: boolean
  readyCount: number
  failedCount: number
  updatingCount: number
  missingCount: number
  installedCount: number
}

export function extractErrorGist(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.replace(/^npm error\s+/i, '').trim())
    .filter(line => line.length > 0)
  if (lines.length === 0) return '执行失败'
  const preferred =
    lines.find(line =>
      /error:\s+\S|permission denied|insufficient permissions|command not found|enoent|etimedout|econnrefused/i.test(
        line,
      ),
    ) ??
    lines.find(line => /eacces|eperm|failed|error/i.test(line)) ??
    lines[0]!
  return preferred.length > 110 ? `${preferred.slice(0, 107)}…` : preferred
}

export function summarizePluginFleet(
  engine: EngineName,
  devices: readonly DeviceSummary[],
  liveEngines: Record<string, EngineStatusMap>,
): PluginFleetSummary {
  let onlineCount = 0
  let onlineInstalledCount = 0
  let readyCount = 0
  let failedCount = 0
  let updatingCount = 0
  let missingCount = 0
  let offlineInstalledCount = 0
  const onlineVersions: string[] = []
  const offlineVersions: string[] = []

  for (const device of devices) {
    const live = liveEngines[device.deviceId] ?? device.engines
    const status = live === undefined ? undefined : protocolEngineStatusOf(live, engine)
    const installed = status !== undefined && status.status !== 'missing'
    if (status?.status === 'ready') readyCount += 1
    else if (status?.status === 'failed') failedCount += 1
    else if (status?.status === 'installing') updatingCount += 1
    else missingCount += 1

    if (device.status === 'online') {
      onlineCount += 1
      if (installed) onlineInstalledCount += 1
      if (
        status?.activeVersion !== undefined &&
        !onlineVersions.includes(status.activeVersion)
      ) {
        onlineVersions.push(status.activeVersion)
      }
    } else if (installed) {
      offlineInstalledCount += 1
      if (
        status?.activeVersion !== undefined &&
        !offlineVersions.includes(status.activeVersion)
      ) {
        offlineVersions.push(status.activeVersion)
      }
    }
  }

  return {
    onlineCount,
    onlineInstalledCount,
    readyCount,
    failedCount,
    updatingCount,
    missingCount,
    installedCount: readyCount + failedCount + updatingCount,
    onlineVersions,
    offlineInstalledCount,
    offlineVersions,
  }
}

export function summarizeDeviceFleet(
  device: DeviceSummary,
  plugins: readonly WebAgentPlugin[],
  liveEngines: Record<string, EngineStatusMap>,
): DeviceFleetSummary {
  const live = liveEngines[device.deviceId] ?? device.engines
  if (live === undefined) {
    return {
      hasEngines: false,
      readyCount: 0,
      failedCount: 0,
      updatingCount: 0,
      missingCount: plugins.length,
      installedCount: 0,
    }
  }
  let readyCount = 0
  let failedCount = 0
  let updatingCount = 0
  let missingCount = 0
  for (const plugin of plugins) {
    const status = protocolEngineStatusOf(live, plugin.descriptor.id)
    if (status?.status === 'ready') readyCount += 1
    else if (status?.status === 'failed') failedCount += 1
    else if (status?.status === 'installing') updatingCount += 1
    else missingCount += 1
  }
  return {
    hasEngines: true,
    readyCount,
    failedCount,
    updatingCount,
    missingCount,
    installedCount: readyCount + failedCount + updatingCount,
  }
}

export function renderPluginFleetBadge(summary: PluginFleetSummary): ReactNode {
  if (summary.updatingCount > 0) {
    return (
      <span className="pill run">
        <span className="spin" />
        {AGENT_UI.enginesV2.agyUpdatingCount(summary.updatingCount)}
      </span>
    )
  }
  if (summary.onlineVersions.length === 1) {
    return (
      <span className="pill ok">
        {AGENT_UI.enginesV2.agyVersionSummary(
          summary.onlineVersions[0]!,
          summary.onlineInstalledCount,
          summary.onlineCount,
        )}
      </span>
    )
  }
  if (summary.onlineVersions.length > 1) {
    return (
      <span className="pill need">
        {AGENT_UI.enginesV2.agyMultiVersion(summary.onlineVersions)}
      </span>
    )
  }
  if (summary.onlineCount === 0 && summary.offlineVersions.length === 1) {
    return (
      <span className="pill ok">
        {AGENT_UI.enginesV2.agyOfflineVersionSummary(
          summary.offlineVersions[0]!,
          summary.offlineInstalledCount,
        )}
      </span>
    )
  }
  if (summary.onlineCount === 0 && summary.offlineVersions.length > 1) {
    return (
      <span className="pill need">
        {AGENT_UI.enginesV2.agyMultiVersion(summary.offlineVersions)}
      </span>
    )
  }
  return <span className="pill na">{AGENT_UI.enginesV2.agyNotDetected}</span>
}

export interface RuntimeStatusTableProps {
  ctx: AgentPanelContext
  perspective: 'plugin' | 'device'
  rows: ReadonlyArray<{ device: DeviceSummary; plugin: WebAgentPlugin }>
  targetVersions?: Partial<Record<EngineName, string>>
  devicePolicies?: Record<string, EngineInstallPolicy>
  probedEngines: Record<string, Partial<Record<EngineName, EngineStatus>>>
  pending: Record<string, boolean>
  probingDevice: Record<string, boolean>
  openLogs: Record<string, boolean>
  showProbePerRow?: boolean
  onToggleLog: (rowKey: string) => void
  onUpdateDeviceEngine: (device: DeviceSummary, engine: EngineName) => void
  onProbeAuth: (device: DeviceSummary) => void
  onWebLogin?: (device: DeviceSummary, plugin: WebAgentPlugin) => void
  onSelectPlugin?: (engine: EngineName) => void
}

export function RuntimeStatusTable(props: RuntimeStatusTableProps): ReactNode {
  const { ctx, perspective, rows } = props

  const copyErrorLog = (device: DeviceSummary, plugin: WebAgentPlugin, error: string): void => {
    void copyTextToClipboard(error).then(ok => {
      ctx.onToast(
        ok ? AGENT_UI.engines.errorCopied(device.hostname, plugin.descriptor.label) : '复制失败，请手动复制',
      )
    })
  }

  return (
    <table className="rt-tbl">
      <thead>
        <tr>
          <th className="col-name">
            {perspective === 'plugin' ? AGENT_UI.engines.tableDevice : AGENT_UI.engines.tablePlugin}
          </th>
          <th className="col-enable">{AGENT_UI.engines.tableEnabled}</th>
          <th className="col-install">{AGENT_UI.engines.tableInstall}</th>
          <th className="col-auth">{AGENT_UI.engines.tableAuth}</th>
          <th className="col-ops">{AGENT_UI.engines.tableOps}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ device, plugin }) => {
          const engine = plugin.descriptor.id
          const live = ctx.liveEngines[device.deviceId] ?? device.engines
          const hasEngines = live !== undefined
          const status: EngineStatus =
            live === undefined
              ? { status: 'missing' }
              : (protocolEngineStatusOf(live, engine) ?? { status: 'missing' })
          const effective = props.probedEngines[device.deviceId]?.[engine] ?? status
          const auth = effective.auth
          const managed = isManagedEngine(engine)
          const enabled = deviceEngineEnabled(ctx.config, device.deviceId, engine)
          const modeOnDevice = managed
            ? engineAuthInScope(ctx.config, device.deviceId, engine).mode
            : 'subscription'
          const targetVersion =
            props.targetVersions?.[engine] ??
            ctx.config.engineVersions?.[engine]?.version ??
            ENGINE_LOCK[engine]?.['linux-x64'].version ?? 'system'
          const devicePolicy = props.devicePolicies?.[device.deviceId]
          const loginCmd = plugin.descriptor.auth.loginCommand
          const pendingKey = `${device.deviceId}:${engine}`
          const rowKey = `${perspective}:${device.deviceId}:${engine}`
          const logOpen = props.openLogs[rowKey] === true
          const isUpdating = props.pending[pendingKey] === true
          const isOnline = device.status === 'online'
          const versionAligned =
            status.status === 'ready' &&
            status.activeVersion !== undefined &&
            status.activeVersion.replace(/^v/i, '') === targetVersion.replace(/^v/i, '')
          const showLoginAction =
            hasEngines &&
            isOnline &&
            (props.onWebLogin !== undefined || ctx.onOpenLoginTerminal !== undefined) &&
            loginCmd !== undefined &&
            (auth?.loggedIn === false || (auth === undefined && modeOnDevice === 'subscription')) &&
            (status.status !== 'missing' || modeOnDevice === 'subscription')

          return (
            <Fragment key={rowKey}>
              <tr className={enabled ? undefined : 'rt-row-off'}>
                <td className="col-name">
                  {perspective === 'plugin' ? (
                    <div className="rt-entity">
                      <span className={`dot${isOnline ? '' : ' off'}`} />
                      <div className="rt-entity-main">
                        <span className="rt-entity-name" title={device.hostname}>
                          {device.hostname}
                        </span>
                        <span className="rt-entity-meta">
                          {device.os}
                          {isOnline ? '' : ` · ${relativeTime(device.lastSeenAt)}在线`}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="rt-entity">
                      <div className="rt-entity-main">
                        {props.onSelectPlugin !== undefined ? (
                          <button
                            type="button"
                            className="rt-entity-link"
                            title={`打开 ${plugin.descriptor.label} 插件配置`}
                            onClick={() => props.onSelectPlugin?.(engine)}
                          >
                            <Icon name={plugin.icon} />
                            <span>{plugin.descriptor.label}</span>
                          </button>
                        ) : (
                          <span className="rt-entity-name">
                            <Icon name={plugin.icon} />
                            <span>{plugin.descriptor.label}</span>
                          </span>
                        )}
                        <span className="rt-entity-meta mono">
                          {AGENT_UI.engines.targetVersionTag(targetVersion)}
                        </span>
                      </div>
                    </div>
                  )}
                </td>

                <td className="col-enable">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={enabled}
                    aria-label={`在 ${device.hostname} 上启用 ${plugin.descriptor.label}`}
                    className={`rt-switch${enabled ? ' on' : ''}`}
                    disabled={!ctx.canWrite}
                    title={
                      enabled
                        ? `点击在 ${device.hostname} 上停用 ${plugin.descriptor.label}（停用后不在新建对话/自动安装中出现）`
                        : `点击在 ${device.hostname} 上启用 ${plugin.descriptor.label}`
                    }
                    onClick={() =>
                      ctx.patch(draft =>
                        withDeviceEngineEnabled(draft, device.deviceId, engine, !enabled),
                      )
                    }
                  >
                    <span className="rt-switch-track" aria-hidden="true">
                      <span className="rt-switch-thumb" />
                    </span>
                    <span className="rt-switch-label">
                      {enabled ? AGENT_UI.engines.systemOn : AGENT_UI.enginesV2.deviceDisabled}
                    </span>
                  </button>
                </td>

                <td className="col-install">
                  {!hasEngines ? (
                    <div className="rt-install">
                      <span className="pill na">{AGENT_UI.engines.deviceOutdated}</span>
                      <span className="rt-sub">{AGENT_UI.engines.deviceOutdatedHint}</span>
                    </div>
                  ) : status.status === 'installing' ? (
                    <div className="rt-install">
                      <div className="rt-install-top">
                        <span className="pill run">
                          <span className="spin" />
                          {status.progress !== undefined
                            ? AGENT_UI.engines.statusInstalling(status.progress)
                            : AGENT_UI.engines.statusSystemUpdating}
                        </span>
                        {status.activeVersion !== undefined ? (
                          <span className="rt-sub mono">
                            {AGENT_UI.engines.statusCurrent(status.activeVersion)}
                          </span>
                        ) : null}
                      </div>
                      <span className="rt-sub mono">
                        {`${AGENT_UI.engines.targetVersionTag(status.targetVersion ?? targetVersion)} · ${AGENT_UI.engines.installingHint}`}
                      </span>
                      {!enabled ? (
                        <span className="rt-sub">{AGENT_UI.engines.statusSystemDisabled}</span>
                      ) : null}
                    </div>
                  ) : status.status === 'ready' ? (
                    <div className="rt-install">
                      <div className="rt-install-top">
                        <span className={`pill ${versionAligned ? 'ok' : 'need'}`}>
                          <Icon name={versionAligned ? 'check' : 'up'} />
                          {AGENT_UI.engines.statusSystem(status.activeVersion)}
                        </span>
                        {!versionAligned ? (
                          <span className="rt-sub mono">
                            {AGENT_UI.engines.targetVersionTag(targetVersion)}
                          </span>
                        ) : null}
                      </div>
                      {!enabled ? (
                        <span className="rt-sub">{AGENT_UI.engines.statusSystemDisabled}</span>
                      ) : null}
                    </div>
                  ) : status.status === 'failed' ? (
                    <div className="rt-install">
                      <div className="rt-install-top">
                        <span className="pill fail">
                          <Icon name="warn" />
                          {AGENT_UI.engines.statusSystemFailed}
                        </span>
                        {status.activeVersion !== undefined ? (
                          <span className="rt-sub mono">
                            {AGENT_UI.engines.statusCurrent(status.activeVersion)}
                          </span>
                        ) : null}
                      </div>
                      {status.error !== undefined ? (
                        <span className="rt-err-gist" title={status.error}>
                          {extractErrorGist(status.error)}
                        </span>
                      ) : null}
                      {!enabled ? (
                        <span className="rt-sub">{AGENT_UI.engines.statusSystemDisabled}</span>
                      ) : null}
                    </div>
                  ) : (
                    <div className="rt-install">
                      <div className="rt-install-top">
                        <span className="pill na">{AGENT_UI.engines.statusSystemMissing}</span>
                      </div>
                      <span className="rt-sub">
                        {!isOnline
                          ? AGENT_UI.engines.offlineInstall
                          : devicePolicy === 'off'
                            ? AGENT_UI.engines.notInstallHint
                            : AGENT_UI.engines.statusSystemMissingHint(targetVersion)}
                      </span>
                      {status.error !== undefined ? (
                        <span className="rt-err-gist" title={status.error}>
                          {extractErrorGist(status.error)}
                        </span>
                      ) : null}
                      {!enabled ? (
                        <span className="rt-sub">{AGENT_UI.engines.statusSystemDisabled}</span>
                      ) : null}
                    </div>
                  )}
                </td>

                <td className="col-auth">
                  <div className="rt-auth">
                    {!hasEngines ? (
                      <span className="faint small">—</span>
                    ) : auth?.loggedIn === true ? (
                      <span
                        className="pill ok rt-auth-pill"
                        title={
                          auth.source !== undefined
                            ? `${AGENT_UI.enginesV2.authLoggedIn(auth.account ?? auth.source)}（${auth.source}）`
                            : AGENT_UI.enginesV2.authLoggedIn(auth.account)
                        }
                      >
                        <span className="rt-auth-text">
                          {AGENT_UI.enginesV2.authLoggedIn(auth.account ?? auth.source)}
                        </span>
                      </span>
                    ) : auth?.loggedIn === false ? (
                      <>
                        <span className="pill need" title={auth.source}>
                          {AGENT_UI.enginesV2.authLoggedOut}
                        </span>
                        {loginCmd === undefined ? (
                          <span className="rt-sub">{AGENT_UI.engines.clientLoginHint}</span>
                        ) : null}
                      </>
                    ) : modeOnDevice === 'subscription' ? (
                      <span className="pill need">{AGENT_UI.enginesV2.authUnknown}</span>
                    ) : status.status !== 'missing' ? (
                      <span className="pill na">{AGENT_UI.engines.authFollowProvider}</span>
                    ) : (
                      <span className="faint small">—</span>
                    )}
                  </div>
                </td>

                <td className="col-ops">
                  <div className="rt-ops">
                    {hasEngines && ctx.canWrite && isOnline && status.status === 'missing' ? (
                      <button
                        type="button"
                        className="btn sm pri"
                        aria-label={`安装 ${device.hostname} 上的 ${plugin.descriptor.label}`}
                        disabled={isUpdating}
                        onClick={() => props.onUpdateDeviceEngine(device, engine)}
                      >
                        {isUpdating ? AGENT_UI.engines.updatingSystem : AGENT_UI.engines.install}
                      </button>
                    ) : null}

                    {hasEngines &&
                    ctx.canWrite &&
                    isOnline &&
                    status.status === 'ready' &&
                    !versionAligned ? (
                      <button
                        type="button"
                        className="btn sm pri"
                        aria-label={`同步 ${device.hostname} 上的 ${plugin.descriptor.label}`}
                        disabled={isUpdating}
                        onClick={() => props.onUpdateDeviceEngine(device, engine)}
                      >
                        {isUpdating
                          ? AGENT_UI.engines.updatingSystem
                          : AGENT_UI.engines.syncToVersion(targetVersion)}
                      </button>
                    ) : null}

                    {hasEngines && ctx.canWrite && isOnline && status.status === 'failed' ? (
                      <button
                        type="button"
                        className="btn sm"
                        aria-label={`重试安装 ${device.hostname} 上的 ${plugin.descriptor.label}`}
                        disabled={isUpdating}
                        onClick={() => props.onUpdateDeviceEngine(device, engine)}
                      >
                        {isUpdating ? AGENT_UI.engines.updatingSystem : AGENT_UI.engines.retry}
                      </button>
                    ) : null}

                    {hasEngines &&
                    (status.status === 'failed' || status.status === 'missing') &&
                    status.error !== undefined ? (
                      <button
                        type="button"
                        className={`btn sm${logOpen ? ' rt-err-btn' : ' ghost'}`}
                        onClick={() => props.onToggleLog(rowKey)}
                      >
                        {logOpen ? AGENT_UI.common.collapse : AGENT_UI.engines.viewReason}
                      </button>
                    ) : null}

                    {showLoginAction ? (
                      <button
                        type="button"
                        className="btn sm ghost"
                        title={`通过网页登录 ${device.hostname} 上的 ${plugin.descriptor.label}`}
                        onClick={() => {
                          if (props.onWebLogin !== undefined) {
                            props.onWebLogin(device, plugin)
                          } else {
                            void ctx.onOpenLoginTerminal?.(
                              device.deviceId,
                              engine as ChatEngine,
                              loginCmd,
                            )
                          }
                        }}
                      >
                        <Icon name="globe" />
                        {AGENT_UI.enginesV2.loginAction}
                      </button>
                    ) : null}

                    {props.showProbePerRow === true && isOnline && hasEngines ? (
                      <button
                        type="button"
                        className="btn sm ghost rt-probe-icon"
                        aria-label={AGENT_UI.enginesV2.probeAuth}
                        title={
                          props.probingDevice[device.deviceId] === true
                            ? AGENT_UI.enginesV2.probingAuth
                            : `刷新 ${device.hostname} 登录态`
                        }
                        disabled={props.probingDevice[device.deviceId] === true}
                        onClick={() => props.onProbeAuth(device)}
                      >
                        {props.probingDevice[device.deviceId] === true ? (
                          <span className="spin" />
                        ) : (
                          <Icon name="refresh" />
                        )}
                      </button>
                    ) : null}

                    {!hasEngines ||
                    (status.status === 'missing' &&
                      !(ctx.canWrite && isOnline) &&
                      status.error === undefined &&
                      !showLoginAction &&
                      !(props.showProbePerRow === true && isOnline)) ? (
                      <span className="faint small">—</span>
                    ) : null}
                  </div>
                </td>
              </tr>

              {hasEngines &&
              (status.status === 'failed' || status.status === 'missing') &&
              logOpen &&
              status.error !== undefined ? (
                <tr className="rt-err-drawer-row">
                  <td colSpan={5}>
                    <div className="rt-err-drawer">
                      <div className="rt-err-drawer-hd">
                        <Icon name="warn" />
                        <b>
                          {device.hostname} · {plugin.descriptor.label}
                        </b>
                        <span className="mono">
                          ({AGENT_UI.engines.targetVersionTag(status.targetVersion ?? targetVersion)})
                        </span>
                        <span className="grow" />
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => copyErrorLog(device, plugin, status.error ?? '')}
                        >
                          <Icon name="copy" />
                          {AGENT_UI.engines.copyError}
                        </button>
                      </div>
                      <pre className="rt-err-pre">{status.error}</pre>
                    </div>
                  </td>
                </tr>
              ) : null}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}
