import type { DeviceSummary, SessionInfo, UpdateRecord } from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import {
  deviceStatusText,
  relativeTime,
  sessionDisplayName,
  sessionDisplayNames,
  type ConnectionPhase,
} from '../copy'
import { Icon } from '../icons'
import type { Tab } from '../state/appState'
import { isMac } from '../hooks/useHotkeys'

export interface SidebarProps {
  devices: DeviceSummary[]
  sessions: Record<string, SessionInfo[]>
  expanded: Record<string, boolean>
  tabs: Tab[]
  activeTab: string | null
  newDeviceIds: string[]
  updates: UpdateRecord[]
  ackedUpdates: string[]
  availableVersionFor: (device: DeviceSummary) => string | undefined
  connection: ConnectionPhase
  now: number
  canWrite: boolean
  onToggleDevice: (deviceId: string) => void
  onOpenSession: (deviceId: string, session: SessionInfo) => void
  onNewSession: (deviceId?: string) => void
  onDeviceInfo: (deviceId: string) => void
  onDeviceMenu: (event: ReactMouseEvent, deviceId: string) => void
  onSessionMenu: (event: ReactMouseEvent, deviceId: string, session: SessionInfo) => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onClearNew: (deviceId: string) => void
  onAddDevice: () => void
  onSettings: () => void
  onPalette: () => void
}

const MOD = isMac() ? '⌘' : 'Ctrl+'
const ALT = isMac() ? '⌥' : 'Alt+'

function latestUpdateFor(updates: UpdateRecord[], deviceId: string): UpdateRecord | undefined {
  return updates.find(update => update.target === deviceId)
}

