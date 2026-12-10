import type { ProposalSeverity } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { KIND_LABEL, basename } from '../../copy'
import { isMac } from '../../hooks/useHotkeys'
import { Icon } from '../../icons'
import { writeChatSeenSeq } from '../chat/chatCache'
import {
  readAttentionInboxCollapsed,
  writeAttentionInboxCollapsed,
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
 * 侧栏顶部常驻可折叠「全局待处理收件箱」面板：
 * - 统一聚合 Chat 审批/CI 失败、Host 提案与工作区入域 SAS 审批；
 * - 支持摘要预览与原地快捷决策（批准/忽略提案、批准/拒绝入域）；
 * - 顶部提供「+ 新建任务」快捷入口。
 */
export function SidebarAttentionInbox({
  items,
  canWrite,
  canManageWorkspace = false,
  busyIds,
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
  const [storedCollapsed, setStoredCollapsed] = useState<boolean | null>(() =>
    readAttentionInboxCollapsed(),
  )
  // 未手动折叠时：有待处理项自动展开，空列表默认收起以节省侧栏空间
  const collapsed = storedCollapsed ?? items.length === 0

  const toggleCollapsed = (): void => {
    const next = !collapsed
    setStoredCollapsed(next)
    writeAttentionInboxCollapsed(next)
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

  return (
    <section
      className={`ainbox${collapsed ? ' collapsed' : ''}${items.length > 0 ? ' has-items' : ''}`}
      aria-label="全局待处理收件箱"
      data-testid="sidebar-attention-inbox"
    >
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
        <div className="ainbox-list" role="list" aria-label="待处理列表">
          {items.length === 0 ? (
            <div className="ainbox-empty">
              暂无待处理审批或提案 · <kbd>{ALT}A</kbd> 快速跳转
            </div>
          ) : (
            items.map(renderEntry)
          )}
        </div>
      ) : null}
    </section>
  )
}
