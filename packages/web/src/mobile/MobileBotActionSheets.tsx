import type {
  BotDefinition,
  HostAgentCompressionStats,
  HostAgentModelOption,
  HostAgentModelSelection,
  HostAgentSummary,
} from '@starhive/protocol'
import { useMemo, type ReactNode } from 'react'

import { formatTokenCount } from '../components/chat/formatTokens'
import { clearContextConfirmCopy } from '../components/hostAgent/ClearContextConfirmModal'
import { Button, StatusDot } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

export type BotWorkspacePane = 'chat' | 'display' | 'custom'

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
  /** 当前 Bot 是否存在自定义页（控制 2/3 槽指示点及 28px 自定义页直达图标按钮）。 */
  hasCustomPages?: boolean
  /** 自定义页是否存在未读/活跃聚合角标（用于 28px 图标按钮右上角红点）。 */
  customPagesHasBadge?: boolean
  resolvedModel?: string
  showBack?: boolean
  onBack?: () => void
  onOpenMenu: () => void
  onOpenPane: (pane: BotWorkspacePane) => void
}

function buildCompactSubtitle(props: MobileBotWorkspaceHeaderProps): string {
  if (props.offline) return '宿主离线 · 仅展示本地缓存'
  const parts: string[] = [props.isRunning ? '运行中' : '在线']
  if (props.taskPendingApprovalCount > 0) {
    parts.push(`${props.taskPendingApprovalCount} 待审批`)
  } else if (props.taskActiveCount > 0) {
    parts.push(`${props.taskActiveCount} 活跃任务`)
  }
  if (props.resolvedModel?.trim()) {
    const shortModel = props.resolvedModel.split('/').pop() ?? props.resolvedModel
    parts.push(shortModel)
  }
  return parts.join(' · ')
}

/**
 * 移动端 Bot 工作区单行紧凑顶栏（48px，零增高）：
 * - 槽 0（对话）：显示 `概览` 胶囊（含待审批/活跃角标）+ 28px 自定义页图标按钮（有自定义页时）；
 * - 槽 1（概览）：显示 `← 对话` 胶囊（含待确认红点）+ 同位 28px 自定义页图标按钮；
 * - 槽 2（自定义页）：显示 `← 对话` 胶囊（含待确认红点）；
 * - 顶栏底边中轴附带轻量 2 点 / 3 点位置指示器。
 */
export function MobileBotWorkspaceHeader(props: MobileBotWorkspaceHeaderProps): ReactNode {
  const isChat = props.pane === 'chat'
  const isCustom = props.pane === 'custom'
  const hasCustomPages = props.hasCustomPages === true
  const subtitle = buildCompactSubtitle(props)
  const displayBadge =
    props.taskPendingApprovalCount > 0
      ? { count: props.taskPendingApprovalCount, urgent: true }
      : props.taskActiveCount > 0
        ? { count: props.taskActiveCount, urgent: false }
        : null
  const paneDots: readonly BotWorkspacePane[] = hasCustomPages
    ? ['chat', 'display', 'custom']
    : ['chat', 'display']

  return (
    <header className="m-appbar m-appbar-compact" data-testid="mobile-bot-workspace-header">
      {props.showBack && props.onBack !== undefined ? (
        <button
          type="button"
          className="m-icon-btn m-icon-btn-compact"
          aria-label="返回"
          data-testid="mobile-bot-workspace-back"
          onClick={props.onBack}
        >
          ←
        </button>
      ) : null}

      <div className="m-appbar-meta">
        <div className="m-appbar-title-row">
          <span
            className={`m-bot-dot${props.offline ? ' offline' : props.isRunning ? ' running' : ''}`}
            data-testid="mobile-bot-status"
            aria-label={props.offline ? '离线' : props.isRunning ? '运行中' : '在线'}
            title={props.offline ? '离线' : props.isRunning ? '运行中' : '在线'}
          />
          <strong className="m-appbar-bot-name" data-testid="mobile-bot-title">
            {props.bot?.name ?? props.botId}
          </strong>
        </div>
        <small className="m-appbar-bot-sub" data-testid="mobile-bot-subtitle">
          {subtitle}
        </small>
      </div>

      <button
        type="button"
        className={`m-pane-toggle${!isChat ? ' active' : ''}`}
        aria-pressed={!isChat}
        aria-label={!isChat ? '返回对话' : '打开概览'}
        data-testid="mobile-bot-pane-toggle"
        onClick={() => props.onOpenPane(isChat ? 'display' : 'chat')}
      >
        <span>{!isChat ? '← 对话' : '概览'}</span>
        {!isChat ? (
          props.pendingConfirmCount > 0 ? (
            <span className="m-pane-toggle-cnt urgent" data-testid="mobile-bot-pane-toggle-badge">
              {props.pendingConfirmCount}
            </span>
          ) : null
        ) : displayBadge !== null ? (
          <span
            className={`m-pane-toggle-cnt${displayBadge.urgent ? ' urgent' : ''}`}
            data-testid="mobile-bot-pane-toggle-badge"
          >
            {displayBadge.count}
          </span>
        ) : null}
      </button>

      {hasCustomPages && !isCustom ? (
        <button
          type="button"
          className="m-custom-pane-btn"
          aria-label="打开自定义页"
          title="打开自定义页"
          data-testid="mobile-bot-custom-pane-btn"
          data-has-badge={props.customPagesHasBadge ? 'true' : undefined}
          onClick={() => props.onOpenPane('custom')}
        >
          <span aria-hidden="true">🧩</span>
          {props.customPagesHasBadge ? (
            <span
              className="m-custom-pane-dot"
              data-testid="mobile-bot-custom-pane-badge"
              aria-hidden="true"
            />
          ) : null}
        </button>
      ) : null}

      <button
        type="button"
        className="m-icon-btn m-icon-btn-compact"
        aria-label="更多操作"
        data-testid="mobile-bot-menu-btn"
        disabled={!props.online || !props.canWrite}
        onClick={props.onOpenMenu}
      >
        ⋯
      </button>

      <div
        className="m-pane-dots"
        aria-hidden="true"
        data-testid="mobile-bot-pane-dots"
        data-pane-count={paneDots.length}
      >
        {paneDots.map(slot => (
          <span
            key={slot}
            className={`m-pane-dot${props.pane === slot ? ' active' : ''}`}
            data-testid={`mobile-bot-pane-dot-${slot}`}
            data-active={props.pane === slot ? 'true' : 'false'}
          />
        ))}
      </div>
    </header>
  )
}

