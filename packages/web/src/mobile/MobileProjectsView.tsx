import type { ChatSummary, DeviceSummary, Project } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { chatOwnerProject } from '../state/projects'
import { StatusDot } from '../ui'

export interface MobileProjectsViewProps {
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  onOpenProject: (project: Project) => void
}

/** Tab 2：项目列表页（顶部设备过滤芯片 + 单列项目卡片）。 */
export function MobileProjectsView(props: MobileProjectsViewProps): ReactNode {
  const [deviceFilter, setDeviceFilter] = useState<string>('all')
  const devMap = new Map(props.devices.map(d => [d.deviceId, d]))

  const visibleProjects =
    deviceFilter === 'all'
      ? props.projects
      : props.projects.filter(p => p.deviceId === deviceFilter)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="mobile-projects-view">
      <header className="m-appbar">
        <div className="m-appbar-title">
          <strong>项目</strong>
          <small>共 {props.projects.length} 个托管项目</small>
        </div>
      </header>

      <div className="m-scroll">
        <div className="m-chips" role="tablist" aria-label="按设备筛选项目">
          <button
            type="button"
            className={`m-chip${deviceFilter === 'all' ? ' active' : ''}`}
            onClick={() => setDeviceFilter('all')}
          >
            全部设备
          </button>
          {props.devices.map(d => (
            <button
              key={d.deviceId}
              type="button"
              className={`m-chip${deviceFilter === d.deviceId ? ' active' : ''}`}
              onClick={() => setDeviceFilter(d.deviceId)}
            >
              <StatusDot tone={d.status === 'online' ? 'ok' : 'off'} />
              <span>{d.hostname}</span>
            </button>
          ))}
        </div>

        {visibleProjects.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 40 }}>
            暂无项目，请在设备详情或桌面端添加项目目录。
          </div>
        ) : (
          visibleProjects.map(project => {
            const dev = devMap.get(project.deviceId)
            const chats = (props.chatsByDevice[project.deviceId] ?? []).filter(
              c =>
                !c.archived &&
                chatOwnerProject(props.projects, project.deviceId, c, dev?.home)?.path === project.path,
            )
            const name = project.path.split(/[\\/]/).filter(Boolean).pop() ?? project.path
            return (
              <button
                key={`${project.deviceId}:${project.path}`}
                type="button"
                className="m-card"
                onClick={() => props.onOpenProject(project)}
              >
                <div className="m-card-row">
                  <StatusDot tone={dev?.status === 'online' ? 'ok' : 'off'} />
                  <span className="m-card-title">{name}</span>
                  <span className="muted small">{chats.length} 对话</span>
                </div>
                <div className="m-card-meta">
                  <span>{dev?.hostname ?? project.deviceId}</span>
                  <span>·</span>
                  <span style={{ wordBreak: 'break-all' }}>{project.path}</span>
                </div>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
