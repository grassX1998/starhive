import type { ReactNode, Ref } from 'react'

import { Icon } from '../../icons'
import styles from './DeviceOverview.module.css'

export interface DeviceDisplayShellProps {
  /** 顶栏标题文案（如「设备态势总览」）。 */
  title: string
  /** 待确认/阻塞计数（>0 显示警示角标）。 */
  attentionCount?: number
  /** 左侧对话区是否已折叠。 */
  chatCollapsed: boolean
  /** 切换左侧对话区折叠/展开。 */
  onToggleChatCollapsed: () => void
  /** 全局左侧导航栏是否可见；当对话区折叠且侧栏隐藏时自动补位展开侧栏按钮防困死。 */
  sidebarVisible?: boolean
  onShowSidebar?: () => void
  /** 窄屏（< 960px）隐藏折叠对话按钮。 */
  narrow?: boolean
  /** 顶栏右侧可选操作槽。 */
  headerActions?: ReactNode
  /** 内容是否全高无内边距展示（如原地任务钻取）。 */
  flush?: boolean
  /** 主内容区。 */
  children: ReactNode
  /** 根节点 testId。 */
  testId?: string
  /** 右侧主视窗局部预览遮罩 Portal 宿主节点 ref。 */
  overlayHostRef?: Ref<HTMLDivElement>
}

/**
 * Device Host Agent 独立展示壳（与 BotDisplayShell 彻底解耦）：
 * - 顶部轻量控制栏：支持一键折叠/展开左侧对话区、防困死展开侧栏按钮、设备概览标题与待确认警示角标；
 * - 不承载 Bot 自举页 Tab 或「+ 新建页面」入口；
 * - 内置右侧局部预览遮罩宿主（PreviewOverlayScopeProvider）。
 */
export function DeviceDisplayShell(props: DeviceDisplayShellProps): ReactNode {
  const {
    title,
    attentionCount = 0,
    chatCollapsed,
    onToggleChatCollapsed,
    sidebarVisible = true,
    onShowSidebar,
    narrow = false,
    headerActions,
    flush = false,
    children,
    testId = 'host-canvas-view',
    overlayHostRef,
  } = props

  const showExpandSidebar = !narrow && chatCollapsed && !sidebarVisible && onShowSidebar !== undefined
  const showChatToggle = !narrow

  return (
    <main className={styles.deviceShell} data-testid={testId}>
      <div className={styles.deviceTopBar} data-testid="device-display-top-bar">
        {showExpandSidebar ? (
          <button
            type="button"
            className={styles.deviceIconBtn}
            aria-label="展开侧栏"
            title="展开左侧导航栏"
            data-testid="device-display-expand-sidebar"
            onClick={onShowSidebar}
          >
            <Icon name="expand" />
          </button>
        ) : null}

        {showChatToggle ? (
          <button
            type="button"
            className={`${styles.deviceIconBtn} ${chatCollapsed ? styles.deviceIconBtnActive : ''}`}
            aria-pressed={chatCollapsed}
            aria-label={chatCollapsed ? '展开对话区' : '折叠对话区'}
            title={chatCollapsed ? '展开左侧对话区' : '折叠左侧对话区（全屏展示）'}
            data-testid="device-display-toggle-chat"
            onClick={onToggleChatCollapsed}
          >
            <span aria-hidden="true">◧</span>
          </button>
        ) : null}

        {showExpandSidebar || showChatToggle ? (
          <span className={styles.deviceBarDivider} aria-hidden="true" />
        ) : null}

        <div className={styles.deviceTopBarTitle} data-testid="device-display-title">
          <span className={styles.deviceTopBarTitleText}>{title}</span>
          {attentionCount > 0 ? (
            <span
              className={styles.deviceAlertBadge}
              data-testid="device-display-overview-badge"
              aria-label={`${attentionCount} 项待确认`}
            >
              <span className={styles.deviceAlertDot} aria-hidden="true" />
              {attentionCount}
            </span>
          ) : null}
        </div>

        {headerActions !== undefined ? (
          <div className={styles.deviceTopBarActions}>{headerActions}</div>
        ) : null}
      </div>

      <div className={styles.deviceContentHost} data-testid="device-display-content">
        <div
          className={flush ? styles.deviceContentFlush : styles.deviceContentScroll}
          data-testid="device-display-body"
        >
          {children}
        </div>
      </div>

      <div
        ref={overlayHostRef}
        className={styles.devicePreviewOverlayHost}
        data-testid="device-preview-overlay-host"
      />
    </main>
  )
}
