import {
  DEFAULT_ENGINE,
  isBotUiWorkspacePath,
  listActiveScenarioBotIdsFromBots,
  type BotDefinition,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentAutoArchivedTask,
  type TaskIntent,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { canReopenAutoArchivedItem } from '../components/hostAgent/RecentAutoArchivedSection'
import type { UiConnection } from '../conn/UiConnection'
import { basename, relativeTime } from '../copy'
import { Button } from '../ui'
import { isMobileChatOwnedByBot } from './mobileShellHelpers'
import type { MobileReopenTarget } from './useMobileBotTaskActions'

const INTENT_SHORT_LABEL: Record<TaskIntent, string> = {
  execute: '开发',
  plan: '方案',
  explore: '调研',
  ops: '运维',
}

export interface MobileArchivedItem {
  chatId: string
  deviceId: string
  deviceHostname?: string
  title: string
  projectPath: string
  archivedAt: string
  summary?: string
  taskIntent?: TaskIntent
  source: 'auto' | 'manual'
  chat: ChatSummary
  canReopen: boolean
}

function buildArchivedChatSummary(
  item: HostAgentAutoArchivedTask,
  existingChat?: ChatSummary,
): ChatSummary {
  if (existingChat !== undefined) {
    return existingChat.archived === true ? existingChat : { ...existingChat, archived: true }
  }
  return {
    chatId: item.chatId,
    engine: DEFAULT_ENGINE,
    cwd: item.projectPath,
    projectPath: item.projectPath,
    mode: 'default',
    kind: 'task',
    turnState: 'idle',
    pendingApprovals: 0,
    lastSeq: 0,
    title: item.title,
    archived: true,
    ...(item.taskIntent !== undefined ? { taskIntent: item.taskIntent } : {}),
    createdAt: item.archivedAt,
    updatedAt: item.archivedAt,
  }
}

export function mergeMobileArchivedItems(params: {
  recentAutoArchived: readonly HostAgentAutoArchivedTask[]
  fetchedChats: readonly { deviceId: string; deviceHostname?: string; chat: ChatSummary }[]
  defaultDeviceId: string
  devices: readonly DeviceSummary[]
}): MobileArchivedItem[] {
  const { recentAutoArchived, fetchedChats, defaultDeviceId, devices } = params
  const devMap = new Map(devices.map(d => [d.deviceId, d]))
  const fetchedByChatId = new Map<
    string,
    { deviceId: string; deviceHostname?: string; chat: ChatSummary }
  >()
  for (const entry of fetchedChats) {
    if (!fetchedByChatId.has(entry.chat.chatId)) {
      fetchedByChatId.set(entry.chat.chatId, entry)
    }
  }

  const seen = new Set<string>()
  const merged: MobileArchivedItem[] = []

  for (const item of recentAutoArchived) {
    seen.add(item.chatId)
    const fetched = fetchedByChatId.get(item.chatId)
    const deviceId = item.deviceId ?? fetched?.deviceId ?? defaultDeviceId
    const deviceHostname =
      item.deviceHostname ?? fetched?.deviceHostname ?? devMap.get(deviceId)?.hostname
    merged.push({
      chatId: item.chatId,
      deviceId,
      ...(deviceHostname !== undefined ? { deviceHostname } : {}),
      title: item.title,
      projectPath: item.projectPath,
      archivedAt: item.archivedAt,
      summary: item.summary,
      ...(item.taskIntent !== undefined ? { taskIntent: item.taskIntent } : {}),
      source: 'auto',
      chat: buildArchivedChatSummary(item, fetched?.chat),
      canReopen: canReopenAutoArchivedItem(item),
    })
  }

  for (const entry of fetchedChats) {
    const { chat, deviceId } = entry
    if (seen.has(chat.chatId)) continue
    seen.add(chat.chatId)
    const projectPath = chat.projectPath ?? chat.cwd
    const deviceHostname = entry.deviceHostname ?? devMap.get(deviceId)?.hostname
    const canReopen =
      chat.taskIntent === undefined ||
      chat.taskIntent !== 'execute' ||
      isBotUiWorkspacePath(projectPath)
    merged.push({
      chatId: chat.chatId,
      deviceId,
      ...(deviceHostname !== undefined ? { deviceHostname } : {}),
      title: chat.title?.trim() || `${chat.engine} 对话`,
      projectPath,
      archivedAt: chat.updatedAt,
      ...(chat.taskIntent !== undefined ? { taskIntent: chat.taskIntent } : {}),
      source: 'manual',
      chat: chat.archived === true ? chat : { ...chat, archived: true },
      canReopen,
    })
  }

  return merged.sort((a, b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt))
}

export interface MobileBotArchivedSectionProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  recentAutoArchived: readonly HostAgentAutoArchivedTask[]
  connection: UiConnection | null
  online: boolean
  canWrite: boolean
  now: number
  refreshNonce: number
  reopeningChatId?: string | null
  onInspectArchived: (deviceId: string, chat: ChatSummary) => void
  onReopenTask: (target: MobileReopenTarget) => Promise<boolean>
}