export interface MobileBotActionSheetsProps {
  menuOpen: boolean
  clearConfirmOpen: boolean
  isRunning: boolean
  clearing: boolean
  models?: readonly HostAgentModelOption[]
  modelSelection?: HostAgentModelSelection
  resolvedModel?: string
  compression?: HostAgentCompressionStats
  busyAction?: boolean
  onSelectModel?: (selection: HostAgentModelSelection) => void
  onCompress?: () => void
  onOpenQuickIdea?: () => void
  onCloseMenu: () => void
  onRequestClear: () => void
  onCloseClearConfirm: () => void
  onConfirmClear: () => void
}

function modelLabelOf(
  models: readonly HostAgentModelOption[],
  selection: HostAgentModelSelection | undefined,
  resolvedModel: string | undefined,
): string {
  if (selection?.providerId && selection.model) {
    const matched = models.find(
      m => m.providerId === selection.providerId && m.model === selection.model,
    )
    if (matched) return `${matched.providerName} · ${matched.label ?? matched.model}`
    return `${selection.providerId} · ${selection.model}`
  }
  const resolved = resolvedModel ? models.find(m => m.model === resolvedModel) : undefined
  if (resolved) return `自动 · ${resolved.label ?? resolved.model}`
  return resolvedModel ? `自动 · ${resolvedModel}` : '自动路由'
}

