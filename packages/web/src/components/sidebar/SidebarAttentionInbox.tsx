import type { TaskFindingSeverity } from '@starhive/protocol'
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'

import { KIND_LABEL } from '../../copy'
import { isMac } from '../../hooks/useHotkeys'
import { Icon } from '../../icons'
import { classifyApprovalRisk, RISK_LABEL } from '../chat/approvalRisk'
import { writeChatSeenSeq } from '../chat/chatCache'
import { formatMissionBadge } from '../chat/MissionBoard'
import {
  DEFAULT_ATTENTION_INBOX_RATIO,
  MAX_ATTENTION_INBOX_RATIO,
  MIN_ATTENTION_INBOX_RATIO,
  clampAttentionInboxRatio,
  formatChatApprovalSummary,
  isBadgeAttentionItem,
  readAttentionInboxCollapsed,
  readAttentionInboxRatio,
  resolveApprovalChatId,
  resolveAttentionChatTarget,
  waitingKindLabel,
  writeAttentionInboxCollapsed,
  writeAttentionInboxRatio,
  type InboxChatApprovalPreview,
  type UnifiedAttentionItem,
} from './taskQueue'

export { formatChatApprovalSummary, type InboxChatApprovalPreview }

const ALT = isMac() ? '⌥' : 'Alt+'

const FINDING_SEVERITY_LABEL: Record<TaskFindingSeverity, string> = {
  critical: '紧急',
  high: '高危',
  medium: '中',
  low: '低',
}

export interface SidebarAttentionInboxProps {
  items: readonly UnifiedAttentionItem[]
  canWrite: boolean
  canManageWorkspace?: boolean
  canApproveJoin?: boolean
  canRejectJoin?: boolean
  /** 同屏已有 DecisionDeck 承担高饱和橙色阻塞告警时，降噪为中性态以避免重复告警。 */
  deemphasizeAlerts?: boolean
  busyIds?: ReadonlySet<string>
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  splitContainerRef?: RefObject<HTMLDivElement | null>
  onActivateProjectChat?: (projectKey: string, chatId: string) => void
  onActivateProject: (projectKey: string) => void
  onActivateDevice?: (deviceId: string) => void
  onActivateBot?: (botId: string) => void
  onOpenWorkspaceSettings?: () => void
  onQuickApproveChat?: (item: Extract<UnifiedAttentionItem, { kind: 'chat' }>['item'], decision: 'once' | 'reject') => void
  onApproveJoinRequest?: (requestId: string, hostname: string) => void
  onRejectJoinRequest?: (requestId: string, hostname: string) => void
}

/**
 * 侧栏底部常驻停靠「全局待处理收件箱」面板：
 * - 统一聚合 Chat 审批/CI 失败、Host/Bot 待确认、巡检 Plan Task（plan_approval）与工作区入域 SAS 审批；
 * - 空态自动折叠为 36px 精简底条；有待处理项时自动展开（支持拖拽调高与手动折叠）；
 * - 巡检 Plan Task 严禁原地盲批，点击卡片统一进入 Plan Task 详情审阅后再决策。
 */
