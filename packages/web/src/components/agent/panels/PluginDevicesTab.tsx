import type {
  DeviceSummary,
  EngineInstallPolicy,
  EngineName,
  EngineStatus,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { deviceEngineEnabled } from '../../../state/agent'
import type { WebAgentPlugin } from '../plugins/types'
import { RuntimeStatusTable, summarizePluginFleet } from './RuntimeStatusTable'
import type { AgentPanelContext } from './shared'

export interface PluginDevicesTabProps {
  ctx: AgentPanelContext
  plugin: WebAgentPlugin
  devices: readonly DeviceSummary[]
  targetVersion: string
  isGlobal: boolean
  devicePolicies?: Record<string, EngineInstallPolicy>
  probedEngines: Record<string, Partial<Record<EngineName, EngineStatus>>>
  pending: Record<string, boolean>
  probingDevice: Record<string, boolean>
  openLogs: Record<string, boolean>
  updatingAll: Partial<Record<EngineName, boolean>>
  onToggleLog: (rowKey: string) => void
  onUpdateDeviceEngine: (device: DeviceSummary, engine: EngineName) => void
  onUpdateAllSystem: (engine: EngineName) => void
  onProbeAuth: (device: DeviceSummary) => void
  onWebLogin?: (device: DeviceSummary, plugin: WebAgentPlugin) => void
}

/** 插件详情页「设备状态」分区：按设备展示安装版本、登录态与批量更新操作。 */
export function PluginDevicesTab({
  ctx,
  plugin,
  devices,
  targetVersion,
  isGlobal,
  devicePolicies,
  probedEngines,
  pending,
  probingDevice,
  openLogs,
  updatingAll,
  onToggleLog,
  onUpdateDeviceEngine,
  onUpdateAllSystem,
  onProbeAuth,
  onWebLogin,
}: PluginDevicesTabProps): ReactNode {
  const { descriptor } = plugin
  const engine = descriptor.id
  const fleet = summarizePluginFleet(engine, devices, ctx.liveEngines)
  const busy = updatingAll[engine] === true || fleet.updatingCount > 0
  const enabledOnlineCount = devices.filter(
    device =>
      device.status === 'online' &&
      deviceEngineEnabled(ctx.config, device.deviceId, engine),
  ).length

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
            disabled={busy || enabledOnlineCount === 0}
            onClick={() => onUpdateAllSystem(engine)}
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
            targetVersions={{ [engine]: targetVersion }}
            {...(devicePolicies !== undefined ? { devicePolicies } : {})}
            probedEngines={probedEngines}
            pending={pending}
            probingDevice={probingDevice}
            openLogs={openLogs}
            showProbePerRow
            onToggleLog={onToggleLog}
            onUpdateDeviceEngine={onUpdateDeviceEngine}
            onProbeAuth={onProbeAuth}
            {...(onWebLogin !== undefined ? { onWebLogin } : {})}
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
