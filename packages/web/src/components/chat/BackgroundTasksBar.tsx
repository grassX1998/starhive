import type { ChatTurnState } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatItem, ChatToolItem } from '../../state/chatStore'
import { inferToolKind, protocolToolKind, subagentDisplayTitle, subagentTypeOf } from './toolKind'

const EXPLICIT_BG_TOOL_NAMES = new Set(['schedule', 'monitor', 'croncreate'])
const INTERACTIVE_QUESTION_TOOL_NAMES = new Set(['ask_question', 'askuserquestion', 'request_user_input'])

/** 判断工具输入或输出是否显式声明后台运行（Claude run_in_background / Agy IsDaemon 或异步转后台等）。 */
export function isExplicitBackgroundTool(item: ChatToolItem): boolean {
  if (EXPLICIT_BG_TOOL_NAMES.has(item.name.toLowerCase())) return true
  if (item.output !== undefined && item.output.includes('running as a background task')) return true
  const raw = item.input
  if (raw === undefined || raw.length === 0) return false
  if (
    !raw.includes('run_in_background') &&
    !raw.includes('IsDaemon') &&
    !raw.includes('"background"')
  ) {
    return false
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
    const record = parsed as Record<string, unknown>
    return (
      record['run_in_background'] === true ||
      record['IsDaemon'] === true ||
      record['background'] === true
    )
  } catch {
    return false
  }
}

const NON_SUBAGENT_TOOL_NAMES = new Set([
  'manage_task',
  'manage_subagents',
  'define_subagent',
  'taskoutput',
  'task_output',
  'taskstop',
  'task_stop',
  'tasklist',
  'task_list',
  'taskget',
  'task_get',
  'taskcreate',
  'task_create',
  'taskupdate',
  'task_update',
])

export function isSubagentTool(item: ChatToolItem, v3: boolean): boolean {
  if (item.childRef !== undefined) return true
  const normalized = item.name.toLowerCase().replace(/[^a-z0-9_]/g, '')
  if (NON_SUBAGENT_TOOL_NAMES.has(normalized)) return false
  const kind = (v3 ? protocolToolKind(item.toolKind) : undefined) ?? inferToolKind(item.name, item.summary)
  return kind === 'agent'
}

/**
 * 提取当前仍在运行中的子代理与后台任务：
 * - 运行中的子代理（含 childRef 或 task 类工具）
 * - 显式后台任务（run_in_background / IsDaemon / schedule / Monitor 等）
 * - 主对话已空闲但仍处于 running/started 的工具（如 Agy 异步后台命令、Claude 自动转后台的 Bash）
 */
export function activeBackgroundTasks(
  items: readonly ChatItem[],
  turnState: ChatTurnState,
  v3 = true,
): ChatToolItem[] {
  const result: ChatToolItem[] = []
  for (const item of items) {
    if (item.kind !== 'tool') continue
    if (item.parentId !== undefined) continue
    if (item.status !== 'running' && item.status !== 'started') continue
    if (INTERACTIVE_QUESTION_TOOL_NAMES.has(item.name.toLowerCase())) continue
    if (turnState !== 'running' || isSubagentTool(item, v3) || isExplicitBackgroundTool(item)) {
      result.push(item)
    }
  }
  return result
}

function taskBadge(item: ChatToolItem, v3: boolean): string {
  if (isSubagentTool(item, v3)) return subagentTypeOf(item) ?? CHAT_UI.bgTaskAgent
  const kind = (v3 ? protocolToolKind(item.toolKind) : undefined) ?? inferToolKind(item.name, item.summary)
  if (kind === 'shell') return CHAT_UI.bgTaskShell
  return CHAT_UI.bgTaskOther
}

export interface BackgroundTasksBarProps {
  tasks: readonly ChatToolItem[]
  v3?: boolean
  onOpenChildSession?: (childRef: string, summary: string) => void
  onFocusTool?: (toolId: string) => void
}

/** 停靠在输入框上方的后台任务条：同时展示运行中的子代理与后台命令/任务，支持进入子会话或定位卡片。 */
export function BackgroundTasksBar({
  tasks,
  v3 = false,
  onOpenChildSession,
  onFocusTool,
}: BackgroundTasksBarProps): ReactNode {
  const [open, setOpen] = useState(true)
  if (tasks.length === 0) return null

  return (
    <div className="cdock">
      <div className="ctodo cbgtasks" role="region" aria-label={CHAT_UI.bgTasksTitle(tasks.length)}>
        <button
          type="button"
          className="ctodo-h"
          aria-expanded={open}
          onClick={() => setOpen(value => !value)}
        >
          <span className="spin" aria-hidden="true" />
          <b>{CHAT_UI.bgTasksTitle(tasks.length)}</b>
          {open ? (
            <span className="grow" />
          ) : (
            <span className="grow muted ctodo-now">
              {isSubagentTool(tasks[0]!, v3) ? subagentDisplayTitle(tasks[0]!).fullTitle : tasks[0]!.summary}
            </span>
          )}
          <Icon name="chev" className={open ? 'chev open' : 'chev'} />
        </button>
        {open ? (
          <ul>
            {tasks.map(task => {
              const subagent = isSubagentTool(task, v3)
              const display = subagent ? subagentDisplayTitle(task) : undefined
              const rowTitle =
                display !== undefined && display.subagentType !== undefined
                  ? display.description
                  : task.summary
              const openTitle = display?.fullTitle ?? task.summary
              return (
                <li key={task.id} className="now cbgtask-row">
                  <span className="spin" aria-hidden="true" />
                  <span className="ckind">{taskBadge(task, v3)}</span>
                  <span className="cbgtask-title" title={openTitle}>
                    {rowTitle}
                  </span>
                  {v3 && task.childRef !== undefined && onOpenChildSession !== undefined ? (
                    <button
                      type="button"
                      className="btn sm cbgtask-act"
                      onClick={() => onOpenChildSession(task.childRef!, openTitle)}
                    >
                      {CHAT_UI.bgTaskView}
                    </button>
                  ) : onFocusTool !== undefined ? (
                    <button
                      type="button"
                      className="btn sm cbgtask-act"
                      onClick={() => onFocusTool(task.toolId)}
                    >
                      {CHAT_UI.bgTaskLocate}
                    </button>
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    </div>
  )
}
