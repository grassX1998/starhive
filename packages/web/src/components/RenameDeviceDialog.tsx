import { MAX_DEVICE_NAME_CHARS, type DeviceSummary } from '@starhive/protocol'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'

import { APP_UI, type ConnectionPhase } from '../copy'
import { Icon } from '../icons'
import { DeviceIcon } from './DeviceIcon'
import { Modal } from './Modal'

export interface RenameDeviceDialogProps {
  device: DeviceSummary
  connection: ConnectionPhase
  canWrite: boolean
  onClose: () => void
  onRename: (name: string | null) => Promise<void>
}

export function RenameDeviceDialog(props: RenameDeviceDialogProps): ReactNode {
  const { device, connection, canWrite } = props
  const [value, setValue] = useState(device.hostname)
  const [saving, setSaving] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setValue(device.hostname)
  }, [device.deviceId, device.hostname])

  useEffect(() => {
    const input = inputRef.current
    if (input === null) return
    input.focus()
    input.select()
  }, [device.deviceId])

  const submitName = async (nextName: string | null): Promise<void> => {
    if (!canWrite || saving) return
    setSaving(true)
    try {
      await props.onRename(nextName)
      props.onClose()
    } catch {
      // 错误提示由上层统一 toast，保持弹窗方便用户修改重试。
    } finally {
      setSaving(false)
    }
  }

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault()
    const trimmed = value.trim()
    void submitName(trimmed.length === 0 ? null : trimmed)
  }

  return (
    <Modal label="重命名设备" onClose={props.onClose}>
      <form onSubmit={handleSubmit}>
        <div className="dh">
          <DeviceIcon device={device} connection={connection} surface="card" />
          <h2>重命名设备</h2>
          <button type="button" className="ib" onClick={props.onClose} aria-label="关闭">
            <Icon name="x" />
          </button>
        </div>
        <div className="db">
          <label className="field" style={{ marginTop: 4 }}>
            <span>设备名称</span>
            <input
              ref={inputRef}
              data-autofocus
              type="text"
              className="input"
              value={value}
              maxLength={MAX_DEVICE_NAME_CHARS}
              placeholder={device.hostname}
              disabled={!canWrite || saving}
              onChange={event => setValue(event.target.value)}
            />
          </label>
          <p className="muted small" style={{ margin: '8px 0 0' }}>
            留空保存或点击「恢复默认」可恢复为系统默认主机名（最多 {MAX_DEVICE_NAME_CHARS} 个字符）。
          </p>
        </div>
        <div className="df">
          <button
            type="button"
            className="btn"
            style={{ marginRight: 'auto' }}
            disabled={!canWrite || saving}
            onClick={() => void submitName(null)}
          >
            恢复默认
          </button>
          <button type="button" className="btn" disabled={saving} onClick={props.onClose}>
            {APP_UI.cancel}
          </button>
          <button type="submit" className="btn pri" disabled={!canWrite || saving}>
            {saving ? <span className="spin" aria-hidden="true" /> : null}
            保存
          </button>
        </div>
      </form>
    </Modal>
  )
}
