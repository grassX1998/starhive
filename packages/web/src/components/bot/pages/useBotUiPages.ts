import type {
  BotUiDeletePageResponse,
  BotUiPageBundle,
  BotUiPageDefinition,
  BotUiReadDataResponse,
  BotUiRollbackResponse,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { BotRpcClient } from '../../../conn/botClient'
import type { ConnectionEvent } from '../../../conn/types'

/** LRU 最多保活的已打开自举页数量。 */
export const BOT_UI_MAX_MOUNTED_PAGES = 3

export type BotPageDataPushListener = (key: string, data: BotUiReadDataResponse) => void

export interface BotUiPagesConnection {
  bot: Pick<BotRpcClient, 'ui'>
  subscribe: (listener: (event: ConnectionEvent) => void) => () => void
}

export interface UseBotUiPagesResult {
  pages: BotUiPageDefinition[]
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
  rollbackToLastKnownGood: () => Promise<BotUiRollbackResponse | null>
  deletePage: (pageId: string) => Promise<BotUiDeletePageResponse | null>
  subscribeDataPush: (listener: BotPageDataPushListener) => () => void
}

function sortPages(pages: readonly BotUiPageDefinition[]): BotUiPageDefinition[] {
  return [...pages].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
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

/**
 * 统一管理任意 `botId`（`starhive` / `scenario` / `host`）的自举页清单、Bundle 缓存、
 * LRU 最多 3 页保活以及 `ui_pages_changed` / `ui_data_changed` 实时事件响应。
 */
export function useBotUiPages(
  connection: BotUiPagesConnection | null | undefined,
  botId: string | null | undefined,
): UseBotUiPagesResult {
  const [pages, setPages] = useState<BotUiPageDefinition[]>([])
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

  const loadBundle = useCallback(
    async (pageId: string, options?: { force?: boolean }): Promise<BotUiPageBundle | null> => {
      if (connection == null || !botId) return null
      if (!options?.force && bundlesRef.current[pageId] !== undefined) {
        return bundlesRef.current[pageId] ?? null
      }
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
    [botId, connection],
  )

  const refreshPages = useCallback(async (): Promise<BotUiPageDefinition[]> => {
    if (connection == null || !botId) return []
    const gen = genRef.current
    setLoadingPages(true)
    setPagesError(null)
    try {
      const res = await connection.bot.ui.listPages(botId)
      if (gen !== genRef.current) return []
      const sorted = sortPages(res.pages)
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
  }, [botId, connection])

  const activatePage = useCallback(
    (pageId: string): void => {
      setMountedPageIds(prev => touchMountedLru(prev, pageId, BOT_UI_MAX_MOUNTED_PAGES))
      void loadBundle(pageId)
    },
    [loadBundle],
  )

  const rollbackToLastKnownGood = useCallback(async (): Promise<BotUiRollbackResponse | null> => {
    if (connection == null || !botId) return null
    const res = await connection.bot.ui.rollback(botId, { toLastKnownGood: true })
    const latestPages = await refreshPages()
    const validIds = new Set(latestPages.map(p => p.id))
    const toReload = mountedRef.current.filter(id => validIds.has(id))
    await Promise.all(toReload.map(id => loadBundle(id, { force: true })))
    return res
  }, [botId, connection, loadBundle, refreshPages])

  const deletePage = useCallback(
    async (pageId: string): Promise<BotUiDeletePageResponse | null> => {
      if (connection == null || !botId) return null
      const res = await connection.bot.ui.deletePage(botId, pageId)
      setMountedPageIds(prev => prev.filter(id => id !== pageId))
      setBundles(prev => {
        if (!(pageId in prev)) return prev
        const next = { ...prev }
        delete next[pageId]
        return next
      })
      await refreshPages()
      return res
    },
    [botId, connection, refreshPages],
  )

  useEffect(() => {
    genRef.current += 1
    setPages([])
    setRev('')
    setLastKnownGoodCommit(null)
    setPagesError(null)
    setMountedPageIds([])
    setBundles({})
    setBundleLoading({})
    setBundleErrors({})

    if (connection == null || !botId) return

    void refreshPages()

    return connection.subscribe(event => {
      if (event.type !== 'bot-event' || event.botId !== botId) return

      if (event.event.type === 'ui_pages_changed') {
        const changedIds = event.event.changedPageIds
        void refreshPages().then(latestPages => {
          const validIds = new Set(latestPages.map(p => p.id))
          const targets = mountedRef.current.filter(id => {
            if (!validIds.has(id)) return false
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
        if (mountedPages.length === 0 && dataListenersRef.current.size === 0) return

        for (const key of event.event.keys) {
          const interested =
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
  }, [botId, connection, loadBundle, refreshPages])

  return {
    pages,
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
    rollbackToLastKnownGood,
    deletePage,
    subscribeDataPush,
  }
}
