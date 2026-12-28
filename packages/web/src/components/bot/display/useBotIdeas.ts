import {
  BOT_IDEA_NOTES_MAX_CHARS,
  BOT_IDEA_TITLE_MAX_CHARS,
  type BotIdeaItem,
  type BotIdeasPromoteToTaskResponse,
  type BotIdeasUpsertPayload,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { BotRpcClient } from '../../../conn/botClient'
import type { ConnectionEvent } from '../../../conn/types'
import { useVisibilityRefresh } from '../../../hooks/useVisibilityRefresh'

export interface BotIdeasConnection {
  bot: Pick<BotRpcClient, 'ideas'>
  subscribe: (listener: (event: ConnectionEvent) => void) => () => void
}

export interface UseBotIdeasResult {
  ideas: BotIdeaItem[]
  loading: boolean
  error: string | null
  clearError: () => void
  promotingIds: ReadonlySet<string>
  recentlyPromotedTaskIds: ReadonlySet<string>
  refresh: () => Promise<BotIdeaItem[]>
  upsertIdea: (input: BotIdeasUpsertPayload) => Promise<BotIdeaItem | null>
  deleteIdea: (ideaId: string) => Promise<boolean>
  promoteIdea: (ideaId: string) => Promise<BotIdeasPromoteToTaskResponse | null>
}

const HIGHLIGHT_TTL_MS = 6000

/** 对远端异常文案做兜底可读化清洗，避免旧端或异常路径裸吐原始 Zod JSON 数组。 */
export function formatIdeaErrorMessage(err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err)).trim()
  if (raw.length === 0) return '操作失败，请稍后重试'
  if (raw.startsWith('[') && raw.endsWith(']')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed) && parsed.length > 0) {
        const first = parsed[0] as { path?: unknown; code?: unknown; message?: unknown }
        const field = Array.isArray(first.path) ? first.path[0] : undefined
        if (field === 'title' && first.code === 'too_big') {
          return `Idea 内容最多支持 ${BOT_IDEA_TITLE_MAX_CHARS.toLocaleString('en-US')} 字，请精简后重试`
        }
        if (field === 'title' && (first.code === 'too_small' || first.code === 'custom')) {
          return 'Idea 内容不能为空'
        }
        if (field === 'notes' && first.code === 'too_big') {
          return `备注最多支持 ${BOT_IDEA_NOTES_MAX_CHARS.toLocaleString('en-US')} 字，请精简后重试`
        }
        if (typeof first.message === 'string' && first.message.trim().length > 0) {
          return first.message.trim()
        }
      }
    } catch {
      // 非 JSON 数组时保留原文
    }
  }
  return raw
}

/**
 * 订阅并管理任意 Bot（starhive / scenario / host）的原生 Idea List：
 * - 初始化拉取 `ideas.list`，并通过 `bot-event` 的 `ideas_changed` 实现多标签页与多端零刷新实时同步；
 * - 当某条 Idea 由 `promoting`/`backlog` 确定性回填为 `promoted`（带 `linkedTaskChatId`）时，
 *   短暂记录 `recentlyPromotedTaskIds` 供左侧活跃任务列呈现入列高亮反馈；
 * - 宿主离线时保留内存态已加载列表供只读查看，仅切换 `botId` 时重置。
 */
