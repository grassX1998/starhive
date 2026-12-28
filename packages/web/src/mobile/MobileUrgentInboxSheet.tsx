import type { ChatSummary, DeviceSummary, HostAgentTaskConfirmation } from '@starhive/protocol'
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'

import { classifyApprovalRisk, RISK_LABEL } from '../components/chat/approvalRisk'
import { formatStallBadgeLabel, formatStallTooltip } from '../components/chat/stallFormat'
import {
  formatChatApprovalSummary,
  type InboxChatApprovalPreview,
} from '../components/sidebar/SidebarAttentionInbox'
import type { InboxHostAttentionItem, UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import { relativeTime } from '../copy'
import { Button, StatusDot } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'
import {
  classifyHostAttentionBatchAction,
  type HostAttentionExplicitItem,
} from './mobileShellHelpers'
import {
  buildMobileUrgentInbox,
  filterMobileUrgentInboxItems,
  urgentAlertBadgeLabel,
  type MobileUrgentFilter,
} from './mobileUrgentInbox'
import { LongPressSurface } from './useLongPress'

function chatDisplayTitle(chat: ChatSummary): string {
  return chat.title?.trim() || `${chat.engine} 对话`
}

function onCardKeyDown(action: () => void): (e: KeyboardEvent) => void {
  return e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      action()
    }
  }
}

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

