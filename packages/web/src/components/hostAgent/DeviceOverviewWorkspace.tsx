import {
  isHiddenSystemWorkspacePath,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentProjectOverview,
  type Project,
} from '@starhive/protocol'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import {
  APP_UI,
  DEVICE_NEEDS_UPDATE_TEXT,
  KIND_LABEL,
  PROJECT_UI,
  basename,
  deviceStatusText,
  folderEntryUnavailableText,
  formatGigabytes,
} from '../../copy'
import { Icon } from '../../icons'
import { keyForProject } from '../../state/workspaceState'
import { SessionStatusIcon } from '../chat/SessionStatusIcon'
import { DeviceIcon } from '../DeviceIcon'
import { RelativeTime } from '../RelativeTime'
import { formatDeviceOsLabel, formatDeviceVersion } from '../sidebar/devicesList'
import { DeviceManagedProjectsCard } from './DeviceManagedProjectsCard'
import styles from './DeviceOverview.module.css'
import type { HostDeviceOperations } from './hostDeviceTypes'
import hostStyles from './HostWorkspace.module.css'

export interface DeviceOverviewWorkspaceProps {
  device: DeviceSummary
  projects: readonly Project[]
  deviceChats?: readonly ChatSummary[]
  initialFocusProjectPath?: string | null
  sidebarVisible: boolean
  onShowSidebar: () => void
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
  onArchiveProjectChat?: (projectKey: string, chat: ChatSummary) => void
  deviceOps?: HostDeviceOperations
  onToast: (message: string) => void
}

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

function resolveChatProjectPath(chat: ChatSummary, managedPaths: readonly string[]): string {
  if (chat.projectPath !== undefined && chat.projectPath.trim() !== '') {
    return normalizePath(chat.projectPath)
  }
  const normCwd = normalizePath(chat.cwd)
  let best = ''
  for (const raw of managedPaths) {
    const norm = normalizePath(raw)
    if (normCwd === norm || normCwd.startsWith(`${norm}/`) || normCwd.startsWith(`${norm}\\`)) {
      if (norm.length > best.length) best = norm
    }
  }
  return best !== '' ? best : normCwd
}

/**
 * 纯设备 / 节点管理概览工作区（无 Host Agent 聊天栏）：
 * - 顶部状态与运维快捷条：在线/离线、系统/架构/版本、CPU/内存、更新/打开目录/运行命令/新建终端/设备信息；
 * - 左列：本机活跃任务列表（支持按托管项目聚焦筛选、进入任务与归档）；
 * - 右列：托管项目卡片（DeviceManagedProjectsCard）、目录建议与游离终端入口。
 */
