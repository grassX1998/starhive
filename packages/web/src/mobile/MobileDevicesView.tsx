import type { DeviceSummary, Project, SessionInfo } from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { DeviceMetricsStrip } from '../components/DeviceMetricsStrip'
import { Button, StatusDot } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'
import { MobileUrgentInboxButton } from './MobileUrgentInboxSheet'

export interface MobileDevicesViewProps {
  devices: readonly DeviceSummary[]
  projects?: readonly Project[]
  sessionsByDevice: Record<string, readonly SessionInfo[]>
  urgentBadgeCount?: number
  hasSoftUrgent?: boolean
  onOpenUrgentInbox?: () => void
  onOpenTerminal: (deviceId: string) => void
  onCreateShell: (deviceId: string) => void
  onOpenProject?: (project: Project) => void
  onOpenSettings?: () => void
}

type DeviceFilterMode = 'all' | 'online' | 'projects'

const SEARCH_FILTER_THRESHOLD = 8

function osBadge(os: string): string {
  const lower = os.toLowerCase()
  if (lower.includes('darwin') || lower.includes('mac')) return 'macOS'
  if (lower.includes('win')) return 'Windows'
  return 'Linux'
}

/**
 * Tab 4：纯设备/节点管理面板：
 * - 在线节点置顶 + 高密度紧凑行卡（~56px），保留右侧「⌨️ 终端」快捷入口；
 * - 离线节点默认折叠分组，托管项目列表收敛至点击节点弹出的底部抽屉；
 * - 节点数 ≥ 8 时自动展示轻量搜索与筛选条。
 */
