import { isSubtaskSummary, type ChatSummary, type DeviceSummary } from '@starhive/protocol'
import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL, TASK_CI_UI, TASK_UI, basename } from '../../copy'
import { Icon } from '../../icons'
import { projectKey, type ProjectSessionGroup } from '../../state/projects'
import { readChatSeenSeqRecord, writeChatSeenSeq } from '../chat/chatCache'
import { formatMissionBadge } from '../chat/MissionBoard'
import { SessionStatusIcon, sessionStatusOf } from '../chat/SessionStatusIcon'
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
  onOpenDeviceHost?: () => void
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
  const canExpand = hasSessions
  const expandedProject = canExpand && expanded
  const projectRowSelected = selected && activeChatId === null
  const [subtasksOpen, setSubtasksOpen] = useState(false)
  const [expandedMissions, setExpandedMissions] = useState<Record<string, boolean>>({})

  const toggleProjectExpand = (): void => {
    if (!canExpand) return
    onSetExpanded(!expandedProject)
  }

  const activateProjectRow = (): void => {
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
        onClick={activateProjectRow}
        onKeyDown={event => {
          if (event.key !== 'Enter' || offline) return
          activateProjectRow()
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
          {(() => {
            const isCompletedMissionChat = (c: ChatSummary): boolean =>
              c.taskKind === 'orchestrator' && c.missionProgress?.phase === 'completed'
            const rawTaskChats = chats.filter(chat => chat.kind === 'task' && !isSubtaskSummary(chat))
            const rawById = new Map(rawTaskChats.map(c => [c.chatId, c]))
            const boundMissionByPlanId = new Map<string, ChatSummary>()
            const mergedMissionIds = new Set<string>()
            for (const c of rawTaskChats) {
              if (c.managedMissionId !== undefined && c.managedMissionId !== c.chatId) {
                const m = rawById.get(c.managedMissionId)
                if (m !== undefined) {
                  boundMissionByPlanId.set(c.chatId, m)
                  mergedMissionIds.add(m.chatId)
                }
              }
            }
            const missionIdsInProject = new Set(
              rawTaskChats
                .filter(c => c.taskKind === 'orchestrator' || c.missionProgress !== undefined)
                .map(c => c.chatId),
            )
            const missionChildrenById = new Map<string, ChatSummary[]>()
            const taskChats: ChatSummary[] = []
            for (const c of rawTaskChats) {
              if (mergedMissionIds.has(c.chatId)) continue
              const pId = c.orchestrator?.parentTaskId
              if (pId !== undefined && pId !== c.chatId && missionIdsInProject.has(pId)) {
                const list = missionChildrenById.get(pId)
                if (list !== undefined) list.push(c)
                else missionChildrenById.set(pId, [c])
              } else {
                taskChats.push(c)
              }
            }
            taskChats.sort(
              (a, b) =>
                Number(isCompletedMissionChat(boundMissionByPlanId.get(b.chatId) ?? b)) -
                Number(isCompletedMissionChat(boundMissionByPlanId.get(a.chatId) ?? a)),
            )
            const subtaskChats = chats.filter(chat => isSubtaskSummary(chat))
            const sessionChats = chats.filter(chat => chat.kind !== 'task')
            const renderChatRow = (chat: ChatSummary): ReactNode => {
              const boundMission = boundMissionByPlanId.get(chat.chatId)
              const chatLabel = chat.title ?? KIND_LABEL[chat.engine]
              const chatSelected =
                selected &&
                (activeChatId === chat.chatId ||
                  (boundMission !== undefined && activeChatId === boundMission.chatId))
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
              const isCompletedMission = isCompletedMissionChat(boundMission ?? chat)
              const isRecyclableTask =
                isCompletedMission ||
                (isTask &&
                  chat.worktree !== undefined &&
                  chat.worktree.cleanedAt === undefined &&
                  (chat.remoteStatus?.mergedIntoBase === true ||
                    chat.remoteStatus?.pr?.state === 'merged'))
              const seenSeq = readChatSeenSeqRecord(chat.chatId)
              const chatUnread =
                !offline &&
                !chatSelected &&
                chat.lastSeq > 0 &&
                seenSeq !== null &&
                chat.lastSeq > seenSeq
              const hasActiveStatusSignal = sessionStatusOf(chat) !== 'ready' || chatUnread
              const showJumpBtn =
                parentLink !== undefined &&
                parentProjectKey !== undefined &&
                onJumpToParentTask !== undefined
              const showArchiveBtn = !showJumpBtn && !offline && onArchiveProjectChat !== undefined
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
                        ) : chat.orchestrator?.parentTaskTitle !== undefined &&
                          !missionIdsInProject.has(chat.orchestrator.parentTaskId ?? '') ? (
                          <span
                            className="prj-parent-pill"
                            title={`所属 Mission：${chat.orchestrator.parentTaskTitle}`}
                          >
                            ↑ {chat.orchestrator.parentTaskTitle}
                          </span>
                        ) : null}
                        {boundMission !== undefined ? (
                          <>
                            <span
                              className="prj-task-pill"
                              data-testid={`project-composite-plan-pill-${chat.chatId}`}
                            >
                              方案+监护
                            </span>
                            <span
                              className={`prj-task-pill${
                                isCompletedMission
                                  ? ' merged'
                                  : boundMission.missionProgress !== undefined
                                    ? { err: ' failed', warn: '', ok: ' merged', run: ' running', neutral: '' }[
                                        formatMissionBadge(boundMission.missionProgress).tone
                                      ]
                                    : ''
                              }`}
                              data-testid={`project-mission-badge-${boundMission.chatId}`}
                            >
                              {isCompletedMission
                                ? '已完成 · 待验收'
                                : boundMission.missionProgress !== undefined
                                  ? formatMissionBadge(boundMission.missionProgress).label
                                  : 'Mission'}
                            </span>
                          </>
                        ) : chat.taskKind === 'orchestrator' ? (
                          <span
                            className={`prj-task-pill${
                              isCompletedMission
                                ? ' merged'
                                : chat.missionProgress !== undefined
                                  ? { err: ' failed', warn: '', ok: ' merged', run: ' running', neutral: '' }[
                                      formatMissionBadge(chat.missionProgress).tone
                                    ]
                                  : ''
                            }`}
                            data-testid={`project-mission-badge-${chat.chatId}`}
                          >
                            {isCompletedMission
                              ? '已完成 · 待验收'
                              : chat.missionProgress !== undefined
                                ? formatMissionBadge(chat.missionProgress).label
                                : 'Mission'}
                          </span>
                        ) : chat.worktree !== undefined ? (
                          <>
                            <Icon name="branch" />
                            <code>{chat.worktree.branch}</code>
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
                            chat.remoteStatus.ci.state === 'running' ? (
                              <span className={`prj-task-pill ${chat.remoteStatus.ci.state}`}>
                                {chat.remoteStatus.ci.state === 'failed' ? 'CI✕' : 'CI…'}
                              </span>
                            ) : null}
                          </>
                        ) : null}
                      </span>
                    </span>
                  ) : (
                    <span className="lbl">{chatLabel}</span>
                  )}
                  {showJumpBtn ? (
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
                  ) : showArchiveBtn ? (
                    <button
                      type="button"
                      className={`ib ses-arch${isRecyclableTask ? ' recyclable' : ''}`}
                      title={
                        isCompletedMission
                          ? '验收并归档'
                          : isRecyclableTask
                            ? TASK_CI_UI.sidebarRecycleTitle
                            : CHAT_UI.historyArchive
                      }
                      aria-label={
                        isCompletedMission
                          ? `验收并归档 ${chatLabel}`
                          : isRecyclableTask
                            ? `${TASK_CI_UI.sidebarRecycleTitle} ${chatLabel}`
                            : `${CHAT_UI.historyArchive} ${chatLabel}`
                      }
                      data-testid={
                        isCompletedMission
                          ? `project-mission-accept-${boundMission?.chatId ?? chat.chatId}`
                          : undefined
                      }
                      onClick={event => {
                        event.stopPropagation()
                        onArchiveProjectChat(boundMission ?? chat)
                      }}
                    >
                      <Icon name={isRecyclableTask ? 'recycle' : 'archive'} />
                    </button>
                  ) : null}
                  {hasActiveStatusSignal ? (
                    <SessionStatusIcon chat={chat} unread={chatUnread} />
                  ) : sesIndex >= 0 && sesIndex < 9 ? (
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
                    {taskChats.map(chat => {
                      const boundMission = boundMissionByPlanId.get(chat.chatId)
                      const stageChildren =
                        missionChildrenById.get(boundMission?.chatId ?? chat.chatId) ?? []
                      const stageOpen = stageChildren.length > 0 && expandedMissions[chat.chatId] === true
                      return (
                        <div key={chat.chatId}>
                          {renderChatRow(chat)}
                          {stageChildren.length > 0 ? (
                            <div style={{ paddingLeft: 14 }}>
                              <button
                                type="button"
                                className="prj-subhead prj-subtoggle"
                                aria-expanded={stageOpen}
                                data-testid={`project-mission-toggle-${chat.chatId}`}
                                onClick={() =>
                                  setExpandedMissions(prev => ({
                                    ...prev,
                                    [chat.chatId]: !stageOpen,
                                  }))
                                }
                              >
                                <Icon name="chev" className={`chev${stageOpen ? ' open' : ''}`} />
                                <span className="prj-sublabel">
                                  {stageChildren.length} 阶段子任务
                                </span>
                              </button>
                              {stageOpen ? stageChildren.map(renderChatRow) : null}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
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
