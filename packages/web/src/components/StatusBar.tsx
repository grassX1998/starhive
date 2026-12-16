import type { DeviceSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { StarDeviceGlyph } from './CelestialIcons'
import { resolveDeviceIconStatus } from './DeviceIcon'
import { shortRemotePath } from './project/shortRemotePath'
import type { ConnectionPhase } from '../copy'
import { filterDesktopUpdateState } from '../hooks/useDesktopClientUpdate'
import { isMac } from '../hooks/useHotkeys'
import { Icon } from '../icons'
import type { DesktopUpdateState } from '../lib/clientBridge'

const ALT = isMac() ? '⌥' : 'Alt+'

export interface StatusBarProps {
  connection: ConnectionPhase
  gatewayUpdating: boolean
  gatewayVersion: string | undefined
  gatewayUpdateAvailable: string | undefined
  deviceId: string | undefined
  projectPath: string | undefined
  devices: DeviceSummary[]
  /** 全局待处理阻塞项计数（聚合审批、Host/Bot 待拍板、入域 SAS 与高危提案）。 */
  attentionCount?: number
  onNextAttention?: () => void
  desktopVersion?: string
  desktopUpdate?: DesktopUpdateState
  onInstallDesktopUpdate?: () => void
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
  const desktopUpdate =
    props.desktopUpdate !== undefined
      ? filterDesktopUpdateState(props.desktopUpdate, props.desktopVersion)
      : undefined
  const desktopVersionHint =
    props.desktopVersion !== undefined && desktopUpdate?.version !== undefined
      ? `当前客户端 v${props.desktopVersion} → v${desktopUpdate.version}，`
      : ''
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
      {props.onNextAttention !== undefined ? (
        <button
          type="button"
          className={`sb${(props.attentionCount ?? 0) > 0 ? ' warn' : ''}`}
          data-testid="statusbar-attention-pill"
          data-attention-count={props.attentionCount ?? 0}
          onClick={props.onNextAttention}
          title={
            (props.attentionCount ?? 0) > 0
              ? `当前有 ${props.attentionCount} 项待处理决策，点击直达下一项（${ALT}A）`
              : `当前无待处理决策（${ALT}A）`
          }
          aria-label={
            (props.attentionCount ?? 0) > 0
              ? `${props.attentionCount} 项待处理决策，点击跳转`
              : '0 项待处理决策'
          }
        >
          <Icon name={(props.attentionCount ?? 0) > 0 ? 'warn' : 'check'} />
          {(props.attentionCount ?? 0) > 0 ? `${props.attentionCount} 项待处理` : '0 待处理'}
        </button>
      ) : null}
      {desktopUpdate?.status === 'downloading' ? (
        <span className="sb warn" role="status" data-testid="desktop-update-status">
          <span className="spin" aria-hidden="true" />
          {desktopUpdate.mode === 'hot' ? '客户端热更新下载中' : '客户端下载中'}{' '}
          {desktopUpdate.progress ?? 0}%
        </span>
      ) : desktopUpdate?.status === 'downloaded' ? (
        <button
          type="button"
          className="sb warn"
          data-testid="desktop-update-restart-btn"
          onClick={props.onInstallDesktopUpdate ?? props.onOpenUpdates}
          title={
            desktopUpdate.mode === 'hot'
              ? `${desktopVersionHint}点击立即原地热更新桌面客户端（无需重装）`
              : `${desktopVersionHint}点击立即重启并安装新版桌面客户端`
          }
        >
          <Icon name="up" />
          {desktopUpdate.mode === 'hot' ? '热更新客户端' : '重启更新客户端'} v
          {desktopUpdate.version ?? ''}
        </button>
      ) : null}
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
