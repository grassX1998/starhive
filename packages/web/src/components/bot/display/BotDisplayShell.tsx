import type { BotUiPageDefinition } from '@starhive/protocol'
import { useMemo, type ReactNode } from 'react'

import { Icon } from '../../../icons'
import styles from './BotDisplayShell.module.css'

export type BotDisplayTabId = 'overview' | (string & {})

export interface BotDisplayShellProps {
  /** 当前激活的顶栏 Tab ID（默认 'overview'）。 */
  activeTabId: BotDisplayTabId
  /** 切换顶栏 Tab 回调。 */
  onSelectTab: (tabId: BotDisplayTabId) => void
  /** 固定 Tab 1「概览」的待确认/阻塞计数（>0 显示警示红点/计数）。 */
  overviewAttentionCount?: number
  /** 固定 Tab 1 标签文案，默认「概览」。 */
  overviewLabel?: string
  /** 动态自举页列表（供 PR 4 接入，默认空）。 */
  pages?: readonly BotUiPageDefinition[]
  /** 自举页角标（可选，供 PR 4 badgeDataKey 透传）。 */
  pageBadges?: Readonly<Record<string, string | number>>
  /** 动态自举页渲染插槽（供 PR 4 接入）。 */
  renderCustomPage?: (page: BotUiPageDefinition) => ReactNode
  /** 固定 Tab 1「概览」内容。 */
  overviewContent: ReactNode
  /** 当概览内容需要全高无内边距展示（例如原地任务钻取）时置为 true。 */
  overviewFlush?: boolean
  /** 左侧对话区是否已折叠（1A Focus Mode）。 */
  chatCollapsed: boolean
  /** 切换左侧对话区折叠/展开。 */
  onToggleChatCollapsed: () => void
  /** 全局左侧导航栏是否可见；当对话区折叠且侧栏隐藏时自动补位展开侧栏按钮防困死。 */
  sidebarVisible?: boolean
  onShowSidebar?: () => void
  /** 窄屏（< 960px）隐藏 [◧] 按钮，保留横向可滚动 Tab 条。 */
  narrow?: boolean
  /** 末尾「+ 新建页面」引导按钮点击回调（预填对话输入框）。 */
  onRequestNewPage?: () => void
  /** 是否允许点击「+ 新建页面」（离线或只读时禁用）。 */
  canRequestNewPage?: boolean
  /** 顶栏右侧可选工作区操作槽。 */
  headerActions?: ReactNode
  /** 根节点 testId。 */
  testId?: string
  /** 顶部 tablist 的无障碍标签。 */
  ariaLabel?: string
}

/**
 * 双工作区（BotWorkspace / DeviceHostWorkspace）共享 Top-Tab 展示壳：
 * - 最左侧 [◧] 一键折叠/展开左侧对话区（1A Focus Mode），并在侧栏也隐藏时自动补位「展开侧栏」防困死；
 * - 固定 Tab 1「📊 概览」+ 动态自举页 Tab 渲染槽 + 末尾「+ 新建页面」引导按钮；
 * - 窄屏（< 960px）自动隐藏 [◧] 按钮，保留横向可滚动 Tab 条。
 */
