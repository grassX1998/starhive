import type { BotDefinition, ChatSummary, DeviceSummary, HostAgentSummary } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../conn/UiConnection'
import { StatusDot } from '../ui'
import { filterMobileChatsForBot, summarizeMobileBotTasks } from './mobileShellHelpers'

export interface MobileBotsViewProps {
  bots: readonly BotDefinition[]
  botSummaries: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds: ReadonlySet<string>
  devices: readonly DeviceSummary[]
  chatsByDevice?: Record<string, readonly ChatSummary[]>
  connection?: UiConnection | null
  connectionOpen?: boolean
  onOpenBot: (botId: string) => void
  onOpenQuickIdea?: (defaultBotId?: string) => void
  onOpenSettings?: () => void
}

interface BotMetaDigest {
  backlogIdeas: number
  customPages: number
}

function botIcon(bot: BotDefinition): string {
  if (bot.avatar?.trim()) return bot.avatar.trim()
  return bot.kind === 'starhive' ? '✦' : '🤖'
}

/**
 * Tab 2：场景助手列表页：
 * - 展示每个 Bot 的头像/图标、宿主在线/离线态、待确认警示角标、未读/活跃任务数、待调研 Idea 数与自定义页摘要；
 * - 点击推入全屏 `MobileBotWorkspace`，右下角提供「💡 随手记 Idea」悬浮 FAB。
 */
