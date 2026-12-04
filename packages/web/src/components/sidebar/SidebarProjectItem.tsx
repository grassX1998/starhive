import { isSubtaskSummary, type ChatSummary, type DeviceSummary } from '@starhive/protocol'
import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL, TASK_CI_UI, TASK_UI, basename } from '../../copy'
import { Icon } from '../../icons'
import { projectKey, type ProjectSessionGroup } from '../../state/projects'
import { readChatSeenSeqRecord, writeChatSeenSeq } from '../chat/chatCache'
import { SessionStatusIcon } from '../chat/SessionStatusIcon'
import { ProjectStatusDot, projectMarksTitle, type ProjectMark } from '../ProjectStatusDot'
import { writeHostSeenSeq, type HostQueueItem } from './hostAgentQueue'

export interface SidebarProjectItemProps {
  item: ProjectSessionGroup
  device: DeviceSummary
  offline: boolean
  selected: boolean
  duplicate: boolean
  marks: ProjectMark[]
  hostItem?: HostQueueItem
  chats: ChatSummary[]
  expanded: boolean
  activeChatId: string | null
  canCreateSession: boolean
  altPrefix: string
  sessionOrder: readonly string[] | undefined
  onSetExpanded: (open: boolean) => void
  onActivateProject: () => void
  onActivateProjectChat?: (chatId: string) => void
  onArchiveProjectChat?: (chat: ChatSummary) => void
  onJumpToParentTask?: (parentProjectKey: string, parentChatId: string) => void
  onProjectMenu: (event: ReactMouseEvent) => void
  onStartTaskDraft?: () => void
}

