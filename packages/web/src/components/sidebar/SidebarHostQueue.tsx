import type { DeviceSummary, UpdateRecord } from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import {
  APP_UI,
  DEVICE_NEEDS_UPDATE_TEXT,
  PROJECT_UI,
  basename,
  deviceStatusText,
  folderEntryUnavailableText,
  formatMessageRelativeTime,
  type ConnectionPhase,
} from '../../copy'
import { Icon } from '../../icons'
import { parseProjectKey } from '../../state/projects'
import type { ActiveSelection, WorkspaceState } from '../../state/workspaceState'
import { IconButton } from '../../ui'
import { DeviceIcon } from '../DeviceIcon'
import {
  isHostItemSelected,
  writeHostSeenSeq,
  type HostQueueItem,
  type HostQueueResult,
} from './hostAgentQueue'
import { SidebarDeviceMarker, latestUpdateFor } from './SidebarDeviceMarker'

export interface SidebarOrphanItem {
  key: string
  scene: WorkspaceState
}

export interface UpdatableDeviceEntry {
  deviceId: string
  version: string
}

export interface SidebarHostQueueProps {
  queue: HostQueueResult
  active: ActiveSelection
  workspaces?: Record<string, WorkspaceState>
  connection?: ConnectionPhase
  now: number
  canWrite?: boolean
  newDeviceIds?: readonly string[]
  updates?: UpdateRecord[]
  ackedUpdates?: readonly string[]
  availableVersionFor?: (device: DeviceSummary) => string | undefined
  updatableDevices?: readonly UpdatableDeviceEntry[]
  orphans?: readonly SidebarOrphanItem[]
  onActivateDevice?: (deviceId: string) => void
  onActivateProject: (key: string) => void
  onClearNew?: (deviceId: string) => void
  onOpenFolder?: (deviceId: string) => void
  onDeviceInfo?: (deviceId: string) => void
  onDeviceMenu?: (event: ReactMouseEvent, deviceId: string) => void
  onDeviceUpdate?: (deviceId: string, version: string) => void
  onAddDevice?: () => void
  onUnsupported?: (message: string) => void
}

function defaultSnippet(item: HostQueueItem): string | undefined {
  const s = item.summary
  if (s.previewText && s.previewText.trim().length > 0) return s.previewText
  if (item.offline) {
    return item.projectCount > 0 ? `设备离线 · ${item.projectCount} 个托管项目` : '设备离线'
  }
  if (item.isRunning) return '正在思考与调度控制面…'
  if (s.activeTasksCount > 0) {
    return item.projectCount > 0
      ? `${item.projectCount} 个项目 · ${s.activeTasksCount} 个活跃任务`
      : `${s.activeTasksCount} 个活跃任务托管中`
  }
  if (s.enabledCronsCount > 0) return `${s.enabledCronsCount} 个定时任务启用中`
  if (item.scopeKind === 'device') {
    return item.projectCount > 0 ? '暂无活跃任务' : '尚无托管项目，点 + 打开文件夹'
  }
  return undefined
}