/**
 * 移动端 Bot 概览页底部的默认折叠「📦 已归档」历史回溯区块：
 * - 独立于非归档活跃区，严禁计入红点或活跃计数；
 * - 折叠态展示 `recentAutoArchived` 计数；
 * - 展开时按需懒拉 `listChats({ includeClosed: true, includeArchived: true })` 并与 `recentAutoArchived` 去重合并，
 *   支持点击只读查看详情与一键 `reopenTask` 恢复继续。
 */
export function MobileBotArchivedSection(props: MobileBotArchivedSectionProps): ReactNode {
  const { bot, allBots, devices, recentAutoArchived, connection, online, canWrite } = props
  const [expanded, setExpanded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [hasLoaded, setHasLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [fetchedChats, setFetchedChats] = useState<
    { deviceId: string; deviceHostname?: string; chat: ChatSummary }[]
  >([])
  const requestSeqRef = useRef(0)

  useEffect(() => {
    setExpanded(false)
    setLoading(false)
    setHasLoaded(false)
    setLoadError(null)
    setFetchedChats([])
    requestSeqRef.current += 1
  }, [bot.id])

  const activeScenarioBotIds = useMemo(
    () => (allBots.length > 0 ? listActiveScenarioBotIdsFromBots(allBots) : undefined),
    [allBots],
  )

  const loadArchived = useCallback(async (): Promise<void> => {
    if (connection === null || !online || typeof connection.listChats !== 'function') {
      return
    }
    const seq = ++requestSeqRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const onlineDevices = devices.filter(d => d.status === 'online')
      const targetDeviceIds =
        onlineDevices.length > 0
          ? onlineDevices.map(d => d.deviceId)
          : bot.hostDeviceId
            ? [bot.hostDeviceId]
            : []
      const devMap = new Map(devices.map(d => [d.deviceId, d]))
      const results = await Promise.allSettled(
        targetDeviceIds.map(async deviceId => {
          const res = await connection.listChats(deviceId, {
            includeClosed: true,
            includeArchived: true,
          })
          return { deviceId, chats: res.chats }
        }),
      )
      if (seq !== requestSeqRef.current) return
      const collected: { deviceId: string; deviceHostname?: string; chat: ChatSummary }[] = []
      let anySuccess = false
      for (const r of results) {
        if (r.status !== 'fulfilled') continue
        anySuccess = true
        const hostname = devMap.get(r.value.deviceId)?.hostname
        for (const chat of r.value.chats) {
          if (chat.archived !== true) continue
          if (!isMobileChatOwnedByBot(chat, bot.id, bot.kind, activeScenarioBotIds)) continue
          collected.push({
            deviceId: r.value.deviceId,
            ...(hostname !== undefined ? { deviceHostname: hostname } : {}),
            chat,
          })
        }
      }
      setFetchedChats(collected)
      setHasLoaded(true)
      if (!anySuccess && targetDeviceIds.length > 0) {
        setLoadError('加载已归档历史失败，仅展示最近自动回收记录')
      }
    } catch (error) {
      if (seq !== requestSeqRef.current) return
      setLoadError(error instanceof Error ? error.message : '加载已归档列表失败')
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }, [activeScenarioBotIds, bot.hostDeviceId, bot.id, bot.kind, connection, devices, online])

  useEffect(() => {
    if (!expanded) return
    void loadArchived()
  }, [expanded, loadArchived, props.refreshNonce])

  const mergedItems = useMemo(
    () =>
      mergeMobileArchivedItems({
        recentAutoArchived,
        fetchedChats,
        defaultDeviceId: bot.hostDeviceId,
        devices,
      }),
    [bot.hostDeviceId, devices, fetchedChats, recentAutoArchived],
  )

  const badgeText = hasLoaded
    ? `${mergedItems.length} 项`
    : recentAutoArchived.length > 0
      ? `最近回收 ${recentAutoArchived.length}`
      : '点击展开'

  return (
    <section
      className="m-overview-collapse"
      data-testid="mobile-bot-overview-archived"
    >
      <div className="m-overview-collapse-head">
        <button
          type="button"
          className="m-overview-collapse-toggle"
          aria-expanded={expanded}
          data-testid="mobile-bot-overview-archived-toggle"
          onClick={() => setExpanded(prev => !prev)}
        >
          <span className="m-overview-collapse-title">📦 已归档</span>
          <span
            className={
              (hasLoaded ? mergedItems.length : recentAutoArchived.length) > 0
                ? 'm-badge subtle'
                : 'muted small'
            }
            data-testid="mobile-bot-overview-archived-count"
          >
            {badgeText}
          </span>
          <span className="m-overview-chevron" aria-hidden="true">
            {expanded ? '▾' : '▸'}
          </span>
        </button>
      </div>

      {expanded ? (
        <div
          className="m-overview-collapse-body"
          data-testid="mobile-bot-section-archived"
        >
          {loading && mergedItems.length === 0 ? (
            <div className="muted small m-overview-empty">正在加载已归档历史…</div>
          ) : null}

          {loadError !== null ? (
            <div
              className="m-card"
              style={{ cursor: 'default' }}
              data-testid="mobile-bot-archived-error"
            >
              <div className="small muted">{loadError}</div>
              <div className="m-inline-actions">
                <Button size="sm" onClick={() => void loadArchived()}>
                  重试
                </Button>
              </div>
            </div>
          ) : null}

          {!loading && mergedItems.length === 0 ? (
            <div className="muted small m-overview-empty">
              暂无已归档任务或历史对话。
            </div>
          ) : (
            mergedItems.map(item => {
              const isBotUi = isBotUiWorkspacePath(item.projectPath)
              const reopening = props.reopeningChatId === item.chatId
              return (
                <div
                  key={`${item.deviceId}:${item.chatId}`}
                  role="button"
                  tabIndex={0}
                  className="m-card m-card-archived"
                  data-testid={`mobile-archived-item-${item.chatId}`}
                  onClick={() => props.onInspectArchived(item.deviceId, item.chat)}
                  onKeyDown={e => {
                    if (e.target !== e.currentTarget) return
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      props.onInspectArchived(item.deviceId, item.chat)
                    }
                  }}
                >
                  <div className="m-card-row">
                    <span className="m-card-title">{item.title}</span>
                    <span className="m-task-pill neutral">
                      {item.source === 'auto' ? '自动回收' : '已归档'}
                    </span>
                    <span
                      className="muted"
                      style={{ fontSize: 11, whiteSpace: 'nowrap', flexShrink: 0 }}
                    >
                      {relativeTime(item.archivedAt, props.now)}
                    </span>
                  </div>
                  <div className="m-card-meta">
                    {item.deviceHostname ? (
                      <>
                        <span>{item.deviceHostname}</span>
                        <span>·</span>
                      </>
                    ) : null}
                    <span>{isBotUi ? 'Bot UI' : basename(item.projectPath)}</span>
                    {item.taskIntent !== undefined ? (
                      <>
                        <span>·</span>
                        <span>{INTENT_SHORT_LABEL[item.taskIntent]}</span>
                      </>
                    ) : null}
                    <span>·</span>
                    <span>只读查看 ↗</span>
                  </div>
                  {item.summary ? (
                    <div className="small muted" style={{ marginTop: 4 }}>
                      {item.summary}
                    </div>
                  ) : null}
                  {item.canReopen && canWrite && online ? (
                    <div
                      className="m-inline-actions"
                      onClick={e => e.stopPropagation()}
                      onKeyDown={e => e.stopPropagation()}
                    >
                      <Button
                        size="sm"
                        variant="primary"
                        data-testid={`mobile-archived-reopen-${item.chatId}`}
                        loading={reopening}
                        disabled={props.reopeningChatId != null}
                        onClick={() =>
                          void props.onReopenTask({
                            chatId: item.chatId,
                            title: item.title,
                            deviceId: item.deviceId,
                            ...(item.chat.kind !== undefined ? { kind: item.chat.kind } : {}),
                          })
                        }
                      >
                        {reopening ? '恢复中…' : '恢复继续'}
                      </Button>
                    </div>
                  ) : null}
                </div>
              )
            })
          )}
        </div>
      ) : null}
    </section>
  )
}
