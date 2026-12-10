import type { DeviceSummary, HostAgentDeviceOverview } from '@starhive/protocol'
import type { ReactNode, Ref } from 'react'

import { APP_UI, DEVICE_NEEDS_UPDATE_TEXT, PROJECT_UI, folderEntryUnavailableText } from '../../copy'
import { Icon } from '../../icons'
import { ClusterDevicesPopover } from './ClusterDevicesPopover'
import type { HostDeviceOperations } from './HostOverviewPanel'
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
  actionDisabled: boolean
  menuOpen: boolean
  onToggleMenu: () => void
  onCloseMenu: () => void
  menuRef: Ref<HTMLDivElement>
  enabledCronsCount?: number
  cronsCount?: number
  memoryConfigured: boolean
  proposalsCount: number
  estimatedTokens: number
  hardBudgetTokens: number
  clusterDevices?: readonly HostAgentDeviceOverview[]
  onOpenCrons?: () => void
  onOpenMemory: () => void
  onOpenProposals: () => void
  onCompress: () => void
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

/** Host Agent 顶部标题栏与治理快捷菜单（定时任务 / 长期记忆 / 全部提案 / 上下文压缩）。 */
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
  actionDisabled,
  menuOpen,
  onToggleMenu,
  onCloseMenu,
  menuRef,
  enabledCronsCount,
  cronsCount,
  memoryConfigured,
  proposalsCount,
  estimatedTokens,
  hardBudgetTokens,
  clusterDevices,
  onOpenCrons,
  onOpenMemory,
  onOpenProposals,
  onCompress,
}: HostAgentHeaderProps): ReactNode {
  const online = device?.status === 'online'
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

      <div className={styles.headerTitle}>
        <Icon name="agent" />
        <span className={styles.headerName}>{title}</span>
        <span className={styles.roleTag}>Host Agent</span>
        {isRunning ? <span className={styles.runningDot} title="思考中" /> : null}
      </div>

      <div className={styles.headerActions}>
        <ClusterDevicesPopover devices={clusterDevices ?? []} />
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
          aria-label="Host Agent 选项"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={!ready || unsupported}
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
          <div className={styles.popover} role="menu" data-testid="host-agent-menu">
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
            <button
              type="button"
              role="menuitem"
              className={styles.popoverItem}
              onClick={() => {
                onCloseMenu()
                onOpenMemory()
              }}
            >
              <span>长期记忆 (memory.md)</span>
              <span className={styles.popoverMeta}>{memoryConfigured ? '已配置' : '空'}</span>
            </button>
            {proposalsCount > 0 ? (
              <button
                type="button"
                role="menuitem"
                className={styles.popoverItem}
                onClick={() => {
                  onCloseMenu()
                  onOpenProposals()
                }}
              >
                <span>全部提案</span>
                <span className={styles.popoverMeta}>{proposalsCount}</span>
              </button>
            ) : null}
            <div className={styles.popoverDivider} />
            <button
              type="button"
              role="menuitem"
              className={styles.popoverItem}
              disabled={actionDisabled || isRunning}
              onClick={() => {
                onCloseMenu()
                onCompress()
              }}
            >
              <span>压缩上下文</span>
              <span className={styles.popoverMeta}>
                {formatCompactTokens(estimatedTokens)} / {formatCompactTokens(hardBudgetTokens)}
              </span>
            </button>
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
        ) : null}
        </div>
      </div>
    </div>
  )
}
