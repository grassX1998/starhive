import {
  engineStatusOf as protocolEngineStatusOf,
  type AgentConfig,
  type DeviceSummary,
  type EngineStatusMap,
  type EngineVersionsCheckResponse,
  type ManagedEngine,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { ENGINE_LABEL, ENGINES } from '../agentModel'

export interface EngineVersionsCardProps {
  config: AgentConfig
  devices: readonly DeviceSummary[]
  liveEngines: Record<string, EngineStatusMap>
  canWrite: boolean
  updates: EngineVersionsCheckResponse | undefined
  checkingUpdates: boolean
  checkError: string
  targetInputs: Partial<Record<ManagedEngine, string>>
  applyingEngine: ManagedEngine | undefined
  updatingAllAgy: boolean
  lockedVersion: (engine: ManagedEngine) => string
  onCheckUpdates: () => void
  onTargetInputChange: (engine: ManagedEngine, value: string) => void
  onApplyVersion: (engine: ManagedEngine) => void
  onUpdateAllAgy: () => void
}

interface AgySummary {
  onlineCount: number
  onlineInstalledCount: number
  updatingCount: number
  onlineVersions: string[]
  offlineInstalledCount: number
  offlineVersions: string[]
}

function summarizeAgy(
  devices: readonly DeviceSummary[],
  liveEngines: Record<string, EngineStatusMap>,
): AgySummary {
  let onlineCount = 0
  let onlineInstalledCount = 0
  let updatingCount = 0
  let offlineInstalledCount = 0
  const onlineVersions: string[] = []
  const offlineVersions: string[] = []

  for (const device of devices) {
    const live = liveEngines[device.deviceId] ?? device.engines
    const status = live === undefined ? undefined : protocolEngineStatusOf(live, 'agy')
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
  const agy = summarizeAgy(props.devices, props.liveEngines)

  const agyStatusBadge = (): ReactNode => {
    if (agy.updatingCount > 0) {
      return (
        <span className="pill run">
          <span className="spin" />
          {AGENT_UI.enginesV2.agyUpdatingCount(agy.updatingCount)}
        </span>
      )
    }
    if (agy.onlineVersions.length === 1) {
      return (
        <span className="pill ok">
          {AGENT_UI.enginesV2.agyVersionSummary(
            agy.onlineVersions[0]!,
            agy.onlineInstalledCount,
            agy.onlineCount,
          )}
        </span>
      )
    }
    if (agy.onlineVersions.length > 1) {
      return (
        <span className="pill need">
          {AGENT_UI.enginesV2.agyMultiVersion(agy.onlineVersions)}
        </span>
      )
    }
    if (agy.onlineCount === 0 && agy.offlineVersions.length === 1) {
      return (
        <span className="pill ok">
          {AGENT_UI.enginesV2.agyOfflineVersionSummary(
            agy.offlineVersions[0]!,
            agy.offlineInstalledCount,
          )}
        </span>
      )
    }
    if (agy.onlineCount === 0 && agy.offlineVersions.length > 1) {
      return (
        <span className="pill need">
          {AGENT_UI.enginesV2.agyMultiVersion(agy.offlineVersions)}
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
          <small>{AGENT_UI.engines.lockHint}</small>
        </div>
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
      </div>
      {props.checkError !== '' ? (
        <div className="gi">
          <div className="ferr">{props.checkError}</div>
        </div>
      ) : null}
      {ENGINES.map(engine => {
        const targetVer =
          props.config.engineVersions?.[engine]?.version ?? props.lockedVersion(engine)
        const checkedItem = props.updates?.engines.find(item => item.engine === engine)
        const latest = checkedItem?.latestVersion
        const inputVal = props.targetInputs[engine] ?? latest ?? targetVer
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
            {props.canWrite ? (
              <div className="ver-apply">
                <input
                  className="inp mono ver-inp"
                  aria-label={`${ENGINE_LABEL[engine]} 目标版本`}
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
        )
      })}
      <div className="gi version-row">
        <div className="ver-engine">
          <Icon name="agy" />
          <span>{ENGINE_LABEL.agy}</span>
        </div>
        <div className="ver-meta">
          {agyStatusBadge()}
          <span className="pill na">{`${AGENT_UI.enginesV2.agySelfUpdateBadge} · agy update`}</span>
        </div>
        {props.canWrite ? (
          <div className="ver-apply">
            <button
              type="button"
              className="btn sm"
              disabled={
                props.updatingAllAgy ||
                agy.updatingCount > 0 ||
                agy.onlineInstalledCount === 0
              }
              onClick={props.onUpdateAllAgy}
            >
              <Icon name="up" />
              {props.updatingAllAgy || agy.updatingCount > 0
                ? AGENT_UI.enginesV2.agyUpdatingAll
                : AGENT_UI.enginesV2.agyUpdateAll}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
