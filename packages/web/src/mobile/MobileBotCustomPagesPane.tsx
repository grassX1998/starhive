import type {
  BotDefinition,
  BotUiPageDefinition,
  DeviceSummary,
  HostAgentStateBoard,
  Project,
  ScenarioFlow,
  TaskTriggerRecord,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import { filterBotDispatchedSubtasks } from '../components/bot/BotWorkspaceRightPane'
import { BotProxyEmbedView } from '../components/bot/display/BotProxyEmbedView'
import {
  BotPageErrorBoundary,
  BotPageSandbox,
  buildBotUiHostMeta,
  useBotUiPages,
  type BotPageSwipeEvent,
  type HostBridgeSnapshot,
  type UseBotUiPagesResult,
} from '../components/bot/pages'
import type { UiConnection } from '../conn/UiConnection'
import { useActiveTheme, useResolvedScheme } from '../hooks/useScheme'
import { Button } from '../ui'
import type { BotWorkspacePane } from './MobileBotActionSheets'
import { MobileBottomSheet } from './MobileBottomSheet'
import type {
  HorizontalSwipeEdgeBind,
  HorizontalSwipeExternalDriver,
} from './useHorizontalTabSwipe'

const BOT_WORKSPACE_PANES_2: readonly BotWorkspacePane[] = ['chat', 'display']
const BOT_WORKSPACE_PANES_3: readonly BotWorkspacePane[] = ['chat', 'display', 'custom']

/** 移动端自定义页隐藏后自动回收 iframe 的宽限期（30 秒，桌面端保持默认 60 秒）。 */
export const MOBILE_BOT_PAGE_HIDDEN_RECYCLE_MS = 30_000

/** 移动端槽 2 内部受控 LRU 保活上限（最多同时挂载 2 个自定义页 iframe）。 */
export const MOBILE_BOT_UI_MAX_MOUNTED = 2

const LAST_CUSTOM_PAGE_STORAGE_PREFIX = 'starhive.mobile.bot.lastCustomPage:'

function lastCustomPageKey(botId: string): string {
  return `${LAST_CUSTOM_PAGE_STORAGE_PREFIX}${botId}`
}

/** 读取指定 Bot 上次打开的自定义页 ID（无效或环境不支持时返回 null）。 */
export function readLastMobileCustomPageId(botId: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    const val = window.localStorage.getItem(lastCustomPageKey(botId))
    return val && val.trim().length > 0 ? val.trim() : null
  } catch {
    return null
  }
}

/** 记忆指定 Bot 最近打开的自定义页 ID。 */
export function writeLastMobileCustomPageId(botId: string, pageId: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(lastCustomPageKey(botId), pageId)
  } catch {
    // 忽略隐私模式或配额异常
  }
}

/** 根据当前可用自定义页列表解析目标页面：优先命中记忆页，被删时安全回落首个页面。 */
export function resolveMobileCustomPage(
  botId: string,
  pages: readonly BotUiPageDefinition[],
  preferredPageId?: string | null,
): BotUiPageDefinition | null {
  if (pages.length === 0) return null
  const candidateId = preferredPageId ?? readLastMobileCustomPageId(botId)
  if (candidateId !== null) {
    const found = pages.find(p => p.id === candidateId)
    if (found !== undefined) return found
  }
  return pages[0] ?? null
}

/** 判断页面角标值是否属于有效红点/非零徽标。 */
export function isActiveCustomPageBadge(value: string | number | undefined): boolean {
  if (value === undefined) return false
  if (typeof value === 'number') return Number.isFinite(value) && value > 0
  return value.trim().length > 0 && value.trim() !== '0'
}

/** 聚合一组自定义页是否存在有效角标。 */
export function hasAnyCustomPageBadge(
  pages: readonly BotUiPageDefinition[],
  pageBadges: Readonly<Record<string, string | number>>,
): boolean {
  return pages.some(page => isActiveCustomPageBadge(pageBadges[page.id]))
}

