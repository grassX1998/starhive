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
import { RelativeTime } from '../RelativeTime'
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
  now?: number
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

function defaultSnippet(item: HostQueueItem): string {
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
    return item.projectCount > 0
      ? `${item.projectCount} 个项目 · 暂无活跃任务`
      : '尚无托管项目，点 + 打开文件夹'
  }
  return '暂无动态'
}

/** 侧栏「Host」Tab 统一列表：融合全量设备状态、设备运维快捷入口与按最后交互时间倒序排列的扁平列表。 */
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
    const hasDeviceActs = isDevice && (onOpenFolder !== undefined || onDeviceInfo !== undefined)
    const showRunning = !item.offline && item.isRunning
    const actionCount =
      s.pendingDecisionsCount + (s.unconfirmedTasksCount ?? 0) + s.pendingProposalsCount
    const actionParts: string[] = []
    if (s.pendingDecisionsCount > 0) actionParts.push(`${s.pendingDecisionsCount} 待拍板`)
    if ((s.unconfirmedTasksCount ?? 0) > 0) actionParts.push(`${s.unconfirmedTasksCount} 待确认`)
    if (s.pendingProposalsCount > 0) actionParts.push(`${s.pendingProposalsCount} 提案`)
    const actionTooltip = actionParts.join(' · ')
    const statusSlots: ReactNode[] = []
    if (item.hasError) {
      statusSlots.push(
        <span key="err" className="hq-ind err" title="运行异常" aria-label="异常">
          <Icon name="alert" />
        </span>,
      )
    }
    if (actionCount > 0) {
      statusSlots.push(
        <span
          key="action"
          className="hq-badge warn"
          title={actionTooltip}
          aria-label={actionTooltip}
        >
          {actionCount > 99 ? '99+' : actionCount}
        </span>,
      )
    }
    if (showRunning) {
      statusSlots.push(
        <span key="run" className="hq-ind run" title="思考中" aria-label="思考中">
          <span className="spin" aria-hidden="true" />
        </span>,
      )
    }
    if (item.unread) {
      statusSlots.push(
        <span key="unread" className="hq-dot unread" title="有新回复" aria-label="新回复" />,
      )
    }
    const visibleSlots = statusSlots.slice(0, 2)
    const hasBadges = visibleSlots.length > 0

    const cardTitleParts: string[] = isDevice
      ? [`${item.device.hostname} · ${deviceStatusText(item.device, connection, now ?? Date.now())}`]
      : [`${item.name} (${item.device.hostname}) · ${item.projectPath ?? ''}`]
    if (isDevice && item.projectCount > 0) cardTitleParts.push(`${item.projectCount} 项目`)
    if (s.activeTasksCount > 0) cardTitleParts.push(`${s.activeTasksCount} 任务`)
    if (s.enabledCronsCount > 0) cardTitleParts.push(`${s.enabledCronsCount} 定时任务`)
    if (actionTooltip !== '') cardTitleParts.push(actionTooltip)
    if (item.hasError) cardTitleParts.push('运行异常')
    if (showRunning) cardTitleParts.push('思考中')

    return (
      <div
        key={item.key}
        role="listitem"
        tabIndex={0}
        aria-current={selected ? 'true' : undefined}
        className={`hq-card${toneClass}${selected ? ' sel' : ''}${item.offline ? ' dis' : ''}`}
        data-testid={`host-queue-item-${isDevice ? item.deviceId : item.projectKey}`}
        title={cardTitleParts.join(' · ')}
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
          <span className="hq-avatar">
            {isDevice ? (
              <DeviceIcon device={item.device} connection={connection} surface="card" />
            ) : (
              <Icon name="agent" className="hq-ico" />
            )}
            {showRunning ? (
              <span className="hq-av-dot running" title="思考中" aria-hidden="true" />
            ) : !isDevice && item.offline ? (
              <span className="hq-av-dot offline" title="设备离线" aria-label="设备离线" />
            ) : null}
          </span>
          <span className="hq-name">
            {item.name}
            {item.duplicateName ? <small>@{item.device.hostname}</small> : null}
          </span>
          {!isDevice ? <span className="hq-scope">项目</span> : null}
          {isDevice ? (
            <>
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
              {item.hasSummary ? (
                <RelativeTime
                  timestamp={s.updatedAt}
                  variant="message"
                  {...(now !== undefined ? { now } : {})}
                  className={`hq-time${hasDeviceActs ? ' hide' : ''}`}
                />
              ) : null}
            </>
          ) : item.hasSummary ? (
            <RelativeTime
              timestamp={s.updatedAt}
              variant="message"
              {...(now !== undefined ? { now } : {})}
              className="hq-time"
            />
          ) : null}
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
          <span className="hq-snip">{snippet}</span>
          {hasBadges ? (
            <span className="hq-badges" data-testid={`host-status-slots-${isDevice ? item.deviceId : item.projectKey}`}>
              {visibleSlots}
            </span>
          ) : null}
        </div>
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
            {queue.items.length > 0 ? (
              <div className="hq-cards">{queue.items.map(renderCard)}</div>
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
