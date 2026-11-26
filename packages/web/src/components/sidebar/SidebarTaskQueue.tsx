import type { ChatSummary } from '@starhive/protocol'
import type { CSSProperties, ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL, TASK_CI_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ActiveSelection, WorkspaceState } from '../../state/workspaceState'
import { writeChatSeenSeq } from '../chat/chatCache'
import { SessionStatusIcon } from '../chat/SessionStatusIcon'
import type { TaskQueueItem, TaskQueueResult, TaskQueueScope } from './taskQueue'

export interface SidebarTaskQueueProps {
  queue: TaskQueueResult
  open: boolean
  scope: TaskQueueScope
  height: number | null
  active: ActiveSelection
  workspaces?: Record<string, WorkspaceState>
  altPrefix: string
  sessionOrder?: readonly string[]
  onToggleOpen: () => void
  onScopeChange: (scope: TaskQueueScope) => void
  onActivateProject: (key: string) => void
  onActivateProjectChat?: (key: string, chatId: string) => void
  onArchiveProjectChat?: (key: string, chat: ChatSummary) => void
}

function itemTooltip(item: TaskQueueItem): string {
  const title = item.chat.title ?? KIND_LABEL[item.chat.engine]
  const loc = item.duplicateProject
    ? `${item.projectName} · ${item.device.hostname}`
    : item.projectName
  const branch = item.chat.worktree?.branch
  return branch !== undefined ? `${loc} · ${title} (${branch})` : `${loc} · ${title}`
}