/**
 * 计算多页模式下的顶部展示 Chip 与未展开页：
 * - 若存在 `pinned === true` 页面，顶部展示所有 `pinned` 页面；
 * - 否则取前 2 个页面作为顶部 Chip，其余收纳进「更多 (N) ▾」BottomSheet。
 */
export function partitionMobileCustomPages(pages: readonly BotUiPageDefinition[]): {
  primaryPages: readonly BotUiPageDefinition[]
  overflowPages: readonly BotUiPageDefinition[]
} {
  if (pages.length <= 1) {
    return { primaryPages: pages, overflowPages: [] }
  }
  const pinned = pages.filter(p => p.pinned === true)
  const primaryPages = pinned.length > 0 ? pinned : pages.slice(0, 2)
  const primaryIds = new Set(primaryPages.map(p => p.id))
  const overflowPages = pages.filter(p => !primaryIds.has(p.id))
  return { primaryPages, overflowPages }
}

/** 统一管理移动端三槽主轨的自定义页元数据、懒挂载开关、按 Bot 记忆页与清空回落逻辑。 */
export function useMobileBotCustomPane(params: {
  botId: string
  botDefined: boolean
  connection: UiConnection | null
  online: boolean
  pane: BotWorkspacePane
  onFallbackToDisplay: () => void
}) {
  const { botId, botDefined, connection, online, pane, onFallbackToDisplay } = params
  const [customMounted, setCustomMounted] = useState(false)
  const [selectedCustomPageId, setSelectedCustomPageId] = useState<string | null>(() =>
    readLastMobileCustomPageId(botId),
  )

  const hasUiClient = connection !== null && typeof connection.bot?.ui?.listPages === 'function'
  const uiPages = useBotUiPages(hasUiClient ? connection : null, botDefined ? botId : null, online, {
    maxMounted: MOBILE_BOT_UI_MAX_MOUNTED,
  })
  const hasCustomPages = uiPages.pages.length > 0
  const workspacePanes = hasCustomPages ? BOT_WORKSPACE_PANES_3 : BOT_WORKSPACE_PANES_2
  const resolvedCustomPage = useMemo(
    () => resolveMobileCustomPage(botId, uiPages.pages, selectedCustomPageId),
    [botId, selectedCustomPageId, uiPages.pages],
  )
  const customPagesHasBadge = useMemo(
    () => hasAnyCustomPageBadge(uiPages.pages, uiPages.pageBadges),
    [uiPages.pageBadges, uiPages.pages],
  )

  const selectCustomPage = useCallback(
    (pageId: string): void => {
      setSelectedCustomPageId(pageId)
      writeLastMobileCustomPageId(botId, pageId)
    },
    [botId],
  )

  const resetForBotSwitch = useCallback((nextBotId: string): void => {
    setCustomMounted(false)
    setSelectedCustomPageId(readLastMobileCustomPageId(nextBotId))
  }, [])

  // 当自定义页被清空时从槽 2 自动回落槽 1 概览并置 customMounted = false
  useEffect(() => {
    if (hasCustomPages || uiPages.loadingPages) return
    setCustomMounted(false)
    if (pane === 'custom') {
      onFallbackToDisplay()
    }
  }, [hasCustomPages, onFallbackToDisplay, pane, uiPages.loadingPages])

  return {
    uiPages,
    hasCustomPages,
    workspacePanes,
    customMounted,
    setCustomMounted,
    resolvedCustomPage,
    customPagesHasBadge,
    selectCustomPage,
    resetForBotSwitch,
  }
}

