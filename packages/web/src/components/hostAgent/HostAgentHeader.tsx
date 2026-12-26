import type { DeviceSummary, HostAgentDeviceOverview } from '@starhive/protocol'
import { useEffect, useState, type ReactNode, type Ref } from 'react'

import { APP_UI, DEVICE_NEEDS_UPDATE_TEXT, PROJECT_UI, folderEntryUnavailableText } from '../../copy'
import { Icon } from '../../icons'
import { BotDefaultEnginePicker, type BotDefaultEnginePickerProps } from './BotDefaultEnginePicker'
import { ClusterDevicesPanel } from './ClusterDevicesPopover'
import type { HostDeviceOperations } from './hostDeviceTypes'
import styles from './HostAgentView.module.css'

export interface HostAgentHeaderProps {
  variant: 'column' | 'page'
  title: string
  device?: DeviceSummary
  deviceOps?: HostDeviceOperations
  sidebarVisible?: boolean
  onShowSidebar?: () => void
  isRunning: boolean
  ready: boolean
  unsupported: boolean
  menuOpen: boolean
  onToggleMenu: () => void
  onCloseMenu: () => void
  menuRef: Ref<HTMLDivElement>
  enabledCronsCount?: number
  cronsCount?: number
  clusterDevices?: readonly HostAgentDeviceOverview[]
  defaultEnginePicker?: BotDefaultEnginePickerProps
  onOpenCrons?: () => void
}