export function MobileDevicesView(props: MobileDevicesViewProps): ReactNode {
  const [selected, setSelected] = useState<DeviceSummary | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [filterMode, setFilterMode] = useState<DeviceFilterMode>('all')
  const [offlineExpanded, setOfflineExpanded] = useState(false)

  const projectsByDevice = useMemo(() => {
    const map = new Map<string, Project[]>()
    for (const proj of props.projects ?? []) {
      const list = map.get(proj.deviceId)
      if (list !== undefined) {
        list.push(proj)
      } else {
        map.set(proj.deviceId, [proj])
      }
    }
    return map
  }, [props.projects])

  const onlineCount = useMemo(
    () => props.devices.filter(d => d.status === 'online').length,
    [props.devices],
  )
  const showFilterBar = props.devices.length >= SEARCH_FILTER_THRESHOLD
  const normalizedQuery = searchQuery.trim().toLowerCase()

  const { onlineDevices, offlineDevices } = useMemo(() => {
    const online: DeviceSummary[] = []
    const offline: DeviceSummary[] = []
    for (const dev of props.devices) {
      if (filterMode === 'online' && dev.status !== 'online') continue
      if (filterMode === 'projects' && (projectsByDevice.get(dev.deviceId)?.length ?? 0) === 0) {
        continue
      }
      if (normalizedQuery !== '') {
        const haystack = `${dev.hostname} ${dev.deviceId} ${osBadge(dev.os)}`.toLowerCase()
        if (!haystack.includes(normalizedQuery)) continue
      }
      if (dev.status === 'online') {
        online.push(dev)
      } else {
        offline.push(dev)
      }
    }
    return { onlineDevices: online, offlineDevices: offline }
  }, [filterMode, normalizedQuery, projectsByDevice, props.devices])

  const selectedProjects =
    selected === null ? [] : (projectsByDevice.get(selected.deviceId) ?? [])

  const isOfflineVisible =
    offlineExpanded || normalizedQuery !== '' || onlineDevices.length === 0

  const renderDeviceRow = (dev: DeviceSummary): ReactNode => {
    const sessionCount = props.sessionsByDevice[dev.deviceId]?.length ?? 0
    const devProjects = projectsByDevice.get(dev.deviceId) ?? []
    const isOnline = dev.status === 'online'
    return (
      <div
        key={dev.deviceId}
        role="button"
        tabIndex={0}
        className={`m-device-row${isOnline ? '' : ' offline'}`}
        data-testid={`mobile-device-card-${dev.deviceId}`}
        onClick={() => setSelected(dev)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setSelected(dev)
          }
        }}
      >
        <div className="m-device-row-main">
          <div className="m-device-row-title-line">
            <StatusDot tone={isOnline ? 'ok' : 'off'} />
            <span className="m-device-row-title">{dev.hostname}</span>
          </div>
          <div className="m-device-row-meta">
            <span>{osBadge(dev.os)}</span>
            <span>·</span>
            <span>v{dev.version}</span>
            <span>·</span>
            <span>{devProjects.length} 项目</span>
            <span>·</span>
            <span>{sessionCount} 会话</span>
          </div>
          <DeviceMetricsStrip
            metrics={dev.metrics}
            offline={!isOnline}
            variant="mobile"
            allowExpandExtraDisks={false}
            testId={`mobile-device-metrics-${dev.deviceId}`}
          />
        </div>
        <div
          className="m-device-row-action"
          onClick={e => e.stopPropagation()}
          onKeyDown={e => e.stopPropagation()}
        >
          <Button
            variant={isOnline ? 'primary' : 'default'}
            size="sm"
            style={{ minHeight: 38 }}
            data-testid={`mobile-device-terminal-${dev.deviceId}`}
            disabled={!isOnline}
            onClick={() => props.onOpenTerminal(dev.deviceId)}
          >
            ⌨️ 终端
          </Button>
        </div>
      </div>
    )
  }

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
        {props.onOpenUrgentInbox !== undefined ? (
          <MobileUrgentInboxButton
            badgeCount={props.urgentBadgeCount ?? 0}
            hasSoftNotice={props.hasSoftUrgent ?? false}
            onClick={props.onOpenUrgentInbox}
          />
        ) : null}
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
          <>
            {showFilterBar ? (
              <div className="m-device-filter-bar" data-testid="mobile-devices-filter-bar">
                <input
                  type="search"
                  className="m-device-search"
                  placeholder="搜索节点名称…"
                  aria-label="搜索计算节点"
                  data-testid="mobile-devices-search"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                />
                <div className="m-filter-pills" role="tablist" aria-label="筛选节点">
                  {(
                    [
                      ['all', '全部'],
                      ['online', '在线'],
                      ['projects', '有项目'],
                    ] as const
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      role="tab"
                      aria-selected={filterMode === mode}
                      className={`m-filter-pill${filterMode === mode ? ' active' : ''}`}
                      data-testid={`mobile-devices-filter-${mode}`}
                      onClick={() => setFilterMode(mode)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {onlineDevices.length === 0 && offlineDevices.length === 0 ? (
              <div className="muted small" style={{ textAlign: 'center', marginTop: 32 }}>
                没有匹配的计算节点。
              </div>
            ) : (
              <>
                {onlineDevices.length > 0 ? (
                  <div className="m-device-list" data-testid="mobile-devices-online-list">
                    {onlineDevices.map(renderDeviceRow)}
                  </div>
                ) : null}

                {offlineDevices.length > 0 ? (
                  <div style={{ marginTop: onlineDevices.length > 0 ? 12 : 0 }}>
                    <button
                      type="button"
                      className="m-collapse-bar"
                      aria-expanded={isOfflineVisible}
                      data-testid="mobile-devices-offline-toggle"
                      onClick={() => setOfflineExpanded(prev => !prev)}
                    >
                      <span className="m-collapse-bar-text">
                        <span className="m-collapse-bar-chevron" aria-hidden="true">
                          {isOfflineVisible ? '▾' : '▸'}
                        </span>
                        <span>离线节点 ({offlineDevices.length})</span>
                      </span>
                      <span className="m-collapse-bar-hint">
                        {isOfflineVisible ? '收起' : '展开'}
                      </span>
                    </button>
                    {isOfflineVisible ? (
                      <div
                        className="m-device-list"
                        style={{ marginTop: 8 }}
                        data-testid="mobile-devices-offline-list"
                      >
                        {offlineDevices.map(renderDeviceRow)}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </>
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
            <DeviceMetricsStrip
              metrics={selected.metrics}
              offline={selected.status !== 'online'}
              variant="mobile"
              testId={`mobile-device-sheet-metrics-${selected.deviceId}`}
            />
            <Button
              variant="primary"
              style={{ minHeight: 44 }}
              data-testid="mobile-device-sheet-terminal"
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
                {selectedProjects.map(proj => {
                  const label = proj.path.split(/[\\/]/).filter(Boolean).pop() || proj.path
                  return (
                    <button
                      key={proj.path}
                      type="button"
                      className="m-card"
                      style={{ minHeight: 48, marginBottom: 6 }}
                      data-testid={`mobile-device-project-${selected.deviceId}-${label}`}
                      onClick={() => {
                        setSelected(null)
                        props.onOpenProject!(proj)
                      }}
                    >
                      <div className="m-card-row">
                        <span className="m-card-title">{label}</span>
                        <span className="muted small">→</span>
                      </div>
                      <div className="m-card-meta">
                        <span>{proj.path}</span>
                      </div>
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </MobileBottomSheet>
    </div>
  )
}
