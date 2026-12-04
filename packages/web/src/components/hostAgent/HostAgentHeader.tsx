import type { HostAgentDeviceOverview } from '@starhive/protocol'
import type { ReactNode, Ref } from 'react'

import { Icon } from '../../icons'
import { ClusterDevicesPopover } from './ClusterDevicesPopover'
import styles from './HostAgentView.module.css'

export interface HostAgentHeaderProps {
  variant: 'column' | 'page'
  title: string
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
  enabledCronsCount: number
  cronsCount: number
  memoryConfigured: boolean
  proposalsCount: number
  estimatedTokens: number
  hardBudgetTokens: number
  clusterDevices?: readonly HostAgentDeviceOverview[]
  onOpenCrons: () => void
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
          {enabledCronsCount > 0 ? (
            <span className={styles.menuBadge} title={`${enabledCronsCount} 个定时任务启用中`}>
              {enabledCronsCount}
            </span>
          ) : null}
        </button>

        {menuOpen ? (
          <div className={styles.popover} role="menu" data-testid="host-agent-menu">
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
              <span className={styles.popoverMeta}>{cronsCount}</span>
            </button>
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
          </div>
        ) : null}
        </div>
      </div>
    </div>
  )
}
