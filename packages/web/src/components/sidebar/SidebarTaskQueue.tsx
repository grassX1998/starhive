import type { ChatSummary } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL, TASK_CI_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ActiveSelection, WorkspaceState } from '../../state/workspaceState'
import { CopyTaskIdButton } from '../CopyTaskIdButton'
import { readChatSeenSeqRecord, writeChatSeenSeq } from '../chat/chatCache'
import { formatMissionBadge } from '../chat/MissionBoard'
import { SessionStatusIcon, sessionStatusOf } from '../chat/SessionStatusIcon'
import type { ResolvedSubtask } from '../../state/subtaskGraph'
import {
  readSidebarTaskSubtasksExpanded,
  writeSidebarTaskSubtasksExpanded,
  type TaskQueueItem,
  type TaskQueueResult,
  type TaskQueueScope,
} from './taskQueue'

export interface SidebarTaskQueueProps {
  queue: TaskQueueResult
  scope: TaskQueueScope
  active: ActiveSelection
  workspaces?: Record<string, WorkspaceState>
  altPrefix: string
  sessionOrder?: readonly string[]
  onScopeChange: (scope: TaskQueueScope) => void
  onActivateProject: (key: string) => void
  onActivateProjectChat?: (key: string, chatId: string) => void
  onArchiveProjectChat?: (key: string, chat: ChatSummary) => void
  onSwitchToDevices?: () => void
}

function itemTooltip(item: TaskQueueItem): string {
  const title = item.chat.title ?? KIND_LABEL[item.chat.engine]
  const loc = item.duplicateProject
    ? `${item.projectName} · ${item.device.hostname}`
    : item.projectName
  const branch = item.chat.worktree?.branch
  return branch !== undefined ? `${loc} · ${title} (${branch})` : `${loc} · ${title}`
}

function subtaskStatusText(subtask: ResolvedSubtask): string {
  switch (subtask.status) {
    case 'waiting':
      return '待确认 / 审批'
    case 'ci_failed':
      return 'CI 失败'
    case 'running':
      return '执行中'
    case 'finished':
      return subtask.merged ? '已合并 · 可回收' : '已就绪'
    case 'offline':
      return '节点离线'
  }
}

function subtaskTooltip(subtask: ResolvedSubtask, parentItem: TaskQueueItem): string {
  const crossNode = subtask.targetNodeId !== parentItem.device.deviceId
  const loc = crossNode
    ? `${subtask.targetProjectName} · ${subtask.hostname}`
    : subtask.targetProjectName
  const branch = subtask.branch !== undefined ? ` (${subtask.branch})` : ''
  return `${loc} · ${subtask.title}${branch} · ${subtaskStatusText(subtask)}`
}