export function MobileBotsView(props: MobileBotsViewProps): ReactNode {
  const { connection, connectionOpen = true } = props
  const [metaByBotId, setMetaByBotId] = useState<Record<string, BotMetaDigest>>({})
  const devMap = new Map(props.devices.map(d => [d.deviceId, d]))
  const visibleBots = props.bots.filter(b => b.archived !== true)
  const onlineCount = visibleBots.filter(b => !props.offlineBotIds.has(b.id)).length
  const visibleBotIdsKey = visibleBots.map(b => b.id).join(',')

  useEffect(() => {
    if (!connection || !connectionOpen || visibleBots.length === 0) return
    let cancelled = false
    const hasIdeas = typeof connection.bot?.ideas?.list === 'function'
    const hasPages = typeof connection.bot?.ui?.listPages === 'function'
    if (!hasIdeas && !hasPages) return

    void Promise.all(
      visibleBots.map(async bot => {
        if (props.offlineBotIds.has(bot.id)) return
        let backlogIdeas = 0
        let customPages = 0
        try {
          if (hasIdeas) {
            const res = await connection.bot.ideas.list(bot.id)
            backlogIdeas = res.ideas.filter(
              i => i.status === 'backlog' || i.status === 'promoting',
            ).length
          }
        } catch {
          // 单 Bot 失败忽略
        }
        try {
          if (hasPages) {
            const res = await connection.bot.ui.listPages(bot.id)
            customPages = res.pages.length
          }
        } catch {
          // 单 Bot 失败忽略
        }
        if (!cancelled) {
          setMetaByBotId(prev => ({ ...prev, [bot.id]: { backlogIdeas, customPages } }))
        }
      }),
    )

    return () => {
      cancelled = true
    }
  }, [connection, connectionOpen, props.offlineBotIds, visibleBotIdsKey])

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-bots-view"
    >
      <header className="m-appbar">
        <div className="m-appbar-title">
          <strong>场景助手</strong>
          <small>
            在线 {onlineCount} / 总计 {visibleBots.length}
          </small>
        </div>
        {props.onOpenSettings !== undefined ? (
          <button
            type="button"
            className="m-icon-btn"
            aria-label="设置"
            data-testid="mobile-open-settings-btn"
            onClick={props.onOpenSettings}
          >
            ⚙️
          </button>
        ) : null}
      </header>

      <div className="m-scroll">
        {visibleBots.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 40 }}>
            当前工作区暂无可用场景助手。
          </div>
        ) : (
          visibleBots.map(bot => {
            const offline = props.offlineBotIds.has(bot.id)
            const summary = props.botSummaries[bot.id]
            const pendingCount =
              (summary?.pendingDecisionsCount ?? 0) + (summary?.unconfirmedTasksCount ?? 0)
            const botTaskStats =
              props.chatsByDevice !== undefined
                ? summarizeMobileBotTasks(filterMobileChatsForBot(props.chatsByDevice, bot, props.bots))
                : { total: 0, activeCount: 0, runningCount: 0, pendingApprovalCount: 0 }
            const urgentCount = pendingCount + botTaskStats.pendingApprovalCount
            const activeTasks = Math.max(summary?.activeTasksCount ?? 0, botTaskStats.activeCount)
            const isRunning = summary?.turnState === 'running' || botTaskStats.runningCount > 0
            const meta = metaByBotId[bot.id]
            const hostName = devMap.get(bot.hostDeviceId)?.hostname ?? bot.hostDeviceId
            const preview =
              summary?.previewText?.trim() ||
              (offline
                ? '宿主节点当前离线'
                : botTaskStats.pendingApprovalCount > 0
                  ? `${botTaskStats.pendingApprovalCount} 项归属任务待审批`
                  : isRunning
                    ? '正在执行中…'
                    : '空闲待命')

            return (
              <button
                key={bot.id}
                type="button"
                className={`m-card${urgentCount > 0 ? ' urgent' : ''}`}
                data-testid={`mobile-bot-card-${bot.id}`}
                onClick={() => props.onOpenBot(bot.id)}
              >
                <div className="m-card-row">
                  <span className="m-bot-avatar" aria-hidden="true">
                    {botIcon(bot)}
                  </span>
                  <StatusDot tone={offline ? 'off' : urgentCount > 0 ? 'warn' : 'ok'} />
                  <span className="m-card-title">{bot.name}</span>
                  {urgentCount > 0 ? (
                    <span className="m-badge" data-testid={`mobile-bot-card-badge-${bot.id}`}>
                      {urgentCount}
                    </span>
                  ) : null}
                </div>
                <div className="m-card-meta">
                  <span>{bot.kind === 'starhive' ? 'Starhive 主助手' : '场景助手'}</span>
                  <span>·</span>
                  <span>{hostName}</span>
                  <span>·</span>
                  <span>{offline ? '离线' : isRunning ? '运行中' : '在线'}</span>
                  {botTaskStats.pendingApprovalCount > 0 ? (
                    <>
                      <span>·</span>
                      <span
                        className="m-urgent-banner"
                        data-testid={`mobile-bot-card-pending-approvals-${bot.id}`}
                      >
                        {botTaskStats.pendingApprovalCount} 待审批
                      </span>
                    </>
                  ) : null}
                  {activeTasks > 0 ? (
                    <>
                      <span>·</span>
                      <span>{activeTasks} 活跃任务</span>
                    </>
                  ) : null}
                  {meta !== undefined && meta.backlogIdeas > 0 ? (
                    <>
                      <span>·</span>
                      <span>💡 {meta.backlogIdeas} Idea</span>
                    </>
                  ) : null}
                  {meta !== undefined && meta.customPages > 0 ? (
                    <>
                      <span>·</span>
                      <span>🧩 {meta.customPages} 自定义页</span>
                    </>
                  ) : null}
                </div>
                <div
                  className="muted small"
                  style={{
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {preview}
                </div>
              </button>
            )
          })
        )}
      </div>

      {props.onOpenQuickIdea !== undefined && visibleBots.length > 0 ? (
        <button
          type="button"
          className="m-fab"
          aria-label="随手记 Idea"
          data-testid="mobile-bots-fab-idea"
          onClick={() => props.onOpenQuickIdea!(visibleBots[0]?.id)}
        >
          💡
        </button>
      ) : null}
    </div>
  )
}