export function SidebarProjectItem({
  item,
  offline,
  selected,
  duplicate,
  marks,
  hostItem,
  chats,
  expanded,
  activeChatId,
  canCreateSession,
  altPrefix,
  sessionOrder,
  onSetExpanded,
  onActivateProject,
  onActivateProjectChat,
  onArchiveProjectChat,
  onJumpToParentTask,
  onProjectMenu,
  onStartTaskDraft,
}: SidebarProjectItemProps): ReactNode {
  const name = basename(item.path)
  const parent = basename(item.path.slice(0, item.path.lastIndexOf('/')))
  const totalSessions = chats.length
  const hasSessions = totalSessions > 0
  const canExpand = hasSessions || hostItem !== undefined
  const expandedProject = canExpand && expanded
  const hostSelected = selected && activeChatId === null
  const projectRowSelected = hostSelected && !expandedProject
  const [subtasksOpen, setSubtasksOpen] = useState(false)

  const toggleProjectExpand = (): void => {
    if (!canExpand) return
    onSetExpanded(!expandedProject)
  }

  const activateProjectHost = (): void => {
    if (offline) return
    if (hostItem !== undefined && hostItem.summary.lastSeq > 0) {
      writeHostSeenSeq(hostItem.seenKey, hostItem.summary.lastSeq)
    }
    if (canExpand) onSetExpanded(true)
    onActivateProject()
  }

  const hostDecisionCount = hostItem?.summary.pendingDecisionsCount ?? 0
  const hostProposalCount = hostItem?.summary.pendingProposalsCount ?? 0
  const hostActionTotal = hostDecisionCount + hostProposalCount
  const hostUnread = hostItem?.unread === true
  const hostError = hostItem?.hasError === true
  const hostRunning = hostItem?.isRunning === true

  return (
    <div>
      <div
        className={`row prj${offline ? ' dis' : ''}${projectRowSelected ? ' sel' : ''}`}
        role="treeitem"
        aria-expanded={canExpand ? expandedProject : undefined}
        aria-selected={projectRowSelected}
        tabIndex={0}
        title={`${item.path}${marks.length > 0 ? ` · ${projectMarksTitle(marks)}` : ''}`}
        onClick={activateProjectHost}
        onKeyDown={event => {
          if (event.key !== 'Enter' || offline) return
          activateProjectHost()
        }}
        onContextMenu={onProjectMenu}
      >
        {canExpand ? (
          <button
            type="button"
            className="prj-chev"
            aria-label={expandedProject ? `折叠 ${name} 会话` : `展开 ${name} 会话`}
            onClick={event => {
              event.stopPropagation()
              toggleProjectExpand()
            }}
          >
            <Icon name="chev" className={`chev${expandedProject ? ' open' : ''}`} />
          </button>
        ) : (
          <span className="prj-chev-gap" aria-hidden="true" />
        )}
        <Icon name="project" />
        <span className="lbl">
          {name}
          {duplicate ? <small>{parent}</small> : null}
        </span>
        {expandedProject ? (
          hasSessions ? <span className="prj-cnt">{totalSessions}</span> : null
        ) : hostActionTotal > 0 ? (
          <span
            className="hq-pill warn"
            title={`Host Agent：${hostDecisionCount > 0 ? `${hostDecisionCount} 待拍板` : ''}${hostDecisionCount > 0 && hostProposalCount > 0 ? ' · ' : ''}${hostProposalCount > 0 ? `${hostProposalCount} 待审提案` : ''}`}
          >
            {hostActionTotal}
          </span>
        ) : hostError ? (
          <span className="hq-pill err" title="Host Agent 执行异常">
            异常
          </span>
        ) : hostUnread ? (
          <span className="hq-pill run" title="Host Agent 有新回复">
            新回复
          </span>
        ) : hostRunning ? (
          <span className="spin muted" title="Host Agent 思考中" aria-label="Host Agent 思考中" />
        ) : (
          <ProjectStatusDot marks={marks} />
        )}
        {onStartTaskDraft !== undefined ? (
          <button
            type="button"
            className="ib prj-add"
            title={CHAT_UI.newChat}
            aria-label={`在 ${name} 中${CHAT_UI.newChat}`}
            disabled={!canCreateSession}
            onClick={event => {
              event.stopPropagation()
              if (!canCreateSession) return
              onStartTaskDraft()
            }}
          >
            <Icon name="plus" />
          </button>
        ) : null}
      </div>
      {expandedProject ? (
        <div className="prj-sessions" role="group" aria-label={`${name} 会话`}>
          <div
            className={`row prj-host${offline ? ' dis' : ''}${hostSelected ? ' sel' : ''}${hostActionTotal > 0 ? ' urgent' : ''}${hostUnread ? ' unread' : ''}`}
            role="treeitem"
            aria-selected={hostSelected}
            tabIndex={0}
            data-testid={`sidebar-project-host-${item.key}`}
            title={
              hostItem?.summary.previewText
                ? `${name} · Host Agent — ${hostItem.summary.previewText}`
                : `${name} · Host Agent`
            }
            onClick={activateProjectHost}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                activateProjectHost()
              }
            }}
          >
            <Icon name="agent" className="eng" />
            <span className="lbl">Host Agent</span>
            <span className="prj-host-badges">
              {hostDecisionCount > 0 ? (
                <span className="hq-pill warn">{hostDecisionCount} 拍板</span>
              ) : null}
              {hostProposalCount > 0 ? (
                <span className="hq-pill warn">{hostProposalCount} 提案</span>
              ) : null}
              {hostError ? <span className="hq-pill err">异常</span> : null}
              {hostUnread ? <span className="hq-pill run">新回复</span> : null}
              {hostRunning ? (
                <span className="spin muted" title="Host Agent 思考中" aria-label="Host Agent 思考中" />
              ) : null}
            </span>
          </div>
          {(() => {
            const taskChats = chats.filter(chat => chat.kind === 'task' && !isSubtaskSummary(chat))
            const subtaskChats = chats.filter(chat => isSubtaskSummary(chat))
            const sessionChats = chats.filter(chat => chat.kind !== 'task')
            const renderChatRow = (chat: ChatSummary): ReactNode => {
              const chatLabel = chat.title ?? KIND_LABEL[chat.engine]
              const chatSelected = selected && activeChatId === chat.chatId
              const sesIndex = sessionOrder?.indexOf(`chat:${item.key}\u0000${chat.chatId}`) ?? -1
              const isTask = chat.kind === 'task'
              const isSubtask = isSubtaskSummary(chat)
              const parentLink = isSubtask ? chat.parentTask : undefined
              const parentProjectName =
                parentLink !== undefined ? basename(parentLink.parent.projectPath) : undefined
              const parentProjectKey =
                parentLink !== undefined
                  ? projectKey(parentLink.parent.nodeId, parentLink.parent.projectPath)
                  : undefined
              const isRecyclableTask =
                isTask &&
                chat.worktree !== undefined &&
                chat.worktree.cleanedAt === undefined &&
                (chat.remoteStatus?.mergedIntoBase === true ||
                  chat.remoteStatus?.pr?.state === 'merged')
              const seenSeq = readChatSeenSeqRecord(chat.chatId)
              const chatUnread =
                !offline &&
                !chatSelected &&
                chat.lastSeq > 0 &&
                seenSeq !== null &&
                chat.lastSeq > seenSeq
              const activateChat = (): void => {
                if (offline) return
                if (chat.lastSeq > 0) writeChatSeenSeq(chat.chatId, chat.lastSeq)
                if (onActivateProjectChat !== undefined) onActivateProjectChat(chat.chatId)
                else onActivateProject()
              }
              return (
                <div
                  key={chat.chatId}
                  className={`row prj-ses${isTask ? ' is-task' : ''}${offline ? ' dis' : ''}${chatSelected ? ' sel' : ''}${chatUnread ? ' unread' : ''}`}
                  role="treeitem"
                  aria-selected={chatSelected}
                  tabIndex={0}
                  title={
                    isTask && chat.worktree !== undefined
                      ? `${KIND_LABEL[chat.engine]} · ${chatLabel} (${chat.worktree.branch})`
                      : `${KIND_LABEL[chat.engine]} · ${chatLabel}`
                  }
                  onClick={activateChat}
                  onKeyDown={event => {
                    if (event.key !== 'Enter') return
                    activateChat()
                  }}
                >
                  <Icon name={chat.engine} className="eng" />
                  {isTask ? (
                    <span className="prj-chat-body">
                      <span className="lbl">{chatLabel}</span>
                      <span className="prj-task-meta">
                        {parentProjectName !== undefined ? (
                          <span
                            className="prj-parent-pill"
                            title={`由 ${parentProjectName} 派发`}
                          >
                            ↑ {parentProjectName}
                          </span>
                        ) : null}
                        {chat.worktree !== undefined ? (
                          <>
                            <Icon name="branch" />
                            <code>{chat.worktree.branch}</code>
                            {chat.workspace?.vcsKind === 'git-local' ? (
                              <span className="prj-task-pill">仅本地</span>
                            ) : null}
                          </>
                        ) : (
                          <span className="prj-task-pill">
                            {chat.workspace?.mode === 'copy' ? '副本隔离' : '主目录任务'}
                          </span>
                        )}
                        {chat.remoteStatus?.mergedIntoBase === true ||
                        chat.remoteStatus?.pr?.state === 'merged' ? (
                          <span className="prj-task-pill merged">
                            {TASK_CI_UI.sidebarRecyclable}
                          </span>
                        ) : chat.remoteStatus !== undefined ? (
                          <>
                            {chat.remoteStatus.pr !== undefined ? (
                              <span className="prj-task-pill">
                                #{chat.remoteStatus.pr.number}
                              </span>
                            ) : null}
                            {chat.remoteStatus.ci.state === 'failed' ||
                            chat.remoteStatus.ci.state === 'running' ||
                            chat.remoteStatus.ci.state === 'passed' ? (
                              <span className={`prj-task-pill ${chat.remoteStatus.ci.state}`}>
                                {chat.remoteStatus.ci.state === 'failed'
                                  ? 'CI✕'
                                  : chat.remoteStatus.ci.state === 'running'
                                    ? 'CI…'
                                    : 'CI✓'}
                              </span>
                            ) : null}
                          </>
                        ) : null}
                      </span>
                    </span>
                  ) : (
                    <span className="lbl">{chatLabel}</span>
                  )}
                  {parentLink !== undefined &&
                  parentProjectKey !== undefined &&
                  onJumpToParentTask !== undefined ? (
                    <button
                      type="button"
                      className="ib ses-jump"
                      title={`跳转到父 Task（${parentProjectName ?? parentLink.parent.projectPath}）`}
                      aria-label={`跳转到父 Task ${parentLink.parentTitle ?? parentProjectName ?? ''}`.trim()}
                      onClick={event => {
                        event.stopPropagation()
                        onJumpToParentTask(parentProjectKey, parentLink.parent.chatId)
                      }}
                    >
                      <Icon name="up" />
                    </button>
                  ) : null}
                  {!offline && onArchiveProjectChat !== undefined ? (
                    <button
                      type="button"
                      className={`ib ses-arch${isRecyclableTask ? ' recyclable' : ''}`}
                      title={isRecyclableTask ? TASK_CI_UI.sidebarRecycleTitle : CHAT_UI.historyArchive}
                      aria-label={
                        isRecyclableTask
                          ? `${TASK_CI_UI.sidebarRecycleTitle} ${chatLabel}`
                          : `${CHAT_UI.historyArchive} ${chatLabel}`
                      }
                      onClick={event => {
                        event.stopPropagation()
                        onArchiveProjectChat(chat)
                      }}
                    >
                      <Icon name={isRecyclableTask ? 'recycle' : 'archive'} />
                    </button>
                  ) : null}
                  <SessionStatusIcon chat={chat} unread={chatUnread} />
                  {sesIndex >= 0 && sesIndex < 9 ? (
                    <kbd className="alt-num">
                      {altPrefix}
                      {sesIndex + 1}
                    </kbd>
                  ) : null}
                </div>
              )
            }
            const renderSubtasksGroup = (): ReactNode =>
              subtaskChats.length === 0 ? null : (
                <>
                  <button
                    type="button"
                    className="prj-subhead prj-subtoggle"
                    aria-expanded={subtasksOpen}
                    onClick={() => setSubtasksOpen(open => !open)}
                  >
                    <Icon name="chev" className={`chev${subtasksOpen ? ' open' : ''}`} />
                    <span className="prj-sublabel">Subtasks · 跨项目托管 ({subtaskChats.length})</span>
                  </button>
                  {subtasksOpen ? subtaskChats.map(renderChatRow) : null}
                </>
              )

            if (taskChats.length === 0 && subtaskChats.length === 0) {
              return chats.map(renderChatRow)
            }
            return (
              <>
                {taskChats.length > 0 ? (
                  <>
                    <div className="prj-subhead">
                      <Icon name="worktree" />
                      <span>{TASK_UI.tasksSection}</span>
                    </div>
                    {taskChats.map(renderChatRow)}
                  </>
                ) : null}
                {sessionChats.length > 0 ? (
                  <>
                    <div className="prj-subhead">{TASK_UI.sessionsSection}</div>
                    {sessionChats.map(renderChatRow)}
                  </>
                ) : null}
                {renderSubtasksGroup()}
              </>
            )
          })()}
        </div>
      ) : null}
    </div>
  )
}
