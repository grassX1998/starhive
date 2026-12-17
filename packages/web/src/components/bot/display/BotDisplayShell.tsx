import type { BotUiPageDefinition } from '@starhive/protocol'
import { useMemo, type ReactNode, type Ref } from 'react'

import { Icon } from '../../../icons'
import { sortBotUiPages } from '../pages/useBotUiPages'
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
  /** 动态自举页列表（按 pinned + order 排序）。 */
  pages?: readonly BotUiPageDefinition[]
  /** 自举页角标（由 badgeDataKey 提取透传）。 */
  pageBadges?: Readonly<Record<string, string | number>>
  /** LRU 保活中的自举页 ID 列表（最多 3 页，非激活态以 display:none 保活）。 */
  mountedPageIds?: readonly string[]
  /** 动态自举页渲染插槽。 */
  renderCustomPage?: (page: BotUiPageDefinition, options?: { hidden: boolean }) => ReactNode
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
  /** 宿主离线且正在展示内存态只读自举页时提示徽标。 */
  offlineReadOnly?: boolean
  /** 顶栏右侧可选工作区操作槽（含 `[⋮]` 页面操作菜单）。 */
  headerActions?: ReactNode
  /** 根节点 testId。 */
  testId?: string
  /** 顶部 tablist 的无障碍标签。 */
  ariaLabel?: string
  /** 右侧主视窗局部预览遮罩 Portal 宿主节点 ref。 */
  overlayHostRef?: Ref<HTMLDivElement>
}

/**
 * 双工作区（BotWorkspace / DeviceHostWorkspace）共享 Top-Tab 展示壳：
 * - 最左侧 [◧] 一键折叠/展开左侧对话区（1A Focus Mode），并在侧栏也隐藏时自动补位「展开侧栏」防困死；
 * - 固定 Tab 1「📊 概览」+ 动态自举页 Tab（pinned 置顶 + order 排序 + badgeDataKey 角标）+ 末尾「+ 新建页面」；
 * - 支持 LRU 最多 3 页隐藏保活（切回概览或切换自举页时不丢失筛选与滚动状态）；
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
    mountedPageIds,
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
    offlineReadOnly = false,
    headerActions,
    testId = 'bot-display-shell',
    ariaLabel = '工作区展示页签',
    overlayHostRef,
  } = props

  const sortedPages = useMemo(() => sortBotUiPages(pages), [pages])

  const pageById = useMemo(() => {
    const map = new Map<string, BotUiPageDefinition>()
    for (const p of sortedPages) map.set(p.id, p)
    return map
  }, [sortedPages])

  const activeCustomPage = useMemo(
    () => (activeTabId === 'overview' ? undefined : pageById.get(activeTabId)),
    [activeTabId, pageById],
  )

  const pagesToRender = useMemo<BotUiPageDefinition[]>(() => {
    if (renderCustomPage === undefined) return []
    if (mountedPageIds !== undefined) {
      const list: BotUiPageDefinition[] = []
      const seen = new Set<string>()
      for (const id of mountedPageIds) {
        const page = pageById.get(id)
        if (page !== undefined && !seen.has(id)) {
          seen.add(id)
          list.push(page)
        }
      }
      if (activeCustomPage !== undefined && !seen.has(activeCustomPage.id)) {
        list.push(activeCustomPage)
      }
      return list
    }
    return activeCustomPage !== undefined ? [activeCustomPage] : []
  }, [activeCustomPage, mountedPageIds, pageById, renderCustomPage])

  const showExpandSidebar = !narrow && chatCollapsed && !sidebarVisible && onShowSidebar !== undefined
  const showChatToggle = !narrow
  const isOverviewActive = activeCustomPage === undefined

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
            aria-selected={isOverviewActive}
            className={`${styles.tabBtn} ${isOverviewActive ? styles.tabBtnOn : ''}`}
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
                  <span className={styles.tabBadge} data-testid={`bot-display-tab-badge-${page.id}`}>
                    {badge}
                  </span>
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

        {offlineReadOnly || headerActions !== undefined ? (
          <div className={styles.headerActions}>
            {offlineReadOnly ? (
              <span className={styles.offlineBadge} data-testid="bot-display-offline-readonly">
                宿主离线 · 只读缓存
              </span>
            ) : null}
            {headerActions}
          </div>
        ) : null}
      </div>

      <div className={styles.contentHost} data-testid="bot-display-content">
        <div
          className={`${overviewFlush ? styles.contentFlush : styles.contentScroll}${!isOverviewActive ? ` ${styles.contentHidden}` : ''}`}
          data-testid="bot-display-overview-pane"
          aria-hidden={!isOverviewActive}
        >
          {overviewContent}
        </div>

        {renderCustomPage !== undefined
          ? pagesToRender.map(page => {
              const hidden = activeCustomPage?.id !== page.id
              return (
                <div
                  key={page.id}
                  className={`${styles.contentFlush}${hidden ? ` ${styles.contentHidden}` : ''}`}
                  data-testid={`bot-display-page-${page.id}`}
                  data-page-hidden={hidden ? 'true' : 'false'}
                  aria-hidden={hidden}
                >
                  {renderCustomPage(page, { hidden })}
                </div>
              )
            })
          : null}
      </div>

      <div
        ref={overlayHostRef}
        className={styles.previewOverlayHost}
        data-testid="bot-preview-overlay-host"
      />
    </main>
  )
}
