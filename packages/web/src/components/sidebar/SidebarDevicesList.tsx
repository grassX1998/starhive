import type { DeviceSummary, UpdateRecord } from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import {
  APP_UI,
  DEVICE_NEEDS_UPDATE_TEXT,
  PROJECT_UI,
  basename,
  deviceStatusText,
  folderEntryUnavailableText,
  type ConnectionPhase,
} from '../../copy'
import { Icon } from '../../icons'
import { parseProjectKey } from '../../state/projects'
import type { ActiveSelection, WorkspaceState } from '../../state/workspaceState'
import { IconButton } from '../../ui'
import { DeviceIcon } from '../DeviceIcon'
import { DeviceMetricsStrip } from '../DeviceMetricsStrip'
import { ProjectStatusDot, type ProjectMark } from '../ProjectStatusDot'
import {
  formatDeviceVersion,
  type DeviceListItem,
} from './devicesList'
import { SidebarDeviceMarker, latestUpdateFor } from './SidebarDeviceMarker'

export interface SidebarOrphanItem {
  key: string
  scene: WorkspaceState
}

export interface UpdatableDeviceEntry {
  deviceId: string
  version: string
}

export interface SidebarDevicesListProps {
  items: readonly DeviceListItem[]
  active: ActiveSelection
  connection?: ConnectionPhase
  now?: number
  canWrite?: boolean
  newDeviceIds?: readonly string[]
  updates?: UpdateRecord[]
  ackedUpdates?: readonly string[]
  availableVersionFor?: (device: DeviceSummary) => string | undefined
  updatableDevices?: readonly UpdatableDeviceEntry[]
  projectMarks?: Record<string, ProjectMark[]>
  orphans?: readonly SidebarOrphanItem[]
  onActivateDevice?: (deviceId: string) => void
  onActivateProject: (key: string) => void
  onProjectMenu?: (event: ReactMouseEvent, key: string) => void
  onClearNew?: (deviceId: string) => void
  onOpenFolder?: (deviceId: string) => void
  onDeviceInfo?: (deviceId: string) => void
  onDeviceMenu?: (event: ReactMouseEvent, deviceId: string) => void
  onDeviceUpdate?: (deviceId: string, version: string) => void
  onAddDevice?: () => void
  onUnsupported?: (message: string) => void
}

