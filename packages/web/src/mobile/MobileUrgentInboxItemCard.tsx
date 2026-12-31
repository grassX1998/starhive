import type { ChatSummary, DeviceSummary, HostAgentTaskConfirmation } from '@starhive/protocol'
import type { KeyboardEvent, ReactNode } from 'react'

import { classifyApprovalRisk, RISK_LABEL } from '../components/chat/approvalRisk'
import { formatStallBadgeLabel, formatStallTooltip } from '../components/chat/stallFormat'
import {
  formatChatApprovalSummary,
  type InboxChatApprovalPreview,
} from '../components/sidebar/SidebarAttentionInbox'
import {
  resolveAttentionChatTarget,
  waitingBannerLabel,
  type InboxHostAttentionItem,
} from '../components/sidebar/taskQueue'
import { relativeTime } from '../copy'
import { Button, StatusDot } from '../ui'
import {
  classifyHostAttentionBatchAction,
  type HostAttentionExplicitItem,
} from './mobileShellHelpers'
import { urgentAlertBadgeLabel, type MobileUrgentInboxItem } from './mobileUrgentInbox'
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

export interface MobileUrgentInboxItemCardProps {
  entry: MobileUrgentInboxItem
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  confirmationsByAttentionId?: Readonly<Record<string, readonly HostAgentTaskConfirmation[]>>
  canWrite: boolean
  canApproveJoin?: boolean
  busyActionId: string | null
  now: number
  onRunInlineAction: (key: string, fn: () => Promise<void>, hideId?: string) => Promise<void>
  onOpenChat: (deviceId: string, chat: ChatSummary) => void
  onQuoteTask?: (device: DeviceSummary, chat: ChatSummary) => (() => void) | undefined
  onOpenHostAttention: (attention: InboxHostAttentionItem, prefillPrompt?: string) => void
  canOpenBot: boolean
  canOpenHost: boolean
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

export function MobileUrgentInboxItemCard(props: MobileUrgentInboxItemCardProps): ReactNode {
  const { entry, canWrite, busyActionId, now } = props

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
    const openDetail = (): void => props.onOpenChat(device.deviceId, chat)
    const onLongPress = props.onQuoteTask?.(device, chat)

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
            {relativeTime(chat.updatedAt, now)}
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
          {waitingBannerLabel(preview?.kind, Math.max(1, chat.pendingApprovals ?? 0))} ·{' '}
          {preview?.kind === 'question'
            ? '点击查看详情并回答'
            : highRisk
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
                  void props.onRunInlineAction(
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
                  void props.onRunInlineAction(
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

  if (entry.kind === 'orphan_approval') {
    return renderApprovalChatCard(entry.id, entry.device, entry.chat)
  }

  if (entry.kind === 'chat') {
    const { item, attentionKind, autoFixingCi } = entry
    const { chat: targetChat } = resolveAttentionChatTarget(item)
    if (attentionKind === 'waiting') {
      return renderApprovalChatCard(entry.id, item.device, targetChat, item.projectName)
    }
    const openAlert = (): void => props.onOpenChat(item.device.deviceId, targetChat)
    const onLongPressAlert = props.onQuoteTask?.(item.device, targetChat)
    return (
      <LongPressSurface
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
          <span>{relativeTime(item.chat.updatedAt, now)}</span>
        </div>
      </LongPressSurface>
    )
  }

  if (entry.kind === 'host_attention') {
    const { attention } = entry
    const total = attention.pendingDecisionsCount + attention.unconfirmedTasksCount
    const batch = classifyHostAttentionBatchAction(props.confirmationsByAttentionId?.[attention.id])
    const canDirectConfirm =
      canWrite && batch.explicit.length > 0 && props.onConfirmHostRecommended !== undefined
    const canPrefillOnly =
      !canDirectConfirm &&
      batch.prefill.length > 0 &&
      attention.sourceKind === 'bot' &&
      props.canOpenBot
    const clickable =
      (attention.sourceKind === 'bot' && props.canOpenBot) ||
      (attention.sourceKind === 'host' && props.canOpenHost)
    const openHost = (): void => props.onOpenHostAttention(attention)

    return (
      <div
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
          <div className="muted small" data-testid={`mobile-attention-blocked-${attention.id}`}>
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
                  void props.onRunInlineAction(
                    `host:confirm:${attention.id}`,
                    () => props.onConfirmHostRecommended!(attention, batch.explicit),
                    batch.blockedCount === 0 && batch.prefill.length === 0 ? entry.id : undefined,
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
                  props.onOpenHostAttention(attention, batch.prefill[0]?.action.prompt)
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
    const allowApprove = props.canApproveJoin !== false && props.onApproveJoinRequest !== undefined
    return (
      <div className="m-card urgent" data-testid={`mobile-attention-join-${req.requestId}`}>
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
          <span>{allowApprove ? '核对 6 位确认码后可原地审批' : '需由 Root 节点批准入域'}</span>
        </div>
        {!allowApprove ? (
          <div
            className="muted small"
            data-testid={`mobile-join-root-only-hint-${req.requestId}`}
            style={{ marginTop: 4 }}
          >
            当前为 Member 节点，请前往 Root 节点批准入域
          </div>
        ) : null}
        {canWrite && (allowApprove || props.onRejectJoinRequest !== undefined) ? (
          <div className="m-inline-actions">
            {allowApprove ? (
              <Button
                variant="primary"
                size="sm"
                data-testid={`mobile-inline-approve-join-${req.requestId}`}
                loading={busyActionId === `join:ok:${req.requestId}`}
                disabled={busyActionId !== null}
                onClick={() =>
                  void props.onRunInlineAction(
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
                  void props.onRunInlineAction(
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
    const openPlan = (): void => props.onOpenChat(item.device.deviceId, item.chat)
    const onLongPressPlan = props.onQuoteTask?.(item.device, item.chat)
    return (
      <LongPressSurface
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
  const openStalled = (): void => props.onOpenChat(device.deviceId, chat)
  const onLongPressStalled = props.onQuoteTask?.(device, chat)
  return (
    <LongPressSurface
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
          title={formatStallTooltip(chat, now)}
          data-testid={`mobile-urgent-stalled-badge-${chat.chatId}`}
        >
          ⚡ {formatStallBadgeLabel(chat, now)}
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
}
