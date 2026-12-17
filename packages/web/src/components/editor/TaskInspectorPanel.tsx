import { isSubtaskSummary, type ChatSummary, type DeviceSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { KIND_LABEL, TASK_CI_UI, TASK_UI } from '../../copy'
import { Icon } from '../../icons'
import { CopyTaskIdButton } from '../CopyTaskIdButton'
import { SessionStatusIcon } from '../chat/SessionStatusIcon'
import {
  resolveParentForSubtask,
  resolveSubtasksForParent,
  type ResolvedSubtask,
} from '../../state/subtaskGraph'

export interface TaskInspectorPanelProps {
  deviceId: string
  activeChat: ChatSummary | null
  allDevices?: readonly DeviceSummary[]
  allProjectChats?: Record<string, ChatSummary[]>
  allDeviceChats?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  /** 在右侧编辑器内以只读标签页打开 Subtask（不切离当前父 Task）。 */
  onInspectSubtask?: (item: ResolvedSubtask, tab: 'process' | 'diff') => void
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onSyncSubtaskSummary?: (text: string) => void
  onRequestArchive?: (chat: ChatSummary) => void
  /** 直接停止运行中的某个关联 Subtask。 */
  onInterruptSubtask?: (item: ResolvedSubtask) => void
  /** 直接归档/回收某个关联 Subtask（走统一 TaskArchiveDialog）。 */
  onRequestArchiveSubtask?: (projectKey: string, chat: ChatSummary) => void
}

function subtaskStatusLabel(item: ResolvedSubtask): string {
  if (item.archived) return '已归档'
  switch (item.status) {
    case 'waiting':
      return '待确认 / 审批'
    case 'ci_failed':
      return 'CI 失败'
    case 'running':
      return '执行中'
    case 'finished':
      return item.merged ? '已合并 · 可回收' : '已就绪'
    case 'offline':
      return '节点离线'
  }
}

function buildSyncPrompt(item: ResolvedSubtask): string {
  const parts = [
    `请结合跨项目 Subtask「${item.title}」（项目 ${item.targetProjectName}`,
    item.branch !== undefined ? `，分支 ${item.branch}` : '',
    `）的最新状态（${subtaskStatusLabel(item)}`,
    item.pr !== undefined ? `，PR #${item.pr.number}` : '',
    `）同步进展并决定下一步：如有需要请调用 get_subtask_detail(chatId="${item.targetChatId}") 获取详情。`,
  ]
  return parts.join('')
}

/**
 * 右侧工作区第 4 个 Tab「Task 状态」面板：
 * 与「Agent 状态」正交，专注本 Task 的工程交付态与跨项目只读 Subtask 追踪。
 */
export function TaskInspectorPanel({
  deviceId,
  activeChat,
  allDevices,
  allProjectChats,
  allDeviceChats,
  loadedChatDevices,
  onInspectSubtask,
  onOpenProjectChat,
  onSyncSubtaskSummary,
  onRequestArchive,
  onInterruptSubtask,
  onRequestArchiveSubtask,
}: TaskInspectorPanelProps): ReactNode {
  const isSubtask = activeChat !== null && isSubtaskSummary(activeChat)
  const parentResolved =
    activeChat !== null && isSubtask
      ? resolveParentForSubtask({
          subtask: activeChat,
          ...(allProjectChats === undefined ? {} : { allProjectChats }),
          ...(allDeviceChats === undefined ? {} : { allDeviceChats }),
          ...(allDevices === undefined ? {} : { devices: allDevices }),
        })
      : null
  const rollup =
    activeChat !== null && !isSubtask
      ? resolveSubtasksForParent({
          parentNodeId: deviceId,
          parentChat: activeChat,
          ...(allProjectChats === undefined ? {} : { allProjectChats }),
          ...(allDeviceChats === undefined ? {} : { allDeviceChats }),
          ...(loadedChatDevices === undefined ? {} : { loadedDeviceIds: loadedChatDevices }),
          ...(allDevices === undefined ? {} : { devices: allDevices }),
        })
      : { total: 0, attention: 0, running: 0, finished: 0, merged: 0, offline: 0, items: [] }

  if (activeChat === null || (activeChat.kind !== 'task' && rollup.total === 0)) {
    return (
      <div className="agent-insp empty" aria-label="Task 状态">
        <Icon name="worktree" />
        <p className="muted small">
          打开一个 Task（独立 Worktree）或派发了跨项目 Subtask 的会话后，这里会集中显示交付状态与跨项目关联 Subtask 追踪。
        </p>
      </div>
    )
  }

  const isWorktreeTask = activeChat.kind === 'task'
  const wt = activeChat.worktree
  const ws = activeChat.workspace
  const cleanedAt = wt?.cleanedAt ?? ws?.cleanedAt
  const pr = activeChat.remoteStatus?.pr
  const ci = activeChat.remoteStatus?.ci
  const merged =
    activeChat.remoteStatus?.mergedIntoBase === true || pr?.state === 'merged'

  return (
    <div className="agent-insp task-insp" aria-label="Task 状态">
      {parentResolved !== null ? (
        <div className="ai-card task-parent-card">
          <div className="ai-card-h">
            <span>严格只读 SUBTASK</span>
            <span className="ai-badge warn">托管中</span>
          </div>
          <div className="ai-plan-wait">
            <Icon name="branch" />
            <span>
              由 <strong>{parentResolved.parentProjectName}</strong> 派发；纠偏请回到父 Task 对话下达。
            </span>
          </div>
          <div className="ai-kv">
            <span>父任务</span>
            <b title={parentResolved.liveSummary?.title ?? parentResolved.link.parentTitle ?? parentResolved.link.parent.chatId}>
              {parentResolved.liveSummary?.title ?? parentResolved.link.parentTitle ?? parentResolved.link.parent.chatId}
            </b>
          </div>
          <div className="ai-kv">
            <span>委派目标</span>
            <b title={parentResolved.link.goal}>{parentResolved.link.goal}</b>
          </div>
          {onOpenProjectChat !== undefined ? (
            <div className="ti-acts">
              <button
                type="button"
                className="btn sm"
                disabled={!parentResolved.online}
                onClick={() =>
                  onOpenProjectChat(parentResolved.parentProjectKey, parentResolved.link.parent.chatId)
                }
              >
                返回父 Task
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="ai-card">
        <div className="ai-card-h">
          <span>{isWorktreeTask ? '当前 TASK 交付态' : '当前主目录会话'}</span>
          <span className="ai-state done">{KIND_LABEL[activeChat.engine]}</span>
        </div>
        <div className="ai-kv">
          <span>{isWorktreeTask ? '任务' : '会话'}</span>
          <b title={activeChat.title ?? activeChat.chatId}>
            {activeChat.title ?? KIND_LABEL[activeChat.engine]}
          </b>
        </div>
        <div className="ai-kv">
          <span>ID</span>
          <CopyTaskIdButton taskId={activeChat.chatId} />
        </div>
        {wt !== undefined ? (
          <div className="ai-kv">
            <span>分支</span>
            <b className="mono" title={`${wt.branch} → ${wt.baseBranch}`}>
              {wt.branch} → {wt.baseBranch}
            </b>
          </div>
        ) : null}
        {ws?.mode === 'copy' || ws?.mode === 'inplace' ? (
          <div className="ai-kv">
            <span>工作区</span>
            <b>
              {ws.mode === 'copy' ? '副本隔离' : '主目录'}
              {ws.readonly === true ? ' · 只读' : ''}
            </b>
          </div>
        ) : null}
        {pr !== undefined ? (
          <div className="ai-kv">
            <span>PR / MR</span>
            <b>
              <a href={pr.url} target="_blank" rel="noreferrer">
                #{pr.number} · {pr.state}
              </a>
            </b>
          </div>
        ) : null}
        {ci !== undefined && ci.state !== 'none' ? (
          <div className="ai-kv">
            <span>CI 检查</span>
            <b>
              {ci.state} ({ci.passed}/{ci.total})
            </b>
          </div>
        ) : null}
        {merged ? (
          <div className="ai-banner done">
            <Icon name="check" />
            <span className="lbl">已合并入基准分支，可归档回收 Worktree</span>
          </div>
        ) : null}
        {onRequestArchive !== undefined &&
        activeChat.kind === 'task' &&
        activeChat.archived !== true &&
        cleanedAt === undefined ? (
          <div className="ti-acts">
            <button
              type="button"
              className={`btn sm${merged ? ' ok' : ''}`}
              onClick={() => onRequestArchive(activeChat)}
            >
              <Icon name={merged ? 'check' : 'archive'} />
              {merged ? TASK_UI.mergedAction : TASK_UI.archiveAction}
            </button>
          </div>
        ) : null}
      </div>

      {!isSubtask ? (
        <div className="ai-card">
          <div className="ai-card-h">
            <span>跨项目 SUBTASKS</span>
            <span>
              {rollup.total === 0
                ? '0 条'
                : rollup.attention > 0
                  ? `${rollup.attention} 待处理 / ${rollup.total}`
                  : rollup.running > 0
                    ? `${rollup.running} 运行中 / ${rollup.total}`
                    : `${rollup.finished}/${rollup.total} 已就绪`}
            </span>
          </div>
          {rollup.items.length === 0 ? (
            <div className="muted small">
              当前 Task 暂未关联其他项目的 Subtask。涉及其他仓库修改时，Agent 可通过内置 skill 自动派发并在此追踪。
            </div>
          ) : (
            <div className="ai-list">
              {rollup.items.map(item => (
                <div
                  key={`${item.targetNodeId}:${item.targetChatId}`}
                  className={`ai-item ti-sub${item.status === 'running' ? ' active' : ''}${
                    item.status === 'waiting' || item.status === 'ci_failed' ? ' warn' : ''
                  }`}
                >
                  {item.liveSummary !== undefined ? (
                    <SessionStatusIcon chat={item.liveSummary} />
                  ) : item.archived ? (
                    <Icon name="archive" className="muted" />
                  ) : (
                    <Icon name="alert" className="muted" />
                  )}
                  <div className="ai-item-body">
                    <div className="ai-item-title" title={item.title}>
                      {item.title}
                      {item.merged ? (
                        <span className="ai-badge native">{TASK_CI_UI.sidebarRecyclable}</span>
                      ) : null}
                    </div>
                    <div className="ai-item-meta" title={`${item.targetProjectPath} · ${item.goal}`}>
                      <span>{item.targetProjectName}</span>
                      <CopyTaskIdButton taskId={item.targetChatId} />
                      {item.branch !== undefined ? <code>{item.branch}</code> : null}
                      <span>· {subtaskStatusLabel(item)}</span>
                      {item.pr !== undefined ? <span>· #{item.pr.number}</span> : null}
                    </div>
                    <div className="ti-sub-acts">
                      {onInspectSubtask !== undefined || onOpenProjectChat !== undefined ? (
                        <button
                          type="button"
                          className="ai-act"
                          disabled={!item.online}
                          onClick={() => {
                            if (onInspectSubtask !== undefined) onInspectSubtask(item, 'process')
                            else onOpenProjectChat?.(item.targetProjectKey, item.targetChatId)
                          }}
                        >
                          只读查看
                        </button>
                      ) : null}
                      {onInspectSubtask !== undefined ? (
                        <button
                          type="button"
                          className="ai-act"
                          disabled={!item.online}
                          onClick={() => onInspectSubtask(item, 'diff')}
                        >
                          查看 Diff
                        </button>
                      ) : null}
                      {onSyncSubtaskSummary !== undefined ? (
                        <button
                          type="button"
                          className="ai-act"
                          onClick={() => onSyncSubtaskSummary(buildSyncPrompt(item))}
                        >
                          同步到父对话
                        </button>
                      ) : null}
                      {onInterruptSubtask !== undefined &&
                      item.online &&
                      !item.archived &&
                      item.status === 'running' ? (
                        <button
                          type="button"
                          className="ai-act"
                          onClick={() => onInterruptSubtask(item)}
                        >
                          停止
                        </button>
                      ) : null}
                      {onRequestArchiveSubtask !== undefined &&
                      item.online &&
                      !item.archived &&
                      item.liveSummary?.kind === 'task' &&
                      item.liveSummary.archived !== true &&
                      (item.liveSummary.worktree?.cleanedAt ?? item.liveSummary.workspace?.cleanedAt) === undefined ? (
                        <button
                          type="button"
                          className="ai-act"
                          onClick={() =>
                            onRequestArchiveSubtask(item.targetProjectKey, item.liveSummary!)
                          }
                        >
                          {item.merged ? '回收' : '归档'}
                        </button>
                      ) : null}
                      {onInspectSubtask !== undefined && onOpenProjectChat !== undefined ? (
                        <button
                          type="button"
                          className="ai-act"
                          disabled={!item.online}
                          title={`跳转到 ${item.targetProjectName} 工作区`}
                          onClick={() => onOpenProjectChat(item.targetProjectKey, item.targetChatId)}
                        >
                          打开项目
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