/** Host Agent 顶部标题栏与治理快捷菜单（定时任务 / 全部提案）。 */
export function HostAgentHeader({
  variant,
  title,
  device,
  deviceOps,
  sidebarVisible,
  onShowSidebar,
  isRunning,
  ready,
  unsupported,
  menuOpen,
  onToggleMenu,
  onCloseMenu,
  menuRef,
  enabledCronsCount,
  cronsCount,
  clusterDevices,
  defaultEnginePicker,
  onOpenCrons,
}: HostAgentHeaderProps): ReactNode {
  const [clusterViewOpen, setClusterViewOpen] = useState(false)
  useEffect(() => {
    if (!menuOpen) setClusterViewOpen(false)
  }, [menuOpen])

  const online = device?.status === 'online'
  const clusterList = clusterDevices ?? []
  const hasClusterSummary = clusterList.length > 1
  const clusterOnlineCount = clusterList.filter(d => d.online).length
  const folderReason =
    device !== undefined && deviceOps !== undefined
      ? folderEntryUnavailableText(device, deviceOps.connectionPhase)
      : undefined
  const handleOpenFolder = (): void => {
    if (folderReason !== undefined && device !== undefined) {
      deviceOps?.onUnsupported?.(
        folderReason === DEVICE_NEEDS_UPDATE_TEXT
          ? APP_UI.deviceOutdatedFolder(device.hostname)
          : folderReason,
      )
      return
    }
    deviceOps?.onOpenFolder?.()
  }

  return (
    <div
      className={`${styles.header} ${variant === 'column' && sidebarVisible !== false ? styles.headerColumn : ''}`}
    >
      {variant === 'page' && sidebarVisible === false && onShowSidebar ? (
        <button
          type="button"
          className="ib"
          title="显示侧栏"
          aria-label="显示侧栏"
          onClick={onShowSidebar}
        >
          <Icon name="side" />
        </button>
      ) : null}

      <div className={styles.headerTitle} data-testid="host-agent-header-title">
        <Icon name="agent" />
        <span className={styles.headerName}>{title}</span>
        {isRunning ? <span className={styles.runningDot} title="思考中" /> : null}
      </div>

      <div className={styles.headerActions}>
        {defaultEnginePicker !== undefined ? (
          <BotDefaultEnginePicker {...defaultEnginePicker} />
        ) : null}
        {online &&
        deviceOps?.availableVersion !== undefined &&
        deviceOps.onDeviceUpdate !== undefined ? (
          <button
            type="button"
            className={styles.menuTrigger}
            title={`更新到 ${deviceOps.availableVersion}`}
            aria-label={`更新到 ${deviceOps.availableVersion}`}
            disabled={!deviceOps.canWrite || deviceOps.gatewayUpdating === true}
            onClick={() => deviceOps.onDeviceUpdate?.(deviceOps.availableVersion!)}
          >
            <Icon name="up" />
            <span>{deviceOps.availableVersion}</span>
          </button>
        ) : null}
        {deviceOps?.onOpenFolder !== undefined ? (
          <button
            type="button"
            className={styles.menuTrigger}
            title={folderReason ?? PROJECT_UI.folderTooltip}
            aria-label={`添加项目到 ${title}`}
            disabled={!online}
            onClick={handleOpenFolder}
          >
            <Icon name="plus" />
          </button>
        ) : null}
        {deviceOps?.onDeviceInfo !== undefined ? (
          <button
            type="button"
            className={styles.menuTrigger}
            title="设备信息与运维"
            aria-label={`查看 ${title} 设备信息`}
            onClick={deviceOps.onDeviceInfo}
          >
            <Icon name="info" />
          </button>
        ) : null}
        <div className={styles.menuAnchor} ref={menuRef}>
        <button
          type="button"
          className={styles.menuTrigger}
          data-testid="host-agent-menu-trigger"
          aria-label="Host Agent 选项"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={!hasClusterSummary && (!ready || unsupported)}
          onClick={onToggleMenu}
        >
          <span>···</span>
          {onOpenCrons !== undefined && (enabledCronsCount ?? 0) > 0 ? (
            <span className={styles.menuBadge} title={`${enabledCronsCount} 个定时任务启用中`}>
              {enabledCronsCount}
            </span>
          ) : null}
        </button>

        {menuOpen ? (
          clusterViewOpen && hasClusterSummary ? (
            <ClusterDevicesPanel
              devices={clusterList}
              onBack={() => setClusterViewOpen(false)}
            />
          ) : (
            <div className={styles.popover} role="menu" data-testid="host-agent-menu">
              {hasClusterSummary ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.popoverItem}
                    data-testid="host-agent-cluster-menu-item"
                    onClick={() => setClusterViewOpen(true)}
                  >
                    <span className={styles.clusterMenuLabel}>
                      <span
                        className={`${styles.statusDot} ${
                          clusterOnlineCount > 0 ? styles.statusDotOnline : styles.statusDotOffline
                        }`}
                      />
                      <span>集群节点态势</span>
                    </span>
                    <span className={styles.popoverMeta}>
                      {clusterOnlineCount}/{clusterList.length} 在线 ›
                    </span>
                  </button>
                  {onOpenCrons !== undefined ||
                  (deviceOps !== undefined &&
                    (deviceOps.onNewSession !== undefined || deviceOps.onRunCommand !== undefined)) ? (
                    <div className={styles.popoverDivider} />
                  ) : null}
                </>
              ) : null}
              {onOpenCrons !== undefined ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.popoverItem}
                  onClick={() => {
                    onCloseMenu()
                    onOpenCrons()
                  }}
                >
                  <span>定时任务</span>
                  <span className={styles.popoverMeta}>{cronsCount ?? 0}</span>
                </button>
              ) : null}
              {deviceOps !== undefined &&
              (deviceOps.onNewSession !== undefined || deviceOps.onRunCommand !== undefined) ? (
                <>
                  <div className={styles.popoverDivider} />
                  {deviceOps.onNewSession !== undefined ? (
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.popoverItem}
                      disabled={!online || !deviceOps.canWrite}
                      onClick={() => {
                        onCloseMenu()
                        deviceOps.onNewSession?.()
                      }}
                    >
                      <span>新建独立终端…</span>
                    </button>
                  ) : null}
                  {deviceOps.onRunCommand !== undefined ? (
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.popoverItem}
                      disabled={!online || !deviceOps.canWrite}
                      onClick={() => {
                        onCloseMenu()
                        deviceOps.onRunCommand?.()
                      }}
                    >
                      <span>运行命令…</span>
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
          )
        ) : null}
        </div>
      </div>
    </div>
  )
}
