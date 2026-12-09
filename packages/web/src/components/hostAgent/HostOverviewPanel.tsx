import type {
  DeviceSummary,
  HostAgentPendingDecision,
  HostAgentProjectOverview,
  HostAgentScope,
  HostAgentTaskConfirmation,
  HostProposal,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'
import { useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'

import {
  APP_UI,
  DEVICE_NEEDS_UPDATE_TEXT,
  PROJECT_UI,
  basename,
  deviceStatusText,
  folderEntryUnavailableText,
  formatGigabytes,
  sessionDisplayName,
  sessionDisplayNames,
  type ConnectionPhase,
} from '../../copy'
import { Icon } from '../../icons'
import { projectHintKey } from '../../state/persistence'
import { projectKey, type ProjectSuggestion } from '../../state/projects'
import { ProjectStatusDot, type ProjectMark } from '../ProjectStatusDot'
import styles from './HostWorkspace.module.css'

export type HostCanvasTabId =
  | 'overview'
  | 'memory'
  | 'crons'
  | 'file'
  | `cron:${string}`
  | `proposal:${string}`
  | `task:${string}`

export interface HostDeviceOperations {
  connectionPhase: ConnectionPhase
  canWrite: boolean
  now: number
  availableVersion?: string
  update?: UpdateRecord
  ackedUpdate?: boolean
  gatewayUpdating?: boolean
  projectMarks?: Record<string, ProjectMark[]>
  suggestions?: readonly ProjectSuggestion[]
  dismissedHints?: readonly string[]
  looseSessions?: readonly SessionInfo[]
  onOpenFolder?: () => void
  onAddProject?: (path: string) => void
  onDismissSuggestion?: (path: string) => void
  onStartTaskDraft?: (projectKey: string) => void
  onProjectMenu?: (event: ReactMouseEvent, projectKey: string) => void
  onDeviceInfo?: () => void
  onDeviceUpdate?: (version: string) => void
  onNewSession?: () => void
  onRunCommand?: () => void
  onActivateLoose?: (session: SessionInfo) => void
  onUnsupported?: (message: string) => void
}

export interface HostOverviewPanelProps {
  projectName: string
  deviceId: string
  device?: DeviceSummary
  deviceHome?: string
  deviceOnline: boolean
  unsupported?: boolean
  scope: HostAgentScope
  managedProjects?: readonly string[]
  projectOverviews?: readonly HostAgentProjectOverview[]
  focusedProjectPath?: string | null
  decisions: readonly HostAgentPendingDecision[]
  pendingConfirmations: readonly HostAgentTaskConfirmation[]
  pendingProposals: readonly HostProposal[]
  enabledCrons: number
  deviceOps?: HostDeviceOperations
  onSelectProjectFilter?: (projectPath: string | null) => void
  onEnterProject?: (projectPath: string) => void
  onSelectTab: (tab: HostCanvasTabId) => void
  onOpenGovernance: () => void
  onOpenUpdates?: () => void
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

/** 设备态势总览画布：设备状态与运维操作 + 核心指标 + 托管项目工作台 + 目录建议与游离终端。 */
export function HostOverviewPanel(props: HostOverviewPanelProps): ReactNode {
  const [looseOpen, setLooseOpen] = useState(false)
  const ops = props.deviceOps
  const isDeviceScope = props.scope.kind === 'device'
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
        pendingProposals: ov?.pendingProposals ?? 0,
        enabledCrons: ov?.enabledCrons ?? 0,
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

  const metrics = online ? device?.metrics : undefined
  const normFocused =
    props.focusedProjectPath !== undefined && props.focusedProjectPath !== null
      ? normalizePath(props.focusedProjectPath)
      : null

  return (
    <div className={styles.docShell} data-testid="host-canvas-overview">
      <div className={styles.docHead}>
        <div>
          <h2 className={styles.docTitle}>
            {props.projectName} · {isDeviceScope ? '设备态势总览' : '态势总览'}
          </h2>
          <div className={styles.docSub}>
            {device !== undefined && ops !== undefined ? (
              <>
                <span>{deviceStatusText(device, ops.connectionPhase, ops.now)}</span>
                <span>· 版本 {device.version}</span>
                {metrics !== undefined ? (
                  <span>
                    · CPU {metrics.cpuLoad.load1.toFixed(2)} · 内存{' '}
                    {formatGigabytes(metrics.mem.usedBytes)}/{formatGigabytes(metrics.mem.totalBytes)}
                  </span>
                ) : null}
              </>
            ) : (
              <span>一屏统筹本机全部托管项目、并行子任务、待确认回复与定时任务提案</span>
            )}
          </div>
        </div>

        {isDeviceScope && ops !== undefined ? (
          <div className={styles.actionRow}>
            {online && ops.availableVersion !== undefined && ops.onDeviceUpdate !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
                disabled={!canWrite || ops.gatewayUpdating === true}
                onClick={() => ops.onDeviceUpdate?.(ops.availableVersion!)}
              >
                <Icon name="up" />
                <span>更新到 {ops.availableVersion}</span>
              </button>
            ) : null}
            {ops.onRunCommand !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs}`}
                disabled={!online || !canWrite}
                onClick={ops.onRunCommand}
              >
                <Icon name="run" />
                <span>运行命令</span>
              </button>
            ) : null}
            {ops.onNewSession !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs}`}
                disabled={!online || !canWrite}
                onClick={ops.onNewSession}
              >
                <Icon name="shell" />
                <span>新建终端</span>
              </button>
            ) : null}
            {ops.onDeviceInfo !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs}`}
                data-testid="host-overview-device-info"
                onClick={ops.onDeviceInfo}
              >
                <Icon name="info" />
                <span>设备信息</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {isDeviceScope && !online ? (
        <div className={styles.overviewNotice} role="status" data-testid="host-overview-offline-notice">
          <span>
            设备当前离线，无法与 Host Agent 对话或启动工作区；你仍可在上方打开设备信息进行重命名或移除。
          </span>
        </div>
      ) : isDeviceScope && props.unsupported === true ? (
        <div className={styles.overviewNotice} role="status">
          <span>当前设备版本尚未支持 Host Agent，升级后可启用对话与自动化总控；托管项目工作区可正常进入。</span>
          {props.onOpenUpdates !== undefined ? (
            <button type="button" className={`${styles.btn} ${styles.btnXs}`} onClick={props.onOpenUpdates}>
              查看更新
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={styles.overviewGrid}>
        <div className={styles.docSec}>
          <h4 className={styles.docSecTitle}>待确认 / 阻塞</h4>
          <div
            className={`${styles.overviewBig} ${props.decisions.length + props.pendingConfirmations.length > 0 ? styles.kpiWarn : ''}`}
          >
            {Math.max(props.decisions.length, props.pendingConfirmations.length)}
          </div>
          <div className={styles.overviewHint}>可在左侧锚点条或总控面板一键回复</div>
        </div>
        <div className={styles.docSec}>
          <h4 className={styles.docSecTitle}>待审自动化提案</h4>
          <div className={styles.overviewBig}>{props.pendingProposals.length}</div>
          <div className={styles.overviewHint}>点选提案可在此展开完整 Markdown 方案</div>
        </div>
        <div className={styles.docSec}>
          <h4 className={styles.docSecTitle}>启用中的定时任务</h4>
          <div className={`${styles.overviewBig} ${props.enabledCrons > 0 ? styles.kpiOk : ''}`}>
            {props.enabledCrons}
          </div>
          <div className={styles.overviewHint}>覆盖本机与各托管项目，提案先行</div>
        </div>
      </div>

      {isDeviceScope || mergedProjects.length > 0 ? (
        <div className={styles.docSec} data-testid="host-overview-projects">
          <div className={styles.projSecHead}>
            <h4 className={styles.docSecTitle} style={{ margin: 0 }}>
              托管项目工作台（{mergedProjects.length}）
            </h4>
            {isDeviceScope && ops?.onOpenFolder !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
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
            <div className={styles.projEmpty}>
              <span>{online ? PROJECT_UI.noProjects : '设备离线且暂无已注册的托管项目。'}</span>
              {online && ops?.onOpenFolder !== undefined ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnXs}`}
                  onClick={handleOpenFolderClick}
                >
                  <Icon name="plus" />
                  <span>{PROJECT_UI.openFolder}</span>
                </button>
              ) : null}
            </div>
          ) : (
            <div className={styles.projMatrix}>
              {mergedProjects.map(item => {
                const name = basename(item.path)
                const isFocused = normFocused === item.path
                const marks = ops?.projectMarks?.[item.projectKey] ?? []
                return (
                  <div
                    key={item.path}
                    className={`${styles.projCard} ${isFocused ? styles.projCardFocused : ''}`}
                    data-testid={`host-project-card-${name}`}
                    onContextMenu={
                      ops?.onProjectMenu !== undefined
                        ? event => ops.onProjectMenu?.(event, item.projectKey)
                        : undefined
                    }
                  >
                    <div className={styles.projCardTop}>
                      <div className={styles.projCardTitleWrap}>
                        <span className={styles.projCardName} title={item.path}>
                          <Icon name="project" />
                          <span>{name}</span>
                        </span>
                        <span className={styles.projCardPath} title={item.path}>
                          {homeRelative(item.path, props.deviceHome)}
                        </span>
                      </div>
                      <div className={styles.projCardRight}>
                        {marks.length > 0 ? <ProjectStatusDot marks={marks} /> : null}
                        {ops?.onProjectMenu !== undefined ? (
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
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

                    <div className={styles.projCardStats}>
                      <span>任务 {item.activeTasks}</span>
                      <span className={item.attention > 0 ? styles.kpiWarn : undefined}>
                        · 待确认 {item.attention}
                      </span>
                      <span>· 提案 {item.pendingProposals}</span>
                      <span>· 定时任务 {item.enabledCrons}</span>
                    </div>

                    <div className={styles.projCardActs}>
                      {props.onSelectProjectFilter !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs} ${isFocused ? styles.btnPri : ''}`}
                          onClick={() => props.onSelectProjectFilter?.(isFocused ? null : item.path)}
                        >
                          {isFocused ? '已聚焦' : '聚焦筛选'}
                        </button>
                      ) : null}
                      {props.onEnterProject !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs}`}
                          disabled={!online}
                          onClick={() => props.onEnterProject?.(item.path)}
                        >
                          进入工作区 ↗
                        </button>
                      ) : null}
                      {ops?.onStartTaskDraft !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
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
            <div className={styles.suggestionList}>
              {visibleSuggestions.map(suggestion => (
                <div key={suggestion.path} className={styles.suggestionRow}>
                  <Icon name="search" />
                  <span className={styles.suggestionText} title={suggestion.path}>
                    {PROJECT_UI.discover(suggestion.sessionCount, folderName(suggestion.path))}{' '}
                    <code className={styles.codeInline}>
                      {homeRelative(suggestion.path, props.deviceHome)}
                    </code>
                  </span>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
                    disabled={!online}
                    onClick={() => ops.onAddProject?.(suggestion.path)}
                  >
                    {PROJECT_UI.addAsProject}
                  </button>
                  {ops.onDismissSuggestion !== undefined ? (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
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

      {isDeviceScope && looseSessions.length > 0 && ops?.onActivateLoose !== undefined ? (
        <div className={styles.docSec} data-testid="host-overview-loose-sessions">
          <button
            type="button"
            className={styles.looseToggle}
            aria-expanded={looseOpen}
            onClick={() => setLooseOpen(open => !open)}
          >
            <Icon name="chev" className={`chev${looseOpen ? ' open' : ''}`} />
            <span>{PROJECT_UI.otherSessions(looseSessions.length)}</span>
          </button>
          {looseOpen ? (
            <div className={styles.looseList}>
              {looseSessions.map(session => {
                const label = looseLabels.get(session.name) ?? sessionDisplayName(session)
                return (
                  <button
                    key={session.name}
                    type="button"
                    className={styles.looseRow}
                    disabled={!online}
                    title={session.cwd}
                    onClick={() => ops.onActivateLoose?.(session)}
                  >
                    <Icon name={session.kind} />
                    <span className={styles.looseName}>{label}</span>
                    <span className={styles.looseCwd}>{homeRelative(session.cwd, props.deviceHome)}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className={styles.docSec}>
        <h4 className={styles.docSecTitle}>快捷入口</h4>
        <div className={styles.actionRow} style={{ marginTop: 6 }}>
          {props.pendingProposals[0] !== undefined ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPri}`}
              onClick={() => props.onSelectTab(`proposal:${props.pendingProposals[0]!.id}`)}
            >
              审阅最新提案
            </button>
          ) : null}
          <button type="button" className={styles.btn} onClick={() => props.onSelectTab('memory')}>
            编辑分层长期记忆
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={() => {
              props.onOpenGovernance()
              props.onSelectTab('crons')
            }}
          >
            配置定时任务与上下文压缩
          </button>
        </div>
      </div>
    </div>
  )
}
