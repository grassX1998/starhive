import type { DeviceSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { ConnectionPhase } from '../copy'
import { StarDeviceGlyph } from './CelestialIcons'
import styles from './DeviceIcon.module.css'

export type DeviceIconKind = 'laptop' | 'server' | 'monitor'
export type DeviceIconStatus = 'online' | 'offline' | 'idle'
export type DeviceIconSurface = 'side' | 'card'
export type DeviceIconSize = 'md' | 'sm'

const MAC_DESKTOP_RE = /(^|[-_.\s])(imac|mac[-_]?mini|mac[-_]?studio|mac[-_]?pro|desktop)([-_.\s]|$)/
const LAPTOP_RE = /(^|[-_.\s])(laptop|notebook|thinkpad|surface|macbook|xps)([-_.\s]|$)/
const SERVER_RE = /(^|[-_.\s])(server|srv|node|prod|cluster|cloud|vps|vm|box|host)([-_.\s]|$)/
const WORKSTATION_RE = /(^|[-_.\s])(wsl|desktop|workstation|dev|pc)([-_.\s]|$)/

/** 根据设备的系统平台与主机名特征自动推断硬件图标形态。 */
export function resolveDeviceIconKind(
  device: Pick<DeviceSummary, 'os' | 'hostname'>,
): DeviceIconKind {
  const os = device.os.trim().toLowerCase()
  const host = device.hostname.trim().toLowerCase()

  if (os === 'darwin' || os === 'macos' || os === 'mac') {
    return MAC_DESKTOP_RE.test(host) ? 'monitor' : 'laptop'
  }
  if (os === 'win32' || os === 'windows' || os === 'win') {
    return LAPTOP_RE.test(host) ? 'laptop' : 'monitor'
  }
  if (os === 'linux') {
    if (LAPTOP_RE.test(host)) return 'laptop'
    if (SERVER_RE.test(host)) return 'server'
    if (WORKSTATION_RE.test(host)) return 'monitor'
    return 'server'
  }
  return 'server'
}

/** 结合全局连接状态与设备在线状态得出图标语义状态。 */
export function resolveDeviceIconStatus(
  device: Pick<DeviceSummary, 'status'>,
  connection: ConnectionPhase = 'open',
): DeviceIconStatus {
  if (connection !== 'open') return 'idle'
  return device.status === 'online' ? 'online' : 'offline'
}

export interface DeviceIconProps {
  device: Pick<DeviceSummary, 'os' | 'hostname' | 'status'>
  connection?: ConnectionPhase
  /** 显式覆盖状态（例如弹窗中设备在线但缺少所需能力时显示离线态）。 */
  status?: DeviceIconStatus
  surface?: DeviceIconSurface
  size?: DeviceIconSize
  title?: string
  label?: string
  className?: string
}

/** 动态天体恒星系设备图标 + 右下角语义状态角标（在线 / 离线 / 重连中）。 */
export function DeviceIcon({
  device,
  connection = 'open',
  status: statusOverride,
  surface = 'side',
  size = 'md',
  title,
  label,
  className,
}: DeviceIconProps): ReactNode {
  const kind = resolveDeviceIconKind(device)
  const status = statusOverride ?? resolveDeviceIconStatus(device, connection)

  const wrapClass = [
    styles.wrap,
    size === 'sm' ? styles.sm : '',
    surface === 'card' ? styles.surfaceCard : '',
    status === 'online' ? styles.online : status === 'offline' ? styles.offline : styles.idle,
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  const badgeClass = [
    styles.badge,
    status === 'online'
      ? styles.badgeOnline
      : status === 'offline'
        ? styles.badgeOffline
        : styles.badgeIdle,
  ].join(' ')

  return (
    <span
      className={wrapClass}
      data-device-icon={kind}
      data-device-status={status}
      title={title}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
    >
      <StarDeviceGlyph status={status} />
      <span className={badgeClass} aria-hidden="true" />
    </span>
  )
}
