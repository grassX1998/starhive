import type { BotDefinition } from '@starhive/protocol'
import { useEffect, useMemo, useRef, type ReactNode } from 'react'

import { getClientBridge } from '../lib/clientBridge'
import type { MobileBotListEntry } from './mobileShellHelpers'
import { useVerticalBotRailSwipe } from './useVerticalBotRailSwipe'

export interface MobileBotRailProps {
  entries: readonly MobileBotListEntry[]
  activeBotId: string | undefined
  urgentBadgeCount: number
  hasSoftUrgent: boolean
  onlineDeviceCount: number
  totalDeviceCount: number
  onSelectBot: (botId: string) => void
  onOpenUrgentInbox: () => void
  onOpenNodesDrawer: () => void
  onOpenSettings: () => void
}

function railBotLabel(bot: BotDefinition): string {
  const avatar = bot.avatar?.trim()
  if (avatar) return avatar
  if (bot.kind === 'starhive') return '✦'
  const first = Array.from(bot.name.trim())[0]
  return first ? first.toUpperCase() : '🤖'
}

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count)
}

/**
 * 移动端常驻 52px 左侧 Bot Icon Rail：
 * - 上部纵向滚动展示所有活跃 Bot 图标/首字母、左侧活跃指示条、运行态呼吸脉冲环、待办红/橙数字角标与离线态；
 * - 列表下方空白区支持垂直上下滑连续步进切换 Bot（松手一次性提交，附旁侧名称胶囊与轻震反馈）；
 * - 底部固定整合「🔔 急件抽屉」「🖥️ 节点/项目/终端抽屉」「⚙️ 设置」入口，彻底取代底部 2-Tab 导航栏。
 */