export function DeviceOverviewWorkspace(props: DeviceOverviewWorkspaceProps): ReactNode {
  const { device, deviceOps: ops, onToast } = props
  const online = device.status === 'online'
  const canWrite = ops?.canWrite ?? true
  const metrics = online ? device.metrics : undefined

  const [focusedProjectPath, setFocusedProjectPath] = useState<string | null>(
    props.initialFocusProjectPath ?? null,
  )

  useEffect(() => {
    setFocusedProjectPath(props.initialFocusProjectPath ?? null)
  }, [device.deviceId, props.initialFocusProjectPath])

  const deviceProjects = useMemo(
    () => props.projects.filter(p => p.deviceId === device.deviceId),
    [props.projects, device.deviceId],
  )
  const managedPaths = useMemo(() => deviceProjects.map(p => p.path), [deviceProjects])

  const activeTasks = useMemo(() => {
    const list = (props.deviceChats ?? []).filter(chat => chat.archived !== true)
    return list
      .map(chat => ({
        chat,
        projectPath: resolveChatProjectPath(chat, managedPaths),
      }))
      .sort((a, b) => {
        const aWait = a.chat.pendingApprovals > 0 ? 1 : 0
        const bWait = b.chat.pendingApprovals > 0 ? 1 : 0
        if (aWait !== bWait) return bWait - aWait
        const aRun = a.chat.turnState === 'running' ? 1 : 0
        const bRun = b.chat.turnState === 'running' ? 1 : 0
        if (aRun !== bRun) return bRun - aRun
        const aMs = Date.parse(a.chat.updatedAt) || 0
        const bMs = Date.parse(b.chat.updatedAt) || 0
        return bMs - aMs
      })
  }, [managedPaths, props.deviceChats])

  const normFocused = focusedProjectPath !== null ? normalizePath(focusedProjectPath) : null
  const visibleTasks = useMemo(
    () =>
      normFocused === null
        ? activeTasks
        : activeTasks.filter(item => item.projectPath === normFocused),
    [activeTasks, normFocused],
  )

  const projectOverviews = useMemo<HostAgentProjectOverview[]>(() => {
    const byPath = new Map<string, { activeTasks: number; attention: number }>()
    for (const item of activeTasks) {
      const cur = byPath.get(item.projectPath) ?? { activeTasks: 0, attention: 0 }
      cur.activeTasks += 1
      if (item.chat.pendingApprovals > 0) cur.attention += 1
      byPath.set(item.projectPath, cur)
    }
    return managedPaths.map(rawPath => {
      const norm = normalizePath(rawPath)
      const stat = byPath.get(norm)
      return {
        projectPath: norm,
        hostId: '',
        activeTasks: stat?.activeTasks ?? 0,
        blockedDecisions: stat?.attention ?? 0,
        unconfirmedTasks: stat?.attention ?? 0,
        enabledCrons: 0,
      }
    })
  }, [activeTasks, managedPaths])

  const folderReason =
    ops !== undefined
      ? folderEntryUnavailableText(device, ops.connectionPhase)
      : !online
        ? '设备离线'
        : undefined

  const handleOpenFolder = (): void => {
    if (folderReason !== undefined) {
      ops?.onUnsupported?.(
        folderReason === DEVICE_NEEDS_UPDATE_TEXT
          ? APP_UI.deviceOutdatedFolder(device.hostname)
          : folderReason,
      )
      return
    }
    ops?.onOpenFolder?.()
  }

  const handleOpenTask = (chat: ChatSummary, projectPath: string): void => {
    if (projectPath !== '' && isHiddenSystemWorkspacePath(projectPath)) {
      if (props.onOpenProjectChat !== undefined) {
        props.onOpenProjectChat(keyForProject({ deviceId: device.deviceId, path: projectPath }), chat.chatId)
      } else {
        onToast('当前任务属于隐藏系统工作区，暂无法直接打开')
      }
      return
    }
    const matched = deviceProjects.find(p => normalizePath(p.path) === projectPath)
    if (matched !== undefined && props.onOpenProjectChat !== undefined) {
      props.onOpenProjectChat(keyForProject(matched), chat.chatId)
    } else if (projectPath !== '' && props.onOpenProject !== undefined) {
      props.onOpenProject(projectPath, device.deviceId)
    } else {
      onToast(`未找到对应的托管项目：${projectPath || chat.chatId}`)
    }
  }

  const handleArchiveTask = (chat: ChatSummary, projectPath: string): void => {
    const matched = deviceProjects.find(p => normalizePath(p.path) === projectPath)
    if (matched !== undefined && props.onArchiveProjectChat !== undefined) {
      props.onArchiveProjectChat(keyForProject(matched), chat)
    }
  }

  const versionText = formatDeviceVersion(device.version)
  const osLabel = formatDeviceOsLabel(device.os)

  return (
    <main className={styles.deviceShell} data-testid="device-overview-workspace">
      <div className={styles.deviceTopBar} data-testid="device-overview-top-bar">
        {!props.sidebarVisible ? (
          <>
            <button
              type="button"
              className={styles.deviceIconBtn}
              aria-label="展开侧栏"
              title="展开左侧导航栏"
              data-testid="device-overview-expand-sidebar"
              onClick={props.onShowSidebar}
            >
              <Icon name="expand" />
            </button>
            <span className={styles.deviceBarDivider} aria-hidden="true" />
          </>
        ) : null}

        <div className={styles.deviceTopBarTitle} data-testid="device-overview-title">
          <DeviceIcon device={device} connection={ops?.connectionPhase ?? 'open'} surface="card" />
          <span className={styles.deviceTopBarTitleText}>
            {device.hostname} · 设备 / 节点管理
          </span>
          <span
            className={`${styles.deviceOverviewStatusPill} ${!online ? styles.deviceOverviewStatusPillOffline : ''}`}
          >
            {online ? '在线' : '离线'}
          </span>
        </div>
      </div>

      <div className={styles.deviceContentHost}>
        <div className={styles.deviceContentScroll}>
          <div className={styles.deviceOverviewRoot}>
            <section className={styles.deviceOverviewHero} data-testid="device-overview-hero">
              <div className={styles.deviceOverviewHeroTop}>
                <div className={styles.deviceOverviewTitleWrap}>
                  <h2 className={styles.deviceOverviewTitle}>
                    <span>{device.hostname}</span>
                    <span
                      className={`${styles.deviceOverviewStatusPill} ${!online ? styles.deviceOverviewStatusPillOffline : ''}`}
                    >
                      {online ? '设备在线' : '设备离线'}
                    </span>
                  </h2>
                </div>

                {ops !== undefined ? (
                  <div className={hostStyles.actionRow}>
                    {online && ops.availableVersion !== undefined && ops.onDeviceUpdate !== undefined ? (
                      <button
                        type="button"
                        className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnPri}`}
                        disabled={!canWrite || ops.gatewayUpdating === true}
                        onClick={() => ops.onDeviceUpdate?.(ops.availableVersion!)}
                      >
                        <Icon name="up" />
                        <span>更新到 {ops.availableVersion}</span>
                      </button>
                    ) : null}
                    {ops.onOpenFolder !== undefined ? (
                      <button
                        type="button"
                        className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                        disabled={!online}
                        title={folderReason ?? PROJECT_UI.folderTooltip}
                        onClick={handleOpenFolder}
                      >
                        <Icon name="folder" />
                        <span>{PROJECT_UI.openFolder}</span>
                      </button>
                    ) : null}
                    {ops.onRunCommand !== undefined ? (
                      <button
                        type="button"
                        className={`${hostStyles.btn} ${hostStyles.btnXs}`}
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
                        className={`${hostStyles.btn} ${hostStyles.btnXs}`}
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
                        className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                        data-testid="device-overview-device-info"
                        onClick={ops.onDeviceInfo}
                      >
                        <Icon name="info" />
                        <span>设备信息</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              <div className={styles.deviceOverviewGovRow} data-testid="device-overview-meta">
                <div className={styles.deviceOverviewGovItems}>
                  {ops !== undefined ? (
                    <span>{deviceStatusText(device, ops.connectionPhase, ops.now)}</span>
                  ) : null}
                  <span>
                    {ops !== undefined ? '· ' : ''}
                    {osLabel} ({device.arch})
                  </span>
                  {versionText !== '' ? <span>· 版本 {versionText}</span> : null}
                  {metrics !== undefined ? (
                    <span>
                      · CPU{' '}
                      {metrics.cpuPercent !== undefined
                        ? `${metrics.cpuPercent.toFixed(1)}%`
                        : metrics.cpuLoad.load1.toFixed(2)}{' '}
                      · 内存 {formatGigabytes(metrics.mem.usedBytes)}/
                      {formatGigabytes(metrics.mem.totalBytes)}
                    </span>
                  ) : null}
                  <span>· 托管项目 {deviceProjects.length}</span>
                  <span>· 活跃任务 {activeTasks.length}</span>
                </div>
              </div>
            </section>

            {!online ? (
              <div
                className={hostStyles.overviewNotice}
                role="status"
                data-testid="device-overview-offline-notice"
              >
                <span>
                  设备当前离线，无法启动工作区或终端；你仍可在上方打开设备信息进行重命名或移除。
                </span>
              </div>
            ) : null}

            <div className={styles.deviceOverviewColumns} data-testid="device-overview-columns">
              <div className={styles.deviceOverviewColStack} data-testid="device-overview-primary-col">
                <div className={hostStyles.card} data-testid="device-active-tasks-card">
                  <div className={hostStyles.cardHead}>
                    <span>本机活跃任务（{visibleTasks.length}）</span>
                    {normFocused !== null ? (
                      <button
                        type="button"
                        className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnGhost}`}
                        onClick={() => setFocusedProjectPath(null)}
                      >
                        筛选：{basename(normFocused)} · 清除
                      </button>
                    ) : null}
                  </div>

                  {visibleTasks.length === 0 ? (
                    <div className={hostStyles.emptyCard}>
                      {normFocused !== null
                        ? `项目「${basename(normFocused)}」当前暂无活跃任务。`
                        : '当前设备暂无活跃任务，可在右侧托管项目中新建任务或通过 Scenario Bot 下发。'}
                    </div>
                  ) : (
                    <div className={styles.deviceOverviewCronList}>
                      {visibleTasks.map(({ chat, projectPath }) => {
                        const title = chat.title?.trim() || KIND_LABEL[chat.engine]
                        const projLabel = projectPath !== '' ? basename(projectPath) : ''
                        const hasProject = deviceProjects.some(
                          p => normalizePath(p.path) === projectPath,
                        )
                        return (
                          <div
                            key={chat.chatId}
                            className={styles.deviceOverviewCronRow}
                            data-testid={`device-active-task-${chat.chatId}`}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 8,
                                minWidth: 0,
                                flex: 1,
                              }}
                            >
                              <SessionStatusIcon chat={chat} />
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div className={styles.deviceOverviewCronName} title={title}>
                                  {title}
                                </div>
                                <div
                                  style={{
                                    fontSize: 11,
                                    color: 'var(--muted)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 6,
                                    flexWrap: 'wrap',
                                  }}
                                >
                                  {projLabel !== '' ? <span>{projLabel}</span> : null}
                                  {chat.worktree?.branch !== undefined ? (
                                    <span>· {chat.worktree.branch}</span>
                                  ) : null}
                                  <span>· {KIND_LABEL[chat.engine]}</span>
                                  {chat.updatedAt !== '' ? (
                                    <>
                                      <span>·</span>
                                      <RelativeTime
                                        timestamp={chat.updatedAt}
                                        variant="message"
                                        {...(ops?.now !== undefined ? { now: ops.now } : {})}
                                      />
                                    </>
                                  ) : null}
                                </div>
                              </div>
                            </div>

                            <div className={hostStyles.actionRow} style={{ flexShrink: 0 }}>
                              {chat.pendingApprovals > 0 ? (
                                <span className={`${hostStyles.pill} ${hostStyles.pillWarn}`}>
                                  {chat.pendingApprovals} 待审批
                                </span>
                              ) : null}
                              <button
                                type="button"
                                className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                                disabled={!online}
                                onClick={() => handleOpenTask(chat, projectPath)}
                              >
                                进入
                              </button>
                              {hasProject && props.onArchiveProjectChat !== undefined ? (
                                <button
                                  type="button"
                                  className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnGhost}`}
                                  disabled={!online || !canWrite}
                                  onClick={() => handleArchiveTask(chat, projectPath)}
                                >
                                  归档
                                </button>
                              ) : null}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div className={styles.deviceOverviewColStack} data-testid="device-overview-secondary-col">
                <DeviceManagedProjectsCard
                  deviceId={device.deviceId}
                  device={device}
                  {...(device.home !== undefined ? { deviceHome: device.home } : {})}
                  deviceOnline={online}
                  isDeviceScope
                  managedProjects={managedPaths}
                  projectOverviews={projectOverviews}
                  focusedProjectPath={focusedProjectPath}
                  {...(ops !== undefined ? { deviceOps: ops } : {})}
                  onSelectProjectFilter={setFocusedProjectPath}
                  {...(props.onOpenProject !== undefined
                    ? { onEnterProject: (path: string) => props.onOpenProject?.(path, device.deviceId) }
                    : {})}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  )
}
