import type { BotDefinition } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { formatMessageRelativeTime } from '../../copy'
import { Icon } from '../../icons'
import type { ActiveSelection } from '../../state/workspaceState'
import { Button, IconButton } from '../../ui'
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
    const hasPills =
      item.actionCount > 0 ||
      item.unread ||
      item.isRunning ||
      item.hasError ||
      item.hostOffline

    return (
      <div
        key={item.bot.id}
        role="listitem"
        tabIndex={0}
        aria-current={selected ? 'true' : undefined}
        className={`hq-card${toneClass}${selected ? ' sel' : ''}${item.hostOffline ? ' dis' : ''}`}
        data-testid={`bot-queue-item-${item.bot.id}`}
        title={`${item.bot.name} · 宿主: ${item.hostLabel}${item.hostOffline ? '（离线）' : ''}`}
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
          <span className="hq-ico" aria-hidden="true" style={{ fontSize: 13, lineHeight: 1 }}>
            {item.bot.avatar || (pinned ? '✦' : '🧭')}
          </span>
          <span className="hq-name">
            {item.bot.name}
          </span>
          {timeLabel !== null ? <span className="hq-time">{timeLabel}</span> : null}
          {!pinned && onEditBot !== undefined ? (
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

        {hasPills ? (
          <div className="hq-pills">
            {item.actionCount > 0 ? (
              <span className="hq-pill warn">需拍板 {item.actionCount}</span>
            ) : null}
            {item.hasError ? <span className="hq-pill err">异常</span> : null}
            {item.unread ? <span className="hq-pill run">新回复</span> : null}
            {item.isRunning ? (
              <span className="hq-pill run">
                <span className="spin" aria-hidden="true" />
                运行中
              </span>
            ) : null}
            {item.hostOffline ? <span className="hq-pill neutral">宿主离线</span> : null}
          </div>
        ) : null}

        <div className="hq-snip-row">
          <span className="hq-snip">{item.snippet}</span>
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

      {queue.scenarios.length > 0 ? (
        <div className="tq-list" role="list">
          {queue.scenarios.map(item => renderCard(item, false))}
        </div>
      ) : (
        <div className="tq-empty" style={{ padding: '16px 12px' }}>
          <p style={{ margin: '0 0 8px', opacity: 0.78, fontSize: 12 }}>
            还没有自定义场景 Bot。按业务场景组合多台设备与项目，减少跨机切换噪音。
          </p>
        </div>
      )}

      {onCreateBot !== undefined ? (
        <div style={{ padding: '8px 6px 4px' }}>
          <Button
            onClick={onCreateBot}
            disabled={!canWrite}
            data-testid="sidebar-create-bot-btn"
            style={{ width: '100%', justifyContent: 'center' }}
          >
            <Icon name="plus" />
            新建 Scenario Bot
          </Button>
        </div>
      ) : null}
    </section>
  )
}
