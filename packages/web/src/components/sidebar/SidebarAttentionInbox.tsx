import type { ProposalSeverity } from '@starhive/protocol'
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
import {
  DEFAULT_ATTENTION_INBOX_RATIO,
  MAX_ATTENTION_INBOX_RATIO,
  MIN_ATTENTION_INBOX_RATIO,
  clampAttentionInboxRatio,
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

export interface SidebarAttentionInboxProps {
  items: readonly UnifiedAttentionItem[]
  canWrite: boolean
  canManageWorkspace?: boolean
  busyIds?: ReadonlySet<string>
  splitContainerRef?: RefObject<HTMLDivElement | null>
  onCreateTask?: () => void
  onActivateProjectChat?: (projectKey: string, chatId: string) => void
  onActivateProject: (projectKey: string) => void
  onActivateDevice?: (deviceId: string) => void
  onOpenWorkspaceSettings?: () => void
  onApproveProposal?: (item: InboxProposalItem) => void
  onRejectProposal?: (item: InboxProposalItem) => void
  onApproveJoinRequest?: (requestId: string, role: 'trusted' | 'untrusted', hostname: string) => void
  onRejectJoinRequest?: (requestId: string, hostname: string) => void
}

/**
 * 侧栏底部常驻停靠「全局待处理收件箱」面板：
 * - 统一聚合 Chat 审批/CI 失败、Host 提案与工作区入域 SAS 审批；
 * - 默认占侧栏主体约 36% 高度（支持顶部分隔条拖拽调高、双击恢复默认与手动折叠）；
 * - 支持摘要预览、原地快捷决策与「+ 新建任务」快捷入口。
 */
export function SidebarAttentionInbox({
  items,
  canWrite,
  canManageWorkspace = false,
  busyIds,
  splitContainerRef,
  onCreateTask,
  onActivateProjectChat,
  onActivateProject,
  onActivateDevice,
  onOpenWorkspaceSettings,
  onApproveProposal,
  onRejectProposal,
  onApproveJoinRequest,
  onRejectJoinRequest,
}: SidebarAttentionInboxProps): ReactNode {
  const [collapsed, setCollapsed] = useState<boolean>(() => readAttentionInboxCollapsed() ?? false)
  const [ratio, setRatio] = useState<number>(() => readAttentionInboxRatio())
  const [resizing, setResizing] = useState<boolean>(false)
  const sectionRef = useRef<HTMLElement | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)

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
      const pillText =
        item.attentionKind === 'waiting'
          ? '待审批'
          : item.attentionKind === 'ci_failed'
            ? 'CI✕'
            : '子任务待处理'
      const activate = (): void => {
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
              className={`ainbox-pill ${item.attentionKind === 'ci_failed' ? 'err' : 'warn'}`}
            >
              {pillText}
            </span>
          </div>
          <div className="ainbox-meta">
            <span>{projectLabel}</span>
            {item.chat.worktree !== undefined ? <code>{item.chat.worktree.branch}</code> : null}
          </div>
        </div>
      )
    }

    if (entry.kind === 'join_request') {
      const { request } = entry
      const busy = busyIds?.has(`join:${request.requestId}`) === true
      const openSettings = (): void => onOpenWorkspaceSettings?.()
      return (
        <div
          key={entry.id}
          role="listitem"
          tabIndex={0}
          className="ainbox-card join"
          data-testid={`attention-item-join-${request.requestId}`}
          onClick={openSettings}
          onKeyDown={event => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              openSettings()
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
          {canWrite && canManageWorkspace ? (
            <div className="ainbox-acts" onClick={e => e.stopPropagation()}>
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
            </div>
          ) : null}
        </div>
      )
    }

    const { proposal: item } = entry
    const busy = busyIds?.has(`proposal:${item.id}`) === true
    const highRisk = item.proposal.severity === 'critical' || item.proposal.severity === 'high'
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
          <span className="ainbox-title">{item.proposal.title}</span>
          <span className={`ainbox-pill ${highRisk ? 'err' : 'warn'}`}>
            提案·{proposalSeverityLabel(item.proposal.severity)}
          </span>
        </div>
        <div className="ainbox-snip" title={item.proposal.summary}>
          {item.proposal.summary}
        </div>
        <div className="ainbox-meta">
          <span>{scopeLabel}</span>
          <span>{item.proposal.category}</span>
        </div>
        {canWrite ? (
          <div className="ainbox-acts" onClick={e => e.stopPropagation()}>
            <button
              type="button"
              className="btn xs pri"
              disabled={busy}
              onClick={() => onApproveProposal?.(item)}
            >
              批准派发
            </button>
            <button
              type="button"
              className="btn xs"
              disabled={busy}
              onClick={() => onRejectProposal?.(item)}
            >
              忽略
            </button>
          </div>
        ) : null}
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
      className={`ainbox${collapsed ? ' collapsed' : ''}${items.length > 0 ? ' has-items' : ''}${resizing ? ' resizing' : ''}`}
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
            className={`tq-badge ${items.length > 0 ? 'warn' : 'muted'}`}
            data-testid="attention-inbox-count"
          >
            {items.length}
          </span>
        </button>
        {onCreateTask !== undefined ? (
          <button
            type="button"
            className="ainbox-new-task"
            disabled={!canWrite}
            data-testid="sidebar-new-task-btn"
            title="新建 AI 任务"
            onClick={onCreateTask}
          >
            <Icon name="plus" />
            <span>新建任务</span>
          </button>
        ) : null}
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
