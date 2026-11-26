import {
  ENGINE_NAMES,
  engineStatusOf as protocolEngineStatusOf,
  getAgentPlugin,
  type AgentConfig,
  type DeviceSummary,
  type EngineName,
  type EngineStatusMap,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { ENGINE_LABEL } from '../agentModel'

export interface EngineVersionsCardProps {
  config: AgentConfig
  devices: readonly DeviceSummary[]
  liveEngines: Record<string, EngineStatusMap>
  canWrite: boolean
  updatingAll: Partial<Record<EngineName, boolean>>
  onUpdateAllSystem: (engine: EngineName) => void
}

interface SystemEngineSummary {
  onlineCount: number
  onlineInstalledCount: number
  updatingCount: number
  onlineVersions: string[]
  offlineInstalledCount: number
  offlineVersions: string[]
}

function summarizeEngine(
  engine: EngineName,
  devices: readonly DeviceSummary[],
  liveEngines: Record<string, EngineStatusMap>,
): SystemEngineSummary {
  let onlineCount = 0
  let onlineInstalledCount = 0
  let updatingCount = 0
  let offlineInstalledCount = 0
  const onlineVersions: string[] = []
  const offlineVersions: string[] = []

  for (const device of devices) {
    const live = liveEngines[device.deviceId] ?? device.engines
    const status = live === undefined ? undefined : protocolEngineStatusOf(live, engine)
    const installed = status !== undefined && status.status !== 'missing'
    if (device.status === 'online') {
      onlineCount += 1
      if (installed) onlineInstalledCount += 1
      if (status?.status === 'installing') updatingCount += 1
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
    updatingCount,
    onlineVersions,
    offlineInstalledCount,
    offlineVersions,
  }
}

export function EngineVersionsCard(props: EngineVersionsCardProps): ReactNode {
  const renderStatusBadge = (summary: SystemEngineSummary): ReactNode => {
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

  return (
    <div className="grp version-card">
      <div className="gi version-hd-row">
        <div className="l">
          {AGENT_UI.enginesV2.versionTitle}
          <small>
            全部 Agent 统一由设备本机安装与探测，可通过各自原生 CLI 命令一键远程触发自更新（不中断进行中对话）。
          </small>
        </div>
      </div>
      {ENGINE_NAMES.map(engine => {
        const summary = summarizeEngine(engine, props.devices, props.liveEngines)
        const lifecycle = getAgentPlugin(engine).lifecycle
        const busy = props.updatingAll[engine] === true || summary.updatingCount > 0
        return (
          <div className="gi version-row" key={engine}>
            <div className="ver-engine">
              <Icon name={engine} />
              <span>{ENGINE_LABEL[engine]}</span>
            </div>
            <div className="ver-meta">
              {renderStatusBadge(summary)}
              <span className="pill na">
                {`${AGENT_UI.enginesV2.agySelfUpdateBadge} · ${lifecycle.updateCommandDisplay}`}
              </span>
            </div>
            {props.canWrite ? (
              <div className="ver-apply">
                <button
                  type="button"
                  className="btn sm"
                  aria-label={`全部更新 ${ENGINE_LABEL[engine]}`}
                  disabled={busy || summary.onlineInstalledCount === 0}
                  onClick={() => props.onUpdateAllSystem(engine)}
                >
                  <Icon name="up" />
                  {busy ? AGENT_UI.enginesV2.agyUpdatingAll : AGENT_UI.enginesV2.agyUpdateAll}
                </button>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
