import type {
  ChatEngine,
  ChatSummary,
  DeviceSummary,
  HostAgentTaskConfirmation,
  Project,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { classifyApprovalRisk, RISK_LABEL } from '../components/chat/approvalRisk'
import {
  formatChatApprovalSummary,
  type InboxChatApprovalPreview,
} from '../components/sidebar/SidebarAttentionInbox'
import {
  countBadgeAttentionItems,
  type InboxHostAttentionItem,
  type UnifiedAttentionItem,
} from '../components/sidebar/taskQueue'
import { relativeTime } from '../copy'
import { Button, StatusDot } from '../ui'
import { MobileNewChatSheet } from './MobileNewChatSheet'
import {
  classifyHostAttentionBatchAction,
  type HostAttentionBatchClassification,
  type HostAttentionExplicitItem,
  type HostAttentionPrefillItem,
} from './mobileShellHelpers'

export {
  classifyHostAttentionBatchAction,
  type HostAttentionBatchClassification,
  type HostAttentionExplicitItem,
  type HostAttentionPrefillItem,
}

function chatDisplayTitle(chat: ChatSummary): string {
  return chat.title?.trim() || `${chat.engine} 对话`
}

export interface MobileInboxEntry {
  device: DeviceSummary
  chat: ChatSummary
}

export interface MobileInboxViewProps {
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  /** 统一待处理收件箱（Host/Bot 待确认、入域审批、巡检 Plan Task 等）。 */
  attentionItems?: readonly UnifiedAttentionItem[]
  /** 按 `${deviceId}\u0000${chatId}` 索引的待审批预览摘要，用于移动端展示摘要并拦截高危盲批。 */
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  /** 按设备过滤的新建对话启用引擎集合。 */
  enabledEnginesByDevice?: Readonly<Record<string, ReadonlySet<ChatEngine>>>
  /** 按 `host_attention.id` 索引的待确认明细，用于 Fail-Closed 判定原地推荐确认。 */
  confirmationsByAttentionId?: Readonly<Record<string, readonly HostAgentTaskConfirmation[]>>
  canWrite?: boolean
  now: number
  connectionPhase: string
  onOpenChat: (deviceId: string, chat: ChatSummary) => void
  onOpenBot?: (botId: string, prefillPrompt?: string) => void
  onOpenHost?: (deviceId: string, projectKey?: string) => void
  onConfirmHostRecommended?: (
    attention: InboxHostAttentionItem,
    items: readonly HostAttentionExplicitItem[],
  ) => Promise<void>
  onCreateChat: (
    deviceId: string,
    cwd: string,
    engine: ChatEngine,
    firstMessage: string,
  ) => Promise<void>
  onApproveJoinRequest?: (requestId: string, hostname: string) => Promise<void>
  onRejectJoinRequest?: (requestId: string, hostname: string) => Promise<void>
  onQuickApproveChat?: (
    deviceId: string,
    chat: ChatSummary,
    decision: 'once' | 'reject',
  ) => Promise<void>
  onOpenQuickIdea?: () => void
  onOpenSettings?: () => void
}

type InboxFilter = 'all' | 'pending' | 'running' | 'done'

function isPendingChat(chat: ChatSummary): boolean {
  return (chat.pendingApprovals ?? 0) > 0
}

function isRunningChat(chat: ChatSummary): boolean {
  return chat.turnState === 'running'
}

/**
 * Tab 1：待办聚合首页（Android 手机端默认首屏）：
 * - 聚合 Bot/Host 待确认（支持点击直达与 Fail-Closed「✓ 全部按推荐确认」）、入域审批、Plan 待审与待审批任务；
 * - 右上角统一提供 `⚙️ 设置` 图标按钮，右下角 56dp FAB 快速新建对话。
 */
export function MobileInboxView(props: MobileInboxViewProps): ReactNode {
  const [filter, setFilter] = useState<InboxFilter>('all')
  const [newSheetOpen, setNewSheetOpen] = useState(false)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set())
  const canWrite = props.canWrite !== false

  const runInlineAction = async (
    key: string,
    fn: () => Promise<void>,
    hideId?: string,
  ): Promise<void> => {
    if (busyActionId !== null) return
    setBusyActionId(key)
    try {
      await fn()
      if (hideId !== undefined) {
        setDismissedIds(prev => new Set(prev).add(hideId))
      }
    } catch {
      // 错误由上层 Toast 提示
    } finally {
      setBusyActionId(null)
    }
  }

  const entries = useMemo(() => {
    const devMap = new Map(props.devices.map(d => [d.deviceId, d]))
    const list: MobileInboxEntry[] = []
    for (const [deviceId, chats] of Object.entries(props.chatsByDevice)) {
      const device = devMap.get(deviceId)
      if (!device) continue
      for (const chat of chats) {
        if (chat.archived) continue
        list.push({ device, chat })
      }
    }
    return list.sort((a, b) => {
      const pa = isPendingChat(a.chat) ? 2 : isRunningChat(a.chat) ? 1 : 0
      const pb = isPendingChat(b.chat) ? 2 : isRunningChat(b.chat) ? 1 : 0
      if (pa !== pb) return pb - pa
      return Date.parse(b.chat.updatedAt) - Date.parse(a.chat.updatedAt)
    })
  }, [props.chatsByDevice, props.devices])

  const extraAttention = useMemo(
    () =>
      (props.attentionItems ?? []).filter(
        item => item.kind !== 'chat' && !dismissedIds.has(item.id),
      ),
    [dismissedIds, props.attentionItems],
  )

  const pendingCount = useMemo(() => {
    if (props.attentionItems !== undefined) {
      return countBadgeAttentionItems(
        props.attentionItems.filter(item => !dismissedIds.has(item.id)),
      )
    }
    return entries.filter(e => isPendingChat(e.chat)).length
  }, [dismissedIds, entries, props.attentionItems])
  const runningCount = entries.filter(e => isRunningChat(e.chat)).length

  const filtered = entries.filter(e => {
    if (filter === 'pending') return isPendingChat(e.chat)
    if (filter === 'running') return isRunningChat(e.chat)
    if (filter === 'done') return !isPendingChat(e.chat) && !isRunningChat(e.chat)
    return true
  })
  const showExtraAttention = (filter === 'all' || filter === 'pending') && extraAttention.length > 0
  const onlineDevices = props.devices.filter(d => d.status === 'online')

  const openHostAttention = (attention: InboxHostAttentionItem, prefillPrompt?: string): void => {
    if (attention.sourceKind === 'bot') {
      props.onOpenBot?.(attention.targetId, prefillPrompt)
      return
    }
    props.onOpenHost?.(attention.targetId, attention.projectKey)
  }

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-inbox-view"
    >
      <header className="m-appbar">
        <div className="m-appbar-title">
          <strong>待办</strong>
          <small>
            {onlineDevices.length} 台在线节点 ·{' '}
            {pendingCount > 0 ? `${pendingCount} 项待处理` : '无阻塞审批'}
          </small>
        </div>
        <StatusDot tone={props.connectionPhase === 'open' ? 'ok' : 'warn'} />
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
        <div className="m-chips" role="tablist" aria-label="待办状态筛选">
          <button
            type="button"
            className={`m-chip${filter === 'all' ? ' active' : ''}`}
            onClick={() => setFilter('all')}
          >
            全部 ({entries.length + extraAttention.length})
          </button>
          <button
            type="button"
            className={`m-chip${filter === 'pending' ? ' active' : ''}`}
            onClick={() => setFilter('pending')}
          >
            待处理 {pendingCount > 0 ? <span className="m-badge">{pendingCount}</span> : null}
          </button>
          <button
            type="button"
            className={`m-chip${filter === 'running' ? ' active' : ''}`}
            onClick={() => setFilter('running')}
          >
            运行中 ({runningCount})
          </button>
          <button
            type="button"
            className={`m-chip${filter === 'done' ? ' active' : ''}`}
            onClick={() => setFilter('done')}
          >
            已完成
          </button>
        </div>

        {showExtraAttention ? (
          <div data-testid="mobile-unified-attention">
            {extraAttention.map(entry => {
              if (entry.kind === 'host_attention') {
                const { attention } = entry
                const total = attention.pendingDecisionsCount + attention.unconfirmedTasksCount
                const batch = classifyHostAttentionBatchAction(
                  props.confirmationsByAttentionId?.[attention.id],
                )
                const canDirectConfirm =
                  canWrite &&
                  batch.explicit.length > 0 &&
                  props.onConfirmHostRecommended !== undefined
                const canPrefillOnly =
                  !canDirectConfirm &&
                  batch.prefill.length > 0 &&
                  attention.sourceKind === 'bot' &&
                  props.onOpenBot !== undefined
                const clickable =
                  (attention.sourceKind === 'bot' && props.onOpenBot !== undefined) ||
                  (attention.sourceKind === 'host' && props.onOpenHost !== undefined)

                return (
                  <div
                    key={entry.id}
                    role={clickable ? 'button' : undefined}
                    tabIndex={clickable ? 0 : undefined}
                    className="m-card urgent"
                    data-testid={`mobile-attention-host-${attention.id}`}
                    onClick={clickable ? () => openHostAttention(attention) : undefined}
                    onKeyDown={
                      clickable
                        ? e => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              openHostAttention(attention)
                            }
                          }
                        : undefined
                    }
                  >
                    <div className="m-card-row">
                      <StatusDot tone="warn" />
                      <span className="m-card-title">{attention.label}</span>
                      <span className="m-badge">{total}</span>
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
                              openHostAttention(attention, batch.prefill[0]?.action.prompt)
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
                return (
                  <div
                    key={entry.id}
                    role="button"
                    tabIndex={0}
                    className={`m-card${highRisk ? ' urgent' : ''}`}
                    data-testid={`mobile-attention-plan-${item.chat.chatId}`}
                    onClick={() => props.onOpenChat(item.device.deviceId, item.chat)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        props.onOpenChat(item.device.deviceId, item.chat)
                      }
                    }}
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
                  </div>
                )
              }
              return null
            })}
          </div>
        ) : null}

        {filtered.length === 0 && !showExtraAttention ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 40 }}>
            当前筛选下暂无待办，点击右下角「+」快速发起新对话。
          </div>
        ) : (
          filtered.map(({ device, chat }) => {
            const urgent = isPendingChat(chat)
            const running = isRunningChat(chat)
            const approvalPreview = urgent
              ? props.chatApprovalPreviews?.[`${device.deviceId}\u0000${chat.chatId}`]
              : undefined
            const approvalSummary =
              approvalPreview !== undefined ? formatChatApprovalSummary(approvalPreview) : ''
            const approvalRisk =
              approvalPreview !== undefined ? classifyApprovalRisk(approvalPreview) : null
            const highRiskApproval = approvalRisk === 'high'
            const canInlineChatApprove =
              urgent &&
              canWrite &&
              props.onQuickApproveChat !== undefined &&
              device.status === 'online'
            const allowQuickOnce =
              canInlineChatApprove &&
              approvalPreview?.kind === 'approval' &&
              !highRiskApproval
            return (
              <div
                key={`${device.deviceId}:${chat.chatId}`}
                role="button"
                tabIndex={0}
                className={`m-card${urgent ? ' urgent' : ''}`}
                onClick={() => props.onOpenChat(device.deviceId, chat)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    props.onOpenChat(device.deviceId, chat)
                  }
                }}
              >
                <div className="m-card-row">
                  <StatusDot tone={urgent ? 'warn' : running ? 'ok' : 'off'} />
                  <span className="m-card-title">{chatDisplayTitle(chat)}</span>
                  {highRiskApproval ? (
                    <span
                      className="m-badge"
                      data-testid={`mobile-approval-high-risk-${chat.chatId}`}
                    >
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
                  <span>{chat.cwd.split(/[\\/]/).filter(Boolean).pop() || chat.cwd}</span>
                  <span>·</span>
                  <span>{chat.engine}</span>
                </div>
                {urgent ? (
                  <div className="m-urgent-banner">
                    等待审批 ({chat.pendingApprovals}) ·{' '}
                    {highRiskApproval
                      ? '高风险命令禁止原地盲批，请进入详情确认'
                      : allowQuickOnce
                        ? '可原地快审或点击查看详情'
                        : '点击查看详情后确认'}
                  </div>
                ) : null}
                {urgent && approvalSummary !== '' ? (
                  <div
                    className="small muted"
                    style={{
                      marginTop: 4,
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
                {canInlineChatApprove ? (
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
                          void runInlineAction(`chat:once:${chat.chatId}`, () =>
                            props.onQuickApproveChat!(device.deviceId, chat, 'once'),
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
                        onClick={() => props.onOpenChat(device.deviceId, chat)}
                      >
                        进入详情确认
                      </Button>
                    )}
                    {approvalPreview?.kind === 'approval' ? (
                      <Button
                        size="sm"
                        data-testid={`mobile-inline-reject-chat-${chat.chatId}`}
                        loading={busyActionId === `chat:reject:${chat.chatId}`}
                        disabled={busyActionId !== null}
                        onClick={() =>
                          void runInlineAction(`chat:reject:${chat.chatId}`, () =>
                            props.onQuickApproveChat!(device.deviceId, chat, 'reject'),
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
          })
        )}
      </div>

      {props.onOpenQuickIdea !== undefined ? (
        <button
          type="button"
          className="m-fab m-fab-secondary"
          aria-label="随手记 Idea"
          data-testid="mobile-inbox-fab-idea"
          onClick={props.onOpenQuickIdea}
        >
          💡
        </button>
      ) : null}

      <button
        type="button"
        className="m-fab"
        aria-label="新建任务或对话"
        data-testid="mobile-fab-new"
        onClick={() => setNewSheetOpen(true)}
      >
        +
      </button>

      <MobileNewChatSheet
        open={newSheetOpen}
        devices={props.devices}
        projects={props.projects}
        {...(props.enabledEnginesByDevice !== undefined
          ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
          : {})}
        onClose={() => setNewSheetOpen(false)}
        onCreateChat={props.onCreateChat}
      />
    </div>
  )
}