export function BotDisplayShell(props: BotDisplayShellProps): ReactNode {
  const {
    activeTabId,
    onSelectTab,
    overviewAttentionCount = 0,
    overviewLabel = '概览',
    pages = [],
    pageBadges,
    renderCustomPage,
    overviewContent,
    overviewFlush = false,
    chatCollapsed,
    onToggleChatCollapsed,
    sidebarVisible = true,
    onShowSidebar,
    narrow = false,
    onRequestNewPage,
    canRequestNewPage = true,
    headerActions,
    testId = 'bot-display-shell',
    ariaLabel = '工作区展示页签',
  } = props

  const sortedPages = useMemo(
    () => [...pages].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
    [pages],
  )

  const activeCustomPage = useMemo(
    () => (activeTabId === 'overview' ? undefined : sortedPages.find(p => p.id === activeTabId)),
    [activeTabId, sortedPages],
  )

  const showExpandSidebar = !narrow && chatCollapsed && !sidebarVisible && onShowSidebar !== undefined
  const showChatToggle = !narrow

  return (
    <main className={styles.shell} data-testid={testId}>
      <div className={styles.tabBar} data-testid="bot-display-tab-bar">
        {showExpandSidebar ? (
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="展开侧栏"
            title="展开左侧导航栏"
            data-testid="bot-display-expand-sidebar"
            onClick={onShowSidebar}
          >
            <Icon name="expand" />
          </button>
        ) : null}

        {showChatToggle ? (
          <button
            type="button"
            className={`${styles.iconBtn} ${chatCollapsed ? styles.iconBtnActive : ''}`}
            aria-pressed={chatCollapsed}
            aria-label={chatCollapsed ? '展开对话区' : '折叠对话区'}
            title={chatCollapsed ? '展开左侧对话区' : '折叠左侧对话区（全屏展示）'}
            data-testid="bot-display-toggle-chat"
            onClick={onToggleChatCollapsed}
          >
            <span aria-hidden="true">◧</span>
          </button>
        ) : null}

        {showExpandSidebar || showChatToggle ? <span className={styles.barDivider} aria-hidden="true" /> : null}

        <div className={styles.tabList} role="tablist" aria-label={ariaLabel}>
          <button
            type="button"
            role="tab"
            aria-selected={activeCustomPage === undefined}
            className={`${styles.tabBtn} ${activeCustomPage === undefined ? styles.tabBtnOn : ''}`}
            data-testid="bot-display-tab-overview"
            onClick={() => onSelectTab('overview')}
          >
            <span className={styles.tabIcon} aria-hidden="true">📊</span>
            <span>{overviewLabel}</span>
            {overviewAttentionCount > 0 ? (
              <span
                className={styles.tabAlertBadge}
                data-testid="bot-display-overview-badge"
                aria-label={`${overviewAttentionCount} 项待确认`}
              >
                <span className={styles.tabAlertDot} aria-hidden="true" />
                {overviewAttentionCount}
              </span>
            ) : null}
          </button>

          {sortedPages.map(page => {
            const isSelected = activeCustomPage?.id === page.id
            const badge = pageBadges?.[page.id]
            return (
              <button
                key={page.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`${styles.tabBtn} ${isSelected ? styles.tabBtnOn : ''}`}
                data-testid={`bot-display-tab-${page.id}`}
                onClick={() => onSelectTab(page.id)}
              >
                <span className={styles.tabIcon} aria-hidden="true">{page.icon || '📄'}</span>
                <span>{page.title}</span>
                {badge !== undefined && badge !== '' && badge !== 0 ? (
                  <span className={styles.tabBadge}>{badge}</span>
                ) : null}
              </button>
            )
          })}

          {onRequestNewPage !== undefined ? (
            <button
              type="button"
              className={styles.newPageBtn}
              disabled={!canRequestNewPage}
              data-testid="bot-display-new-page-btn"
              title="在对话中引导 Bot 为当前工作区自举一个新的自定义页面"
              onClick={onRequestNewPage}
            >
              + 新建页面
            </button>
          ) : null}
        </div>

        {headerActions !== undefined ? <div className={styles.headerActions}>{headerActions}</div> : null}
      </div>

      <div className={styles.contentHost} data-testid="bot-display-content">
        {activeCustomPage !== undefined && renderCustomPage !== undefined ? (
          <div className={styles.contentFlush} data-testid={`bot-display-page-${activeCustomPage.id}`}>
            {renderCustomPage(activeCustomPage)}
          </div>
        ) : (
          <div
            className={overviewFlush ? styles.contentFlush : styles.contentScroll}
            data-testid="bot-display-overview-pane"
          >
            {overviewContent}
          </div>
        )}
      </div>
    </main>
  )
}