export function MobileBotRail(props: MobileBotRailProps): ReactNode {
  const {
    entries,
    activeBotId,
    urgentBadgeCount,
    hasSoftUrgent,
    onlineDeviceCount,
    totalDeviceCount,
    onSelectBot,
    onOpenUrgentInbox,
    onOpenNodesDrawer,
    onOpenSettings,
  } = props

  const listRef = useRef<HTMLDivElement>(null)
  const spacerRef = useRef<HTMLDivElement>(null)
  const bridge = useMemo(() => getClientBridge(), [])
  const botIds = useMemo(() => entries.map(entry => entry.bot.id), [entries])

  const { dragging, previewBotId, overscrollY, shouldSuppressClick, bind } = useVerticalBotRailSwipe({
    botIds,
    activeBotId,
    onSelectBot,
    listRef,
    spacerRef,
    onStepPreview: () => bridge.haptic('light'),
    onBoundaryHit: () => bridge.haptic('light'),
  })

  useEffect(() => {
    if (previewBotId === null || listRef.current === null) return
    const buttons = listRef.current.querySelectorAll<HTMLElement>('.m-rail-item')
    for (const btn of buttons) {
      if (btn.dataset.botId === previewBotId) {
        btn.scrollIntoView?.({ block: 'nearest' })
        break
      }
    }
  }, [previewBotId])

  const displayActiveBotId = previewBotId ?? activeBotId
  const previewEntry =
    dragging && previewBotId !== null
      ? entries.find(entry => entry.bot.id === previewBotId)
      : undefined

  return (
    <aside
      className="m-bot-rail"
      aria-label="Bot 快捷切换栏"
      data-testid="mobile-bot-rail"
      data-swipe-dragging={dragging ? 'true' : undefined}
      data-preview-bot={previewBotId ?? undefined}
    >
      <div
        ref={listRef}
        className={`m-rail-bots${dragging ? ' dragging' : ''}`}
        role="tablist"
        aria-orientation="vertical"
        aria-label="场景助手列表"
        data-testid="mobile-rail-bots"
        style={overscrollY !== 0 ? { transform: `translate3d(0, ${overscrollY}px, 0)` } : undefined}
        {...bind}
      >
        {entries.map(({ bot, offline, summary, taskStats, botPendingCount, urgentCount }) => {
          const active = bot.id === displayActiveBotId
          const running =
            !offline && (summary?.turnState === 'running' || taskStats.runningCount > 0)
          const label = railBotLabel(bot)
          const isEmojiOrSymbol = label.length > 1 || bot.kind === 'starhive' || Boolean(bot.avatar?.trim())

          return (
            <button
              key={bot.id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={`${bot.name}${offline ? '（离线）' : running ? '（运行中）' : ''}${urgentCount > 0 ? `，${urgentCount} 项待办` : ''}`}
              title={bot.name}
              className={`m-rail-item${active ? ' active' : ''}${offline ? ' offline' : ''}`}
              data-bot-id={bot.id}
              data-testid={`mobile-rail-bot-${bot.id}`}
              data-active={active ? 'true' : undefined}
              data-offline={offline ? 'true' : undefined}
              onClick={() => {
                if (shouldSuppressClick()) return
                onSelectBot(bot.id)
              }}
            >
              <span className={isEmojiOrSymbol ? 'm-rail-glyph' : 'm-rail-initial'} aria-hidden="true">
                {label}
              </span>
              {running ? (
                <span
                  className="m-rail-pulse"
                  data-testid={`mobile-rail-pulse-${bot.id}`}
                  aria-hidden="true"
                />
              ) : null}
              {urgentCount > 0 ? (
                <span
                  className={`m-rail-badge${botPendingCount > 0 ? '' : ' warn'}`}
                  data-testid={`mobile-rail-badge-${bot.id}`}
                >
                  {formatBadgeCount(urgentCount)}
                </span>
              ) : null}
            </button>
          )
        })}

        <div
          ref={spacerRef}
          className="m-rail-swipe-spacer"
          data-testid="mobile-rail-swipe-spacer"
          aria-hidden="true"
        >
          {entries.length > 1 ? <span className="m-rail-swipe-grip" /> : null}
        </div>
      </div>

      {previewEntry !== undefined ? (
        <div
          className="m-rail-swipe-pill"
          role="status"
          aria-live="polite"
          data-testid="mobile-rail-swipe-pill"
        >
          <span className="m-rail-swipe-pill-icon" aria-hidden="true">
            {railBotLabel(previewEntry.bot)}
          </span>
          <span className="m-rail-swipe-pill-name">{previewEntry.bot.name}</span>
        </div>
      ) : null}

      <div className="m-rail-divider" aria-hidden="true" />

      <div className="m-rail-utils">
        <button
          type="button"
          className={`m-rail-util${urgentBadgeCount > 0 ? ' has-alert' : ''}`}
          aria-label={urgentBadgeCount > 0 ? `急件待办（${urgentBadgeCount} 项）` : '急件待办'}
          title="急件待办"
          data-testid="mobile-open-urgent-inbox-btn"
          onClick={onOpenUrgentInbox}
        >
          <span aria-hidden="true">🔔</span>
          {urgentBadgeCount > 0 ? (
            <span className="m-rail-badge" data-testid="mobile-urgent-inbox-badge">
              {formatBadgeCount(urgentBadgeCount)}
            </span>
          ) : hasSoftUrgent ? (
            <span
              className="m-rail-soft-dot"
              data-testid="mobile-urgent-inbox-soft-dot"
              aria-hidden="true"
            />
          ) : null}
        </button>

        <button
          type="button"
          className="m-rail-util"
          aria-label={`节点与项目（在线 ${onlineDeviceCount}/${totalDeviceCount}）`}
          title={`节点与项目（在线 ${onlineDeviceCount}/${totalDeviceCount}）`}
          data-testid="mobile-rail-nodes-btn"
          onClick={onOpenNodesDrawer}
        >
          <span aria-hidden="true">🖥️</span>
        </button>

        <button
          type="button"
          className="m-rail-util"
          aria-label="设置"
          title="设置"
          data-testid="mobile-open-settings-btn"
          onClick={onOpenSettings}
        >
          <span aria-hidden="true">⚙️</span>
        </button>
      </div>
    </aside>
  )
}