export function SidebarAttentionInbox({
  items,
  canWrite,
  canManageWorkspace = false,
  canApproveJoin,
  canRejectJoin,
  deemphasizeAlerts = false,
  busyIds,
  chatApprovalPreviews,
  splitContainerRef,
  onActivateProjectChat,
  onActivateProject,
  onActivateDevice,
  onActivateBot,
  onOpenWorkspaceSettings,
  onQuickApproveChat,
  onApproveJoinRequest,
  onRejectJoinRequest,
}: SidebarAttentionInboxProps): ReactNode {
  const badgeItems = items.filter(isBadgeAttentionItem)
  const silentItems = items.filter(entry => !isBadgeAttentionItem(entry))
  const badgeCount = badgeItems.length
  const [collapsed, setCollapsed] = useState<boolean>(() =>
    badgeCount === 0 ? true : (readAttentionInboxCollapsed() ?? false),
  )
  const [silentExpanded, setSilentExpanded] = useState<boolean>(false)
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

  useEffect(() => () => { dragCleanupRef.current?.() }, [])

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
      const effectiveMissionProgress =
        item.boundMission?.missionProgress ??
        (item.chat.taskKind === 'orchestrator' ? item.chat.missionProgress : undefined)
      const missionBadge =
        effectiveMissionProgress !== undefined
          ? formatMissionBadge(effectiveMissionProgress)
          : null
      const showMissionBadge = item.attentionKind !== 'waiting' && missionBadge !== null
      const approvalChatId =
        item.attentionKind === 'waiting' ? resolveApprovalChatId(item) : undefined
      const { chatId: targetChatId } = resolveAttentionChatTarget(item)
      const approvalPreview =
        approvalChatId !== undefined
          ? chatApprovalPreviews?.[`${item.device.deviceId}\u0000${approvalChatId}`]
          : undefined
      const pillText =
        item.attentionKind === 'waiting'
          ? waitingKindLabel(approvalPreview?.kind)
          : showMissionBadge
            ? missionBadge.label
            : item.attentionKind === 'mission_attention'
              ? 'Mission 待处理'
              : item.attentionKind === 'ci_failed'
                ? 'CI✕'
                : item.attentionKind === 'pr_closed_unmerged'
                  ? 'PR已关闭'
                  : item.attentionKind === 'recycle_stalled'
                    ? '滞留>24h'
                    : '子任务待处理'
      const activate = (): void => {
        if (item.chat.lastSeq > 0) writeChatSeenSeq(item.chat.chatId, item.chat.lastSeq)
        if (
          item.boundMission !== undefined &&
          targetChatId === item.boundMission.chatId &&
          item.boundMission.lastSeq > 0
        ) {
          writeChatSeenSeq(item.boundMission.chatId, item.boundMission.lastSeq)
        }
        if (onActivateProjectChat !== undefined) {
          onActivateProjectChat(item.projectKey, targetChatId)
        } else {
          onActivateProject(item.projectKey)
        }
      }
      const approvalSummary =
        approvalPreview !== undefined ? formatChatApprovalSummary(approvalPreview) : ''
      const approvalRisk =
        approvalPreview !== undefined
          ? classifyApprovalRisk({
              kind: approvalPreview.kind,
              command: approvalPreview.command,
              target: approvalPreview.target,
              summary: approvalPreview.summary,
            })
          : null
      const highRiskApproval = approvalRisk === 'high'
      const showQuickApprove =
        canWrite &&
        approvalChatId !== undefined &&
        approvalPreview?.kind === 'approval' &&
        onQuickApproveChat !== undefined
      return (
        <div
          key={entry.id}
          role="listitem"
          tabIndex={0}
          className={`ainbox-card chat${highRiskApproval ? ' high' : ''}`}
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
            {highRiskApproval ? (
              <span
                className="ainbox-pill err"
                data-testid={`attention-high-risk-${item.chat.chatId}`}
              >
                {RISK_LABEL.high}
              </span>
            ) : null}
            <span
              className={`ainbox-pill ${(showMissionBadge && missionBadge.tone === 'err') || item.attentionKind === 'ci_failed' ? 'err' : 'warn'}`}
              data-testid={
                showMissionBadge
                  ? `sidebar-mission-badge-${item.boundMission?.chatId ?? item.chat.chatId}`
                  : undefined
              }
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
          {showQuickApprove ? (
            <div className="ainbox-acts">
              {highRiskApproval ? (
                <button
                  type="button"
                  className="btn xs pri"
                  data-testid={`attention-open-detail-${item.chat.chatId}`}
                  onClick={e => {
                    e.stopPropagation()
                    activate()
                  }}
                >
                  进入详情确认
                </button>
              ) : (
                <button
                  type="button"
                  className="btn xs pri"
                  disabled={busyIds?.has(`chat:${approvalChatId}`) === true}
                  data-testid={`attention-quick-approve-${item.chat.chatId}`}
                  onClick={e => {
                    e.stopPropagation()
                    onQuickApproveChat(item, 'once')
                  }}
                >
                  允许本次
                </button>
              )}
              <button
                type="button"
                className="btn xs"
                disabled={busyIds?.has(`chat:${approvalChatId}`) === true}
                data-testid={`attention-quick-reject-${item.chat.chatId}`}
                onClick={e => {
                  e.stopPropagation()
                  onQuickApproveChat(item, 'reject')
                }}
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
            <span>{attention.sourceKind === 'bot' ? '场景助手' : 'Host Agent'}</span>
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
                请确认对方设备屏幕上的 6 位确认码与 <strong>{request.sasCode}</strong> 一致。批准后将作为入域成员（Member）加入集群。
              </div>
              {(() => {
                const allowApprove = canApproveJoin ?? canManageWorkspace
                const allowReject = canRejectJoin ?? canManageWorkspace
                if (!canWrite || (!allowApprove && !allowReject)) return null
                return (
                  <>
                    {!allowApprove ? (
                      <div className="muted small" data-testid="attention-join-member-hint">
                        当前为 Member 节点，请前往 Root 节点批准入域
                      </div>
                    ) : null}
                    <div className="ainbox-acts">
                      {allowApprove ? (
                        <button
                          type="button"
                          className="btn xs pri"
                          disabled={busy}
                          onClick={() => onApproveJoinRequest?.(request.requestId, request.hostname)}
                        >
                          批准入域
                        </button>
                      ) : null}
                      {allowReject ? (
                        <button
                          type="button"
                          className="btn xs"
                          disabled={busy}
                          onClick={() => onRejectJoinRequest?.(request.requestId, request.hostname)}
                        >
                          拒绝
                        </button>
                      ) : null}
                      <button type="button" className="btn xs" onClick={openSettings}>
                        完整设置
                      </button>
                    </div>
                  </>
                )
              })()}
            </div>
          ) : (
            <div className="ainbox-acts">
              <button
                type="button"
                className="btn xs"
                data-testid={`attention-expand-${entry.id}`}
                onClick={e => {
                  e.stopPropagation()
                  toggleExpandEntry(entry.id)
                }}
              >
                展开核对后决策
              </button>
            </div>
          )}
        </div>
      )
    }

    const { item, severity } = entry
    const highRisk = severity === 'critical' || severity === 'high'
    const title = item.chat.title ?? KIND_LABEL[item.chat.engine]
    const projectLabel = item.duplicateProject
      ? `${item.projectName}@${item.device.hostname}`
      : item.projectName
    const findingMeta = item.chat.findingMeta
    const stagedCount = (item.chat.stagingDrafts ?? []).filter(d => d.status === 'staged').length
    const openPlanTask = (): void => {
      if (item.chat.lastSeq > 0) writeChatSeenSeq(item.chat.chatId, item.chat.lastSeq)
      if (onActivateProjectChat !== undefined) {
        onActivateProjectChat(item.projectKey, item.chat.chatId)
      } else {
        onActivateProject(item.projectKey)
      }
    }

    return (
      <div
        key={entry.id}
        role="listitem"
        tabIndex={0}
        className={`ainbox-card plan-approval${highRisk ? ' high' : ''}`}
        data-testid={`attention-item-plan-${item.chat.chatId}`}
        onClick={openPlanTask}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            openPlanTask()
          }
        }}
      >
        <div className="ainbox-row">
          <Icon name="agent" className="ainbox-ico" />
          <span className="ainbox-title">{title}</span>
          <span className={`ainbox-pill ${highRisk ? 'err' : 'warn'}`}>
            方案待审·{FINDING_SEVERITY_LABEL[severity]}
          </span>
        </div>
        <div className="ainbox-meta">
          <span>{projectLabel}</span>
          {findingMeta !== undefined ? <span>{findingMeta.category}</span> : null}
          {findingMeta !== undefined && findingMeta.occurrenceCount > 1 ? (
            <span>×{findingMeta.occurrenceCount}</span>
          ) : null}
          {item.chat.sourceTrust === 'untrusted' || (item.chat.taintSources?.length ?? 0) > 0 ? (
            <span className="ainbox-pill warn">不可信来源</span>
          ) : null}
          {stagedCount > 0 ? <span>{stagedCount} 条草稿</span> : null}
        </div>
        <div className="ainbox-snip">点击进入 Plan Task 详情审阅后再升维执行或归档</div>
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
      className={`ainbox${collapsed ? ' collapsed' : ''}${badgeCount > 0 ? ' has-items' : ''}${deemphasizeAlerts ? ' muted-alerts' : ''}${resizing ? ' resizing' : ''}`}
      style={dockStyle}
      aria-label="全局待处理收件箱"
      data-testid="sidebar-attention-inbox"
      data-alerts-deemphasized={deemphasizeAlerts ? 'true' : 'false'}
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
            className={`tq-badge ${badgeCount > 0 && !deemphasizeAlerts ? 'warn' : 'muted'}`}
            data-testid="attention-inbox-count"
            title={
              silentItems.length > 0
                ? `另有 ${silentItems.length} 项静默 / 稍后处理条目`
                : undefined
            }
          >
            {badgeCount}
          </span>
        </button>
      </div>
      {!collapsed ? (
        <div className="ainbox-body">
          <div
            className={`ainbox-list${badgeItems.length === 0 ? ' empty' : ''}`}
            role="list"
            aria-label="待处理列表"
            data-testid="attention-inbox-primary-list"
          >
            {badgeItems.length === 0 ? (
              <div className="ainbox-empty">
                <span>暂无待处理审批或待审方案</span>
                <span className="ainbox-empty-hint">
                  <kbd>{ALT}A</kbd> 快速跳转下一待处理
                </span>
              </div>
            ) : (
              badgeItems.map(renderEntry)
            )}
          </div>
          {silentItems.length > 0 ? (
            <div className="ainbox-silent" data-testid="attention-inbox-silent-section">
              <button
                type="button"
                className="ainbox-silent-toggle"
                aria-expanded={silentExpanded}
                data-testid="attention-inbox-silent-toggle"
                onClick={() => setSilentExpanded(prev => !prev)}
              >
                <Icon name="chev" className={`chev${silentExpanded ? ' open' : ''}`} />
                <span>静默 / 稍后处理 ({silentItems.length})</span>
              </button>
              {silentExpanded ? (
                <div
                  className="ainbox-silent-list"
                  role="list"
                  aria-label="静默待处理列表"
                  data-testid="attention-inbox-silent-list"
                >
                  {silentItems.map(renderEntry)}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
