import type { ProposalSeverity } from '../../conn/legacyProposalTypes'
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'

import { KIND_LABEL, basename } from '../../copy'
import { isMac } from '../../hooks/useHotkeys'
import { Icon } from '../../icons'
import { writeChatSeenSeq } from '../chat/chatCache'
import { formatMissionBadge } from '../chat/MissionBoard'
import {
  DEFAULT_ATTENTION_INBOX_RATIO,
  MAX_ATTENTION_INBOX_RATIO,
  MIN_ATTENTION_INBOX_RATIO,
  clampAttentionInboxRatio,
  countBadgeAttentionItems,
  readAttentionInboxCollapsed,
  readAttentionInboxRatio,
  writeAttentionInboxCollapsed,
  writeAttentionInboxRatio,
  type InboxProposalItem,
  type UnifiedAttentionItem,
} from './taskQueue'

const ALT = isMac() ? '⌥' : 'Alt+'

function proposalSeverityLabel(severity: ProposalSeverity): string {
  switch (severity) {
    case 'critical':
      return '紧急'
    case 'high':
      return '高危'
    case 'medium':
      return '中'
    case 'low':
      return '低'
  }
}

export interface InboxChatApprovalPreview {
  requestId: string
  kind: 'approval' | 'question'
  summary: string
  tool?: string
  command?: string
  target?: string
}

export function formatChatApprovalSummary(preview: InboxChatApprovalPreview): string {
  const detail = preview.command?.trim() || preview.target?.trim() || preview.summary.trim()
  if (preview.tool && !detail.startsWith(preview.tool)) {
    return `${preview.tool}: ${detail}`
  }
  return detail
}

export interface SidebarAttentionInboxProps {
  items: readonly UnifiedAttentionItem[]
  canWrite: boolean
  canManageWorkspace?: boolean
  busyIds?: ReadonlySet<string>
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  splitContainerRef?: RefObject<HTMLDivElement | null>
  onActivateProjectChat?: (projectKey: string, chatId: string) => void
  onActivateProject: (projectKey: string) => void
  onActivateDevice?: (deviceId: string) => void
  onActivateBot?: (botId: string) => void
  onOpenWorkspaceSettings?: () => void
  onApproveProposal?: (item: InboxProposalItem) => void
  onRejectProposal?: (item: InboxProposalItem) => void
  onQuickApproveChat?: (item: Extract<UnifiedAttentionItem, { kind: 'chat' }>['item'], decision: 'once' | 'reject') => void
  onApproveJoinRequest?: (requestId: string, role: 'trusted' | 'untrusted', hostname: string) => void
  onRejectJoinRequest?: (requestId: string, hostname: string) => void
}

/**
 * 侧栏底部常驻停靠「全局待处理收件箱」面板：
 * - 统一聚合 Chat 审批/CI 失败、Host/Bot 待确认、Host 提案与工作区入域 SAS 审批；
 * - 空态自动折叠为 36px 精简底条；有待处理项时自动展开（支持拖拽调高与手动折叠）；
 * - 入域审批与高危提案须先展开完整上下文再决策，杜绝截断摘要盲批。
 */