export function useBotIdeas(
  connection: BotIdeasConnection | null | undefined,
  botId: string | null | undefined,
  ready = true,
  onToast?: (message: string) => void,
): UseBotIdeasResult {
  const [ideas, setIdeas] = useState<BotIdeaItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [promotingIds, setPromotingIds] = useState<Set<string>>(() => new Set())
  const [recentlyPromotedTaskIds, setRecentlyPromotedTaskIds] = useState<Set<string>>(
    () => new Set(),
  )

  const genRef = useRef(0)
  const prevByIdRef = useRef<Map<string, BotIdeaItem>>(new Map())
  const highlightTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const onToastRef = useRef(onToast)
  onToastRef.current = onToast

  const hasIdeasClient =
    connection !== null &&
    connection !== undefined &&
    typeof connection.bot?.ideas?.list === 'function'

  const markTaskHighlighted = useCallback((chatId: string) => {
    setRecentlyPromotedTaskIds(prev => {
      if (prev.has(chatId)) return prev
      const next = new Set(prev)
      next.add(chatId)
      return next
    })
    const existing = highlightTimersRef.current.get(chatId)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      highlightTimersRef.current.delete(chatId)
      setRecentlyPromotedTaskIds(prev => {
        if (!prev.has(chatId)) return prev
        const next = new Set(prev)
        next.delete(chatId)
        return next
      })
    }, HIGHLIGHT_TTL_MS)
    highlightTimersRef.current.set(chatId, timer)
  }, [])

  const applyIdeasSnapshot = useCallback(
    (nextIdeas: BotIdeaItem[], detectNewPromotions: boolean) => {
      if (detectNewPromotions) {
        const prevMap = prevByIdRef.current
        for (const item of nextIdeas) {
          if (item.status === 'promoted' && item.linkedTaskChatId !== undefined) {
            const prev = prevMap.get(item.id)
            if (prev !== undefined && prev.status !== 'promoted') {
              markTaskHighlighted(item.linkedTaskChatId)
            }
          }
        }
      }
      prevByIdRef.current = new Map(nextIdeas.map(i => [i.id, i]))
      setIdeas(nextIdeas)
    },
    [markTaskHighlighted],
  )

  useEffect(() => {
    genRef.current += 1
    prevByIdRef.current = new Map()
    setIdeas([])
    setError(null)
    setPromotingIds(new Set())
    setRecentlyPromotedTaskIds(new Set())
    for (const timer of highlightTimersRef.current.values()) clearTimeout(timer)
    highlightTimersRef.current.clear()
  }, [botId])

  useEffect(() => {
    const timers = highlightTimersRef.current
    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const refresh = useCallback(async (): Promise<BotIdeaItem[]> => {
    if (!hasIdeasClient || !botId) return []
    const gen = genRef.current
    setLoading(true)
    setError(null)
    try {
      const res = await connection.bot.ideas.list(botId)
      if (gen !== genRef.current) return []
      applyIdeasSnapshot(res.ideas, false)
      return res.ideas
    } catch (err) {
      if (gen === genRef.current) {
        setError(formatIdeaErrorMessage(err))
      }
      return []
    } finally {
      if (gen === genRef.current) setLoading(false)
    }
  }, [applyIdeasSnapshot, botId, connection, hasIdeasClient])

  useEffect(() => {
    if (!hasIdeasClient || !botId || !ready) return
    void refresh()
    return connection.subscribe(event => {
      if (event.type === 'state' && event.state === 'open') {
        void refresh()
        return
      }
      if (event.type !== 'bot-event' || event.botId !== botId) return
      if (event.event.type === 'ideas_changed') {
        applyIdeasSnapshot(event.event.ideas, true)
      }
    })
  }, [applyIdeasSnapshot, botId, connection, hasIdeasClient, ready, refresh])

  useVisibilityRefresh(hasIdeasClient && Boolean(botId) && ready, () => {
    void refresh()
  })

  const clearError = useCallback(() => {
    setError(null)
  }, [])

  const upsertIdea = useCallback(
    async (input: BotIdeasUpsertPayload): Promise<BotIdeaItem | null> => {
      if (!hasIdeasClient || !botId) return null
      try {
        const res = await connection.bot.ideas.upsert(botId, input)
        setError(null)
        applyIdeasSnapshot(res.ideas, false)
        return res.idea
      } catch (err) {
        const msg = formatIdeaErrorMessage(err)
        setError(msg)
        onToastRef.current?.(`保存 Idea 失败：${msg}`)
        return null
      }
    },
    [applyIdeasSnapshot, botId, connection, hasIdeasClient],
  )

  const deleteIdea = useCallback(
    async (ideaId: string): Promise<boolean> => {
      if (!hasIdeasClient || !botId) return false
      try {
        const res = await connection.bot.ideas.delete(botId, ideaId)
        setError(null)
        applyIdeasSnapshot(res.ideas, false)
        return res.deleted
      } catch (err) {
        const msg = formatIdeaErrorMessage(err)
        setError(msg)
        onToastRef.current?.(`删除 Idea 失败：${msg}`)
        return false
      }
    },
    [applyIdeasSnapshot, botId, connection, hasIdeasClient],
  )

  const promoteIdea = useCallback(
    async (ideaId: string): Promise<BotIdeasPromoteToTaskResponse | null> => {
      if (!hasIdeasClient || !botId) return null
      setPromotingIds(prev => {
        const next = new Set(prev)
        next.add(ideaId)
        return next
      })
      try {
        const res = await connection.bot.ideas.promoteToTask(botId, ideaId)
        setError(null)
        setIdeas(prev => {
          const next = prev.map(item => {
            if (item.id !== res.idea.id) return item
            if (item.status === 'promoted' && res.idea.status !== 'promoted') {
              return item
            }
            return res.idea
          })
          prevByIdRef.current = new Map(next.map(i => [i.id, i]))
          return next
        })
        if (res.alreadyLinked) {
          onToastRef.current?.('该 Idea 已关联调研 Task')
        } else if (res.alreadyPromoting) {
          onToastRef.current?.('该 Idea 正在派发中，请等待 Bot 创建 Task')
        } else if (res.accepted) {
          onToastRef.current?.(
            res.outcome === 'queued'
              ? 'Bot 正在运行中，已将转调研指令加入排队，当前轮结束后自动创建 Task'
              : '已直发给 Bot，正在创建只读调研 Task…',
          )
        }
        return res
      } catch (err) {
        const msg = formatIdeaErrorMessage(err)
        setError(msg)
        onToastRef.current?.(`转调研派发失败：${msg}`)
        return null
      } finally {
        setPromotingIds(prev => {
          if (!prev.has(ideaId)) return prev
          const next = new Set(prev)
          next.delete(ideaId)
          return next
        })
      }
    },
    [botId, connection, hasIdeasClient],
  )

  return {
    ideas,
    loading,
    error,
    clearError,
    promotingIds,
    recentlyPromotedTaskIds,
    refresh,
    upsertIdea,
    deleteIdea,
    promoteIdea,
  }
}