/** 侧栏「设备 / 节点」Tab 纯管理列表：展示节点在线状态、系统/版本、更新提示、快捷操作与托管项目。 */
export function SidebarDevicesList({
  items,
  active,
  connection = 'open',
  now,
  canWrite = true,
  newDeviceIds = [],
  updates = [],
  ackedUpdates = [],
  availableVersionFor,
  updatableDevices = [],
  projectMarks,
  orphans = [],
  onActivateDevice,
  onActivateProject,
  onProjectMenu,
  onClearNew,
  onOpenFolder,
  onDeviceInfo,
  onDeviceMenu,
  onDeviceUpdate,
  onAddDevice,
  onUnsupported,
}: SidebarDevicesListProps): ReactNode {
  const activateDevice = (deviceId: string): void => {
    onClearNew?.(deviceId)
    onActivateDevice?.(deviceId)
  }

  const renderDeviceCard = (item: DeviceListItem): ReactNode => {
    const selected = active?.type === 'device' && active.deviceId === item.deviceId
    const update = latestUpdateFor(updates, item.deviceId)
    const acked = update !== undefined && ackedUpdates.includes(update.updateId)
    const availableVersion = availableVersionFor?.(item.device)
    const isNew = newDeviceIds.includes(item.deviceId)
    const folderReason = folderEntryUnavailableText(item.device, connection)
    const hasDeviceActs = onOpenFolder !== undefined || onDeviceInfo !== undefined
    const versionText = formatDeviceVersion(item.device.version)
    const metaParts: string[] = [
      item.offline ? '离线' : '在线',
      `${item.osLabel}/${item.device.arch}`,
    ]
    if (versionText !== '') metaParts.push(versionText)
    if (item.projects.length > 0) metaParts.push(`${item.projects.length} 个项目`)

    const cardTitle = [
      `${item.device.hostname} · ${deviceStatusText(item.device, connection, now ?? Date.now())}`,
      `${item.osLabel} (${item.device.arch})`,
      versionText !== '' ? versionText : undefined,
      item.projects.length > 0 ? `${item.projects.length} 个托管项目` : undefined,
    ]
      .filter((part): part is string => part !== undefined)
      .join(' · ')

    return (
      <div key={item.deviceId} className="dev-node-group" role="listitem">
        <div
          tabIndex={0}
          aria-current={selected ? 'true' : undefined}
          className={`hq-card${selected ? ' sel' : ''}${item.offline ? ' dis' : ''}`}
          data-testid={`device-list-item-${item.deviceId}`}
          title={cardTitle}
          onClick={() => activateDevice(item.deviceId)}
          onDoubleClick={
            onDeviceInfo !== undefined ? () => onDeviceInfo(item.deviceId) : undefined
          }
          onContextMenu={
            onDeviceMenu !== undefined
              ? event => onDeviceMenu(event, item.deviceId)
              : undefined
          }
          onKeyDown={event => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              activateDevice(item.deviceId)
            }
          }}
        >
          <div className="hq-top">
            <span className="hq-avatar">
              <DeviceIcon device={item.device} connection={connection} surface="card" />
            </span>
            <span className="hq-name">{item.device.hostname}</span>
            <SidebarDeviceMarker
              device={item.device}
              connection={connection}
              update={update}
              acked={acked}
              newTag={isNew}
              availableVersion={availableVersion}
              {...(now !== undefined ? { now } : {})}
              onUpdate={version => onDeviceUpdate?.(item.deviceId, version)}
            />
            {hasDeviceActs ? (
              <span className="hq-acts">
                {onOpenFolder !== undefined ? (
                  <IconButton
                    label={`在 ${item.device.hostname} 上${PROJECT_UI.openFolder}`}
                    title={folderReason ?? PROJECT_UI.folderTooltip}
                    disabled={item.offline}
                    onClick={event => {
                      event.stopPropagation()
                      if (folderReason !== undefined) {
                        onUnsupported?.(
                          folderReason === DEVICE_NEEDS_UPDATE_TEXT
                            ? APP_UI.deviceOutdatedFolder(item.device.hostname)
                            : folderReason,
                        )
                        return
                      }
                      onOpenFolder(item.deviceId)
                    }}
                  >
                    <Icon name="plus" />
                  </IconButton>
                ) : null}
                {onDeviceInfo !== undefined ? (
                  <IconButton
                    label={`${item.device.hostname} 的设备信息`}
                    title="设备信息"
                    onClick={event => {
                      event.stopPropagation()
                      onDeviceInfo(item.deviceId)
                    }}
                  >
                    <Icon name="info" />
                  </IconButton>
                ) : null}
              </span>
            ) : null}
          </div>

          <div className="hq-snip-row">
            <span className="hq-snip">{metaParts.join(' · ')}</span>
          </div>

          <DeviceMetricsStrip
            metrics={item.device.metrics}
            offline={item.offline}
            variant="sidebar"
            testId={`sidebar-device-metrics-${item.deviceId}`}
          />
        </div>

        {item.projects.length > 0 ? (
          <div
            className="dev-proj-list"
            role="list"
            aria-label={`${item.device.hostname} 托管项目`}
          >
            {item.projects.map(proj => {
              const projSelected = active?.type === 'project' && active.key === proj.key
              const marks = projectMarks?.[proj.key] ?? []
              return (
                <div
                  key={proj.key}
                  role="listitem"
                  tabIndex={0}
                  aria-current={projSelected ? 'true' : undefined}
                  className={`dev-proj-row${projSelected ? ' sel' : ''}${item.offline ? ' dis' : ''}`}
                  data-testid={`device-project-item-${proj.key}`}
                  title={proj.path}
                  onClick={() => onActivateProject(proj.key)}
                  onContextMenu={
                    onProjectMenu !== undefined
                      ? event => onProjectMenu(event, proj.key)
                      : undefined
                  }
                  onKeyDown={event => {
                    if (event.target !== event.currentTarget) return
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      onActivateProject(proj.key)
                    }
                  }}
                >
                  <Icon name="project" />
                  <span className="dev-proj-name">{proj.name}</span>
                  {marks.length > 0 ? <ProjectStatusDot marks={marks} /> : null}
                  {proj.activeTasksCount > 0 ? (
                    <span className="dev-proj-cnt" title={`${proj.activeTasksCount} 个活跃任务`}>
                      {proj.activeTasksCount}
                    </span>
                  ) : null}
                </div>
              )
            })}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <section
      className="tq-pane hq-pane"
      aria-label="设备与节点列表"
      data-testid="sidebar-devices-list"
    >
      {updatableDevices.length > 0 ? (
        <div className="dev-bar">
          <span className="dev-bar-lbl">有 {updatableDevices.length} 台设备可更新</span>
          <button
            type="button"
            className="slabel-up"
            disabled={!canWrite}
            title={`一键更新全部 ${updatableDevices.length} 台待更新设备`}
            aria-label={`一键更新 ${updatableDevices.length} 台设备`}
            onClick={() => {
              for (const item of updatableDevices) {
                onDeviceUpdate?.(item.deviceId, item.version)
              }
            }}
          >
            <Icon name="up" />
            <span>
              一键更新{updatableDevices.length > 1 ? ` (${updatableDevices.length})` : ''}
            </span>
          </button>
        </div>
      ) : null}

      <div className="tq-list hq-list" role="list" aria-label="设备 / 节点列表">
        {items.length === 0 && orphans.length === 0 ? (
          <div className="tq-empty">
            <div>暂无已接入设备</div>
            {onAddDevice !== undefined ? (
              <button
                type="button"
                className="linkbtn tq-empty-link"
                disabled={!canWrite}
                onClick={onAddDevice}
              >
                添加第一台设备
              </button>
            ) : null}
          </div>
        ) : (
          <>
            {items.length > 0 ? (
              <div className="hq-cards">{items.map(renderDeviceCard)}</div>
            ) : null}

            {orphans.length > 0 ? (
              <div className="hq-sec orphan">
                <div className="tq-grp">
                  <span>{PROJECT_UI.orphanGroup}</span>
                  <span className="tq-gcnt">{orphans.length}</span>
                </div>
                <div className="hq-cards">
                  {orphans.map(orphan => {
                    const ref = parseProjectKey(orphan.key)
                    const path = ref?.path ?? orphan.key
                    const deleted = orphan.scene.localReason === 'device-deleted'
                    const selected = active?.type === 'project' && active.key === orphan.key
                    return (
                      <div
                        key={orphan.key}
                        className={`row prj orphan${selected ? ' sel' : ''}`}
                        role="listitem"
                        aria-current={selected ? 'true' : undefined}
                        tabIndex={0}
                        title={
                          deleted
                            ? PROJECT_UI.orphanDeletedHint(path)
                            : PROJECT_UI.orphanHint(path)
                        }
                        onClick={() => onActivateProject(orphan.key)}
                        onKeyDown={event => {
                          if (event.key === 'Enter') onActivateProject(orphan.key)
                        }}
                      >
                        <Icon name="warn" />
                        <span className="lbl">{basename(path)}</span>
                        <span className="meta">
                          <span className="dot dirty" aria-hidden="true" />
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}