function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/** 移动端 Bot 顶栏操作菜单（模型路由切换、上下文用量与压缩、清空上下文）与清空上下文二次确认抽屉。 */
export function MobileBotActionSheets({
  menuOpen,
  clearConfirmOpen,
  isRunning,
  clearing,
  models = [],
  modelSelection,
  resolvedModel,
  compression,
  busyAction = false,
  onSelectModel,
  onCompress,
  onOpenQuickIdea,
  onCloseMenu,
  onRequestClear,
  onCloseClearConfirm,
  onConfirmClear,
}: MobileBotActionSheetsProps): ReactNode {
  const clearCopy = clearContextConfirmCopy(isRunning)
  const isAutoRoute = !(modelSelection?.providerId && modelSelection.model)
  const activeModelLabel = modelLabelOf(models, modelSelection, resolvedModel)
  const groupedModels = useMemo(() => {
    const map = new Map<string, { providerName: string; items: HostAgentModelOption[] }>()
    for (const m of models) {
      const group = map.get(m.providerId) ?? { providerName: m.providerName, items: [] }
      group.items.push(m)
      map.set(m.providerId, group)
    }
    return Array.from(map.entries())
  }, [models])

  const usedTokens = compression?.estimatedTokens ?? 0
  const budgetTokens = compression?.hardBudgetTokens ?? 0
  const usageRatio = budgetTokens > 0 ? Math.min(1, usedTokens / budgetTokens) : 0
  const usagePercent = Math.round(usageRatio * 100)

  return (
    <>
      <MobileBottomSheet open={menuOpen} title="Bot 操作" onClose={onCloseMenu}>
        <div data-testid="mobile-bot-menu-sheet">
          {onSelectModel !== undefined ? (
            <section className="m-sheet-section" data-testid="mobile-bot-model-section">
              <div className="m-sheet-section-head">
                <span className="m-sheet-section-title">模型路由</span>
                <span className="muted small" data-testid="mobile-bot-current-model">
                  {activeModelLabel}
                </span>
              </div>
              <button
                type="button"
                className={`m-card${isAutoRoute ? ' active-outline' : ''}`}
                aria-pressed={isAutoRoute}
                data-testid="mobile-bot-model-opt-auto"
                disabled={busyAction}
                onClick={() => {
                  onSelectModel({})
                  onCloseMenu()
                }}
              >
                <div className="m-card-row">
                  <span className="m-card-title">自动路由</span>
                  {isAutoRoute ? <span className="muted small">当前</span> : null}
                </div>
                <div className="m-card-meta">
                  <span>默认：{resolvedModel ?? '自动选择'}</span>
                </div>
              </button>
              {groupedModels.map(([providerId, group]) => (
                <div key={providerId} className="m-model-group">
                  <div className="m-model-group-label">{group.providerName}</div>
                  {group.items.map(item => {
                    const checked =
                      !isAutoRoute &&
                      modelSelection?.providerId === item.providerId &&
                      modelSelection?.model === item.model
                    return (
                      <button
                        key={`${item.providerId}::${item.model}`}
                        type="button"
                        className={`m-card${checked ? ' active-outline' : ''}`}
                        aria-pressed={checked}
                        data-testid={`mobile-bot-model-opt-${item.providerId}::${item.model}`}
                        disabled={busyAction}
                        onClick={() => {
                          onSelectModel({ providerId: item.providerId, model: item.model })
                          onCloseMenu()
                        }}
                      >
                        <div className="m-card-row">
                          <span className="m-card-title">{item.label ?? item.model}</span>
                          {checked ? <span className="muted small">当前</span> : null}
                        </div>
                        <div className="m-card-meta">
                          {item.contextWindow !== undefined ? (
                            <span>{formatTokenCount(item.contextWindow)} 上下文</span>
                          ) : null}
                          <span>
                            {item.protocol === 'anthropic-messages' ? 'Anthropic' : 'OpenAI'}
                          </span>
                        </div>
                      </button>
                    )
                  })}
                </div>
              ))}
            </section>
          ) : null}

          {compression !== undefined || onCompress !== undefined ? (
            <section className="m-sheet-section" data-testid="mobile-bot-context-section">
              <div className="m-sheet-section-head">
                <span className="m-sheet-section-title">上下文用量</span>
                {compression !== undefined ? (
                  <span className="muted small" data-testid="mobile-bot-context-usage">
                    {formatTokenCount(usedTokens)}
                    {budgetTokens > 0 ? ` / ${formatTokenCount(budgetTokens)} (${usagePercent}%)` : ' tokens'}
                  </span>
                ) : null}
              </div>
              {compression !== undefined ? (
                <div className="m-card" style={{ cursor: 'default' }}>
                  {budgetTokens > 0 ? (
                    <div className="m-context-bar" aria-hidden="true">
                      <div
                        className={`m-context-bar-fill${usagePercent >= 85 ? ' warn' : ''}`}
                        style={{ width: `${Math.max(usagePercent, usedTokens > 0 ? 3 : 0)}%` }}
                      />
                    </div>
                  ) : null}
                  <div className="m-card-meta" data-testid="mobile-bot-context-summary">
                    <span>已压缩 {compression.compressedSpans} 段</span>
                    <span>·</span>
                    <span>裁剪工具 {compression.prunedToolResults} 次</span>
                    {compression.archiveDigestCount > 0 ? (
                      <>
                        <span>·</span>
                        <span>归档摘要 {compression.archiveDigestCount} 条</span>
                      </>
                    ) : null}
                    {compression.memoryBytes > 0 ? (
                      <>
                        <span>·</span>
                        <span>记忆 {formatBytesCompact(compression.memoryBytes)}</span>
                      </>
                    ) : null}
                  </div>
                  {onCompress !== undefined ? (
                    <div className="m-inline-actions">
                      <Button
                        size="sm"
                        data-testid="mobile-bot-compress-btn"
                        disabled={busyAction || isRunning}
                        onClick={() => {
                          onCompress()
                          onCloseMenu()
                        }}
                      >
                        🗜️ 手动压缩上下文
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : onCompress !== undefined ? (
                <button
                  type="button"
                  className="m-card"
                  data-testid="mobile-bot-compress-btn"
                  disabled={busyAction || isRunning}
                  onClick={() => {
                    onCompress()
                    onCloseMenu()
                  }}
                >
                  <div className="m-card-row">
                    <span>🗜️</span>
                    <span className="m-card-title">手动压缩上下文</span>
                  </div>
                </button>
              ) : null}
            </section>
          ) : null}

          <section className="m-sheet-section">
            {onOpenQuickIdea !== undefined ? (
              <button
                type="button"
                className="m-card"
                data-testid="mobile-bot-quick-idea-btn"
                onClick={() => {
                  onCloseMenu()
                  onOpenQuickIdea()
                }}
              >
                <div className="m-card-row">
                  <span>💡</span>
                  <span className="m-card-title">随手记 Idea</span>
                </div>
                <div className="m-card-meta">
                  <span>快速记录灵感或需求至当前助手展示区</span>
                </div>
              </button>
            ) : null}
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
          </section>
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
