import type { DeviceSummary, SessionKind } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import {
  KIND_DESCRIPTION,
  KIND_LABEL,
  SESSION_KIND_ORDER,
  sessionKindAvailable,
  sessionKindMissingText,
} from '../copy'
import { Icon } from '../icons'
import { DeviceIcon } from './DeviceIcon'
import { Modal } from './Modal'

export interface NewSessionDialogProps {
  devices: DeviceSummary[]
  initialDeviceId?: string
  cwdForDevice: (deviceId: string) => string
  homeForDevice: (deviceId: string) => string
  busyKind: SessionKind | null
  error?: string
  onClose: () => void
  onCreate: (deviceId: string, kind: SessionKind, cwd: string, name?: string) => void
}

function defaultDevice(devices: DeviceSummary[], preferred?: string): string | undefined {
  if (preferred !== undefined && devices.some(d => d.deviceId === preferred && d.status === 'online')) {
    return preferred
  }
  return devices.find(device => device.status === 'online')?.deviceId
}

export function NewSessionDialog(props: NewSessionDialogProps): ReactNode {
  const initial = defaultDevice(props.devices, props.initialDeviceId)
  const [deviceId, setDeviceId] = useState<string | undefined>(initial)
  const [cwd, setCwd] = useState(initial === undefined ? '' : props.cwdForDevice(initial))
  const [name, setName] = useState('')

  const selectDevice = (next: string): void => {
    setDeviceId(next)
    setCwd(props.cwdForDevice(next))
  }

  const device = props.devices.find(item => item.deviceId === deviceId)
  const online = device !== undefined && device.status === 'online'
  const canCreate = online && props.busyKind === null && cwd.trim() !== ''

  const submit = (kind: SessionKind): void => {
    if (!canCreate || deviceId === undefined || !sessionKindAvailable(device, kind)) return
    props.onCreate(deviceId, kind, cwd.trim(), name.trim() === '' ? undefined : name.trim())
  }

  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      if (!/^Digit[1-9]$/.test(event.code)) return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      ) {
        return
      }
      const kind = SESSION_KIND_ORDER[Number(event.code.slice(5)) - 1]
      if (kind === undefined) return
      event.preventDefault()
      submit(kind)
    }
    const listener = (event: Event): void => handler(event as KeyboardEvent)
    document.addEventListener('keydown', listener, true)
    return () => document.removeEventListener('keydown', listener, true)
  })

  return (
    <Modal label="新建终端" onClose={props.onClose}>
      <div className="dh">
        <h2>新建终端</h2>
        <button type="button" className="ib" onClick={props.onClose} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db">
        <div className="chips" role="radiogroup" aria-label="设备">
          {props.devices.map(item => {
            const available = item.status === 'online'
            return (
              <button
                key={item.deviceId}
                type="button"
                className={`chip${item.deviceId === deviceId ? ' on' : ''}`}
                role="radio"
                aria-checked={item.deviceId === deviceId}
                disabled={!available}
                title={available ? undefined : '离线'}
                onClick={() => selectDevice(item.deviceId)}
              >
                <DeviceIcon
                  device={item}
                  status={available ? 'online' : 'offline'}
                  surface="card"
                  size="sm"
                />
                {item.hostname}
              </button>
            )
          })}
        </div>
        <label className="field">
          <span>工作目录 · 默认为上次使用的目录</span>
          <input
            className="input"
            style={{ fontFamily: 'var(--mono)' }}
            value={cwd}
            aria-label="工作目录"
            placeholder={deviceId === undefined ? '' : props.homeForDevice(deviceId)}
            onChange={event => setCwd(event.target.value)}
          />
        </label>
        <details>
          <summary>更多选项</summary>
          <label className="field">
            <span>名称（可选，留空自动命名）</span>
            <input
              className="input"
              value={name}
              placeholder="例如：api 调试"
              aria-label="名称"
              onChange={event => setName(event.target.value)}
            />
          </label>
        </details>
        <div className="kinds" style={{ marginTop: 16 }}>
          {SESSION_KIND_ORDER.map((kind, index) => {
            const busy = props.busyKind === kind
            const unavailable = !sessionKindAvailable(device, kind)
            const unavailableText = unavailable ? sessionKindMissingText(kind) : undefined
            return (
              <button
                key={kind}
                type="button"
                className="kind"
                disabled={!canCreate || unavailable}
                autoFocus={index === 0}
                aria-label={kind === 'shell' ? '新建终端' : `新建 ${KIND_LABEL[kind]} 会话`}
                title={unavailableText}
                onClick={() => submit(kind)}
              >
                <span className="kic">{busy ? <span className="spin" /> : <Icon name={kind} />}</span>
                <b>{KIND_LABEL[kind]}</b>
                <span>{unavailableText ?? KIND_DESCRIPTION[kind]}</span>
                <kbd>{index + 1}</kbd>
              </button>
            )
          })}
        </div>
        {props.error === undefined ? null : (
          <div className="note err" role="alert">
            <Icon name="alert" />
            <div>{props.error}</div>
          </div>
        )}
        <p className="muted small" style={{ margin: '12px 0 0' }}>
          点一下即创建并打开终端。
        </p>
      </div>
    </Modal>
  )
}