function DeviceMarker({
  device,
  connection,
  update,
  acked,
  newTag,
  availableVersion,
  now,
  onUpdate,
}: {
  device: DeviceSummary
  connection: ConnectionPhase
  update: UpdateRecord | undefined
  acked: boolean
  newTag: boolean
  availableVersion: string | undefined
  now: number
  onUpdate: (version: string) => void
}): ReactNode {
  if (connection !== 'open') return null
  if (update !== undefined && (update.status === 'pending' || update.status === 'running')) {
    return (
      <span className="meta">
        <span className="spin" aria-hidden="true" />
        正在更新
      </span>
    )
  }
  if (update !== undefined && !acked) {
    if (update.status === 'halted') {
      return (
        <span className="meta mark-err hide" title="更新没有完成，需要处理">
          <Icon name="alert" />
          需要处理
        </span>
      )
    }
    if (update.status === 'rolled_back' || update.status === 'failed') {
      return (
        <span className="meta mark-warn hide" title={`更新失败，已自动恢复到 ${update.from}`}>
          <Icon name="warn" />
        </span>
      )
    }
    if (update.status === 'unknown') {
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
      <button
        type="button"
        className="ib"
        title={`有可用更新 ${availableVersion}`}
        aria-label={`更新到 ${availableVersion}`}
        onClick={event => {
          event.stopPropagation()
          onUpdate(availableVersion)
        }}
      >
        <Icon name="up" />
      </button>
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

export function Sidebar(props: SidebarProps): ReactNode {
  const {
    devices,
    sessions,
    expanded,
    tabs,
    activeTab,
    newDeviceIds,
    updates,
    ackedUpdates,
    connection,
    now,
    canWrite,
  } = props

  return (
    <aside className="side" aria-label="设备与会话">
      <div className="shead">
        <div className="mark" aria-hidden="true">
          s
        </div>
        <span className="brand">starhive</span>
        <button
          type="button"
          className="ib"
          title={`新会话（${ALT}T）`}
          aria-label="新会话"
          disabled={!canWrite}
          onClick={() => props.onNewSession()}
        >
          <Icon name="plus" />
        </button>
      </div>
      <button type="button" className="search" onClick={props.onPalette} aria-label="搜索或运行命令">
        <Icon name="search" />
        <span>搜索或运行命令…</span>
        <kbd>
          {MOD}K
        </kbd>
      </button>
      <div className="slabel" id="device-tree-label">
        设备
      </div>
      <div className="tree" role="tree" aria-labelledby="device-tree-label">
        {devices.map(device => {
          const offline = device.status === 'offline'
          const dotClass = connection !== 'open' ? 'idle' : offline ? 'off' : ''
          const list = sessions[device.deviceId] ?? []
          const labels = sessionDisplayNames(list)
          const isOpen = expanded[device.deviceId] ?? false
          const update = latestUpdateFor(updates, device.deviceId)
          const acked = update !== undefined && ackedUpdates.includes(update.updateId)
          const available =
            update !== undefined && (update.status === 'pending' || update.status === 'running')
              ? undefined
              : props.availableVersionFor(device)
          return (
            <div key={device.deviceId}>
              <div
                className={`row dev${offline ? ' offline' : ''}`}
                role="treeitem"
                aria-expanded={isOpen}
                aria-selected={false}
                tabIndex={0}
                title={`${device.hostname} · ${deviceStatusText(device, connection, now)}`}
                onClick={() => {
                  props.onClearNew(device.deviceId)
                  props.onToggleDevice(device.deviceId)
                }}
                onDoubleClick={() => props.onDeviceInfo(device.deviceId)}
                onContextMenu={event => props.onDeviceMenu(event, device.deviceId)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    props.onClearNew(device.deviceId)
                    props.onToggleDevice(device.deviceId)
                  }
                }}
              >
                <Icon name="chev" className={`chev${isOpen ? ' open' : ''}`} />
                <span className={`dot ${dotClass}`} aria-hidden="true" />
                <span className="lbl">{device.hostname}</span>
                <DeviceMarker
                  device={device}
                  connection={connection}
                  update={update}
                  acked={acked}
                  newTag={newDeviceIds.includes(device.deviceId)}
                  availableVersion={available}
                  now={now}
                  onUpdate={version => props.onDeviceUpdate(device.deviceId, version)}
                />
                <span className="acts">
                  <button
                    type="button"
                    className="ib"
                    title={`在 ${device.hostname} 上新建会话`}
                    aria-label={`在 ${device.hostname} 上新建会话`}
                    disabled={!canWrite || offline}
                    onClick={event => {
                      event.stopPropagation()
                      props.onNewSession(device.deviceId)
                    }}
                  >
                    <Icon name="plus" />
                  </button>
                  <button
                    type="button"
                    className="ib"
                    title="设备信息"
                    aria-label={`${device.hostname} 的设备信息`}
                    onClick={event => {
                      event.stopPropagation()
                      props.onDeviceInfo(device.deviceId)
                    }}
                  >
                    <Icon name="info" />
                  </button>
                </span>
              </div>
              {isOpen
                ? list.length > 0
                  ? list.map(session => {
                      const key = `${device.deviceId}\u0000${session.name}`
                      const opened = tabs.some(tab => tab.key === key)
                      const label = labels.get(session.name) ?? sessionDisplayName(session)
                      return (
                        <div
                          key={session.name}
                          className={`row ses${offline ? ' dis' : ''}${activeTab === key ? ' sel' : ''}`}
                          role="treeitem"
                          aria-selected={activeTab === key}
                          tabIndex={0}
                          title={`${offline ? '设备离线，恢复后可打开' : '单击打开终端'} · ${label} · ${session.cwd}`}
                          onClick={() => {
                            if (!offline) props.onOpenSession(device.deviceId, session)
                          }}
                          onKeyDown={event => {
                            if (event.key === 'Enter' && !offline) {
                              props.onOpenSession(device.deviceId, session)
                            }
                          }}
                          onContextMenu={event => props.onSessionMenu(event, device.deviceId, session)}
                        >
                          <Icon name={session.kind} />
                          <span className="lbl">{label}</span>
                          {opened ? <span className="opened" title="已在标签中打开" /> : null}
                        </div>
                      )
                    })
                  : (
                      <div className="row ses dis" style={{ fontSize: 12 }}>
                        {offline ? '设备离线' : '还没有会话'}
                      </div>
                    )
                : null}
            </div>
          )
        })}
      </div>
      <div className="sfoot">
        <button type="button" className="btn" onClick={props.onAddDevice} disabled={!canWrite}>
          <Icon name="plus" />
          添加设备
        </button>
        <button
          type="button"
          className="ib"
          style={{ width: 30, height: 30 }}
          title={`设置（${MOD},）`}
          aria-label="设置"
          onClick={props.onSettings}
        >
          <Icon name="gear" />
        </button>
      </div>
    </aside>
  )
}