/** 侧栏「Host」Tab 统一列表：融合全量设备状态、设备运维快捷入口与 Host Agent 紧迫度分区。 */
export function SidebarHostQueue({
  queue,
  active,
  workspaces,
  connection = 'open',
  now,
  canWrite = true,
  newDeviceIds = [],
  updates = [],
  ackedUpdates = [],
  availableVersionFor,
  updatableDevices = [],
  orphans = [],
  onActivateDevice,
  onActivateProject,
  onClearNew,
  onOpenFolder,
  onDeviceInfo,
  onDeviceMenu,
  onDeviceUpdate,
  onAddDevice,
  onUnsupported,
}: SidebarHostQueueProps): ReactNode {
  const activateItem = (item: HostQueueItem): void => {
    if (item.hasSummary && item.summary.lastSeq > 0) {
      writeHostSeenSeq(item.seenKey, item.summary.lastSeq)
    }
    if (item.scopeKind === 'device') {
      onClearNew?.(item.deviceId)
      onActivateDevice?.(item.deviceId)
    } else if (item.projectKey !== undefined) {
      onActivateProject(item.projectKey)
    }
  }

  const renderCard = (item: HostQueueItem): ReactNode => {
    const selected = isHostItemSelected(item, active, workspaces)
    const isDevice = item.scopeKind === 'device'
    const s = item.summary
    const timeLabel = item.hasSummary ? formatMessageRelativeTime(s.updatedAt, now) : null
    const snippet = defaultSnippet(item)
    const toneClass =
      item.bucket === 'action'
        ? ' urgent'
        : item.hasError
          ? ' err'
          : item.unread
            ? ' unread'
            : ''
    const update = isDevice ? latestUpdateFor(updates, item.deviceId) : undefined
    const acked = update !== undefined && ackedUpdates.includes(update.updateId)
    const availableVersion = isDevice ? availableVersionFor?.(item.device) : undefined
    const isNew = isDevice && newDeviceIds.includes(item.deviceId)
    const folderReason = isDevice ? folderEntryUnavailableText(item.device, connection) : undefined
    const hasPills =
      s.pendingDecisionsCount > 0 ||
      (s.unconfirmedTasksCount ?? 0) > 0 ||
      s.pendingProposalsCount > 0 ||
      item.hasError ||
      item.unread ||
      item.isRunning ||
      s.activeTasksCount > 0 ||
      s.enabledCronsCount > 0 ||
      (isDevice && item.projectCount > 0)

    return (
      <div
        key={item.key}
        role="listitem"
        tabIndex={0}
        aria-current={selected ? 'true' : undefined}
        className={`hq-card${toneClass}${selected ? ' sel' : ''}${item.offline ? ' dis' : ''}`}
        data-testid={`host-queue-item-${isDevice ? item.deviceId : item.projectKey}`}
        title={
          isDevice
            ? `${item.device.hostname} · ${deviceStatusText(item.device, connection, now)}`
            : `${item.name} (${item.device.hostname}) · ${item.projectPath ?? ''}`
        }
        onClick={() => activateItem(item)}
        onDoubleClick={
          isDevice && onDeviceInfo !== undefined ? () => onDeviceInfo(item.deviceId) : undefined
        }
        onContextMenu={
          isDevice && onDeviceMenu !== undefined
            ? event => onDeviceMenu(event, item.deviceId)
            : undefined
        }
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            activateItem(item)
          }
        }}
      >
        <div className="hq-top">
          {isDevice ? (
            <DeviceIcon device={item.device} connection={connection} />
          ) : (
            <Icon name="agent" className="hq-ico" />
          )}
          <span className="hq-name">
            {item.name}
            {item.duplicateName ? <small>@{item.device.hostname}</small> : null}
          </span>
          {!isDevice ? <span className="hq-scope">项目</span> : null}
          {isDevice ? (
            <SidebarDeviceMarker
              device={item.device}
              connection={connection}
              update={update}
              acked={acked}
              newTag={isNew}
              availableVersion={availableVersion}
              now={now}
              onUpdate={version => onDeviceUpdate?.(item.deviceId, version)}
            />
          ) : timeLabel !== null ? (
            <span className="hq-time">{timeLabel}</span>
          ) : null}
          {isDevice && (onOpenFolder !== undefined || onDeviceInfo !== undefined) ? (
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

        {hasPills ? (
          <div className="hq-pills">
            {s.pendingDecisionsCount > 0 ? (
              <span className="hq-pill warn">{s.pendingDecisionsCount} 待拍板</span>
            ) : null}
            {(s.unconfirmedTasksCount ?? 0) > 0 ? (
              <span className="hq-pill warn">{s.unconfirmedTasksCount} 待确认</span>
            ) : null}
            {s.pendingProposalsCount > 0 ? (
              <span className="hq-pill warn">{s.pendingProposalsCount} 提案</span>
            ) : null}
            {item.hasError ? <span className="hq-pill err">异常</span> : null}
            {item.unread ? <span className="hq-pill run">新回复</span> : null}
            {item.isRunning ? (
              <span className="hq-pill run">
                <span className="spin" aria-hidden="true" />
                思考中
              </span>
            ) : null}
            {isDevice && item.projectCount > 0 ? (
              <span className="hq-pill neutral">{item.projectCount} 项目</span>
            ) : null}
            {s.activeTasksCount > 0 ? (
              <span className="hq-pill neutral">{s.activeTasksCount} 任务</span>
            ) : null}
            {s.enabledCronsCount > 0 ? (
              <span className="hq-pill neutral">{s.enabledCronsCount} 定时任务</span>
            ) : null}
          </div>
        ) : null}

        {snippet !== undefined ? (
          <div className="hq-snip-row">
            <span className="hq-snip">{snippet}</span>
            {isDevice && timeLabel !== null ? <span className="hq-time">{timeLabel}</span> : null}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <section
      className="tq-pane hq-pane"
      aria-label="Host 与设备列表"
      data-testid="sidebar-host-queue"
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

      <div className="tq-list hq-list" role="list" aria-label="Host Agent 列表">
        {queue.totalCount === 0 && orphans.length === 0 ? (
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
            {queue.sections.map(section => (
              <div key={section.bucket} className={`hq-sec ${section.bucket}`}>
                <div className="tq-grp">
                  <span className={`hq-gdot ${section.bucket}`} aria-hidden="true" />
                  <span>{section.label}</span>
                  <span className="tq-gcnt">{section.items.length}</span>
                </div>
                <div className="hq-cards">{section.items.map(renderCard)}</div>
              </div>
            ))}

            {queue.idleItems.length > 0 ? (
              <div className="hq-sec idle">
                <div className="tq-grp">
                  <span className="hq-gdot idle" aria-hidden="true" />
                  <span>{queue.sections.length > 0 ? '其余设备' : '全部设备'}</span>
                  <span className="tq-gcnt">{queue.idleItems.length}</span>
                </div>
                <div className="hq-cards">{queue.idleItems.map(renderCard)}</div>
              </div>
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
