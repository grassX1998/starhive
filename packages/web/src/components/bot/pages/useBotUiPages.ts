import type {
  BotUiDeletePageResponse,
  BotUiHistoryResponse,
  BotUiPageBundle,
  BotUiPageDefinition,
  BotUiReadDataResponse,
  BotUiRollbackPayload,
  BotUiRollbackResponse,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { BotRpcClient } from '../../../conn/botClient'
import type { ConnectionEvent } from '../../../conn/types'
import { useVisibilityRefresh } from '../../../hooks/useVisibilityRefresh'

/** LRU 最多保活的已打开自举页数量。 */
export const BOT_UI_MAX_MOUNTED_PAGES = 3

export type BotPageDataPushListener = (key: string, data: BotUiReadDataResponse) => void

export interface BotUiPagesConnection {
  bot: Pick<BotRpcClient, 'ui'>
  subscribe: (listener: (event: ConnectionEvent) => void) => () => void
}

export interface UseBotUiPagesResult {
  pages: BotUiPageDefinition[]
  pageBadges: Record<string, string | number>
  rev: string
  lastKnownGoodCommit: string | null
  loadingPages: boolean
  pagesError: string | null
  mountedPageIds: string[]
  bundles: Record<string, BotUiPageBundle>
  bundleLoading: Record<string, boolean>
  bundleErrors: Record<string, string>
  refreshPages: () => Promise<BotUiPageDefinition[]>
  activatePage: (pageId: string) => void
  loadBundle: (pageId: string, options?: { force?: boolean }) => Promise<BotUiPageBundle | null>
  loadHistory: (limit?: number) => Promise<BotUiHistoryResponse | null>
  rollback: (input: BotUiRollbackPayload) => Promise<BotUiRollbackResponse | null>
  rollbackToLastKnownGood: () => Promise<BotUiRollbackResponse | null>
  deletePage: (pageId: string) => Promise<BotUiDeletePageResponse | null>
  subscribeDataPush: (listener: BotPageDataPushListener) => () => void
}

/** 按 pinned 置顶 + order 升序 + id 字典序稳定排列自举页。 */
export function sortBotUiPages(pages: readonly BotUiPageDefinition[]): BotUiPageDefinition[] {
  return [...pages].sort(
    (a, b) =>
      Number(b.pinned === true) - Number(a.pinned === true) ||
      a.order - b.order ||
      a.id.localeCompare(b.id),
  )
}

/** 从 L2a 数据响应中提取轻量 Tab 角标值。 */
export function extractPageBadgeValue(data: BotUiReadDataResponse): string | number | undefined {
  const { json, content } = data
  if (typeof json === 'number' && Number.isFinite(json)) return json
  if (typeof json === 'string') {
    const trimmed = json.trim()
    return trimmed.length > 0 ? trimmed.slice(0, 16) : undefined
  }
  if (Array.isArray(json)) return json.length
  if (typeof json === 'object' && json !== null) {
    const rec = json as Record<string, unknown>
    for (const field of ['badge', 'count', 'total', 'value']) {
      const val = rec[field]
      if (typeof val === 'number' && Number.isFinite(val)) return val
      if (typeof val === 'string' && val.trim().length > 0) return val.trim().slice(0, 16)
    }
  }
  const trimmed = content.trim()
  if (trimmed.length > 0 && trimmed.length <= 16 && !trimmed.includes('\n')) {
    return trimmed
  }
  return undefined
}

/** 将 `pageId` 移至 LRU 队尾，超出上限时淘汰最早未活跃页面。 */
export function touchMountedLru(
  current: readonly string[],
  pageId: string,
  maxMounted = BOT_UI_MAX_MOUNTED_PAGES,
): string[] {
  const next = current.filter(id => id !== pageId)
  next.push(pageId)
  if (next.length > maxMounted) {
    return next.slice(next.length - maxMounted)
  }
  return next
}

export interface UseBotUiPagesOptions {
  /** LRU 最多保活的已打开自举页数量，默认 `BOT_UI_MAX_MOUNTED_PAGES`（3）。 */
  maxMounted?: number
}

/**
 * 统一管理任意 `botId`（`starhive` / `scenario` / `host`）的自举页清单、Bundle 缓存、
 * `badgeDataKey` 轻量徽标、LRU 保活以及 `ui_pages_changed` / `ui_data_changed` 实时事件响应。
 *
 * 当 `ready` 为 `false`（如宿主离线）时，保留同一 `botId` 下已加载页面与 Bundle 供只读展示，仅切换 `botId` 时重置。
 */
export function useBotUiPages(
  connection: BotUiPagesConnection | null | undefined,
  botId: string | null | undefined,
  ready = true,
  options?: UseBotUiPagesOptions,
): UseBotUiPagesResult {
  const maxMounted = Math.max(1, options?.maxMounted ?? BOT_UI_MAX_MOUNTED_PAGES)
  const [pages, setPages] = useState<BotUiPageDefinition[]>([])
  const [pageBadges, setPageBadges] = useState<Record<string, string | number>>({})
  const [rev, setRev] = useState('')
  const [lastKnownGoodCommit, setLastKnownGoodCommit] = useState<string | null>(null)
  const [loadingPages, setLoadingPages] = useState(false)
  const [pagesError, setPagesError] = useState<string | null>(null)
  const [mountedPageIds, setMountedPageIds] = useState<string[]>([])
  const [bundles, setBundles] = useState<Record<string, BotUiPageBundle>>({})
  const [bundleLoading, setBundleLoading] = useState<Record<string, boolean>>({})
  const [bundleErrors, setBundleErrors] = useState<Record<string, string>>({})

  const genRef = useRef(0)
  const pagesRef = useRef<BotUiPageDefinition[]>(pages)
  pagesRef.current = pages
  const mountedRef = useRef<string[]>(mountedPageIds)
  mountedRef.current = mountedPageIds
  const bundlesRef = useRef<Record<string, BotUiPageBundle>>(bundles)
  bundlesRef.current = bundles
  const dataListenersRef = useRef<Set<BotPageDataPushListener>>(new Set())

  const subscribeDataPush = useCallback((listener: BotPageDataPushListener): (() => void) => {
    dataListenersRef.current.add(listener)
    return () => {
      dataListenersRef.current.delete(listener)
    }
  }, [])

  const applyBadgeForKey = useCallback((key: string, data: BotUiReadDataResponse): void => {
    const targetPages = pagesRef.current.filter(p => p.badgeDataKey === key)
    if (targetPages.length === 0) return
    const value = extractPageBadgeValue(data)
    setPageBadges(prev => {
      const next = { ...prev }
      for (const page of targetPages) {
        if (value === undefined) delete next[page.id]
        else next[page.id] = value
      }
      return next
    })
  }, [])

  const refreshBadges = useCallback(
    async (pageList: readonly BotUiPageDefinition[], gen: number): Promise<void> => {
      if (connection == null || !botId || !ready) return
      const keys = new Set<string>()
      for (const page of pageList) {
        if (page.badgeDataKey !== undefined) keys.add(page.badgeDataKey)
      }
      if (keys.size === 0) {
        if (gen === genRef.current) setPageBadges({})
        return
      }
      const keyValues = new Map<string, string | number | undefined>()
      await Promise.all(
        Array.from(keys).map(async key => {
          try {
            const data = await connection.bot.ui.readData(botId, key)
            keyValues.set(key, extractPageBadgeValue(data))
          } catch {
            keyValues.set(key, undefined)
          }
        }),
      )
      if (gen !== genRef.current) return
      const next: Record<string, string | number> = {}
      for (const page of pageList) {
        if (page.badgeDataKey === undefined) continue
        const val = keyValues.get(page.badgeDataKey)
        if (val !== undefined) next[page.id] = val
      }
      setPageBadges(next)
    },
    [botId, connection, ready],
  )

  const loadBundle = useCallback(
    async (pageId: string, options?: { force?: boolean }): Promise<BotUiPageBundle | null> => {
      if (!options?.force && bundlesRef.current[pageId] !== undefined) {
        return bundlesRef.current[pageId] ?? null
      }
      if (connection == null || !botId || !ready) return null
      const gen = genRef.current
      setBundleLoading(prev => ({ ...prev, [pageId]: true }))
      setBundleErrors(prev => {
        if (!(pageId in prev)) return prev
        const next = { ...prev }
        delete next[pageId]
        return next
      })
      try {
        const res = await connection.bot.ui.readPageBundle(botId, pageId)
        if (gen !== genRef.current) return null
        setBundles(prev => ({ ...prev, [pageId]: res.bundle }))
        return res.bundle
      } catch (err) {
        if (gen !== genRef.current) return null
        const message = err instanceof Error ? err.message : String(err)
        setBundleErrors(prev => ({ ...prev, [pageId]: message }))
        return null
      } finally {
        if (gen === genRef.current) {
          setBundleLoading(prev => ({ ...prev, [pageId]: false }))
        }
      }
    },
    [botId, connection, ready],
  )

  const refreshPages = useCallback(async (): Promise<BotUiPageDefinition[]> => {
    if (connection == null || !botId || !ready) return pagesRef.current
    const gen = genRef.current
    setLoadingPages(true)
    setPagesError(null)
    try {
      const res = await connection.bot.ui.listPages(botId)
      if (gen !== genRef.current) return []
      const sorted = sortBotUiPages(res.pages)
      const validIds = new Set(sorted.map(p => p.id))
      setPages(sorted)
      setRev(res.rev)
      setLastKnownGoodCommit(res.lastKnownGoodCommit ?? null)
      setMountedPageIds(prev => prev.filter(id => validIds.has(id)))
      setBundles(prev => {
        const next: Record<string, BotUiPageBundle> = {}
        for (const [id, bundle] of Object.entries(prev)) {
          if (validIds.has(id)) next[id] = bundle
        }
        return next
      })
      void refreshBadges(sorted, gen)
      return sorted
    } catch (err) {
      if (gen !== genRef.current) return []
      setPagesError(err instanceof Error ? err.message : String(err))
      return []
    } finally {
      if (gen === genRef.current) {
        setLoadingPages(false)
      }
    }
  }, [botId, connection, ready, refreshBadges])

  const activatePage = useCallback(
    (pageId: string): void => {
      setMountedPageIds(prev => {
        if (prev.length > 0 && prev[prev.length - 1] === pageId && prev.length <= maxMounted) {
          return prev
        }
        return touchMountedLru(prev, pageId, maxMounted)
      })
      const targetPage = pagesRef.current.find(p => p.id === pageId)
      if (targetPage?.kind === 'proxy-embed') return
      void loadBundle(pageId)
    },
    [loadBundle, maxMounted],
  )

  const loadHistory = useCallback(
    async (limit = 20): Promise<BotUiHistoryResponse | null> => {
      if (connection == null || !botId || !ready) return null
      return connection.bot.ui.history(botId, limit)
    },
    [botId, connection, ready],
  )

  const rollback = useCallback(
    async (input: BotUiRollbackPayload): Promise<BotUiRollbackResponse | null> => {
      if (connection == null || !botId || !ready) return null
      const res = await connection.bot.ui.rollback(botId, input)
      const latestPages = await refreshPages()
      const validSandboxIds = new Set(latestPages.filter(p => p.kind !== 'proxy-embed').map(p => p.id))
      const toReload = mountedRef.current.filter(id => validSandboxIds.has(id))
      await Promise.all(toReload.map(id => loadBundle(id, { force: true })))
      return res
    },
    [botId, connection, loadBundle, ready, refreshPages],
  )

  const rollbackToLastKnownGood = useCallback(
    (): Promise<BotUiRollbackResponse | null> => rollback({ toLastKnownGood: true }),
    [rollback],
  )

  const deletePage = useCallback(
    async (pageId: string): Promise<BotUiDeletePageResponse | null> => {
      if (connection == null || !botId || !ready) return null
      const res = await connection.bot.ui.deletePage(botId, pageId)
      setMountedPageIds(prev => prev.filter(id => id !== pageId))
      setBundles(prev => {
        if (!(pageId in prev)) return prev
        const next = { ...prev }
        delete next[pageId]
        return next
      })
      setPageBadges(prev => {
        if (!(pageId in prev)) return prev
        const next = { ...prev }
        delete next[pageId]
        return next
      })
      await refreshPages()
      return res
    },
    [botId, connection, ready, refreshPages],
  )

  // 仅在切换 botId 时清空内存态，宿主离线（ready=false）时保留已加载页面只读态。
  useEffect(() => {
    genRef.current += 1
    setPages([])
    setPageBadges({})
    setRev('')
    setLastKnownGoodCommit(null)
    setPagesError(null)
    setMountedPageIds([])
    setBundles({})
    setBundleLoading({})
    setBundleErrors({})
  }, [botId])

  useVisibilityRefresh(connection != null && Boolean(botId) && ready, () => {
    void refreshPages()
  })

  useEffect(() => {
    if (connection == null || !botId || !ready) return

    void refreshPages()

    return connection.subscribe(event => {
      if (event.type === 'state' && event.state === 'open') {
        void refreshPages()
        return
      }
      if (event.type !== 'bot-event' || event.botId !== botId) return

      if (event.event.type === 'ui_pages_changed') {
        const changedIds = event.event.changedPageIds
        void refreshPages().then(latestPages => {
          const validSandboxIds = new Set(latestPages.filter(p => p.kind !== 'proxy-embed').map(p => p.id))
          const targets = mountedRef.current.filter(id => {
            if (!validSandboxIds.has(id)) return false
            if (changedIds === undefined || changedIds.length === 0) return true
            return changedIds.includes(id)
          })
          for (const id of targets) {
            void loadBundle(id, { force: true })
          }
        })
        return
      }

      if (event.event.type === 'ui_data_changed') {
        const gen = genRef.current
        const mountedSet = new Set(mountedRef.current)
        const mountedPages = pagesRef.current.filter(p => mountedSet.has(p.id))
        const badgeKeys = new Set(
          pagesRef.current.map(p => p.badgeDataKey).filter((k): k is string => k !== undefined),
        )
        if (mountedPages.length === 0 && dataListenersRef.current.size === 0 && badgeKeys.size === 0) {
          return
        }

        for (const key of event.event.keys) {
          const isBadgeKey = badgeKeys.has(key)
          const interested =
            isBadgeKey ||
            mountedPages.length === 0 ||
            mountedPages.some(
              p =>
                p.dataSubscriptions === undefined ||
                p.dataSubscriptions.length === 0 ||
                p.dataSubscriptions.includes(key),
            )
          if (!interested) continue
          void connection.bot.ui
            .readData(botId, key)
            .then(data => {
              if (gen !== genRef.current) return
              if (isBadgeKey) applyBadgeForKey(key, data)
              for (const listener of dataListenersRef.current) {
                listener(key, data)
              }
            })
            .catch(() => {
              // 单键读取失败（如文件已删）静默忽略，不打断其余页面。
            })
        }
      }
    })
  }, [applyBadgeForKey, botId, connection, loadBundle, ready, refreshPages])

  return {
    pages,
    pageBadges,
    rev,
    lastKnownGoodCommit,
    loadingPages,
    pagesError,
    mountedPageIds,
    bundles,
    bundleLoading,
    bundleErrors,
    refreshPages,
    activatePage,
    loadBundle,
    loadHistory,
    rollback,
    rollbackToLastKnownGood,
    deletePage,
    subscribeDataPush,
  }
}
