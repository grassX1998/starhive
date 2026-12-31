import type {
  BotUiHistoryEntry,
  BotUiPageDefinition,
  DeviceSummary,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../../conn/UiConnection'
import { useActiveTheme, useResolvedScheme } from '../../../hooks/useScheme'
import {
  BotPageSandbox,
  useBotUiPages,
  type HostBridgeSnapshot,
} from '../pages'
import {
  BotDisplayMenu,
  BotPageDeleteDialog,
  BotPageHistoryModal,
} from './BotDisplayPageModals'
import styles from './BotDisplayShell.module.css'
import type { BotDisplayTabId } from './BotDisplayShell'
import { BotProxyEmbedView } from './BotProxyEmbedView'

export interface UseBotDisplayPagesOptions {
  connection: UiConnection | null | undefined
  botId: string
  botKind: string
  botName: string
  hostDeviceId: string
  online: boolean
  canWrite: boolean
  devices?: readonly DeviceSummary[]
  activeTabId: BotDisplayTabId
  onSelectTab: (tabId: BotDisplayTabId) => void
  hostMeta: Record<string, unknown>
  onPrefillChat: (text: string) => void
  onOpenTask: (chatId: string) => void
  onRunFlow: (flowId: string) => Promise<unknown>
  resolveFlowName?: (flowId: string) => string | undefined
  onToast?: (message: string) => void
}

export interface UseBotDisplayPagesResult {
  hasUiClient: boolean
  pages: BotUiPageDefinition[]
  pageBadges: Record<string, string | number>
  mountedPageIds: string[]
  offlineReadOnly: boolean
  renderCustomPage: (page: BotUiPageDefinition, options?: { hidden: boolean }) => ReactNode
  menuNode: ReactNode
  modalsNode: ReactNode
}

/** 生成结构化的「+ 新建页面」对话预填提示词（仅预填，不自动发送）。 */
export function buildNewCustomPagePrompt(workspaceLabel: string): string {
  return [
    `请帮我为「${workspaceLabel}」自举一个新的自定义展示页面：`,
    '- 页面主题与用途：',
    '- 需要展示的数据来源（宿主态 / data/*.json / 纳管项目只读文件）：',
    '- 期望写入 ui/pages.json 并提供可交互视图。',
  ].join('\n')
}

/** 生成「让 Bot 修改此页」对话预填提示词（仅预填，不自动发送）。 */
export function buildEditCustomPagePrompt(page: BotUiPageDefinition): string {
  return `请帮我修改自定义页面「${page.title}」（id: ${page.id}，入口：${page.entry}），我希望调整如下内容：\n`
}

/**
 * 双工作区（BotWorkspace / DeviceHostWorkspace）共享的自举页全生命周期控制器：
 * - 接入 `useBotUiPages(connection, botId, online)` 与 LRU 最多 3 页保活；
 * - 构造 L1 `HostBridgeSnapshot` 并挂载 `BotPageSandbox`；
 * - 提供 `[⋮]` 菜单、Git 版本历史与一键回滚弹窗、宿主原生删除确认弹窗；
 * - 宿主离线时保留内存态已加载自举页只读展示，并禁用回滚/删除等写操作。
 */
export function useBotDisplayPages(options: UseBotDisplayPagesOptions): UseBotDisplayPagesResult {
  const {
    connection,
    botId,
    botKind,
    botName,
    hostDeviceId,
    online,
    canWrite,
    devices,
    activeTabId,
    onSelectTab,
    hostMeta,
    onPrefillChat,
    onOpenTask,
    onRunFlow,
    resolveFlowName,
    onToast,
  } = options

  const hasUiClient =
    connection !== null &&
    connection !== undefined &&
    typeof connection.bot?.ui?.listPages === 'function'

  const uiPages = useBotUiPages(hasUiClient ? connection : null, botId, online)
  const {
    pages: uiPageList,
    pageBadges: uiPageBadges,
    mountedPageIds: uiMountedPageIds,
    bundles: uiBundles,
    bundleLoading: uiBundleLoading,
    bundleErrors: uiBundleErrors,
    loadingPages: uiLoadingPages,
    rev: uiRev,
    lastKnownGoodCommit: uiLkg,
    activatePage,
    loadBundle,
    loadHistory,
    refreshPages,
    rollback,
    deletePage,
    subscribeDataPush,
  } = uiPages
  const activeTheme = useActiveTheme()
  const resolvedScheme = useResolvedScheme()

  const [menuOpen, setMenuOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyRollingBack, setHistoryRollingBack] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [historyEntries, setHistoryEntries] = useState<BotUiHistoryEntry[]>([])
  const [historyLkg, setHistoryLkg] = useState<string | null>(null)
  const [pendingDeletePage, setPendingDeletePage] = useState<BotUiPageDefinition | null>(null)
  const [deletingPage, setDeletingPage] = useState(false)

  const canRefresh = hasUiClient && online
  const canMutate = hasUiClient && online && canWrite

  const activeCustomPage = useMemo(
    () => (activeTabId === 'overview' ? null : uiPageList.find(p => p.id === activeTabId) ?? null),
    [activeTabId, uiPageList],
  )

  useEffect(() => {
    if (activeTabId === 'overview') return
    if (uiPageList.some(p => p.id === activeTabId)) {
      activatePage(activeTabId)
    } else if (!uiLoadingPages && uiRev !== '') {
      onSelectTab('overview')
    }
  }, [activatePage, activeTabId, onSelectTab, uiLoadingPages, uiPageList, uiRev])

  const hostMetaUpdatedAt = useMemo(() => Date.now(), [hostMeta, online, activeTabId])

  const fetchHistory = useCallback(async () => {
    if (!canRefresh) return
    setHistoryLoading(true)
    setHistoryError(null)
    try {
      const res = await loadHistory(20)
      if (res !== null) {
        setHistoryEntries(res.entries)
        setHistoryLkg(res.lastKnownGoodCommit)
      }
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : String(err))
    } finally {
      setHistoryLoading(false)
    }
  }, [canRefresh, loadHistory])

  const handleOpenHistory = useCallback(() => {
    setHistoryOpen(true)
    void fetchHistory()
  }, [fetchHistory])

  const handleRollback = useCallback(
    async (input: { commit?: string; toLastKnownGood?: boolean }) => {
      if (!canMutate) return
      setHistoryRollingBack(true)
      setHistoryError(null)
      try {
        const res = await rollback(input)
        if (res !== null) {
          onToast?.(`已回滚自举页至版本 ${res.targetCommit.slice(0, 8)}`)
          if (historyOpen) await fetchHistory()
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setHistoryError(msg)
        onToast?.(`回滚失败：${msg}`)
      } finally {
        setHistoryRollingBack(false)
      }
    },
    [canMutate, fetchHistory, historyOpen, onToast, rollback],
  )

  const handleRollbackLastKnownGood = useCallback(async () => {
    await handleRollback({ toLastKnownGood: true })
  }, [handleRollback])

  const handleConfirmDelete = useCallback(async () => {
    if (pendingDeletePage === null || !canMutate) return
    const target = pendingDeletePage
    setDeletingPage(true)
    try {
      await deletePage(target.id)
      setPendingDeletePage(null)
      if (activeTabId === target.id) onSelectTab('overview')
      onToast?.(`已删除自定义页面「${target.title}」`)
    } catch (err) {
      onToast?.(`删除页面失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setDeletingPage(false)
    }
  }, [activeTabId, canMutate, deletePage, onSelectTab, onToast, pendingDeletePage])

  const handleRefreshCurrent = useCallback(() => {
    if (!canRefresh) return
    if (activeCustomPage !== null && activeCustomPage.kind !== 'proxy-embed') {
      void loadBundle(activeCustomPage.id, { force: true })
    } else {
      void refreshPages()
    }
  }, [activeCustomPage, canRefresh, loadBundle, refreshPages])

  const readData = useCallback(
    (key: string) => {
      if (!hasUiClient || !online) {
        return Promise.reject(new Error('宿主离线，无法读取实时数据'))
      }
      return connection.bot.ui.readData(botId, key)
    },
    [botId, connection, hasUiClient, online],
  )

  const listProjectFiles = useCallback(
    (projectPath: string, relDir?: string) => {
      if (!hasUiClient || !online) {
        return Promise.reject(new Error('宿主离线，无法读取项目文件列表'))
      }
      return connection.bot.ui.listProjectFiles(botId, projectPath, relDir)
    },
    [botId, connection, hasUiClient, online],
  )

  const readProjectFile = useCallback(
    (projectPath: string, relPath: string) => {
      if (!hasUiClient || !online) {
        return Promise.reject(new Error('宿主离线，无法读取项目文件内容'))
      }
      return connection.bot.ui.readProjectFile(botId, projectPath, relPath)
    },
    [botId, connection, hasUiClient, online],
  )

  const guardedRunFlow = useCallback(
    (flowId: string) => {
      if (!online) return Promise.reject(new Error('宿主离线，无法执行 Flow'))
      if (!canWrite) return Promise.reject(new Error('当前为只读权限，无法执行 Flow'))
      return onRunFlow(flowId)
    },
    [canWrite, onRunFlow, online],
  )

  const renderCustomPage = useCallback(
    (page: BotUiPageDefinition, renderOpts?: { hidden: boolean }): ReactNode => {
      const hidden = renderOpts?.hidden ?? false
      if (page.kind === 'proxy-embed') {
        return (
          <BotProxyEmbedView
            botId={botId}
            page={page}
            hidden={hidden}
            canWrite={canWrite}
            {...(devices !== undefined ? { devices } : {})}
            onBackToOverview={() => onSelectTab('overview')}
          />
        )
      }
      const bundle = uiBundles[page.id]
      const loading = uiBundleLoading[page.id] === true
      const loadError = uiBundleErrors[page.id]

      if (bundle === undefined) {
        return (
          <div className={styles.pagePlaceholder} data-testid={`bot-page-loading-${page.id}`}>
            {loadError !== undefined ? (
              <>
                <div>加载自举页「{page.title}」失败：{loadError}</div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn"
                    disabled={!canRefresh}
                    onClick={() => void loadBundle(page.id, { force: true })}
                  >
                    重试加载
                  </button>
                  <button type="button" className="btn" onClick={() => onSelectTab('overview')}>
                    切回概览
                  </button>
                </div>
              </>
            ) : !online ? (
              <>
                <div>宿主离线，页面「{page.title}」尚未缓存到内存</div>
                <button type="button" className="btn" onClick={() => onSelectTab('overview')}>
                  切回概览
                </button>
              </>
            ) : (
              <div>{loading ? `正在加载自举页「${page.title}」…` : `准备加载「${page.title}」…`}</div>
            )}
          </div>
        )
      }

      const hostState: HostBridgeSnapshot = {
        botId,
        botKind,
        botName,
        pageId: page.id,
        pageTitle: page.title,
        scheme: resolvedScheme,
        themeId: activeTheme.meta.id,
        online,
        hostDeviceId,
        activeTabId,
        updatedAt: hostMetaUpdatedAt,
        meta: hostMeta,
      }

      return (
        <BotPageSandbox
          bundle={bundle}
          hostState={hostState}
          readData={readData}
          listProjectFiles={listProjectFiles}
          readProjectFile={readProjectFile}
          onPrefillChat={onPrefillChat}
          onOpenTab={tabId => onSelectTab(tabId)}
          onOpenTask={onOpenTask}
          onRunFlow={guardedRunFlow}
          {...(resolveFlowName !== undefined ? { resolveFlowName } : {})}
          {...(canMutate ? { onRollback: handleRollbackLastKnownGood } : {})}
          onBackToOverview={() => onSelectTab('overview')}
          subscribeDataPush={subscribeDataPush}
          hidden={hidden}
        />
      )
    },
    [
      activeTabId,
      activeTheme.meta.id,
      botId,
      botKind,
      botName,
      canMutate,
      canRefresh,
      canWrite,
      devices,
      guardedRunFlow,
      handleRollbackLastKnownGood,
      hostDeviceId,
      hostMeta,
      hostMetaUpdatedAt,
      listProjectFiles,
      loadBundle,
      onOpenTask,
      onPrefillChat,
      onSelectTab,
      online,
      readData,
      readProjectFile,
      resolveFlowName,
      resolvedScheme,
      subscribeDataPush,
      uiBundleErrors,
      uiBundleLoading,
      uiBundles,
    ],
  )

  const menuNode = hasUiClient ? (
    <BotDisplayMenu
      open={menuOpen}
      targetPage={activeCustomPage}
      canMutate={canMutate}
      canRefresh={canRefresh}
      onToggle={() => setMenuOpen(v => !v)}
      onClose={() => setMenuOpen(false)}
      onRefreshCurrent={handleRefreshCurrent}
      onOpenHistory={handleOpenHistory}
      onEditWithBot={page => onPrefillChat(buildEditCustomPagePrompt(page))}
      onRequestDelete={page => setPendingDeletePage(page)}
    />
  ) : null

  const modalsNode = (
    <>
      <BotPageHistoryModal
        open={historyOpen}
        loading={historyLoading}
        rollingBack={historyRollingBack}
        error={historyError}
        entries={historyEntries}
        lastKnownGoodCommit={historyLkg ?? uiLkg}
        canMutate={canMutate}
        onRefresh={() => void fetchHistory()}
        onRollbackToCommit={commit => void handleRollback({ commit })}
        onRollbackToLastKnownGood={() => void handleRollbackLastKnownGood()}
        onClose={() => setHistoryOpen(false)}
      />
      <BotPageDeleteDialog
        page={pendingDeletePage}
        deleting={deletingPage}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!deletingPage) setPendingDeletePage(null)
        }}
      />
    </>
  )

  const offlineReadOnly = !online && activeCustomPage !== null && uiBundles[activeCustomPage.id] !== undefined

  return {
    hasUiClient,
    pages: uiPageList,
    pageBadges: uiPageBadges,
    mountedPageIds: uiMountedPageIds,
    offlineReadOnly,
    renderCustomPage,
    menuNode,
    modalsNode,
  }
}