export function SidebarAttentionInbox({
  items,
  canWrite,
  canManageWorkspace = false,
  busyIds,
  chatApprovalPreviews,
  splitContainerRef,
  onActivateProjectChat,
  onActivateProject,
  onActivateDevice,
  onActivateBot,
  onOpenWorkspaceSettings,
  onApproveProposal,
  onRejectProposal,
  onQuickApproveChat,
  onApproveJoinRequest,
  onRejectJoinRequest,
}: SidebarAttentionInboxProps): ReactNode {
  const badgeCount = countBadgeAttentionItems(items)
  const [collapsed, setCollapsed] = useState<boolean>(() =>
    badgeCount === 0 ? true : (readAttentionInboxCollapsed() ?? false),
  )
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [ratio, setRatio] = useState<number>(() => readAttentionInboxRatio())
  const [resizing, setResizing] = useState<boolean>(false)
  const sectionRef = useRef<HTMLElement | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const prevBadgeCountRef = useRef<number>(badgeCount)

  useEffect(() => {
    const prev = prevBadgeCountRef.current
    prevBadgeCountRef.current = badgeCount
    if (prev === 0 && badgeCount > 0 && readAttentionInboxCollapsed() !== true) {
      setCollapsed(false)
    } else if (prev > 0 && badgeCount === 0) {
      setCollapsed(true)
    }
  }, [badgeCount])

  const toggleExpandEntry = (id: string): void => {
    setExpandedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const toggleCollapsed = (): void => {
    const next = !collapsed
    setCollapsed(next)
    writeAttentionInboxCollapsed(next)
  }

  const updateRatio = (next: number, persist: boolean): void => {
    const clamped = clampAttentionInboxRatio(next)
    setRatio(clamped)
    if (persist) writeAttentionInboxRatio(clamped)
  }

  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (collapsed || event.button !== 0) return
    const container = splitContainerRef?.current ?? sectionRef.current?.parentElement ?? null
    const containerHeight = container?.getBoundingClientRect().height ?? 0
    if (containerHeight <= 0) return
    event.preventDefault()
    dragCleanupRef.current?.()

    const startY = event.clientY
    const startRatio = ratio
    let latestRatio = startRatio
    setResizing(true)

    const onMove = (moveEvent: PointerEvent): void => {
      const deltaY = startY - moveEvent.clientY
      latestRatio = clampAttentionInboxRatio(startRatio + deltaY / containerHeight)
      setRatio(latestRatio)
    }
    const finish = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      dragCleanupRef.current = null
      setResizing(false)
      writeAttentionInboxRatio(latestRatio)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    dragCleanupRef.current = finish
  }

  const renderEntry = (entry: UnifiedAttentionItem): ReactNode => {
    if (entry.kind === 'chat') {
      const { item } = entry
      const title = item.chat.title ?? KIND_LABEL[item.chat.engine]
      const projectLabel = item.duplicateProject
        ? `${item.projectName}@${item.device.hostname}`
        : item.projectName
      const missionBadge =
        item.chat.taskKind === 'orchestrator' && item.chat.missionProgress !== undefined
          ? formatMissionBadge(item.chat.missionProgress)
          : null
      const pillText =
        missionBadge !== null
          ? missionBadge.label
          : item.attentionKind === 'waiting'
            ? '待审批'
            : item.attentionKind === 'ci_failed'
              ? 'CI✕'
              : item.attentionKind === 'pr_closed_unmerged'
                ? 'PR已关闭'
                : item.attentionKind === 'recycle_stalled'
                  ? '滞留>24h'
                  : '子任务待处理'
      const activate = (): void => {
        if (item.chat.lastSeq > 0) writeChatSeenSeq(item.chat.chatId, item.chat.lastSeq)
        if (onActivateProjectChat !== undefined) {
          onActivateProjectChat(item.projectKey, item.chat.chatId)
        } else {
          onActivateProject(item.projectKey)
        }
      }
      const approvalPreview =
        item.attentionKind === 'waiting'
          ? chatApprovalPreviews?.[`${item.device.deviceId}\u0000${item.chat.chatId}`]
          : undefined
      const approvalSummary =
        approvalPreview !== undefined ? formatChatApprovalSummary(approvalPreview) : ''
      return (
        <div
          key={entry.id}
          role="listitem"
          tabIndex={0}
          className="ainbox-card chat"
          data-testid={`attention-item-chat-${item.chat.chatId}`}
          onClick={activate}
          onKeyDown={event => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              activate()
            }
          }}
        >
          <div className="ainbox-row">
            <Icon name={item.chat.engine} className="ainbox-ico" />
            <span className="ainbox-title">{title}</span>
            <span
              className={`ainbox-pill ${missionBadge?.tone === 'err' || item.attentionKind === 'ci_failed' ? 'err' : 'warn'}`}
              data-testid={missionBadge !== null ? `sidebar-mission-badge-${item.chat.chatId}` : undefined}
            >
              {pillText}
            </span>
          </div>
          {approvalSummary !== '' ? (
            <div
              className="ainbox-snip"
              title={approvalSummary}
              data-testid={`attention-chat-summary-${item.chat.chatId}`}
            >
              {approvalSummary}
            </div>
          ) : null}
          <div className="ainbox-meta">
            <span>{projectLabel}</span>
            {item.chat.worktree !== undefined ? <code>{item.chat.worktree.branch}</code> : null}
          </div>
          {canWrite &&
          missionBadge === null &&
          item.attentionKind === 'waiting' &&
          approvalPreview?.kind !== 'question' &&
          onQuickApproveChat !== undefined ? (
            <div className="ainbox-acts" onClick={e => e.stopPropagation()}>
              <button
                type="button"
                className="btn xs pri"
                disabled={busyIds?.has(`chat:${item.chat.chatId}`) === true}
                data-testid={`attention-quick-approve-${item.chat.chatId}`}
                onClick={() => onQuickApproveChat(item, 'once')}
              >
                允许本次
              </button>
              <button
                type="button"
                className="btn xs"
                disabled={busyIds?.has(`chat:${item.chat.chatId}`) === true}
                data-testid={`attention-quick-reject-${item.chat.chatId}`}
                onClick={() => onQuickApproveChat(item, 'reject')}
              >
                拒绝
              </button>
            </div>
          ) : null}
        </div>
      )
    }

    if (entry.kind === 'host_attention') {
      const { attention } = entry
      const total = attention.pendingDecisionsCount + attention.unconfirmedTasksCount
      const openTarget = (): void => {
        if (attention.sourceKind === 'bot') onActivateBot?.(attention.targetId)
        else if (attention.projectKey !== undefined) onActivateProject(attention.projectKey)
        else onActivateDevice?.(attention.targetId)
      }
      const metaParts: string[] = []
      if (attention.pendingDecisionsCount > 0) metaParts.push(`${attention.pendingDecisionsCount} 项待拍板`)
      if (attention.unconfirmedTasksCount > 0) metaParts.push(`${attention.unconfirmedTasksCount} 项待确认`)
      return (
        <div
          key={entry.id}
          role="listitem"
          tabIndex={0}
          className="ainbox-card chat"
          data-testid={`attention-item-host-${attention.id}`}
          onClick={openTarget}
          onKeyDown={event => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              openTarget()
            }
          }}
        >
          <div className="ainbox-row">
            <Icon name="agent" className="ainbox-ico" />
            <span className="ainbox-title">{attention.label}</span>
            <span className="ainbox-pill warn">待确认 {total}</span>
          </div>
          <div className="ainbox-meta">
            <span>{attention.sourceKind === 'bot' ? '场景 Bot' : 'Host Agent'}</span>
            <span>{metaParts.join(' · ')}</span>
          </div>
        </div>
      )
    }

    if (entry.kind === 'join_request') {
      const { request } = entry
      const busy = busyIds?.has(`join:${request.requestId}`) === true
      const expanded = expandedIds.has(entry.id)
      const openSettings = (): void => onOpenWorkspaceSettings?.()
      return (
        <div
          key={entry.id}
          role="listitem"
          tabIndex={0}
          className="ainbox-card join high"
          data-testid={`attention-item-join-${request.requestId}`}
          onClick={() => toggleExpandEntry(entry.id)}
          onKeyDown={event => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              toggleExpandEntry(entry.id)
            }
          }}
        >
          <div className="ainbox-row">
            <Icon name="shield" className="ainbox-ico" />
            <span className="ainbox-title">入域审批 · {request.hostname}</span>
            <code className="ainbox-sas" title="6 位 SAS 核验码">
              {request.sasCode}
            </code>
          </div>
          <div className="ainbox-meta">
            <span>
              {request.os}/{request.arch} ·{' '}
              {request.deviceKind === 'client' ? '客户端' : '计算节点'}
            </span>
          </div>
          {expanded ? (
            <div className="ainbox-detail" data-testid={`attention-detail-${entry.id}`} onClick={e => e.stopPropagation()}>
              <div className="ainbox-detail-text">
                请确认对方设备屏幕上的 6 位确认码与 <strong>{request.sasCode}</strong> 一致。批准后默认授予普通工作节点权限。
              </div>
              {canWrite && canManageWorkspace ? (
                <div className="ainbox-acts">
                  <button
                    type="button"
                    className="btn xs pri"
                    disabled={busy}
                    onClick={() =>
                      onApproveJoinRequest?.(request.requestId, 'untrusted', request.hostname)
                    }
                  >
                    批准入域
                  </button>
                  <button
                    type="button"
                    className="btn xs"
                    disabled={busy}
                    onClick={() => onRejectJoinRequest?.(request.requestId, request.hostname)}
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={openSettings}
                  >
                    完整设置
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="ainbox-acts" onClick={e => e.stopPropagation()}>
              <button
                type="button"
                className="btn xs"
                data-testid={`attention-expand-${entry.id}`}
                onClick={() => toggleExpandEntry(entry.id)}
              >
                展开核对后决策
              </button>
            </div>
          )}
        </div>
      )
    }

    const { proposal: item } = entry
    const busy = busyIds?.has(`proposal:${item.id}`) === true
    const highRisk = item.proposal.severity === 'critical' || item.proposal.severity === 'high'
    const expanded = expandedIds.has(entry.id)
    const scopeLabel =
      item.projectPath !== undefined
        ? `${basename(item.projectPath)}@${item.hostname}`
        : item.hostname
    const openTarget = (): void => {
      if (item.projectKey !== undefined) onActivateProject(item.projectKey)
      else onActivateDevice?.(item.deviceId)
    }

    return (
      <div
        key={entry.id}
        role="listitem"
        tabIndex={0}
        className={`ainbox-card proposal${highRisk ? ' high' : ''}`}
        data-testid={`attention-item-proposal-${item.id}`}
        onClick={highRisk ? () => toggleExpandEntry(entry.id) : openTarget}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            if (highRisk) toggleExpandEntry(entry.id)
            else openTarget()
          }
        }}
      >
        <div className="ainbox-row">
          <Icon name="agent" className="ainbox-ico" />
          <span className="ainbox-title">{item.proposal.title}</span>
          <span className={`ainbox-pill ${highRisk ? 'err' : 'warn'}`}>
            提案·{proposalSeverityLabel(item.proposal.severity)}
          </span>
        </div>
        <div className={expanded ? 'ainbox-detail-text' : 'ainbox-snip'} title={item.proposal.summary}>
          {item.proposal.summary}
        </div>
        <div className="ainbox-meta">
          <span>{scopeLabel}</span>
          <span>{item.proposal.category}</span>
        </div>
        {highRisk && !expanded ? (
          <div className="ainbox-acts" onClick={e => e.stopPropagation()}>
            <button
              type="button"
              className="btn xs"
              data-testid={`attention-expand-${entry.id}`}
              onClick={() => toggleExpandEntry(entry.id)}
            >
              展开详情后决策
            </button>
          </div>
        ) : (
          <>
            {highRisk && expanded && item.proposal.proposedPlan ? (
              <div className="ainbox-detail-text" data-testid={`attention-detail-${entry.id}`}>
                {item.proposal.proposedPlan}
              </div>
            ) : null}
            {canWrite ? (
              <div className="ainbox-acts" onClick={e => e.stopPropagation()}>
                <button
                  type="button"
                  className="btn xs pri"
                  disabled={busy}
                  onClick={() => onApproveProposal?.(item)}
                >
                  {item.proposal.applyAction === 'upsert_flow' ? '创建流程' : '批准派发'}
                </button>
                <button
                  type="button"
                  className="btn xs"
                  disabled={busy}
                  onClick={() => onRejectProposal?.(item)}
                >
                  忽略
                </button>
                {highRisk ? (
                  <button
                    type="button"
                    className="btn xs"
                    onClick={openTarget}
                  >
                    查看完整上下文
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    )
  }

  const ratioPercent = Math.round(ratio * 1000) / 10
  const dockStyle = collapsed
    ? undefined
    : ({ '--ainbox-ratio': `${ratioPercent}%` } as CSSProperties)

  return (
    <section
      ref={sectionRef}
      className={`ainbox${collapsed ? ' collapsed' : ''}${badgeCount > 0 ? ' has-items' : ''}${resizing ? ' resizing' : ''}`}
      style={dockStyle}
      aria-label="全局待处理收件箱"
      data-testid="sidebar-attention-inbox"
    >
      {!collapsed ? (
        <div
          className="ainbox-resizer"
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label="调整待处理面板高度"
          aria-valuemin={Math.round(MIN_ATTENTION_INBOX_RATIO * 100)}
          aria-valuemax={Math.round(MAX_ATTENTION_INBOX_RATIO * 100)}
          aria-valuenow={Math.round(ratio * 100)}
          data-testid="attention-inbox-resizer"
          title="拖拽调整待处理面板高度（双击恢复默认）"
          onPointerDown={startResize}
          onDoubleClick={() => updateRatio(DEFAULT_ATTENTION_INBOX_RATIO, true)}
          onKeyDown={event => {
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              updateRatio(ratio + 0.04, true)
            } else if (event.key === 'ArrowDown') {
              event.preventDefault()
              updateRatio(ratio - 0.04, true)
            } else if (event.key === 'Home') {
              event.preventDefault()
              updateRatio(DEFAULT_ATTENTION_INBOX_RATIO, true)
            }
          }}
        />
      ) : null}
      <div className="ainbox-head">
        <button
          type="button"
          className="ainbox-toggle"
          aria-expanded={!collapsed}
          data-testid="attention-inbox-toggle"
          title={`展开或折叠待处理收件箱（${ALT}A 跳转下一待处理）`}
          onClick={toggleCollapsed}
        >
          <Icon name="chev" className={`chev${collapsed ? '' : ' open'}`} />
          <span className="ainbox-head-lbl">待处理</span>
          <span
            className={`tq-badge ${badgeCount > 0 ? 'warn' : 'muted'}`}
            data-testid="attention-inbox-count"
          >
            {badgeCount}
          </span>
        </button>
      </div>
      {!collapsed ? (
        <div
          className={`ainbox-list${items.length === 0 ? ' empty' : ''}`}
          role="list"
          aria-label="待处理列表"
        >
          {items.length === 0 ? (
            <div className="ainbox-empty">
              <span>暂无待处理审批或提案</span>
              <span className="ainbox-empty-hint">
                <kbd>{ALT}A</kbd> 快速跳转下一待处理
              </span>
            </div>
          ) : (
            items.map(renderEntry)
          )}
        </div>
      ) : null}
    </section>
  )
}
