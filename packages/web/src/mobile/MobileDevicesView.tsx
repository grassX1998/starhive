import type { DeviceSummary, SessionInfo } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { Button, StatusDot } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileDevicesViewProps {
  devices: readonly DeviceSummary[]
  sessionsByDevice: Record<string, readonly SessionInfo[]>
  onOpenTerminal: (deviceId: string) => void
  onCreateShell: (deviceId: string) => void
}

function osBadge(os: string): string {
  const lower = os.toLowerCase()
  if (lower.includes('win')) return 'Windows'
  if (lower.includes('darwin') || lower.includes('mac')) return 'macOS'
  return 'Linux'
}

/** Tab 3：设备列表页（单列 Linux/Windows/macOS 计算节点卡片 + 底部操作抽屉）。 */
export function MobileDevicesView(props: MobileDevicesViewProps): ReactNode {
  const [selected, setSelected] = useState<DeviceSummary | null>(null)
  const onlineCount = props.devices.filter(d => d.status === 'online').length

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="mobile-devices-view">
      <header className="m-appbar">
        <div className="m-appbar-title">
          <strong>设备节点</strong>
          <small>
            在线 {onlineCount} / 总计 {props.devices.length}
          </small>
        </div>
      </header>

      <div className="m-scroll">
        {props.devices.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 40 }}>
            集群内暂无已接入的计算节点。
          </div>
        ) : (
          props.devices.map(dev => {
            const sessionCount = props.sessionsByDevice[dev.deviceId]?.length ?? 0
            return (
              <button
                key={dev.deviceId}
                type="button"
                className="m-card"
                onClick={() => setSelected(dev)}
              >
                <div className="m-card-row">
                  <StatusDot tone={dev.status === 'online' ? 'ok' : 'off'} />
                  <span className="m-card-title">{dev.hostname}</span>
                  <span className="muted small">{osBadge(dev.os)}</span>
                </div>
                <div className="m-card-meta">
                  <span>{dev.arch}</span>
                  <span>·</span>
                  <span>v{dev.version}</span>
                  <span>·</span>
                  <span>{sessionCount} 终端会话</span>
                </div>
              </button>
            )
          })
        )}
      </div>

      <MobileBottomSheet
        open={selected !== null}
        title={selected?.hostname ?? '设备操作'}
        onClose={() => setSelected(null)}
      >
        {selected !== null ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="muted small">
              ID：{selected.deviceId} · 平台：{osBadge(selected.os)} ({selected.arch}) · 版本 v
              {selected.version}
            </div>
            <Button
              variant="primary"
              style={{ minHeight: 44 }}
              disabled={selected.status !== 'online'}
              onClick={() => {
                const id = selected.deviceId
                setSelected(null)
                props.onOpenTerminal(id)
              }}
            >
              打开自由终端
            </Button>
            <Button
              style={{ minHeight: 44 }}
              disabled={selected.status !== 'online'}
              onClick={() => {
                const id = selected.deviceId
                setSelected(null)
                props.onCreateShell(id)
              }}
            >
              新建 Shell 会话
            </Button>
          </div>
        ) : null}
      </MobileBottomSheet>
    </div>
  )
}
