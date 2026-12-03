import type { DeviceSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { StarDeviceGlyph } from './CelestialIcons'
import { resolveDeviceIconStatus } from './DeviceIcon'
import { shortRemotePath } from './project/shortRemotePath'
import type { ConnectionPhase } from '../copy'
import { Icon } from '../icons'

export interface StatusBarProps {
  connection: ConnectionPhase
  gatewayUpdating: boolean
  gatewayVersion: string | undefined
  gatewayUpdateAvailable: string | undefined
  deviceId: string | undefined
  projectPath: string | undefined
  devices: DeviceSummary[]
  onOpenHostAgent?: () => void
  onOpenUpdates: () => void
}

export function StatusBar(props: StatusBarProps): ReactNode {
  const device = props.devices.find(item => item.deviceId === props.deviceId)
  const statusText =
    props.connection !== 'open' ? '状态待确认' : device?.status === 'online' ? '在线' : '离线'
  const versionText =
    props.gatewayVersion === undefined
      ? 'starhive'
      : `starhive ${props.gatewayVersion}${props.gatewayUpdateAvailable === undefined ? '' : ' · 可更新'}`
  return (
    <footer className="status" aria-label="状态栏">
      {props.gatewayUpdating ? (
        <span className="sb warn" role="status">
          <span className="spin" aria-hidden="true" />
          starhive 正在更新…
        </span>
      ) : props.connection === 'open' ? (
        <span className="sb" title="与 starhive 服务的连接正常">
          <span className="dot" aria-hidden="true" />
          已连接
        </span>
      ) : (
        <span className="sb warn" role="status">
          <span className="spin" aria-hidden="true" />
          重连中…
        </span>
      )}
      {device === undefined ? null : (
        <span className="sb" title={`${device.hostname} · ${statusText}`}>
          <StarDeviceGlyph status={resolveDeviceIconStatus(device, props.connection)} />
          {device.hostname} · {statusText}
        </span>
      )}
      {props.projectPath === undefined ? null : (
        <span className="sb" title={props.projectPath}>
          <Icon name="project" />
          {shortRemotePath(props.projectPath, device?.home)}
        </span>
      )}
      <span className="grow" />
      {props.onOpenHostAgent === undefined ? null : (
        <button
          type="button"
          className="sb"
          data-testid="open-host-agent-btn"
          onClick={props.onOpenHostAgent}
          title="打开 Project / Device Host Agent 管家"
          aria-label="打开 Host Agent 管家"
        >
          ✦ 管家
        </button>
      )}
      <button
        type="button"
        className="sb"
        onClick={props.onOpenUpdates}
        title="版本与更新"
        aria-label={`${versionText} · 版本与更新`}
      >
        {versionText}
      </button>
    </footer>
  )
}