export function SidebarTaskQueue({
  queue,
  scope,
  active,
  workspaces,
  altPrefix,
  sessionOrder,
  onScopeChange,
  onActivateProject,
  onActivateProjectChat,
  onArchiveProjectChat,
  onSwitchToDevices,
}: SidebarTaskQueueProps): ReactNode {
  const [expandedSubtasks, setExpandedSubtasks] = useState<Record<string, boolean>>(() =>
    readSidebarTaskSubtasksExpanded(),
  )

  const toggleSubtasks = (parentKey: string): void => {
    setExpandedSubtasks(current => {
      const next = { ...current }
      if (next[parentKey] === true) delete next[parentKey]
      else next[parentKey] = true
      writeSidebarTaskSubtasksExpanded(next)
      return next
    })
  }

  const renderSubtask = (subtask: ResolvedSubtask, parentItem: TaskQueueItem): ReactNode => {
    const subSelected =
      active?.type === 'project' &&
      active.key === subtask.targetProjectKey &&
      (workspaces?.[subtask.targetProjectKey]?.activeChatId ?? null) === subtask.targetChatId
    const crossNode = subtask.targetNodeId !== parentItem.device.deviceId
    const subProjectLabel = crossNode
      ? `${subtask.targetProjectName}@${subtask.hostname}`
      : subtask.targetProjectName
    const isUrgent = subtask.status === 'waiting' || subtask.status === 'ci_failed'
    const canActivate = subtask.online
    const canArchive =
      subtask.online &&
      !subtask.archived &&
      subtask.liveSummary !== undefined &&
      onArchiveProjectChat !== undefined
    const isRecyclable =
      subtask.merged &&
      subtask.liveSummary?.worktree !== undefined &&
      subtask.liveSummary.worktree.cleanedAt === undefined

    const subSeenSeq =
      subtask.liveSummary !== undefined ? readChatSeenSeqRecord(subtask.targetChatId) : null
    const subUnread =
      subtask.online &&
      !subSelected &&
      subtask.liveSummary !== undefined &&
      subtask.liveSummary.lastSeq > 0 &&
      subSeenSeq !== null &&
      subtask.liveSummary.lastSeq > subSeenSeq

    const activateSubtask = (): void => {
      if (!canActivate) return
      if (subtask.liveSummary !== undefined && subtask.liveSummary.lastSeq > 0) {
        writeChatSeenSeq(subtask.targetChatId, subtask.liveSummary.lastSeq)
      }
      if (onActivateProjectChat !== undefined) {
        onActivateProjectChat(subtask.targetProjectKey, subtask.targetChatId)
      } else {
        onActivateProject(subtask.targetProjectKey)
      }
    }

    return (
      <div
        key={`${subtask.targetNodeId}\u0000${subtask.targetChatId}`}
        role="listitem"
        tabIndex={0}
        aria-current={subSelected ? 'true' : undefined}
        className={`row tq-item tq-subitem${!subtask.online ? ' dis' : ''}${
          subSelected ? ' sel' : ''
        }${isUrgent ? ' urgent' : ''}`}
        title={subtaskTooltip(subtask, parentItem)}
        onClick={activateSubtask}
        onKeyDown={event => {
          if (event.key === 'Enter') activateSubtask()
        }}
      >
        <Icon name={subtask.liveSummary?.engine ?? 'worktree'} className="eng" />
        <span className="tq-body">
          <span className="tq-title-row">
            <span className="lbl">{subtask.title}</span>
          </span>
          <span className="tq-meta">
            <span className="tq-prj" title={subtask.targetProjectPath}>
              {subProjectLabel}
            </span>
            {subtask.branch !== undefined ? <code className="tq-branch">{subtask.branch}</code> : null}
            {subtask.status === 'waiting' ? (
              <span className="tq-pill wait">待处理</span>
            ) : subtask.status === 'ci_failed' ? (
              <span className="prj-task-pill failed">CI✕</span>
            ) : subtask.merged ? (
              <span className="prj-task-pill merged">{TASK_CI_UI.sidebarRecyclable}</span>
            ) : subtask.status === 'offline' ? (
              <span className="tq-pill session">离线</span>
            ) : (
              <>
                {subtask.pr !== undefined ? (
                  <span className="prj-task-pill">#{subtask.pr.number}</span>
                ) : null}
                {subtask.ci !== undefined &&
                (subtask.ci.state === 'failed' ||
                  subtask.ci.state === 'running' ||
                  subtask.ci.state === 'passed') ? (
                  <span className={`prj-task-pill ${subtask.ci.state}`}>
                    {subtask.ci.state === 'failed'
                      ? 'CI✕'
                      : subtask.ci.state === 'running'
                        ? 'CI…'
                        : 'CI✓'}
                  </span>
                ) : null}
              </>
            )}
          </span>
        </span>
        {canArchive ? (
          <button
            type="button"
            className={`ib ses-arch${isRecyclable ? ' recyclable' : ''}`}
            title={isRecyclable ? TASK_CI_UI.sidebarRecycleTitle : CHAT_UI.historyArchive}
            aria-label={`${isRecyclable ? TASK_CI_UI.sidebarRecycleTitle : '归档子任务'} ${subtask.title}`}
            onClick={event => {
              event.stopPropagation()
              onArchiveProjectChat(subtask.targetProjectKey, subtask.liveSummary!)
            }}
          >
            <Icon name={isRecyclable ? 'recycle' : 'archive'} />
          </button>
        ) : null}
        {subtask.online && subtask.liveSummary !== undefined ? (
          <SessionStatusIcon chat={subtask.liveSummary} unread={subUnread} />
        ) : (
          <span className="sst offline" title="节点离线" aria-label="节点离线">
            <Icon name="alert" />
          </span>
        )}
      </div>
    )
  }

  const renderItem = (item: TaskQueueItem): ReactNode => {
    const chat = item.chat
    const boundMission = item.boundMission
    const chatLabel = chat.title ?? KIND_LABEL[chat.engine]
    const parentKey = `${item.projectKey}\u0000${chat.chatId}`
    const activeChatIdInProj = workspaces?.[item.projectKey]?.activeChatId ?? null
    const selected =
      active?.type === 'project' &&
      active.key === item.projectKey &&
      (activeChatIdInProj === chat.chatId ||
        (boundMission !== undefined && activeChatIdInProj === boundMission.chatId))
    const hotkeyIdx = sessionOrder?.indexOf(item.hotkeyId) ?? -1
    const projectLabel = item.duplicateProject
      ? `${item.projectName}@${item.device.hostname}`
      : item.projectName
    const ci = chat.remoteStatus?.ci
    const pr = chat.remoteStatus?.pr
    const visibleSubtasks = (item.subtaskRollup?.items ?? []).filter(sub => !sub.archived)
    const hasSubtasks = visibleSubtasks.length > 0
    const subtasksExpanded = hasSubtasks && expandedSubtasks[parentKey] === true
    const activeSubAttention = visibleSubtasks.filter(
      sub => sub.status === 'waiting' || sub.status === 'ci_failed',
    ).length
    const activeSubRunning = visibleSubtasks.filter(sub => sub.status === 'running').length
    const hasSelectedSubtask = visibleSubtasks.some(
      sub =>
        active?.type === 'project' &&
        active.key === sub.targetProjectKey &&
        (workspaces?.[sub.targetProjectKey]?.activeChatId ?? null) === sub.targetChatId,
    )

    const activate = (): void => {
      if (item.offline) return
      if (chat.lastSeq > 0) writeChatSeenSeq(chat.chatId, chat.lastSeq)
      if (onActivateProjectChat !== undefined) onActivateProjectChat(item.projectKey, chat.chatId)
      else onActivateProject(item.projectKey)
    }

    return (
      <div key={parentKey} className="tq-item-wrap">
        <div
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
              {item.unread && sessionStatusOf(chat) !== 'ready' ? (
                <span className="tq-unread-dot" aria-label="未读完成" title="后台已完成，点击查看" />
              ) : null}
            </span>
            <span className="tq-meta">
              <span className="tq-prj" title={item.projectPath}>
                {projectLabel}
              </span>
              {item.promotedSession ? (
                <span className="tq-pill session">会话</span>
              ) : boundMission !== undefined ? (
                <>
                  <span
                    className="tq-pill review"
                    data-testid={`sidebar-composite-plan-pill-${chat.chatId}`}
                  >
                    方案+监护
                  </span>
                  {item.completedMission ? (
                    <span
                      className="prj-task-pill merged"
                      data-testid={`sidebar-mission-badge-${boundMission.chatId}`}
                    >
                      已完成 · 待验收
                    </span>
                  ) : boundMission.missionProgress !== undefined ? (
                    (() => {
                      const badge = formatMissionBadge(boundMission.missionProgress)
                      const cls =
                        badge.tone === 'err'
                          ? 'prj-task-pill failed'
                          : badge.tone === 'warn'
                            ? 'tq-pill wait'
                            : badge.tone === 'ok'
                              ? 'prj-task-pill merged'
                              : badge.tone === 'run'
                                ? 'prj-task-pill running'
                                : 'tq-pill session'
                      return (
                        <span
                          className={cls}
                          data-testid={`sidebar-mission-badge-${boundMission.chatId}`}
                        >
                          {badge.label}
                        </span>
                      )
                    })()
                  ) : (
                    <span
                      className="tq-pill session"
                      data-testid={`sidebar-mission-badge-${boundMission.chatId}`}
                    >
                      Mission
                    </span>
                  )}
                </>
              ) : chat.taskKind === 'orchestrator' ? (
                item.completedMission ? (
                  <span
                    className="prj-task-pill merged"
                    data-testid={`sidebar-mission-badge-${chat.chatId}`}
                  >
                    已完成 · 待验收
                  </span>
                ) : chat.missionProgress !== undefined ? (
                  (() => {
                    const badge = formatMissionBadge(chat.missionProgress)
                    const cls =
                      badge.tone === 'err'
                        ? 'prj-task-pill failed'
                        : badge.tone === 'warn'
                          ? 'tq-pill wait'
                          : badge.tone === 'ok'
                            ? 'prj-task-pill merged'
                            : badge.tone === 'run'
                              ? 'prj-task-pill running'
                              : 'tq-pill session'
                    return (
                      <span
                        className={cls}
                        data-testid={`sidebar-mission-badge-${chat.chatId}`}
                      >
                        {badge.label}
                      </span>
                    )
                  })()
                ) : (
                  <span className="tq-pill session" data-testid={`sidebar-mission-badge-${chat.chatId}`}>
                    Mission
                  </span>
                )
              ) : chat.worktree !== undefined ? (
                <>
                  <span className="tq-pill session">Worktree</span>
                  <code className="tq-branch">{chat.worktree.branch}</code>
                </>
              ) : chat.workspace?.mode === 'copy' ? (
                <span className="tq-pill session" data-testid={`sidebar-ws-badge-${chat.chatId}`}>
                  副本隔离
                </span>
              ) : (
                <span className="tq-pill session" data-testid={`sidebar-ws-badge-${chat.chatId}`}>
                  主目录
                </span>
              )}
              {item.bucket === 'attention' && item.attentionKind === 'waiting' ? (
                <span className="tq-pill wait">待处理</span>
              ) : item.bucket === 'attention' &&
                item.attentionKind === 'subtask_attention' &&
                !hasSubtasks ? (
                <span className="tq-pill wait">子任务待处理</span>
              ) : item.bucket === 'attention' && item.attentionKind === 'ci_failed' ? (
                <span className="prj-task-pill failed">CI✕</span>
              ) : item.bucket === 'attention' && item.attentionKind === 'pr_closed_unmerged' ? (
                <span className="tq-pill wait">PR已关闭</span>
              ) : item.bucket === 'attention' && item.attentionKind === 'recycle_stalled' ? (
                <span className="tq-pill wait">滞留&gt;24h</span>
              ) : item.bucket === 'review' ? (
                <span
                  className="tq-pill review"
                  data-testid={`sidebar-review-badge-${chat.chatId}`}
                >
                  {chat.taskIntent === 'plan' ? '方案待拍板' : '调研待确认'}
                </span>
              ) : item.merged ? (
                <span className="prj-task-pill merged">
                  {chat.workspace?.mode === 'copy' && chat.workspace.appliedCopyAt !== undefined
                    ? '已回写 · 可回收'
                    : TASK_CI_UI.sidebarRecyclable}
                </span>
              ) : (
                <>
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
          <CopyTaskIdButton taskId={chat.chatId} variant="icon" className="ib ses-arch" />
          {!item.offline && onArchiveProjectChat !== undefined ? (
            <button
              type="button"
              className={`ib ses-arch${item.completedMission || item.merged ? ' recyclable' : ''}`}
              title={
                item.completedMission
                  ? '验收并归档'
                  : item.merged
                    ? TASK_CI_UI.sidebarRecycleTitle
                    : CHAT_UI.historyArchive
              }
              aria-label={
                item.completedMission ? `验收并归档 ${chatLabel}` : `归档任务 ${chatLabel}`
              }
              data-testid={
                item.completedMission
                  ? `sidebar-mission-accept-${boundMission?.chatId ?? chat.chatId}`
                  : `sidebar-archive-${chat.chatId}`
              }
              onClick={event => {
                event.stopPropagation()
                onArchiveProjectChat(item.projectKey, boundMission ?? chat)
              }}
            >
              <Icon name={item.completedMission || item.merged ? 'recycle' : 'archive'} />
            </button>
          ) : null}
          <SessionStatusIcon chat={chat} unread={item.unread} />
          {hotkeyIdx >= 0 && hotkeyIdx < 9 ? (
            <kbd className="alt-num">
              {altPrefix}
              {hotkeyIdx + 1}
            </kbd>
          ) : null}
        </div>
        {hasSubtasks ? (
          <div className={`tq-sub-group${subtasksExpanded ? ' open' : ''}`}>
            <button
              type="button"
              className={`tq-sub-toggle${activeSubAttention > 0 ? ' wait' : ''}${
                activeSubRunning > 0 ? ' running' : ''
              }${!subtasksExpanded && hasSelectedSubtask ? ' has-sel' : ''}${
                subtasksExpanded ? ' open' : ''
              }`}
              aria-expanded={subtasksExpanded}
              aria-label={`${subtasksExpanded ? '折叠' : '展开'} ${chatLabel} 的 ${visibleSubtasks.length} 个跨项目子任务`}
              title={subtasksExpanded ? '折叠跨项目子任务' : '展开跨项目子任务'}
              onClick={() => toggleSubtasks(parentKey)}
            >
              <Icon name="chev" className={`chev${subtasksExpanded ? ' open' : ''}`} />
              <span className="tq-sub-toggle-lbl">
                {visibleSubtasks.length}{' '}
                {boundMission !== undefined ||
                chat.taskKind === 'orchestrator' ||
                chat.missionProgress !== undefined
                  ? '阶段'
                  : '子任务'}
              </span>
              {activeSubAttention > 0 ? (
                <span className="tq-pill wait">{activeSubAttention} 待处理</span>
              ) : null}
              {activeSubRunning > 0 ? (
                <span className="tq-pill running">{activeSubRunning} 运行中</span>
              ) : null}
            </button>
            {subtasksExpanded ? (
              <div className="tq-sublist" role="list" aria-label={`${chatLabel} 的跨项目子任务`}>
                {visibleSubtasks.map(subtask => renderSubtask(subtask, item))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <section className="tq-pane" aria-label="任务优先队列">
      {queue.hasAnySession ? (
        <div className="tq-bar">
          <span className="tq-bar-lbl">显示范围</span>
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
        </div>
      ) : null}
      <div className="tq-list" role="list" aria-label="任务优先列表">
        {queue.sections.length === 0 ? (
          <div className="tq-empty">
            <div>暂无进行中或待处理任务</div>
            {onSwitchToDevices !== undefined ? (
              <button
                type="button"
                className="linkbtn tq-empty-link"
                onClick={onSwitchToDevices}
              >
                前往 Host 列表选择设备
              </button>
            ) : null}
          </div>
        ) : (
          queue.sections.map(section => (
            <div
              key={section.bucket}
              className={`tq-sec ${section.bucket}`}
              data-testid={`sidebar-tq-section-${section.bucket}`}
            >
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
    </section>
  )
}
