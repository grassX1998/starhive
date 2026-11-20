import type { DeviceSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { shortRemotePath } from './project/LooseSessionView'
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
  onTogglePanel: () => void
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
          <Icon name="server" />
          {device.hostname} · {statusText}
        </span>
      )}
      {props.projectPath === undefined ? null : (
        <span className="sb" title={props.projectPath}>
          <Icon name="folder" />
          {shortRemotePath(props.projectPath, device?.home)}
        </span>
      )}
      <span className="grow" />
      <button type="button" className="sb" onClick={props.onTogglePanel} title="运行命令">
        <Icon name="run" />
        运行命令
      </button>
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
