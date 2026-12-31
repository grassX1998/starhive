import type { ChatSummary, DeviceSummary, HostAgentTaskConfirmation } from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import type { InboxHostAttentionItem, UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import { MobileBottomSheet } from './MobileBottomSheet'
import type { HostAttentionExplicitItem } from './mobileShellHelpers'
import {
  buildMobileUrgentInbox,
  filterMobileUrgentInboxItems,
  type MobileUrgentFilter,
  type MobileUrgentInboxItem,
} from './mobileUrgentInbox'
import { MobileUrgentInboxItemCard } from './MobileUrgentInboxItemCard'

export interface MobileUrgentInboxButtonProps {
  badgeCount: number
  hasSoftNotice: boolean
  onClick: () => void
}

/** 顶栏 `🔔 (N)` 全局急件入口按钮（4A 降噪口径：阻塞数显数字，仅柔和提醒显 6px 圆点）。 */
export function MobileUrgentInboxButton(props: MobileUrgentInboxButtonProps): ReactNode {
  const { badgeCount, hasSoftNotice, onClick } = props
  return (
    <button
      type="button"
      className="m-icon-btn m-bell-btn"
      aria-label="全局急件收件箱"
      data-testid="mobile-open-urgent-inbox-btn"
      onClick={onClick}
    >
      <span aria-hidden="true">🔔</span>
      {badgeCount > 0 ? (
        <span className="m-bell-badge" data-testid="mobile-urgent-inbox-badge">
          {badgeCount > 99 ? '99+' : badgeCount}
        </span>
      ) : hasSoftNotice ? (
        <span className="m-bell-dot" data-testid="mobile-urgent-inbox-soft-dot" aria-hidden="true" />
      ) : null}
    </button>
  )
}

export interface MobileUrgentInboxSheetProps {
  open: boolean
  devices: readonly DeviceSummary[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  attentionItems?: readonly UnifiedAttentionItem[]
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  confirmationsByAttentionId?: Readonly<Record<string, readonly HostAgentTaskConfirmation[]>>
  canWrite?: boolean
  canApproveJoin?: boolean
  now: number
  onClose: () => void
  onOpenChat: (deviceId: string, chat: ChatSummary) => void
  onQuoteTask?: (device: DeviceSummary, chat: ChatSummary) => void
  onOpenBot?: (botId: string, prefillPrompt?: string) => void
  onOpenHost?: (deviceId: string, projectKey?: string) => void
  onConfirmHostRecommended?: (
    attention: InboxHostAttentionItem,
    items: readonly HostAttentionExplicitItem[],
  ) => Promise<void>
  onApproveJoinRequest?: (requestId: string, hostname: string) => Promise<void>
  onRejectJoinRequest?: (requestId: string, hostname: string) => Promise<void>
  onQuickApproveChat?: (
    deviceId: string,
    chat: ChatSummary,
    decision: 'once' | 'reject',
  ) => Promise<void>
}

/**
 * 全高（~88vh）全局急件收件箱抽屉：
 * - 主急件区（标题计数与筛选 Tab）严格沿用全站 4A 降噪口径，仅统计并展示强阻塞急件（`blockingItems`）；
 * - 柔和提醒项（`stalled_task` / `fixing_ci` / 低中危 `plan_approval` / 纯待确认 `host_attention`）独立归入底部「柔和提醒 / 稍后处理」分区，消除标题与列表计数撕裂；
 * - 跳转前自动关闭抽屉保证退栈路径干净。
 */
export function MobileUrgentInboxSheet(props: MobileUrgentInboxSheetProps): ReactNode {
  const [filter, setFilter] = useState<MobileUrgentFilter>('all')
  const [softExpanded, setSoftExpanded] = useState(true)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set())
  const canWrite = props.canWrite !== false

  const summary = useMemo(
    () =>
      buildMobileUrgentInbox({
        devices: props.devices,
        chatsByDevice: props.chatsByDevice,
        ...(props.attentionItems !== undefined ? { unifiedAttention: props.attentionItems } : {}),
        dismissedIds,
      }),
    [dismissedIds, props.attentionItems, props.chatsByDevice, props.devices],
  )

  const showFilterBar = summary.blockingItems.length > 3
  const effectiveFilter = showFilterBar ? filter : 'all'
  const visibleBlockingItems = useMemo(
    () => filterMobileUrgentInboxItems(summary.blockingItems, effectiveFilter),
    [effectiveFilter, summary.blockingItems],
  )

  const runInlineAction = async (
    key: string,
    fn: () => Promise<void>,
    hideId?: string,
  ): Promise<void> => {
    if (busyActionId !== null) return
    setBusyActionId(key)
    try {
      await fn()
      if (hideId !== undefined) setDismissedIds(prev => new Set(prev).add(hideId))
    } catch {
      // 错误由上层 Toast 提示
    } finally {
      setBusyActionId(null)
    }
  }

  const navigateOpenChat = (deviceId: string, chat: ChatSummary): void => {
    props.onClose()
    props.onOpenChat(deviceId, chat)
  }

  const quoteTask = (device: DeviceSummary, chat: ChatSummary): (() => void) | undefined =>
    props.onQuoteTask !== undefined
      ? () => {
          props.onClose()
          props.onQuoteTask!(device, chat)
        }
      : undefined

  const navigateOpenHostAttention = (
    attention: InboxHostAttentionItem,
    prefillPrompt?: string,
  ): void => {
    props.onClose()
    if (attention.sourceKind === 'bot') {
      props.onOpenBot?.(attention.targetId, prefillPrompt)
      return
    }
    props.onOpenHost?.(attention.targetId, attention.projectKey)
  }

  const renderCard = (entry: MobileUrgentInboxItem): ReactNode => (
    <MobileUrgentInboxItemCard
      key={entry.id}
      entry={entry}
      {...(props.chatApprovalPreviews !== undefined
        ? { chatApprovalPreviews: props.chatApprovalPreviews }
        : {})}
      {...(props.confirmationsByAttentionId !== undefined
        ? { confirmationsByAttentionId: props.confirmationsByAttentionId }
        : {})}
      canWrite={canWrite}
      {...(props.canApproveJoin !== undefined ? { canApproveJoin: props.canApproveJoin } : {})}
      busyActionId={busyActionId}
      now={props.now}
      onRunInlineAction={runInlineAction}
      onOpenChat={navigateOpenChat}
      onQuoteTask={quoteTask}
      onOpenHostAttention={navigateOpenHostAttention}
      canOpenBot={props.onOpenBot !== undefined}
      canOpenHost={props.onOpenHost !== undefined}
      {...(props.onConfirmHostRecommended !== undefined
        ? { onConfirmHostRecommended: props.onConfirmHostRecommended }
        : {})}
      {...(props.onApproveJoinRequest !== undefined
        ? { onApproveJoinRequest: props.onApproveJoinRequest }
        : {})}
      {...(props.onRejectJoinRequest !== undefined
        ? { onRejectJoinRequest: props.onRejectJoinRequest }
        : {})}
      {...(props.onQuickApproveChat !== undefined
        ? { onQuickApproveChat: props.onQuickApproveChat }
        : {})}
    />
  )

  const sheetTitle = summary.badgeCount > 0 ? `全局急件 (${summary.badgeCount})` : '全局急件'

  return (
    <MobileBottomSheet
      open={props.open}
      size="full"
      title={sheetTitle}
      dataTestId="mobile-urgent-inbox-sheet"
      onClose={props.onClose}
    >
      {showFilterBar ? (
        <div className="m-chips" role="tablist" aria-label="急件分类筛选">
          <button
            type="button"
            className={`m-chip${effectiveFilter === 'all' ? ' active' : ''}`}
            data-testid="mobile-urgent-filter-all"
            onClick={() => setFilter('all')}
          >
            全部急件 ({summary.blockingItems.length})
          </button>
          <button
            type="button"
            className={`m-chip${effectiveFilter === 'approvals' ? ' active' : ''}`}
            data-testid="mobile-urgent-filter-approvals"
            onClick={() => setFilter('approvals')}
          >
            待审批与确认 ({summary.blockingApprovalsCount})
          </button>
          <button
            type="button"
            className={`m-chip${effectiveFilter === 'alerts' ? ' active' : ''}`}
            data-testid="mobile-urgent-filter-alerts"
            onClick={() => setFilter('alerts')}
          >
            异常与方案 ({summary.blockingAlertsCount})
          </button>
        </div>
      ) : null}

      {summary.items.length === 0 ? (
        <div
          className="muted small"
          style={{ textAlign: 'center', marginTop: 48, lineHeight: 1.7 }}
          data-testid="mobile-urgent-inbox-empty"
        >
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text, #eef1f6)' }}>
            当前无阻塞急件
          </div>
          <div>所有待审批、入域核验与异常任务会第一时间汇总于此</div>
        </div>
      ) : (
        <>
          {summary.blockingItems.length > 0 ? (
            <div data-testid="mobile-urgent-inbox-list">
              {visibleBlockingItems.length === 0 ? (
                <div
                  className="muted small"
                  style={{ textAlign: 'center', padding: '24px 0' }}
                  data-testid="mobile-urgent-filter-empty"
                >
                  当前分类暂无阻塞急件
                </div>
              ) : (
                visibleBlockingItems.map(renderCard)
              )}
            </div>
          ) : null}

          {summary.softItems.length > 0 ? (
            <section
              data-testid="mobile-urgent-soft-section"
              style={summary.blockingItems.length > 0 ? { marginTop: 12 } : undefined}
            >
              <button
                type="button"
                className="m-collapse-bar m-collapse-bar-sub"
                aria-expanded={softExpanded}
                data-testid="mobile-urgent-soft-toggle"
                onClick={() => setSoftExpanded(prev => !prev)}
                style={{ marginBottom: softExpanded ? 10 : 0 }}
              >
                <span className="m-collapse-bar-text">
                  柔和提醒 / 稍后处理 ({summary.softItems.length})
                </span>
                <span className="m-collapse-bar-chevron" aria-hidden="true">
                  {softExpanded ? '▾' : '▸'}
                </span>
              </button>
              {softExpanded ? (
                <div data-testid="mobile-urgent-soft-list">{summary.softItems.map(renderCard)}</div>
              ) : null}
            </section>
          ) : null}
        </>
      )}
    </MobileBottomSheet>
  )
}