/** 首次从概览左滑拖出槽 2 时展示的原生骨架预览（零预热，不拉 bundle、不挂载 iframe）。 */
export function MobileBotCustomPageSkeleton({
  page,
}: {
  page: BotUiPageDefinition | null
}): ReactNode {
  return (
    <div
      className="m-custom-skeleton"
      data-testid="mobile-bot-custom-skeleton"
      aria-label={page ? `正在预览 ${page.title}` : '正在预览自定义页'}
    >
      <div className="m-custom-skeleton-head">
        <span className="m-custom-skeleton-icon" aria-hidden="true">
          {page?.icon ? page.icon : '🧩'}
        </span>
        <div>
          <div className="m-custom-skeleton-title" data-testid="mobile-bot-custom-skeleton-title">
            {page?.title ?? '自定义页'}
          </div>
          <div className="m-custom-skeleton-sub">松手后加载自定义页面…</div>
        </div>
      </div>
      <div className="m-custom-skeleton-bars" aria-hidden="true">
        <div className="m-custom-skeleton-card" />
        <div className="m-custom-skeleton-bar" style={{ width: '72%' }} />
        <div className="m-custom-skeleton-bar" style={{ width: '54%' }} />
        <div className="m-custom-skeleton-card" style={{ height: 84 }} />
      </div>
    </div>
  )
}

export interface MobileBotCustomPagesPaneProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  connection: UiConnection | null
  online: boolean
  canWrite?: boolean
  board: HostAgentStateBoard | null
  flows?: readonly ScenarioFlow[]
  triggers?: readonly TaskTriggerRecord[]
  memorySummary?: string
  uiPages: UseBotUiPagesResult
  activePageId: string | null
  onSelectPage: (pageId: string) => void
  /** 槽 2 当前是否处于隐藏态（切离槽 2 时透传 `true`，触发 30s 自动回收 iframe）。 */
  hidden: boolean
  /** 绑定至槽 2 左侧 24px 透明边缘返回把手的拖拽事件（右滑返回槽 1 概览）。 */
  edgeBackBind?: HorizontalSwipeEdgeBind
  /** 绑定至槽 2 左侧边缘返回把手的回调 ref（用于注册原生非 passive `touchmove`）。 */
  edgeHandleRef?: (el: HTMLElement | null) => void
  /** 外部手势驱动器：供沙箱 iframe 内部右滑通过安全 postMessage 实时驱动宿主轨道。 */
  externalSwipe?: HorizontalSwipeExternalDriver
  onBackToOverview: () => void
  onPrefillChat: (text: string) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onRunFlowNow?: (flowId: string) => Promise<unknown>
}

/**
 * 移动端 Bot 工作区槽 2「自定义页容器」：
 * - 1 页时隐藏顶部 Chip 条实现 iframe 全屏沉浸；
 * - 多页时展示 `pinned` 置顶 Chip（无 pinned 取前 2 个）+ `更多 (N) ▾` BottomSheet（聚合未展开页红点）；
 * - 左侧 20px 透明边缘把手支持 1:1 跟手右滑退回槽 1 概览，严禁在右侧加把手；
 * - 内部受控 LRU `maxMounted = 2`，隐藏后 30s 自动回收并复用后台 / onTrimMemory 立即回收。
 */
