import { useState, type ReactNode } from 'react'

import { formatMessageRelativeTime } from '../../copy'
import { Icon } from '../../icons'
import type { ActiveSelection, WorkspaceState } from '../../state/workspaceState'
import {
  isHostItemSelected,
  writeHostSeenSeq,
  type HostQueueItem,
  type HostQueueResult,
} from './hostAgentQueue'

export interface SidebarHostQueueProps {
  queue: HostQueueResult
  active: ActiveSelection
  workspaces?: Record<string, WorkspaceState>
  now: number
  onActivateDevice?: (deviceId: string) => void
  onActivateProject: (key: string) => void
  onSwitchToDevices?: () => void
}

function defaultSnippet(item: HostQueueItem): string | undefined {
  const s = item.summary
  if (s.previewText && s.previewText.trim().length > 0) return s.previewText
  if (item.offline) return '设备离线'
  if (item.isRunning) return '正在思考与调度控制面…'
  if (s.activeTasksCount > 0) return `${s.activeTasksCount} 个活跃任务托管中`
  if (s.enabledCronsCount > 0) return `${s.enabledCronsCount} 个定时巡检启用中`
  return undefined
}

/** 侧栏独立「Host」Tab 队列：按紧迫度分区呈现所有设备与项目的 Host Agent，空闲项默认折叠。 */
export function SidebarHostQueue({
  queue,
  active,
  workspaces,
  now,
  onActivateDevice,
  onActivateProject,
  onSwitchToDevices,
}: SidebarHostQueueProps): ReactNode {
  const [idleExpanded, setIdleExpanded] = useState(false)

  const activateItem = (item: HostQueueItem): void => {
    if (item.summary.lastSeq > 0) {
      writeHostSeenSeq(item.seenKey, item.summary.lastSeq)
    }
    if (item.scopeKind === 'device') {
      onActivateDevice?.(item.deviceId)
    } else if (item.projectKey !== undefined) {
      onActivateProject(item.projectKey)
    }
  }

  const renderCard = (item: HostQueueItem): ReactNode => {
    const selected = isHostItemSelected(item, active, workspaces)
    const s = item.summary
    const timeLabel = formatMessageRelativeTime(s.updatedAt, now)
    const snippet = defaultSnippet(item)
    const toneClass =
      item.bucket === 'action'
        ? ' urgent'
        : item.hasError
          ? ' err'
          : item.unread
            ? ' unread'
            : ''

    return (
      <div
        key={item.key}
        role="listitem"
        tabIndex={0}
        aria-current={selected ? 'true' : undefined}
        className={`hq-card${toneClass}${selected ? ' sel' : ''}${item.offline ? ' dis' : ''}`}
        data-testid={`host-queue-item-${item.scopeKind === 'device' ? item.deviceId : item.projectKey}`}
        title={
          item.scopeKind === 'project'
            ? `${item.name} (${item.device.hostname}) · ${item.projectPath ?? ''}`
            : `${item.name} · 设备级 Host Agent`
        }
        onClick={() => activateItem(item)}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            activateItem(item)
          }
        }}
      >
        <div className="hq-top">
          <Icon name={item.scopeKind === 'device' ? 'laptop' : 'agent'} className="hq-ico" />
          <span className="hq-name">
            {item.name}
            {item.duplicateName ? <small>@{item.device.hostname}</small> : null}
          </span>
          <span className="hq-scope">{item.scopeKind === 'device' ? '设备' : '项目'}</span>
          {timeLabel !== null ? <span className="hq-time">{timeLabel}</span> : null}
        </div>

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
          {s.activeTasksCount > 0 ? (
            <span className="hq-pill neutral">{s.activeTasksCount} 任务</span>
          ) : null}
          {s.enabledCronsCount > 0 ? (
            <span className="hq-pill neutral">{s.enabledCronsCount} 巡检</span>
          ) : null}
          {item.offline ? <span className="hq-pill neutral">离线</span> : null}
        </div>

        {snippet !== undefined ? <div className="hq-snip">{snippet}</div> : null}
      </div>
    )
  }

  return (
    <section className="tq-pane hq-pane" aria-label="Host Agent 调度队列" data-testid="sidebar-host-queue">
      <div className="tq-list hq-list" role="list" aria-label="Host Agent 列表">
        {queue.totalCount === 0 ? (
          <div className="tq-empty">
            <div>暂无在线 Host Agent</div>
            {onSwitchToDevices !== undefined ? (
              <button
                type="button"
                className="linkbtn tq-empty-link"
                onClick={onSwitchToDevices}
              >
                前往设备树查看项目
              </button>
            ) : null}
          </div>
        ) : (
          <>
            {queue.sections.length === 0 ? (
              <div className="hq-all-clear">
                <Icon name="check" className="ok" />
                <span>全部 Host Agent 均已响应，暂无待拍板或未读项</span>
              </div>
            ) : (
              queue.sections.map(section => (
                <div key={section.bucket} className={`hq-sec ${section.bucket}`}>
                  <div className="tq-grp">
                    <span className={`hq-gdot ${section.bucket}`} aria-hidden="true" />
                    <span>{section.label}</span>
                    <span className="tq-gcnt">{section.items.length}</span>
                  </div>
                  <div className="hq-cards">{section.items.map(renderCard)}</div>
                </div>
              ))
            )}

            {queue.idleItems.length > 0 ? (
              <div className="hq-idle-wrap">
                <button
                  type="button"
                  className="hq-idle-toggle"
                  aria-expanded={idleExpanded || queue.sections.length === 0}
                  onClick={() => setIdleExpanded(v => !v)}
                >
                  <Icon
                    name="chev"
                    className={`chev${idleExpanded || queue.sections.length === 0 ? ' open' : ''}`}
                  />
                  <span>
                    其余 {queue.idleItems.length} 个空闲 Host Agent
                  </span>
                </button>
                {idleExpanded || queue.sections.length === 0 ? (
                  <div className="hq-cards">{queue.idleItems.map(renderCard)}</div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}
