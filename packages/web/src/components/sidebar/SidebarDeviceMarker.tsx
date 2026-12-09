import type { DeviceSummary, UpdateRecord } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { isUpdateStaleForDevice, relativeTime, type ConnectionPhase } from '../../copy'
import { Icon } from '../../icons'
import { IconButton, Spinner } from '../../ui'

export function latestUpdateFor(
  updates: UpdateRecord[],
  deviceId: string,
): UpdateRecord | undefined {
  return updates.find(update => update.target === deviceId)
}

export interface SidebarDeviceMarkerProps {
  device: DeviceSummary
  connection: ConnectionPhase
  update: UpdateRecord | undefined
  acked: boolean
  newTag: boolean
  availableVersion: string | undefined
  now: number
  onUpdate: (version: string) => void
}

export function SidebarDeviceMarker({
  device,
  connection,
  update,
  acked,
  newTag,
  availableVersion,
  now,
  onUpdate,
}: SidebarDeviceMarkerProps): ReactNode {
  if (connection !== 'open') return null
  const activeUpdate = isUpdateStaleForDevice(update, device.version) ? undefined : update
  if (
    activeUpdate !== undefined &&
    (activeUpdate.status === 'pending' || activeUpdate.status === 'running')
  ) {
    return (
      <span className="meta">
        <Spinner size="sm" />
        正在更新
      </span>
    )
  }
  if (activeUpdate !== undefined && !acked) {
    if (activeUpdate.status === 'halted') {
      return (
        <span className="meta mark-err hide" title="更新没有完成，需要处理">
          <Icon name="alert" />
          需要处理
        </span>
      )
    }
    if (activeUpdate.status === 'rolled_back' || activeUpdate.status === 'failed') {
      return (
        <span className="meta mark-warn hide" title={`更新失败，已自动恢复到 ${activeUpdate.from}`}>
          <Icon name="warn" />
        </span>
      )
    }
    if (activeUpdate.status === 'unknown') {
      return (
        <span className="meta hide" title="更新结果暂时无法确认">
          <Icon name="q" />
        </span>
      )
    }
  }
  if (device.status === 'offline') {
    return <span className="meta hide">离线 · {relativeTime(device.lastSeenAt, now)}</span>
  }
  if (availableVersion !== undefined) {
    return (
      <IconButton
        label={`更新到 ${availableVersion}`}
        title={`有可用更新 ${availableVersion}`}
        onClick={event => {
          event.stopPropagation()
          onUpdate(availableVersion)
        }}
      >
        <Icon name="up" />
      </IconButton>
    )
  }
  if (newTag) {
    return (
      <span className="meta hide">
        <span className="newtag">新</span>
      </span>
    )
  }
  return null
}