export function MobileBotCustomPagesPane(props: MobileBotCustomPagesPaneProps): ReactNode {
  const { bot, allBots, devices, projects, connection, online, uiPages, activePageId, onSelectPage, hidden } = props
  const [moreOpen, setMoreOpen] = useState(false)
  const activeTheme = useActiveTheme()
  const resolvedScheme = useResolvedScheme()

  const {
    activatePage,
    loadBundle,
    pages,
    pageBadges,
    mountedPageIds,
    bundles,
    bundleLoading,
    bundleErrors,
    subscribeDataPush,
  } = uiPages

  const activePage = useMemo(
    () => resolveMobileCustomPage(bot.id, pages, activePageId),
    [activePageId, bot.id, pages],
  )

  // 仅当槽 2 真正激活可见时才触发 activatePage（懒加载 bundle 与 LRU 挂载）
  useEffect(() => {
    if (hidden || activePage === null) return
    activatePage(activePage.id)
  }, [activatePage, activePage, hidden])

  // 切离槽 2 时关闭「更多」BottomSheet
  useEffect(() => {
    if (hidden) setMoreOpen(false)
  }, [hidden])

  const hasUiClient =
    connection !== null && typeof connection.bot?.ui?.listPages === 'function'

  const subtasks = useMemo(
    () => filterBotDispatchedSubtasks(props.board ?? null, bot, allBots),
    [allBots, bot, props.board],
  )

  const unifiedFlows = useMemo<readonly ScenarioFlow[]>(
    () => props.flows ?? [],
    [props.flows],
  )

  const hostMeta = useMemo(
    () =>
      buildBotUiHostMeta({
        tasks: subtasks.tasks,
        decisions: subtasks.decisions,
        confirmations: subtasks.confirmations,
        flows: unifiedFlows,
        ...(props.triggers !== undefined ? { triggers: props.triggers } : {}),
        devices,
        scopedProjects: projects,
        ...(props.memorySummary !== undefined ? { memorySummary: props.memorySummary } : {}),
      }),
    [
      devices,
      projects,
      props.memorySummary,
      props.triggers,
      subtasks.confirmations,
      subtasks.decisions,
      subtasks.tasks,
      unifiedFlows,
    ],
  )

  const hostMetaUpdatedAt = useMemo(
    () => Date.now(),
    [hostMeta, online, activePage?.id],
  )

  const readData = useCallback(
    (key: string) => {
      if (!hasUiClient || !online || connection === null) {
        return Promise.reject(new Error('宿主离线，无法读取实时数据'))
      }
      return connection.bot.ui.readData(bot.id, key)
    },
    [bot.id, connection, hasUiClient, online],
  )

  const listProjectFiles = useCallback(
    (projectPath: string, relDir?: string) => {
      if (!hasUiClient || !online || connection === null) {
        return Promise.reject(new Error('宿主离线，无法读取项目文件列表'))
      }
      return connection.bot.ui.listProjectFiles(bot.id, projectPath, relDir)
    },
    [bot.id, connection, hasUiClient, online],
  )

  const readProjectFile = useCallback(
    (projectPath: string, relPath: string) => {
      if (!hasUiClient || !online || connection === null) {
        return Promise.reject(new Error('宿主离线，无法读取项目文件内容'))
      }
      return connection.bot.ui.readProjectFile(bot.id, projectPath, relPath)
    },
    [bot.id, connection, hasUiClient, online],
  )

  const resolveFlowName = useCallback(
    (flowId: string): string | undefined => unifiedFlows.find(f => f.id === flowId)?.name,
    [unifiedFlows],
  )

  const { primaryPages, overflowPages } = useMemo(() => partitionMobileCustomPages(pages), [pages])
  const overflowHasBadge = useMemo(
    () => hasAnyCustomPageBadge(overflowPages, pageBadges),
    [overflowPages, pageBadges],
  )
  const activeInOverflow =
    activePage !== null && overflowPages.some(p => p.id === activePage.id)

  const mountedPages = useMemo(() => {
    const byId = new Map(pages.map(p => [p.id, p]))
    return mountedPageIds
      .map(id => byId.get(id))
      .filter((p): p is BotUiPageDefinition => p !== undefined && p.kind !== 'proxy-embed')
  }, [mountedPageIds, pages])

  const hostStatesByPageId = useMemo(() => {
    const map = new Map<string, HostBridgeSnapshot>()
    for (const page of mountedPages) {
      map.set(page.id, {
        botId: bot.id,
        botKind: bot.kind,
        botName: bot.name,
        pageId: page.id,
        pageTitle: page.title,
        scheme: resolvedScheme,
        themeId: activeTheme.meta.id,
        online,
        hostDeviceId: bot.hostDeviceId,
        activeTabId: page.id,
        updatedAt: hostMetaUpdatedAt,
        meta: hostMeta,
      })
    }
    return map
  }, [
    activeTheme.meta.id,
    bot.hostDeviceId,
    bot.id,
    bot.kind,
    bot.name,
    hostMeta,
    hostMetaUpdatedAt,
    mountedPages,
    online,
    resolvedScheme,
  ])

  const handleOpenTabFromPage = useCallback(
    (tabId: string): void => {
      if (tabId === 'overview') {
        props.onBackToOverview()
      } else if (pages.some(p => p.id === tabId)) {
        onSelectPage(tabId)
      }
    },
    [onSelectPage, pages, props],
  )

  const { externalSwipe } = props
  const handleSandboxSwipeBack = useCallback(
    (ev: BotPageSwipeEvent): void => {
      if (externalSwipe === undefined) return
      if (ev.phase === 'start') externalSwipe.start()
      else if (ev.phase === 'move' && ev.dx !== undefined) externalSwipe.move(ev.dx)
      else if (ev.phase === 'end') externalSwipe.end(ev.dx)
      else if (ev.phase === 'cancel') externalSwipe.cancel()
    },
    [externalSwipe],
  )

  if (activePage === null) return null

  const activeIsProxy = activePage.kind === 'proxy-embed'
  const isAndroidShell = typeof window !== 'undefined' && window.__STARHIVE_ANDROID__ !== undefined
  const activeBundle = bundles[activePage.id]
  const activeLoading = bundleLoading[activePage.id] === true && activeBundle === undefined
  const activeError = bundleErrors[activePage.id]

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-bot-custom-pane"
    >
      {pages.length > 1 ? (
        <div
          className="m-chips m-display-chips"
          role="tablist"
          aria-label="自定义页面"
          data-testid="mobile-bot-custom-chips"
        >
          {primaryPages.map(page => {
            const isSelected = activePage.id === page.id
            const badge = pageBadges[page.id]
            return (
              <button
                key={page.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`m-chip${isSelected ? ' active' : ''}`}
                data-testid={`mobile-bot-pill-page-${page.id}`}
                onClick={() => onSelectPage(page.id)}
              >
                <span>
                  {page.icon ? `${page.icon} ` : '🧩 '}
                  {page.title}
                </span>
                {badge !== undefined ? <span className="m-badge">{badge}</span> : null}
              </button>
            )
          })}

          {overflowPages.length > 0 ? (
            <button
              type="button"
              className={`m-chip${activeInOverflow ? ' active' : ''}`}
              data-testid="mobile-bot-custom-more-btn"
              data-has-badge={overflowHasBadge ? 'true' : undefined}
              onClick={() => setMoreOpen(true)}
            >
              <span>
                {activeInOverflow ? `${activePage.title} · ` : ''}更多 ({overflowPages.length}) ▾
              </span>
              {overflowHasBadge ? (
                <span
                  className="m-custom-more-dot"
                  data-testid="mobile-bot-custom-more-badge"
                  aria-hidden="true"
                />
              ) : null}
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        className="m-sandbox-wrap"
        data-testid={`mobile-bot-custom-page-${activePage.id}`}
      >
        <div
          ref={props.edgeHandleRef}
          className="m-iframe-edge-handle"
          data-testid="mobile-sandbox-edge-handle"
          role="presentation"
          aria-label="向右滑动返回概览"
          title="向右滑动返回概览"
          {...(props.edgeBackBind ?? {})}
        >
          <div className="m-iframe-edge-pill" aria-hidden="true" />
        </div>

        {activeIsProxy ? (
          isAndroidShell ? (
            <div
              className="m-card"
              style={{ cursor: 'default', margin: 12, width: 'auto' }}
              data-testid={`mobile-bot-proxy-embed-unsupported-${activePage.id}`}
            >
              <strong style={{ fontSize: 14, display: 'block', marginBottom: 6 }}>
                Android 客户端暂未开放内嵌反代页面
              </strong>
              <div className="muted small" style={{ lineHeight: 1.5 }}>
                「{activePage.title}」为服务端白名单反代嵌入页（proxy-embed），Android 原生壳暂未开放本地反代转发，请使用移动浏览器或桌面端查看。
              </div>
              <div className="m-inline-actions" style={{ marginTop: 10 }}>
                <Button size="sm" onClick={props.onBackToOverview}>
                  返回概览
                </Button>
              </div>
            </div>
          ) : (
            <BotProxyEmbedView
              botId={bot.id}
              page={activePage}
              hidden={hidden}
              canWrite={props.canWrite ?? false}
              devices={devices}
              compact
              onBackToOverview={props.onBackToOverview}
            />
          )
        ) : activeLoading ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 32, padding: '0 12px' }}>
            正在加载自定义页面「{activePage.title}」…
          </div>
        ) : activeError !== undefined && activeBundle === undefined ? (
          <div className="m-card urgent" style={{ cursor: 'default', margin: 12, width: 'auto' }}>
            <div className="small">加载失败：{activeError}</div>
            <div className="m-inline-actions">
              <Button size="sm" onClick={() => void loadBundle(activePage.id, { force: true })}>
                重试
              </Button>
            </div>
          </div>
        ) : null}

        {mountedPages.map(page => {
          const bundle = bundles[page.id]
          if (bundle === undefined) return null
          const isCurrent = page.id === activePage.id
          return (
            <div
              key={page.id}
              data-testid={`mobile-bot-custom-sandbox-slot-${page.id}`}
              style={{
                display: isCurrent ? 'flex' : 'none',
                flex: 1,
                minHeight: 0,
                width: '100%',
                height: '100%',
              }}
            >
              <BotPageErrorBoundary
                resetKey={`${bot.id}:${page.id}`}
                pageId={page.id}
                pageTitle={page.title}
                onPrefillChat={props.onPrefillChat}
                onBackToOverview={props.onBackToOverview}
              >
                <BotPageSandbox
                  bundle={bundle}
                  hostState={hostStatesByPageId.get(page.id)!}
                  readData={readData}
                  listProjectFiles={listProjectFiles}
                  readProjectFile={readProjectFile}
                  onPrefillChat={props.onPrefillChat}
                  onOpenTab={handleOpenTabFromPage}
                  onOpenTask={chatId => props.onOpenTask(chatId)}
                  onRunFlow={flowId =>
                    props.onRunFlowNow ? props.onRunFlowNow(flowId) : Promise.resolve()
                  }
                  resolveFlowName={resolveFlowName}
                  subscribeDataPush={subscribeDataPush}
                  hidden={hidden || !isCurrent}
                  hiddenRecycleMs={MOBILE_BOT_PAGE_HIDDEN_RECYCLE_MS}
                  onBackToOverview={props.onBackToOverview}
                  {...(externalSwipe !== undefined ? { onSwipeBack: handleSandboxSwipeBack } : {})}
                />
              </BotPageErrorBoundary>
            </div>
          )
        })}
      </div>

      <MobileBottomSheet
        open={moreOpen}
        title="全部自定义页"
        onClose={() => setMoreOpen(false)}
      >
        <div data-testid="mobile-bot-custom-more-sheet">
          {pages.map(page => {
            const selected = page.id === activePage.id
            const badge = pageBadges[page.id]
            return (
              <button
                key={page.id}
                type="button"
                className={`m-card${selected ? ' active-outline' : ''}`}
                data-testid={`mobile-bot-custom-sheet-item-${page.id}`}
                onClick={() => {
                  onSelectPage(page.id)
                  setMoreOpen(false)
                }}
              >
                <div className="m-card-row">
                  <span>{page.icon ? page.icon : '🧩'}</span>
                  <span className="m-card-title">{page.title}</span>
                  {badge !== undefined ? <span className="m-badge">{badge}</span> : null}
                  {selected ? <span className="muted small">当前</span> : null}
                </div>
              </button>
            )
          })}
        </div>
      </MobileBottomSheet>
    </div>
  )
}
