import type { DeviceSummary, HostAgentProjectOverview } from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import {
  APP_UI,
  DEVICE_NEEDS_UPDATE_TEXT,
  PROJECT_UI,
  basename,
  folderEntryUnavailableText,
  sessionDisplayName,
  sessionDisplayNames,
} from '../../../copy'
import { Icon } from '../../../icons'
import { projectHintKey } from '../../../state/persistence'
import { projectKey } from '../../../state/projects'
import type { HostDeviceOperations } from '../../hostAgent/HostOverviewPanel'
import hostStyles from '../../hostAgent/HostWorkspace.module.css'
import { ProjectStatusDot } from '../../ProjectStatusDot'

export interface DeviceManagedProjectsCardProps {
  deviceId: string
  device?: DeviceSummary
  deviceHome?: string
  deviceOnline: boolean
  isDeviceScope: boolean
  managedProjects?: readonly string[]
  projectOverviews?: readonly HostAgentProjectOverview[]
  focusedProjectPath?: string | null
  deviceOps?: HostDeviceOperations
  onSelectProjectFilter?: (projectPath: string | null) => void
  onEnterProject?: (projectPath: string) => void
}

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

function folderName(path: string): string {
  return path === '/' ? '/' : (path.split('/').pop() ?? path)
}

function homeRelative(path: string, home: string | undefined): string {
  if (home === undefined || home === '/' || home === '') return path
  if (path === home) return '~'
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/**
 * 从原 HostOverviewPanel 拆出的托管项目工作台卡片：
 * - 托管项目网格、状态点、聚焦筛选、进入工作区、`+ 任务`；
 * - 目录建议列表（添加为项目 / 忽略）；
 * - 可折叠游离终端列表。
 */
export function DeviceManagedProjectsCard(props: DeviceManagedProjectsCardProps): ReactNode {
  const [looseOpen, setLooseOpen] = useState(false)
  const ops = props.deviceOps
  const device = props.device
  const online = props.deviceOnline
  const canWrite = ops?.canWrite ?? true

  const folderReason =
    device !== undefined && ops !== undefined
      ? folderEntryUnavailableText(device, ops.connectionPhase)
      : !online
        ? '设备离线'
        : undefined

  const mergedProjects = useMemo(() => {
    const overviewMap = new Map<string, HostAgentProjectOverview>()
    for (const item of props.projectOverviews ?? []) {
      overviewMap.set(normalizePath(item.projectPath), item)
    }
    const orderedPaths: string[] = []
    const seen = new Set<string>()
    for (const p of props.managedProjects ?? []) {
      const norm = normalizePath(p)
      if (!seen.has(norm)) {
        seen.add(norm)
        orderedPaths.push(norm)
      }
    }
    for (const item of props.projectOverviews ?? []) {
      const norm = normalizePath(item.projectPath)
      if (!seen.has(norm)) {
        seen.add(norm)
        orderedPaths.push(norm)
      }
    }
    return orderedPaths.map(path => {
      const ov = overviewMap.get(path)
      return {
        path,
        projectKey: projectKey(props.deviceId, path),
        activeTasks: ov?.activeTasks ?? 0,
        attention: ov?.unconfirmedTasks ?? ov?.blockedDecisions ?? 0,
      }
    })
  }, [props.deviceId, props.managedProjects, props.projectOverviews])

  const visibleSuggestions = useMemo(() => {
    const dismissed = ops?.dismissedHints ?? []
    return (ops?.suggestions ?? []).filter(
      s => !dismissed.includes(projectHintKey(props.deviceId, s.path)),
    )
  }, [ops?.dismissedHints, ops?.suggestions, props.deviceId])

  const looseSessions = ops?.looseSessions ?? []
  const looseLabels = useMemo(() => sessionDisplayNames([...looseSessions]), [looseSessions])

  const handleOpenFolderClick = (): void => {
    if (folderReason !== undefined && device !== undefined) {
      ops?.onUnsupported?.(
        folderReason === DEVICE_NEEDS_UPDATE_TEXT
          ? APP_UI.deviceOutdatedFolder(device.hostname)
          : folderReason,
      )
      return
    }
    ops?.onOpenFolder?.()
  }

  const normFocused =
    props.focusedProjectPath !== undefined && props.focusedProjectPath !== null
      ? normalizePath(props.focusedProjectPath)
      : null

  return (
    <>
      {props.isDeviceScope || mergedProjects.length > 0 ? (
        <div className={hostStyles.docSec} data-testid="host-overview-projects">
          <div className={hostStyles.projSecHead}>
            <h4 className={hostStyles.docSecTitle} style={{ margin: 0 }}>
              托管项目工作台（{mergedProjects.length}）
            </h4>
            {props.isDeviceScope && ops?.onOpenFolder !== undefined ? (
              <button
                type="button"
                className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnPri}`}
                data-testid="host-overview-add-project"
                disabled={!online}
                title={folderReason ?? PROJECT_UI.folderTooltip}
                onClick={handleOpenFolderClick}
              >
                <Icon name="plus" />
                <span>{PROJECT_UI.openFolder}</span>
              </button>
            ) : null}
          </div>

          {mergedProjects.length === 0 ? (
            <div className={hostStyles.projEmpty}>
              <span>{online ? PROJECT_UI.noProjects : '设备离线且暂无已注册的托管项目。'}</span>
              {online && ops?.onOpenFolder !== undefined ? (
                <button
                  type="button"
                  className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                  onClick={handleOpenFolderClick}
                >
                  <Icon name="plus" />
                  <span>{PROJECT_UI.openFolder}</span>
                </button>
              ) : null}
            </div>
          ) : (
            <div className={hostStyles.projMatrix}>
              {mergedProjects.map(item => {
                const name = basename(item.path)
                const isFocused = normFocused === item.path
                const marks = ops?.projectMarks?.[item.projectKey] ?? []
                return (
                  <div
                    key={item.path}
                    className={`${hostStyles.projCard} ${isFocused ? hostStyles.projCardFocused : ''}`}
                    data-testid={`host-project-card-${name}`}
                    onContextMenu={
                      ops?.onProjectMenu !== undefined
                        ? event => ops.onProjectMenu?.(event, item.projectKey)
                        : undefined
                    }
                  >
                    <div className={hostStyles.projCardTop}>
                      <div className={hostStyles.projCardTitleWrap}>
                        <span className={hostStyles.projCardName} title={item.path}>
                          <Icon name="project" />
                          <span>{name}</span>
                        </span>
                        <span className={hostStyles.projCardPath} title={item.path}>
                          {homeRelative(item.path, props.deviceHome)}
                        </span>
                      </div>
                      <div className={hostStyles.projCardRight}>
                        {marks.length > 0 ? <ProjectStatusDot marks={marks} /> : null}
                        {ops?.onProjectMenu !== undefined ? (
                          <button
                            type="button"
                            className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnGhost}`}
                            aria-label={`${name} 的项目操作`}
                            title={PROJECT_UI.projectMenu}
                            onClick={event => {
                              event.stopPropagation()
                              ops.onProjectMenu?.(event, item.projectKey)
                            }}
                          >
                            ···
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <div className={hostStyles.projCardStats}>
                      <span>任务 {item.activeTasks}</span>
                      <span className={item.attention > 0 ? hostStyles.kpiWarn : undefined}>
                        · 待确认 {item.attention}
                      </span>
                    </div>

                    <div className={hostStyles.projCardActs}>
                      {props.onSelectProjectFilter !== undefined ? (
                        <button
                          type="button"
                          className={`${hostStyles.btn} ${hostStyles.btnXs} ${isFocused ? hostStyles.btnPri : ''}`}
                          onClick={() => props.onSelectProjectFilter?.(isFocused ? null : item.path)}
                        >
                          {isFocused ? '已聚焦' : '聚焦筛选'}
                        </button>
                      ) : null}
                      {props.onEnterProject !== undefined ? (
                        <button
                          type="button"
                          className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                          disabled={!online}
                          onClick={() => props.onEnterProject?.(item.path)}
                        >
                          进入工作区 ↗
                        </button>
                      ) : null}
                      {ops?.onStartTaskDraft !== undefined ? (
                        <button
                          type="button"
                          className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnGhost}`}
                          style={{ marginLeft: 'auto' }}
                          disabled={!online || !canWrite}
                          onClick={() => ops.onStartTaskDraft?.(item.projectKey)}
                        >
                          + 任务
                        </button>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {visibleSuggestions.length > 0 && ops?.onAddProject !== undefined ? (
            <div className={hostStyles.suggestionList}>
              {visibleSuggestions.map(suggestion => (
                <div key={suggestion.path} className={hostStyles.suggestionRow}>
                  <Icon name="search" />
                  <span className={hostStyles.suggestionText} title={suggestion.path}>
                    {PROJECT_UI.discover(suggestion.sessionCount, folderName(suggestion.path))}{' '}
                    <code className={hostStyles.codeInline}>
                      {homeRelative(suggestion.path, props.deviceHome)}
                    </code>
                  </span>
                  <button
                    type="button"
                    className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnPri}`}
                    disabled={!online}
                    onClick={() => ops.onAddProject?.(suggestion.path)}
                  >
                    {PROJECT_UI.addAsProject}
                  </button>
                  {ops.onDismissSuggestion !== undefined ? (
                    <button
                      type="button"
                      className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnGhost}`}
                      aria-label={PROJECT_UI.dismissSuggestion}
                      onClick={() => ops.onDismissSuggestion?.(suggestion.path)}
                    >
                      <Icon name="x" />
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {props.isDeviceScope && looseSessions.length > 0 && ops?.onActivateLoose !== undefined ? (
        <div className={hostStyles.docSec} data-testid="host-overview-loose-sessions">
          <button
            type="button"
            className={hostStyles.looseToggle}
            aria-expanded={looseOpen}
            onClick={() => setLooseOpen(open => !open)}
          >
            <Icon name="chev" className={`chev${looseOpen ? ' open' : ''}`} />
            <span>{PROJECT_UI.otherSessions(looseSessions.length)}</span>
          </button>
          {looseOpen ? (
            <div className={hostStyles.looseList}>
              {looseSessions.map(session => {
                const label = looseLabels.get(session.name) ?? sessionDisplayName(session)
                return (
                  <button
                    key={session.name}
                    type="button"
                    className={hostStyles.looseRow}
                    disabled={!online}
                    title={session.cwd}
                    onClick={() => ops.onActivateLoose?.(session)}
                  >
                    <Icon name={session.kind} />
                    <span className={hostStyles.looseName}>{label}</span>
                    <span className={hostStyles.looseCwd}>{homeRelative(session.cwd, props.deviceHome)}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
