import type { DeviceSummary } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import {
  DEVICE_NEEDS_UPDATE_TEXT,
  FOLDER_UI,
  deviceCapAvailable,
  folderEntryUnavailableText,
} from '../copy'
import { Icon } from '../icons'
import { Modal } from './Modal'

export interface OpenFolderDialogProps {
  devices: DeviceSummary[]
  initialDeviceId?: string
  cwdForDevice: (deviceId: string) => string
  homeForDevice: (deviceId: string) => string
  error?: string
  onClose: () => void
  onOpen: (deviceId: string, path: string) => void
}

function defaultDevice(devices: DeviceSummary[], preferred?: string): string | undefined {
  if (preferred !== undefined) {
    const device = devices.find(item => item.deviceId === preferred)
    if (device !== undefined && device.status === 'online' && deviceCapAvailable(device, 'fs')) {
      return device.deviceId
    }
  }
  return devices.find(device => device.status === 'online' && deviceCapAvailable(device, 'fs'))
    ?.deviceId
}

export function OpenFolderDialog(props: OpenFolderDialogProps): ReactNode {
  const initial = defaultDevice(props.devices, props.initialDeviceId)
  const [deviceId, setDeviceId] = useState<string | undefined>(initial)
  const [path, setPath] = useState(initial === undefined ? '' : props.cwdForDevice(initial))
  const device = props.devices.find(item => item.deviceId === deviceId)
  const unavailable = device === undefined ? FOLDER_UI.noDevice : folderEntryUnavailableText(device, 'open')
  const canOpen = unavailable === undefined && path.trim() !== ''

  return (
    <Modal label={FOLDER_UI.title} onClose={props.onClose}>
      <div className="dh">
        <h2>{FOLDER_UI.title}</h2>
        <button type="button" className="ib" onClick={props.onClose} aria-label={FOLDER_UI.close}>
          <Icon name="x" />
        </button>
      </div>
      <div className="db">
        <div className="chips" role="radiogroup" aria-label={FOLDER_UI.device}>
          {props.devices.map(item => {
            const disabled = item.status !== 'online' || !deviceCapAvailable(item, 'fs')
            return (
              <button
                key={item.deviceId}
                type="button"
                className={`chip${item.deviceId === deviceId ? ' on' : ''}`}
                role="radio"
                aria-checked={item.deviceId === deviceId}
                disabled={disabled}
                title={disabled ? (item.status !== 'online' ? FOLDER_UI.noDevice : FOLDER_UI.outdated) : undefined}
                onClick={() => {
                  setDeviceId(item.deviceId)
                  setPath(props.cwdForDevice(item.deviceId))
                }}
              >
                <span className={`dot${disabled ? ' off' : ''}`} />
                {item.hostname}
              </button>
            )
          })}
        </div>
        <label className="field">
          <span>{FOLDER_UI.pathLabel}</span>
          <input
            className="input"
            style={{ fontFamily: 'var(--mono)' }}
            value={path}
            aria-label={FOLDER_UI.pathAria}
            placeholder={deviceId === undefined ? '' : props.homeForDevice(deviceId)}
            onChange={event => setPath(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && canOpen && deviceId !== undefined) {
                props.onOpen(deviceId, path.trim())
              }
            }}
          />
        </label>
        {unavailable === undefined ? null : (
          <div className="note warn" role="status">
            <Icon name="warn" />
            <div>{unavailable === DEVICE_NEEDS_UPDATE_TEXT ? FOLDER_UI.outdated : unavailable}</div>
          </div>
        )}
        {props.error === undefined ? null : (
          <div className="note err" role="alert">
            <Icon name="alert" />
            <div>{props.error}</div>
          </div>
        )}
        <p className="muted small" style={{ margin: '12px 0 0' }}>
          {FOLDER_UI.hint}
        </p>
      </div>
      <div className="df">
        <button type="button" className="btn" onClick={props.onClose}>
          {FOLDER_UI.cancel}
        </button>
        <button
          type="button"
          className="btn pri"
          disabled={!canOpen || deviceId === undefined}
          onClick={() => {
            if (deviceId !== undefined) props.onOpen(deviceId, path.trim())
          }}
        >
          <Icon name="folder" />
          {FOLDER_UI.submit}
        </button>
      </div>
    </Modal>
  )
}
