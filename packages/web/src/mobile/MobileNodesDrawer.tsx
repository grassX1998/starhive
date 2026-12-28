import type { DeviceSummary, Project, SessionInfo } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { DeviceMetricsStrip } from '../components/DeviceMetricsStrip'
import { useDevicesMetricsSync } from '../hooks/useDevicesMetricsSync'
import { Button, StatusDot } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileNodesDrawerProps {
  open: boolean
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  sessionsByDevice: Record<string, readonly SessionInfo[]>
  connectionPhase?: string
  onRefreshDevices?: () => void
  onClose: () => void
  onOpenTerminal: (deviceId: string) => void
  onCreateShell: (deviceId: string) => void
  onOpenProject: (project: Project) => void
}

function osBadge(os: string): string {
  const lower = os.toLowerCase()
  if (lower.includes('darwin') || lower.includes('mac')) return 'macOS'
  if (lower.includes('win')) return 'Windows'
  return 'Linux'
}

/**
 * 移动端左侧 Rail「🖥️ 节点/项目/终端」抽屉：
 * - 复用 `MobileBottomSheet` 自动接入 Android 返回键 LIFO 栈；
 * - 单列展示集群计算节点状态、平台/版本、托管项目胶囊与终端入口，点击直达对应全屏二级页。
 */
export function MobileNodesDrawer(props: MobileNodesDrawerProps): ReactNode {
  const {
    open,
    devices,
    projects,
    sessionsByDevice,
    connectionPhase = 'open',
    onRefreshDevices,
    onClose,
    onOpenTerminal,
    onCreateShell,
    onOpenProject,
  } = props
  useDevicesMetricsSync({
    active: open,
    connectionPhase,
    ...(onRefreshDevices !== undefined ? { onRefreshDevices } : {}),
  })
  const onlineCount = devices.filter(d => d.status === 'online').length

  return (
    <MobileBottomSheet
      open={open}
      title={`节点与项目 · 在线 ${onlineCount}/${devices.length}`}
      dataTestId="mobile-nodes-drawer"
      onClose={onClose}
    >
      <div data-testid="mobile-devices-view">
        {devices.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 28 }}>
            集群内暂无已接入的计算节点。
          </div>
        ) : (
          devices.map(dev => {
            const sessionCount = sessionsByDevice[dev.deviceId]?.length ?? 0
            const devProjects = projects.filter(p => p.deviceId === dev.deviceId)
            return (
              <div
                key={dev.deviceId}
                className="m-card"
                style={{ cursor: 'default' }}
                data-testid={`mobile-device-card-${dev.deviceId}`}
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
                  <span>{devProjects.length} 项目</span>
                  <span>·</span>
                  <span>{sessionCount} 终端</span>
                </div>
                <DeviceMetricsStrip
                  metrics={dev.metrics}
                  offline={dev.status !== 'online'}
                  variant="mobile"
                  testId={`mobile-device-metrics-${dev.deviceId}`}
                />
                <div className="m-inline-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid={`mobile-device-terminal-${dev.deviceId}`}
                    disabled={dev.status !== 'online'}
                    onClick={() => {
                      onClose()
                      onOpenTerminal(dev.deviceId)
                    }}
                  >
                    ⌨️ 终端
                  </Button>
                  <Button
                    size="sm"
                    data-testid={`mobile-device-new-shell-${dev.deviceId}`}
                    disabled={dev.status !== 'online'}
                    onClick={() => {
                      onClose()
                      onCreateShell(dev.deviceId)
                    }}
                  >
                    新建 Shell
                  </Button>
                </div>
                {devProjects.length > 0 ? (
                  <div className="m-device-projects">
                    {devProjects.map(proj => {
                      const label = proj.path.split(/[\\/]/).filter(Boolean).pop() || proj.path
                      return (
                        <button
                          key={proj.path}
                          type="button"
                          className="m-project-pill"
                          data-testid={`mobile-device-project-${dev.deviceId}-${label}`}
                          onClick={() => {
                            onClose()
                            onOpenProject(proj)
                          }}
                        >
                          📁 {label}
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>
    </MobileBottomSheet>
  )
}
