import type { BotDefinition } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { formatMessageRelativeTime } from '../../copy'
import { Icon } from '../../icons'
import type { ActiveSelection } from '../../state/workspaceState'
import { IconButton } from '../../ui'
import { writeBotSeenSeq, type BotQueueItem, type BotQueueResult } from './botQueue'

export interface SidebarBotQueueProps {
  queue: BotQueueResult
  active: ActiveSelection
  now: number
  canWrite: boolean
  onActivateBot: (botId: string) => void
  onCreateBot?: () => void
  onEditBot?: (bot: BotDefinition) => void
}

/** 侧栏「Scenario」Tab 类 IM 列表：置顶创世 Starhive Bot，下方 Scenario Bot 按最后交互时间倒序排列。 */
export function SidebarBotQueue({
  queue,
  active,
  now,
  canWrite,
  onActivateBot,
  onCreateBot,
  onEditBot,
}: SidebarBotQueueProps): ReactNode {
  const activateItem = (item: BotQueueItem): void => {
    if (item.lastSeq > 0) writeBotSeenSeq(item.bot.id, item.lastSeq)
    onActivateBot(item.bot.id)
  }

  const renderCard = (item: BotQueueItem, pinned = false): ReactNode => {
    const selected = active?.type === 'bot' && active.botId === item.bot.id
    const timeLabel = formatMessageRelativeTime(new Date(item.lastInteractionMs).toISOString(), now)
    const toneClass =
      item.actionCount > 0
        ? ' urgent'
        : item.hasError
          ? ' err'
          : item.unread
            ? ' unread'
            : ''
    const hasActions = !pinned && onEditBot !== undefined
    const showRunning = !item.hostOffline && item.isRunning
    const hasManagedTasks = !item.hostOffline && item.managedTaskCount > 0
    const hasBadges =
      showRunning || hasManagedTasks || item.hasError || item.actionCount > 0 || item.unread
    const statusHints: string[] = []
    if (item.actionCount > 0) statusHints.push(`需拍板 ${item.actionCount} 项`)
    if (item.hasError) statusHints.push('运行异常')
    if (hasManagedTasks) {
      statusHints.push(
        item.runningTaskCount > 0
          ? `${item.managedTaskCount} 个任务托管中（${item.runningTaskCount} 个运行中）`
          : `${item.managedTaskCount} 个任务托管中`,
      )
    }
    if (showRunning) statusHints.push('运行中')
    if (item.unread) statusHints.push('有新回复')
    if (item.hostOffline) statusHints.push('宿主离线')
    const cardTitle = [
      item.bot.name,
      `宿主: ${item.hostLabel}${item.hostOffline ? '（离线）' : ''}`,
      ...statusHints,
    ].join(' · ')

    return (
      <div
        key={item.bot.id}
        role="listitem"
        tabIndex={0}
        aria-current={selected ? 'true' : undefined}
        className={`hq-card${toneClass}${selected ? ' sel' : ''}${item.hostOffline ? ' dis' : ''}`}
        data-testid={`bot-queue-item-${item.bot.id}`}
        title={cardTitle}
        onClick={() => activateItem(item)}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            activateItem(item)
          }
        }}
      >
        <div className="hq-top">
          <span className="hq-avatar">
            <span className="hq-ico hq-ico-emoji" aria-hidden="true">
              {item.bot.avatar || (pinned ? '✦' : '🧭')}
            </span>
            {item.hostOffline ? (
              <span
                className="hq-av-dot offline"
                title="宿主离线"
                aria-label="宿主离线"
              />
            ) : showRunning ? (
              <span
                className="hq-av-dot running"
                title="运行中"
                aria-hidden="true"
              />
            ) : null}
          </span>
          <span className="hq-name">
            {item.bot.name}
          </span>
          {timeLabel !== null ? (
            <span className={`hq-time${hasActions ? ' hide' : ''}`}>{timeLabel}</span>
          ) : null}
          {hasActions ? (
            <span className="hq-acts">
              <IconButton
                label={`编辑 ${item.bot.name}`}
                title="编辑领地与宿主"
                disabled={!canWrite}
                onClick={event => {
                  event.stopPropagation()
                  onEditBot(item.bot)
                }}
              >
                <Icon name="gear" />
              </IconButton>
            </span>
          ) : null}
        </div>

        <div className="hq-snip-row">
          <span className="hq-snip">{item.snippet || '\u00a0'}</span>
          {hasBadges ? (
            <span className="hq-badges">
              {showRunning ? (
                <span className="hq-ind run" title="运行中" aria-label="运行中">
                  <span className="spin" aria-hidden="true" />
                </span>
              ) : null}
              {hasManagedTasks ? (
                <span
                  className={`hq-badge ${item.runningTaskCount > 0 ? 'run' : 'neutral'}`}
                  data-testid={`bot-managed-tasks-${item.bot.id}`}
                  data-running={item.runningTaskCount > 0 ? 'true' : 'false'}
                  title={
                    item.runningTaskCount > 0
                      ? `当前有 ${item.managedTaskCount} 个任务托管中（${item.runningTaskCount} 个运行中）`
                      : `当前有 ${item.managedTaskCount} 个任务托管中`
                  }
                  aria-label={`${item.managedTaskCount} 托管中`}
                >
                  {item.runningTaskCount > 0 ? (
                    <span className="hq-pulse-dot" aria-hidden="true" />
                  ) : null}
                  {item.managedTaskCount > 99 ? '99+' : item.managedTaskCount}
                </span>
              ) : null}
              {item.hasError ? (
                <span className="hq-ind err" title="运行异常" aria-label="异常">
                  <Icon name="alert" />
                </span>
              ) : null}
              {item.actionCount > 0 ? (
                <span
                  className="hq-badge warn"
                  title={`需拍板 ${item.actionCount} 项`}
                  aria-label={`需拍板 ${item.actionCount}`}
                >
                  {item.actionCount > 99 ? '99+' : item.actionCount}
                </span>
              ) : null}
              {item.unread ? (
                <span className="hq-dot unread" title="有新回复" aria-label="新回复" />
              ) : null}
            </span>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <section
      className="tq-pane hq-pane"
      aria-label="Scenario Bot 列表"
      data-testid="sidebar-bot-queue"
    >
      {queue.pinnedStarhive !== null ? (
        <div
          role="list"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            padding: '6px 6px 8px',
            marginBottom: 4,
            flexShrink: 0,
            borderBottom: '1px solid var(--border-subtle, rgba(127,127,127,0.16))',
          }}
        >
          {renderCard(queue.pinnedStarhive, true)}
        </div>
      ) : null}

      {onCreateBot !== undefined ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '4px 10px 4px',
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: 11, color: 'var(--faint)', fontWeight: 500 }}>
            场景助手（{queue.scenarios.length}）
          </span>
          <button
            type="button"
            className="ainbox-new-task"
            disabled={!canWrite}
            data-testid="sidebar-new-bot-btn"
            title="新建自定义场景 Bot"
            onClick={onCreateBot}
          >
            <Icon name="plus" />
            <span>新建场景</span>
          </button>
        </div>
      ) : null}

      {queue.scenarios.length > 0 ? (
        <div className="tq-list" role="list">
          {queue.scenarios.map(item => renderCard(item, false))}
        </div>
      ) : (
        <div className="tq-empty" style={{ padding: '16px 12px' }}>
          <p style={{ margin: '0 0 8px', opacity: 0.78, fontSize: 12 }}>
            还没有自定义场景 Bot。按业务场景组合多台设备与项目，减少跨机切换噪音。
          </p>
          {onCreateBot !== undefined ? (
            <button
              type="button"
              className="linkbtn tq-empty-link"
              disabled={!canWrite}
              data-testid="sidebar-empty-new-bot-btn"
              onClick={onCreateBot}
            >
              + 新建第一个场景 Bot
            </button>
          ) : null}
        </div>
      )}
    </section>
  )
}
