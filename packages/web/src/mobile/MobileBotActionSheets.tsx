import type { BotDefinition, HostAgentSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { clearContextConfirmCopy } from '../components/hostAgent/ClearContextConfirmModal'
import { Button, StatusDot } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

export type BotWorkspacePane = 'chat' | 'tasks' | 'display'

export interface MobileBotWorkspaceHeaderProps {
  bot: BotDefinition | undefined
  botId: string
  offline: boolean
  isRunning: boolean
  online: boolean
  canWrite: boolean
  pane: BotWorkspacePane
  pendingConfirmCount: number
  taskPendingApprovalCount: number
  taskActiveCount: number
  onBack: () => void
  onOpenSwitcher: () => void
  onOpenMenu: () => void
  onOpenPane: (pane: BotWorkspacePane) => void
}

function botIcon(bot: BotDefinition | undefined): string {
  if (bot?.avatar?.trim()) return bot.avatar.trim()
  return bot?.kind === 'starhive' ? '✦' : '🤖'
}

/** 移动端 Bot 工作区顶栏与同维度 3-Tab（对话 / 任务 / 展示区）分段导航。 */
export function MobileBotWorkspaceHeader(props: MobileBotWorkspaceHeaderProps): ReactNode {
  return (
    <>
      <header className="m-appbar">
        <button
          type="button"
          className="m-icon-btn"
          aria-label="返回"
          data-testid="mobile-bot-workspace-back"
          onClick={props.onBack}
        >
          ←
        </button>

        <button
          type="button"
          className="m-bot-switcher"
          data-testid="mobile-bot-switcher-btn"
          onClick={props.onOpenSwitcher}
        >
          <span>{botIcon(props.bot)}</span>
          <span className="m-bot-switcher-name">{props.bot?.name ?? props.botId}</span>
          <span className="muted" style={{ fontSize: 11 }}>
            ▾
          </span>
        </button>

        <div style={{ flex: 1 }} />
        <span className="m-appbar-status" data-testid="mobile-bot-status">
          <StatusDot tone={props.offline ? 'off' : props.isRunning ? 'warn' : 'ok'} />
          <span className="muted small">
            {props.offline ? '离线' : props.isRunning ? '运行中' : '在线'}
          </span>
        </span>
        <button
          type="button"
          className="m-icon-btn"
          aria-label="更多操作"
          data-testid="mobile-bot-menu-btn"
          disabled={!props.online || !props.canWrite}
          onClick={props.onOpenMenu}
        >
          ⋯
        </button>
      </header>

      <div className="m-segmented" role="tablist" aria-label="Bot 工作区视图">
        <button
          type="button"
          role="tab"
          aria-selected={props.pane === 'chat'}
          className={props.pane === 'chat' ? 'active' : undefined}
          data-testid="mobile-bot-seg-chat"
          onClick={() => props.onOpenPane('chat')}
        >
          <span>💬 对话</span>
          {props.pendingConfirmCount > 0 ? (
            <span className="m-badge" data-testid="mobile-bot-seg-chat-badge">
              {props.pendingConfirmCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={props.pane === 'tasks'}
          className={props.pane === 'tasks' ? 'active' : undefined}
          data-testid="mobile-bot-seg-tasks"
          onClick={() => props.onOpenPane('tasks')}
        >
          <span>📋 任务</span>
          {props.taskPendingApprovalCount > 0 ? (
            <span className="m-badge" data-testid="mobile-bot-seg-tasks-badge">
              {props.taskPendingApprovalCount}
            </span>
          ) : props.taskActiveCount > 0 ? (
            <span className="m-badge subtle" data-testid="mobile-bot-seg-tasks-badge">
              {props.taskActiveCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={props.pane === 'display'}
          className={props.pane === 'display' ? 'active' : undefined}
          data-testid="mobile-bot-seg-display"
          onClick={() => props.onOpenPane('display')}
        >
          <span>🧩 展示区</span>
        </button>
      </div>
    </>
  )
}

export interface MobileBotActionSheetsProps {
  menuOpen: boolean
  clearConfirmOpen: boolean
  isRunning: boolean
  clearing: boolean
  onCloseMenu: () => void
  onRequestClear: () => void
  onCloseClearConfirm: () => void
  onConfirmClear: () => void
}

/** 移动端 Bot 顶栏操作菜单与清空上下文二次确认抽屉。 */
export function MobileBotActionSheets({
  menuOpen,
  clearConfirmOpen,
  isRunning,
  clearing,
  onCloseMenu,
  onRequestClear,
  onCloseClearConfirm,
  onConfirmClear,
}: MobileBotActionSheetsProps): ReactNode {
  const clearCopy = clearContextConfirmCopy(isRunning)
  return (
    <>
      <MobileBottomSheet open={menuOpen} title="Bot 操作" onClose={onCloseMenu}>
        <div data-testid="mobile-bot-menu-sheet">
          <button
            type="button"
            className="m-card"
            data-testid="mobile-bot-clear-context-btn"
            disabled={clearing}
            onClick={onRequestClear}
          >
            <div className="m-card-row">
              <span>🧹</span>
              <span className="m-card-title">清空上下文</span>
            </div>
            <div className="m-card-meta">
              <span>重置当前对话上下文，保留长期记忆与活跃任务</span>
            </div>
          </button>
        </div>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={clearConfirmOpen}
        title={clearCopy.title}
        onClose={() => { if (!clearing) onCloseClearConfirm() }}
      >
        <div data-testid="mobile-bot-clear-confirm-sheet">
          <p className="muted" style={{ margin: '0 0 14px', fontSize: 13, lineHeight: 1.6 }}>
            {clearCopy.body}
          </p>
          <div className="m-inline-actions" style={{ justifyContent: 'flex-end' }}>
            <Button
              size="sm"
              data-testid="mobile-bot-clear-cancel-btn"
              disabled={clearing}
              onClick={onCloseClearConfirm}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant={isRunning ? 'danger' : 'primary'}
              data-testid="mobile-bot-clear-confirm-btn"
              loading={clearing}
              disabled={clearing}
              onClick={onConfirmClear}
            >
              {clearCopy.confirmLabel}
            </Button>
          </div>
        </div>
      </MobileBottomSheet>
    </>
  )
}

export interface MobileBotSwitcherSheetProps {
  open: boolean
  activeBotId: string
  bots: readonly BotDefinition[]
  botSummaries: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds: ReadonlySet<string>
  onClose: () => void
  onSelectBot: (botId: string) => void
}

function switcherBotIcon(bot: BotDefinition): string {
  if (bot.avatar?.trim()) return bot.avatar.trim()
  return bot.kind === 'starhive' ? '✦' : '🤖'
}

/** 移动端 Bot 顶栏快速切换抽屉（从 `MobileBotWorkspace` 抽离以控制单文件体量）。 */
export function MobileBotSwitcherSheet({
  open,
  activeBotId,
  bots,
  botSummaries,
  offlineBotIds,
  onClose,
  onSelectBot,
}: MobileBotSwitcherSheetProps): ReactNode {
  return (
    <MobileBottomSheet open={open} title="快速切换 Bot" onClose={onClose}>
      <div data-testid="mobile-bot-switcher-sheet">
        {bots.map(item => {
          const itemOffline = offlineBotIds.has(item.id)
          const summary = botSummaries[item.id]
          const pending =
            (summary?.pendingDecisionsCount ?? 0) + (summary?.unconfirmedTasksCount ?? 0)
          const active = item.id === activeBotId
          return (
            <button
              key={item.id}
              type="button"
              className={`m-card${active ? ' active-outline' : ''}`}
              data-testid={`mobile-bot-switch-item-${item.id}`}
              onClick={() => {
                onClose()
                if (!active) onSelectBot(item.id)
              }}
            >
              <div className="m-card-row">
                <span>{switcherBotIcon(item)}</span>
                <StatusDot tone={itemOffline ? 'off' : pending > 0 ? 'warn' : 'ok'} />
                <span className="m-card-title">{item.name}</span>
                {pending > 0 ? <span className="m-badge">{pending}</span> : null}
                {active ? <span className="muted small">当前</span> : null}
              </div>
              <div className="m-card-meta">
                <span>{item.kind === 'starhive' ? 'Starhive 主助手' : '场景助手'}</span>
                <span>·</span>
                <span>{itemOffline ? '离线' : '在线'}</span>
              </div>
            </button>
          )
        })}
      </div>
    </MobileBottomSheet>
  )
}