export function SidebarTaskQueue({
  queue,
  open,
  scope,
  height,
  active,
  workspaces,
  altPrefix,
  sessionOrder,
  onToggleOpen,
  onScopeChange,
  onActivateProject,
  onActivateProjectChat,
  onArchiveProjectChat,
}: SidebarTaskQueueProps): ReactNode {
  const paneStyle: CSSProperties | undefined =
    open && height !== null ? { flex: `0 0 ${height}px`, maxHeight: '72%' } : undefined

  const renderItem = (item: TaskQueueItem): ReactNode => {
    const chat = item.chat
    const chatLabel = chat.title ?? KIND_LABEL[chat.engine]
    const selected =
      active?.type === 'project' &&
      active.key === item.projectKey &&
      (workspaces?.[item.projectKey]?.activeChatId ?? null) === chat.chatId
    const hotkeyIdx = sessionOrder?.indexOf(item.hotkeyId) ?? -1
    const projectLabel = item.duplicateProject
      ? `${item.projectName}@${item.device.hostname}`
      : item.projectName
    const ci = chat.remoteStatus?.ci
    const pr = chat.remoteStatus?.pr

    const activate = (): void => {
      if (item.offline) return
      if (chat.lastSeq > 0) writeChatSeenSeq(chat.chatId, chat.lastSeq)
      if (onActivateProjectChat !== undefined) onActivateProjectChat(item.projectKey, chat.chatId)
      else onActivateProject(item.projectKey)
    }

    return (
      <div
        key={`${item.projectKey}\u0000${chat.chatId}`}
        role="listitem"
        tabIndex={0}
        aria-current={selected ? 'true' : undefined}
        className={`row tq-item${item.offline ? ' dis' : ''}${selected ? ' sel' : ''}${
          item.bucket === 'attention' ? ' urgent' : ''
        }${item.unread ? ' unread' : ''}`}
        title={itemTooltip(item)}
        onClick={activate}
        onKeyDown={event => {
          if (event.key === 'Enter') activate()
        }}
      >
        <Icon name={chat.engine} className="eng" />
        <span className="tq-body">
          <span className="tq-title-row">
            <span className="lbl">{chatLabel}</span>
            {item.unread ? (
              <span className="tq-unread-dot" aria-label="未读完成" title="后台已完成，点击查看" />
            ) : null}
          </span>
          <span className="tq-meta">
            <span className="tq-prj" title={item.projectPath}>
              {projectLabel}
            </span>
            {item.promotedSession ? (
              <span className="tq-pill session">会话</span>
            ) : chat.worktree !== undefined ? (
              <code className="tq-branch">{chat.worktree.branch}</code>
            ) : (
              <span className="tq-pill session">主目录</span>
            )}
            {item.bucket === 'attention' && item.attentionKind === 'waiting' ? (
              <span className="tq-pill wait">待处理</span>
            ) : item.bucket === 'attention' && item.attentionKind === 'subtask_attention' ? (
              <span className="tq-pill wait">子任务待处理</span>
            ) : item.bucket === 'attention' && item.attentionKind === 'ci_failed' ? (
              <span className="prj-task-pill failed">CI✕</span>
            ) : item.merged ? (
              <span className="prj-task-pill merged">{TASK_CI_UI.sidebarRecyclable}</span>
            ) : (
              <>
                {item.subtaskRollup !== undefined ? (
                  <span className="tq-pill session">
                    {item.subtaskRollup.running > 0
                      ? `${item.subtaskRollup.running}/${item.subtaskRollup.total} 子任务运行`
                      : `${item.subtaskRollup.total} 子任务`}
                  </span>
                ) : null}
                {pr !== undefined ? <span className="prj-task-pill">#{pr.number}</span> : null}
                {ci !== undefined &&
                (ci.state === 'failed' || ci.state === 'running' || ci.state === 'passed') ? (
                  <span className={`prj-task-pill ${ci.state}`}>
                    {ci.state === 'failed' ? 'CI✕' : ci.state === 'running' ? 'CI…' : 'CI✓'}
                  </span>
                ) : null}
              </>
            )}
          </span>
        </span>
        {!item.offline && onArchiveProjectChat !== undefined ? (
          <button
            type="button"
            className="ib ses-arch"
            title={CHAT_UI.historyArchive}
            aria-label={`归档任务 ${chatLabel}`}
            onClick={event => {
              event.stopPropagation()
              onArchiveProjectChat(item.projectKey, chat)
            }}
          >
            <Icon name="archive" />
          </button>
        ) : null}
        <SessionStatusIcon chat={chat} />
        {hotkeyIdx >= 0 && hotkeyIdx < 9 ? (
          <kbd className="alt-num">
            {altPrefix}
            {hotkeyIdx + 1}
          </kbd>
        ) : null}
      </div>
    )
  }

  return (
    <section
      className={`tq-pane${open ? '' : ' collapsed'}${height !== null ? ' pinned' : ''}`}
      style={paneStyle}
      aria-label="任务优先队列"
    >
      <div className="slabel tq-head">
        <button
          type="button"
          className="tq-toggle"
          aria-expanded={open}
          aria-label={open ? '折叠任务队列' : '展开任务队列'}
          onClick={onToggleOpen}
        >
          <Icon name="chev" className={`chev${open ? ' open' : ''}`} />
          <span>任务</span>
          {queue.attentionCount > 0 ? (
            <span className="tq-badge warn" title={`${queue.attentionCount} 个任务等待处理`}>
              {queue.attentionCount} 待处理
            </span>
          ) : queue.unreadCount > 0 ? (
            <span className="tq-badge unread" title={`${queue.unreadCount} 个任务后台已完成`}>
              {queue.unreadCount} 新完成
            </span>
          ) : (
            <span className="tq-cnt">{queue.totalCount}</span>
          )}
        </button>
        {open && queue.hasAnySession ? (
          <div className="tq-scope" role="group" aria-label="任务列表范围">
            <button
              type="button"
              className={`tq-sbtn${scope === 'tasks' ? ' on' : ''}`}
              aria-pressed={scope === 'tasks'}
              onClick={() => onScopeChange('tasks')}
            >
              仅 Task
            </button>
            <button
              type="button"
              className={`tq-sbtn${scope === 'all' ? ' on' : ''}`}
              aria-pressed={scope === 'all'}
              onClick={() => onScopeChange('all')}
            >
              含会话
            </button>
          </div>
        ) : null}
      </div>
      {open ? (
        <div className="tq-list" role="list" aria-label="任务优先列表">
          {queue.sections.length === 0 ? (
            <div className="tq-empty">暂无进行中或待处理任务</div>
          ) : (
            queue.sections.map(section => (
              <div key={section.bucket} className={`tq-sec ${section.bucket}`}>
                <div className="tq-grp">
                  <span className={`tq-gdot ${section.bucket}`} aria-hidden="true" />
                  <span>{section.label}</span>
                  <span className="tq-gcnt">{section.items.length}</span>
                </div>
                {section.items.map(renderItem)}
              </div>
            ))
          )}
        </div>
      ) : null}
    </section>
  )
}
