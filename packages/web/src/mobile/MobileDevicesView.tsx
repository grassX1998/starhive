import type { DeviceSummary, Project, SessionInfo } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { Button, StatusDot } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileDevicesViewProps {
  devices: readonly DeviceSummary[]
  projects?: readonly Project[]
  sessionsByDevice: Record<string, readonly SessionInfo[]>
  onOpenHostAgent?: (deviceId: string) => void
  onOpenTerminal: (deviceId: string) => void
  onCreateShell: (deviceId: string) => void
  onOpenProject?: (project: Project) => void
  onOpenSettings?: () => void
}

function osBadge(os: string): string {
  const lower = os.toLowerCase()
  if (lower.includes('win')) return 'Windows'
  if (lower.includes('darwin') || lower.includes('mac')) return 'macOS'
  return 'Linux'
}

/**
 * Tab 4：节点列表页：
 * - 单列计算节点卡片直出「🤖 Host Agent」与「⌨️ 终端」双操作按钮；
 * - 保留节点托管项目快捷入口（4A 收敛）与底部节点操作抽屉。
 */
export function MobileDevicesView(props: MobileDevicesViewProps): ReactNode {
  const [selected, setSelected] = useState<DeviceSummary | null>(null)
  const onlineCount = props.devices.filter(d => d.status === 'online').length
  const selectedProjects =
    selected === null
      ? []
      : (props.projects ?? []).filter(p => p.deviceId === selected.deviceId)

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-devices-view"
    >
      <header className="m-appbar">
        <div className="m-appbar-title">
          <strong>计算节点</strong>
          <small>
            在线 {onlineCount} / 总计 {props.devices.length}
          </small>
        </div>
        {props.onOpenSettings !== undefined ? (
          <button
            type="button"
            className="m-icon-btn"
            aria-label="设置"
            data-testid="mobile-open-settings-btn"
            onClick={props.onOpenSettings}
          >
            ⚙️
          </button>
        ) : null}
      </header>

      <div className="m-scroll">
        {props.devices.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 40 }}>
            集群内暂无已接入的计算节点。
          </div>
        ) : (
          props.devices.map(dev => {
            const sessionCount = props.sessionsByDevice[dev.deviceId]?.length ?? 0
            const devProjects = (props.projects ?? []).filter(p => p.deviceId === dev.deviceId)
            return (
              <div
                key={dev.deviceId}
                role="button"
                tabIndex={0}
                className="m-card"
                data-testid={`mobile-device-card-${dev.deviceId}`}
                onClick={() => setSelected(dev)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSelected(dev)
                  }
                }}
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
                  <span>{sessionCount} 终端会话</span>
                </div>
                <div
                  className="m-inline-actions"
                  onClick={e => e.stopPropagation()}
                  onKeyDown={e => e.stopPropagation()}
                >
                  {props.onOpenHostAgent !== undefined ? (
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid={`mobile-device-host-agent-${dev.deviceId}`}
                      onClick={() => props.onOpenHostAgent!(dev.deviceId)}
                    >
                      🤖 Host Agent
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    data-testid={`mobile-device-terminal-${dev.deviceId}`}
                    disabled={dev.status !== 'online'}
                    onClick={() => props.onOpenTerminal(dev.deviceId)}
                  >
                    ⌨️ 终端
                  </Button>
                </div>
                {devProjects.length > 0 && props.onOpenProject !== undefined ? (
                  <div
                    className="m-device-projects"
                    onClick={e => e.stopPropagation()}
                    onKeyDown={e => e.stopPropagation()}
                  >
                    {devProjects.map(proj => {
                      const label = proj.path.split(/[\\/]/).filter(Boolean).pop() || proj.path
                      return (
                        <button
                          key={proj.path}
                          type="button"
                          className="m-project-pill"
                          data-testid={`mobile-device-project-${dev.deviceId}-${label}`}
                          onClick={() => props.onOpenProject!(proj)}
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

      <MobileBottomSheet
        open={selected !== null}
        title={selected?.hostname ?? '节点操作'}
        onClose={() => setSelected(null)}
      >
        {selected !== null ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="muted small">
              ID：{selected.deviceId} · 平台：{osBadge(selected.os)} ({selected.arch}) · 版本 v
              {selected.version}
            </div>
            {props.onOpenHostAgent !== undefined ? (
              <Button
                variant="primary"
                style={{ minHeight: 44 }}
                data-testid="mobile-device-sheet-host-agent"
                onClick={() => {
                  const id = selected.deviceId
                  setSelected(null)
                  props.onOpenHostAgent!(id)
                }}
              >
                🤖 打开 Host Agent
              </Button>
            ) : null}
            <Button
              variant={props.onOpenHostAgent === undefined ? 'primary' : 'default'}
              style={{ minHeight: 44 }}
              disabled={selected.status !== 'online'}
              onClick={() => {
                const id = selected.deviceId
                setSelected(null)
                props.onOpenTerminal(id)
              }}
            >
              ⌨️ 打开自由终端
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
            {selectedProjects.length > 0 && props.onOpenProject !== undefined ? (
              <div style={{ marginTop: 6 }}>
                <div className="muted small" style={{ marginBottom: 6 }}>
                  托管项目 ({selectedProjects.length})
                </div>
                {selectedProjects.map(proj => (
                  <button
                    key={proj.path}
                    type="button"
                    className="m-card"
                    style={{ minHeight: 48, marginBottom: 6 }}
                    onClick={() => {
                      setSelected(null)
                      props.onOpenProject!(proj)
                    }}
                  >
                    <div className="m-card-row">
                      <span className="m-card-title">
                        {proj.path.split(/[\\/]/).filter(Boolean).pop() || proj.path}
                      </span>
                      <span className="muted small">→</span>
                    </div>
                    <div className="m-card-meta">
                      <span>{proj.path}</span>
                    </div>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </MobileBottomSheet>
    </div>
  )
}
