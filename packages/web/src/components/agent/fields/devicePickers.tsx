import type { DeviceSummary, WorkspaceRole } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'

export function deviceRoleLabel(role: WorkspaceRole | undefined): string | undefined {
  if (role === 'root') return AGENT_UI.skills.deviceRoleRoot
  if (role === 'trusted') return AGENT_UI.skills.deviceRoleTrusted
  if (role === 'untrusted') return AGENT_UI.skills.deviceRoleUntrusted
  return undefined
}

export function DeviceMultiSelect(props: {
  devices: readonly DeviceSummary[]
  selectedIds: readonly string[]
  onChange: (nextIds: string[]) => void
  disabled?: boolean
  label: string
  roles?: Readonly<Record<string, WorkspaceRole>>
  /** 可选：限制可选设备白名单（例如仓库托管 Skill 仅可在仓库源范围内缩窄）。 */
  allowedIds?: readonly string[]
}): ReactNode {
  const knownIds = new Set(props.devices.map(d => d.deviceId))
  const allowedSet = props.allowedIds !== undefined ? new Set(props.allowedIds) : null
  const visibleDevices =
    allowedSet === null
      ? props.devices
      : props.devices.filter(d => allowedSet.has(d.deviceId))
  const removedIds = props.selectedIds.filter(id => !knownIds.has(id))
  const selectedSet = new Set(props.selectedIds)

  const toggle = (deviceId: string): void => {
    const next = selectedSet.has(deviceId)
      ? props.selectedIds.filter(id => id !== deviceId)
      : [...props.selectedIds, deviceId]
    props.onChange(next)
  }

  return (
    <div>
      <div className="tools devices" role="group" aria-label={props.label}>
        {visibleDevices.map(device => {
          const on = selectedSet.has(device.deviceId)
          const role = deviceRoleLabel(props.roles?.[device.deviceId])
          return (
            <button
              key={device.deviceId}
              type="button"
              className={`tool${on ? ' on' : ''}`}
              aria-pressed={on}
              disabled={props.disabled}
              onClick={() => toggle(device.deviceId)}
            >
              <span className="bx">{on ? <Icon name="check" /> : null}</span>
              <span
                className={`dot${device.status === 'online' ? '' : ' off'}`}
                title={
                  device.status === 'online'
                    ? AGENT_UI.skills.deviceOnline
                    : AGENT_UI.skills.deviceOffline
                }
              />
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {device.hostname}
              </span>
              {role !== undefined ? <span className="role-tag">{role}</span> : null}
            </button>
          )
        })}
      </div>
      {removedIds.length > 0 ? (
        <div className="device-pills" style={{ marginTop: 8 }}>
          {removedIds.map(id => (
            <span className="device-pill removed" key={id}>
              <Icon name="warn" />
              {AGENT_UI.skills.deviceRemovedLabel(id)}
            </span>
          ))}
          <button
            type="button"
            className="btn sm"
            disabled={props.disabled}
            onClick={() => props.onChange(props.selectedIds.filter(id => knownIds.has(id)))}
          >
            {AGENT_UI.skills.deviceCleanupRemoved}
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function SyncDeviceSelect(props: {
  devices: readonly DeviceSummary[]
  value: string | undefined
  onChange: (deviceId: string | undefined) => void
  disabled?: boolean
  label: string
  roles?: Readonly<Record<string, WorkspaceRole>>
}): ReactNode {
  const current = props.value ?? ''
  const selectedDevice =
    current === '' ? undefined : props.devices.find(d => d.deviceId === current)
  const isRemoved = current !== '' && selectedDevice === undefined
  const isOffline = selectedDevice !== undefined && selectedDevice.status !== 'online'

  return (
    <div>
      <select
        className="sel"
        aria-label={props.label}
        value={current}
        disabled={props.disabled}
        onChange={event =>
          props.onChange(event.target.value === '' ? undefined : event.target.value)
        }
      >
        <option value="">{AGENT_UI.skills.sourcesSyncDeviceAuto}</option>
        {isRemoved ? (
          <option value={current}>{AGENT_UI.skills.deviceRemovedLabel(current)}</option>
        ) : null}
        {props.devices.map(device => {
          const statusLabel =
            device.status === 'online'
              ? AGENT_UI.skills.deviceOnline
              : AGENT_UI.skills.deviceOffline
          const role = deviceRoleLabel(props.roles?.[device.deviceId])
          const suffix = role !== undefined ? `${statusLabel} · ${role}` : statusLabel
          return (
            <option key={device.deviceId} value={device.deviceId}>
              {`${device.hostname} (${suffix})`}
            </option>
          )
        })}
      </select>
      {isRemoved ? (
        <div className="fhint err" role="alert">
          <Icon name="warn" />
          <span>{AGENT_UI.skills.sourcesSyncDeviceRemovedWarn(current)}</span>
        </div>
      ) : isOffline ? (
        <div className="fhint" role="note">
          <Icon name="warn" />
          <span>{AGENT_UI.skills.sourcesSyncDeviceOfflineWarn(selectedDevice.hostname)}</span>
        </div>
      ) : null}
    </div>
  )
}