/** 全高（~88vh）全局急件收件箱抽屉：聚合 5 类急件，跳转前自动关闭抽屉保证退栈路径干净。 */
export function MobileUrgentInboxSheet(props: MobileUrgentInboxSheetProps): ReactNode {
  const [filter, setFilter] = useState<MobileUrgentFilter>('all')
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

  const showFilterBar = summary.items.length > 3
  const effectiveFilter = showFilterBar ? filter : 'all'
  const visibleItems = useMemo(
    () => filterMobileUrgentInboxItems(summary.items, effectiveFilter),
    [effectiveFilter, summary.items],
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

  const renderApprovalChatCard = (
    key: string,
    device: DeviceSummary,
    chat: ChatSummary,
    projectLabel?: string,
  ): ReactNode => {
    const preview = props.chatApprovalPreviews?.[`${device.deviceId}\u0000${chat.chatId}`]
    const approvalSummary = preview !== undefined ? formatChatApprovalSummary(preview) : ''
    const highRisk = preview !== undefined && classifyApprovalRisk(preview) === 'high'
    const canInline =
      canWrite && props.onQuickApproveChat !== undefined && device.status === 'online'
    const allowQuickOnce = canInline && preview?.kind === 'approval' && !highRisk
    const dirLabel = projectLabel || chat.cwd.split(/[\\/]/).filter(Boolean).pop() || chat.cwd
    const openDetail = (): void => navigateOpenChat(device.deviceId, chat)
    const onLongPress = quoteTask(device, chat)

    return (
      <LongPressSurface
        key={key}
        role="button"
        tabIndex={0}
        className="m-card urgent"
        dataTestId={`mobile-urgent-chat-${chat.chatId}`}
        {...(onLongPress !== undefined ? { onLongPress } : {})}
        onClick={openDetail}
        onKeyDown={onCardKeyDown(openDetail)}
      >
        <div className="m-card-row">
          <StatusDot tone="warn" />
          <span className="m-card-title">{chatDisplayTitle(chat)}</span>
          {highRisk ? (
            <span className="m-badge" data-testid={`mobile-approval-high-risk-${chat.chatId}`}>
              {RISK_LABEL.high}
            </span>
          ) : null}
          <span className="muted" style={{ fontSize: 11 }}>
            {relativeTime(chat.updatedAt, props.now)}
          </span>
        </div>
        <div className="m-card-meta">
          <span>{device.hostname}</span>
          <span>·</span>
          <span>{dirLabel}</span>
          <span>·</span>
          <span>{chat.engine}</span>
        </div>
        <div className="m-urgent-banner">
          等待审批 ({Math.max(1, chat.pendingApprovals ?? 0)}) ·{' '}
          {highRisk
            ? '高风险命令禁止原地盲批，请进入详情确认'
            : allowQuickOnce
              ? '可原地快审或点击查看详情'
              : '点击查看详情后确认'}
        </div>
        {approvalSummary !== '' ? (
          <div
            className="small muted"
            style={{
              marginTop: 2,
              fontFamily: 'var(--mono, monospace)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={approvalSummary}
            data-testid={`mobile-approval-summary-${chat.chatId}`}
          >
            {approvalSummary}
          </div>
        ) : null}
        {canInline ? (
          <div
            className="m-inline-actions"
            onClick={e => e.stopPropagation()}
            onKeyDown={e => e.stopPropagation()}
          >
            {allowQuickOnce ? (
              <Button
                variant="primary"
                size="sm"
                data-testid={`mobile-inline-approve-chat-${chat.chatId}`}
                loading={busyActionId === `chat:once:${chat.chatId}`}
                disabled={busyActionId !== null}
                onClick={() =>
                  void runInlineAction(
                    `chat:once:${chat.chatId}`,
                    () => props.onQuickApproveChat!(device.deviceId, chat, 'once'),
                    key,
                  )
                }
              >
                允许本次
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                data-testid={`mobile-inline-open-detail-${chat.chatId}`}
                onClick={openDetail}
              >
                进入详情确认
              </Button>
            )}
            {preview?.kind === 'approval' ? (
              <Button
                size="sm"
                data-testid={`mobile-inline-reject-chat-${chat.chatId}`}
                loading={busyActionId === `chat:reject:${chat.chatId}`}
                disabled={busyActionId !== null}
                onClick={() =>
                  void runInlineAction(
                    `chat:reject:${chat.chatId}`,
                    () => props.onQuickApproveChat!(device.deviceId, chat, 'reject'),
                    key,
                  )
                }
              >
                拒绝
              </Button>
            ) : null}
          </div>
        ) : null}
      </LongPressSurface>
    )
  }

  const sheetTitle =
    summary.badgeCount > 0
      ? `全局急件 (${summary.badgeCount})`
      : summary.items.length > 0
        ? `全局急件 (${summary.items.length})`
        : '全局急件'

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
            全部急件 ({summary.items.length})
          </button>
          <button
            type="button"
            className={`m-chip${effectiveFilter === 'approvals' ? ' active' : ''}`}
            data-testid="mobile-urgent-filter-approvals"
            onClick={() => setFilter('approvals')}
          >
            待审批与确认 ({summary.approvalsCount})
          </button>
          <button
            type="button"
            className={`m-chip${effectiveFilter === 'alerts' ? ' active' : ''}`}
            data-testid="mobile-urgent-filter-alerts"
            onClick={() => setFilter('alerts')}
          >
            异常与方案 ({summary.alertsCount})
          </button>
        </div>
      ) : null}

      {visibleItems.length === 0 ? (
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
        <div data-testid="mobile-urgent-inbox-list">
          {visibleItems.map(entry => {
            if (entry.kind === 'orphan_approval') {
              return renderApprovalChatCard(entry.id, entry.device, entry.chat)
            }

            if (entry.kind === 'chat') {
              const { item, attentionKind, autoFixingCi } = entry
              if (attentionKind === 'waiting') {
                return renderApprovalChatCard(entry.id, item.device, item.chat, item.projectName)
              }
              const openAlert = (): void => navigateOpenChat(item.device.deviceId, item.chat)
              const onLongPressAlert = quoteTask(item.device, item.chat)
              return (
                <LongPressSurface
                  key={entry.id}
                  role="button"
                  tabIndex={0}
                  className={`m-card${autoFixingCi ? '' : ' urgent'}`}
                  dataTestId={`mobile-urgent-alert-${item.chat.chatId}`}
                  {...(onLongPressAlert !== undefined ? { onLongPress: onLongPressAlert } : {})}
                  onClick={openAlert}
                  onKeyDown={onCardKeyDown(openAlert)}
                >
                  <div className="m-card-row">
                    <StatusDot tone={autoFixingCi ? 'off' : 'warn'} />
                    <span className="m-card-title">{chatDisplayTitle(item.chat)}</span>
                    <span
                      className={`m-badge${autoFixingCi ? ' subtle' : ''}`}
                      data-testid={`mobile-urgent-alert-badge-${item.chat.chatId}`}
                    >
                      {urgentAlertBadgeLabel(attentionKind, autoFixingCi)}
                    </span>
                  </div>
                  <div className="m-card-meta">
                    <span>{item.device.hostname}</span>
                    <span>·</span>
                    <span>{item.projectName}</span>
                    <span>·</span>
                    <span>{relativeTime(item.chat.updatedAt, props.now)}</span>
                  </div>
                </LongPressSurface>
              )
            }

            if (entry.kind === 'host_attention') {
              const { attention } = entry
              const total = attention.pendingDecisionsCount + attention.unconfirmedTasksCount
              const batch = classifyHostAttentionBatchAction(
                props.confirmationsByAttentionId?.[attention.id],
              )
              const canDirectConfirm =
                canWrite && batch.explicit.length > 0 && props.onConfirmHostRecommended !== undefined
              const canPrefillOnly =
                !canDirectConfirm &&
                batch.prefill.length > 0 &&
                attention.sourceKind === 'bot' &&
                props.onOpenBot !== undefined
              const clickable =
                (attention.sourceKind === 'bot' && props.onOpenBot !== undefined) ||
                (attention.sourceKind === 'host' && props.onOpenHost !== undefined)
              const openHost = (): void => navigateOpenHostAttention(attention)

              return (
                <div
                  key={entry.id}
                  role={clickable ? 'button' : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  className={`m-card${entry.isBlocking ? ' urgent' : ''}`}
                  data-testid={`mobile-attention-host-${attention.id}`}
                  onClick={clickable ? openHost : undefined}
                  onKeyDown={clickable ? onCardKeyDown(openHost) : undefined}
                >
                  <div className="m-card-row">
                    <StatusDot tone={entry.isBlocking ? 'warn' : 'off'} />
                    <span className="m-card-title">{attention.label}</span>
                    <span className={`m-badge${entry.isBlocking ? '' : ' subtle'}`}>{total}</span>
                  </div>
                  <div className="m-card-meta">
                    <span>{attention.sourceKind === 'bot' ? '场景助手' : 'Host Agent'}</span>
                    <span>·</span>
                    <span>{attention.pendingDecisionsCount} 项待拍板</span>
                    {attention.unconfirmedTasksCount > 0 ? (
                      <>
                        <span>·</span>
                        <span>{attention.unconfirmedTasksCount} 项待确认</span>
                      </>
                    ) : null}
                    {clickable ? (
                      <>
                        <span>·</span>
                        <span>点击进入处理</span>
                      </>
                    ) : null}
                  </div>
                  {batch.blockedCount > 0 && !canDirectConfirm ? (
                    <div
                      className="muted small"
                      data-testid={`mobile-attention-blocked-${attention.id}`}
                    >
                      含高危或污点待确认项，禁止盲发，请点击进详情审阅
                    </div>
                  ) : null}
                  {canDirectConfirm || canPrefillOnly ? (
                    <div
                      className="m-inline-actions"
                      onClick={e => e.stopPropagation()}
                      onKeyDown={e => e.stopPropagation()}
                    >
                      {canDirectConfirm ? (
                        <Button
                          variant="primary"
                          size="sm"
                          data-testid={`mobile-inline-confirm-recommended-${attention.id}`}
                          loading={busyActionId === `host:confirm:${attention.id}`}
                          disabled={busyActionId !== null}
                          onClick={() =>
                            void runInlineAction(
                              `host:confirm:${attention.id}`,
                              () => props.onConfirmHostRecommended!(attention, batch.explicit),
                              batch.blockedCount === 0 && batch.prefill.length === 0
                                ? entry.id
                                : undefined,
                            )
                          }
                        >
                          ✓ 全部按推荐确认
                          {batch.explicit.length > 1 ? ` (${batch.explicit.length})` : ''}
                        </Button>
                      ) : null}
                      {canPrefillOnly ? (
                        <Button
                          size="sm"
                          data-testid={`mobile-inline-prefill-confirm-${attention.id}`}
                          disabled={busyActionId !== null}
                          onClick={() =>
                            navigateOpenHostAttention(attention, batch.prefill[0]?.action.prompt)
                          }
                        >
                          预填：全部按推荐确认
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            }

            if (entry.kind === 'join_request') {
              const req = entry.request
              return (
                <div
                  key={entry.id}
                  className="m-card urgent"
                  data-testid={`mobile-attention-join-${req.requestId}`}
                >
                  <div className="m-card-row">
                    <StatusDot tone="warn" />
                    <span className="m-card-title">入域审批 · {req.hostname}</span>
                    <code style={{ fontSize: 11 }}>{req.sasCode}</code>
                  </div>
                  <div className="m-card-meta">
                    <span>
                      {req.os}/{req.arch}
                    </span>
                    <span>·</span>
                    <span>核对 6 位确认码后可原地审批</span>
                  </div>
                  {canWrite &&
                  (props.onApproveJoinRequest !== undefined ||
                    props.onRejectJoinRequest !== undefined) ? (
                    <div className="m-inline-actions">
                      {props.onApproveJoinRequest !== undefined ? (
                        <Button
                          variant="primary"
                          size="sm"
                          data-testid={`mobile-inline-approve-join-${req.requestId}`}
                          loading={busyActionId === `join:ok:${req.requestId}`}
                          disabled={busyActionId !== null}
                          onClick={() =>
                            void runInlineAction(
                              `join:ok:${req.requestId}`,
                              () => props.onApproveJoinRequest!(req.requestId, req.hostname),
                              entry.id,
                            )
                          }
                        >
                          批准入域
                        </Button>
                      ) : null}
                      {props.onRejectJoinRequest !== undefined ? (
                        <Button
                          size="sm"
                          data-testid={`mobile-inline-reject-join-${req.requestId}`}
                          loading={busyActionId === `join:no:${req.requestId}`}
                          disabled={busyActionId !== null}
                          onClick={() =>
                            void runInlineAction(
                              `join:no:${req.requestId}`,
                              () => props.onRejectJoinRequest!(req.requestId, req.hostname),
                              entry.id,
                            )
                          }
                        >
                          拒绝
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            }

            if (entry.kind === 'plan_approval') {
              const { item, severity } = entry
              const highRisk = severity === 'critical' || severity === 'high'
              const openPlan = (): void => navigateOpenChat(item.device.deviceId, item.chat)
              const onLongPressPlan = quoteTask(item.device, item.chat)
              return (
                <LongPressSurface
                  key={entry.id}
                  role="button"
                  tabIndex={0}
                  className={`m-card${highRisk ? ' urgent' : ''}`}
                  dataTestId={`mobile-attention-plan-${item.chat.chatId}`}
                  {...(onLongPressPlan !== undefined ? { onLongPress: onLongPressPlan } : {})}
                  onClick={openPlan}
                  onKeyDown={onCardKeyDown(openPlan)}
                >
                  <div className="m-card-row">
                    <StatusDot tone={highRisk ? 'warn' : 'off'} />
                    <span className="m-card-title">{chatDisplayTitle(item.chat)}</span>
                    <span className="muted" style={{ fontSize: 11 }}>
                      方案待审·{severity}
                    </span>
                  </div>
                  <div className="m-card-meta">
                    <span>{item.projectName}</span>
                    {item.chat.findingMeta !== undefined ? (
                      <>
                        <span>·</span>
                        <span>{item.chat.findingMeta.category}</span>
                      </>
                    ) : null}
                    <span>·</span>
                    <span>点击进详情审阅</span>
                  </div>
                </LongPressSurface>
              )
            }

            const { device, chat } = entry
            const openStalled = (): void => navigateOpenChat(device.deviceId, chat)
            const onLongPressStalled = quoteTask(device, chat)
            return (
              <LongPressSurface
                key={entry.id}
                role="button"
                tabIndex={0}
                className="m-card"
                dataTestId={`mobile-urgent-stalled-${chat.chatId}`}
                {...(onLongPressStalled !== undefined ? { onLongPress: onLongPressStalled } : {})}
                onClick={openStalled}
                onKeyDown={onCardKeyDown(openStalled)}
              >
                <div className="m-card-row">
                  <StatusDot tone="warn" />
                  <span className="m-card-title">{chatDisplayTitle(chat)}</span>
                  <span
                    className="m-badge subtle"
                    title={formatStallTooltip(chat, props.now)}
                    data-testid={`mobile-urgent-stalled-badge-${chat.chatId}`}
                  >
                    ⚡ {formatStallBadgeLabel(chat, props.now)}
                  </span>
                </div>
                <div className="m-card-meta">
                  <span>{device.hostname}</span>
                  <span>·</span>
                  <span>{chat.cwd.split(/[\\/]/).filter(Boolean).pop() || chat.cwd}</span>
                  <span>·</span>
                  <span>点击介入查看</span>
                </div>
              </LongPressSurface>
            )
          })}
        </div>
      )}
    </MobileBottomSheet>
  )
}
