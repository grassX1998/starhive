import {
  EXPLICIT_BG_TOOL_NAMES,
  NON_SUBAGENT_TOOL_NAMES,
  type ChatTurnState,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { useVisibleInterval } from '../../hooks/useVisibleInterval'
import { Icon } from '../../icons'
import type { ChatItem, ChatToolItem } from '../../state/chatStore'
import {
  effectiveToolDurationMs,
  formatCompactDurationMs,
  inferToolKind,
  protocolToolKind,
  subagentDisplayTitle,
  subagentTypeOf,
  summarizeSubagentChildren,
  type SubagentActivityStats,
} from './toolKind'

const INTERACTIVE_QUESTION_TOOL_NAMES = new Set(['ask_question', 'askuserquestion', 'request_user_input'])
const BG_OUTPUT_MARKER_RE =
  /running as a background task|running in the background|已转入后台运行/i

function parseToolInput(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined || raw.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/** 判断工具输入或输出是否显式声明后台运行（run_in_background / Agy IsDaemon / run_workflow / swarm / schedule 或异步转后台等）。 */
export function isExplicitBackgroundTool(item: ChatToolItem): boolean {
  const lower = item.name.toLowerCase()
  if (EXPLICIT_BG_TOOL_NAMES.has(lower)) return true
  if (lower === 'swarm') {
    const record = parseToolInput(item.input)
    const action = typeof record?.['action'] === 'string' ? record['action'].toLowerCase() : undefined
    return action === undefined || action === 'add'
  }
  if (item.output !== undefined && BG_OUTPUT_MARKER_RE.test(item.output)) return true
  const raw = item.input
  if (raw === undefined || raw.length === 0) return false
  if (
    !raw.includes('run_in_background') &&
    !raw.includes('IsDaemon') &&
    !raw.includes('"background"')
  ) {
    return false
  }
  const record = parseToolInput(raw)
  if (record === null) return false
  return (
    record['run_in_background'] === true ||
    record['IsDaemon'] === true ||
    record['background'] === true
  )
}

export function isSubagentTool(item: ChatToolItem, v3: boolean): boolean {
  if (item.childRef !== undefined) return true
  const normalized = item.name.toLowerCase().replace(/[^a-z0-9_]/g, '')
  if (NON_SUBAGENT_TOOL_NAMES.has(normalized)) return false
  const kind = (v3 ? protocolToolKind(item.toolKind) : undefined) ?? inferToolKind(item.name, item.summary)
  return kind === 'agent'
}

/**
 * 提取当前仍在运行中的子代理与后台任务：
 * - 运行中的子代理（含 childRef 或 task 类工具，同一 childRef 去重保留最新活跃项）
 * - 显式后台任务（run_in_background / IsDaemon / schedule / Monitor 等）
 * - 主对话已空闲但仍处于 running/started 的工具（如 Agy 异步后台命令等）
 */
export function activeBackgroundTasks(
  items: readonly ChatItem[],
  turnState: ChatTurnState,
  v3 = true,
): ChatToolItem[] {
  const result: ChatToolItem[] = []
  const childRefIndex = new Map<string, number>()
  for (const item of items) {
    if (item.kind !== 'tool') continue
    if (item.parentId !== undefined) continue
    if (item.status !== 'running' && item.status !== 'started') continue
    if (INTERACTIVE_QUESTION_TOOL_NAMES.has(item.name.toLowerCase())) continue
    if (turnState !== 'running' || isSubagentTool(item, v3) || isExplicitBackgroundTool(item)) {
      if (item.childRef !== undefined) {
        const existingIdx = childRefIndex.get(item.childRef)
        if (existingIdx !== undefined) {
          result[existingIdx] = item
          continue
        }
        childRefIndex.set(item.childRef, result.length)
      }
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
  /** 对话内全部消息项，用于汇总子代理实时嵌套步骤与当前动作。 */
  allItems?: readonly ChatItem[]
  /** 摘要上报的运行中子 Agent 总数；当尚未同步到详细工具卡时用于兜底提示。 */
  expectedRunningSubagents?: number
  v3?: boolean
  /** 当前引擎/会话是否支持手动停止单个后台任务。 */
  canStopTask?: boolean
  /** 正在停止中的 toolId 集合（禁用按钮防重复点击）。 */
  stoppingToolIds?: ReadonlySet<string>
  onOpenChildSession?: (childRef: string, summary: string) => void
  onFocusTool?: (toolId: string) => void
  onStopTask?: (toolId: string, childRef?: string) => void
}

/** 停靠在输入框上方的后台任务条：同时展示运行中的子代理与后台命令/任务，实时显示耗时、步数与当前动作。 */
export function BackgroundTasksBar({
  tasks,
  allItems,
  expectedRunningSubagents = 0,
  v3 = false,
  canStopTask = false,
  stoppingToolIds,
  onOpenChildSession,
  onFocusTool,
  onStopTask,
}: BackgroundTasksBarProps): ReactNode {
  const [open, setOpen] = useState(true)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const subagentCount = tasks.filter(task => isSubagentTool(task, v3)).length
  const bgTaskCount = tasks.length - subagentCount
  const missingSubagents = Math.max(0, expectedRunningSubagents - subagentCount)
  const totalCount = tasks.length + missingSubagents

  const hasTimedTask = tasks.some(task => task.startedAt !== undefined)
  useVisibleInterval(() => setNowMs(Date.now()), hasTimedTask ? 1_000 : null)

  const statsByToolId = useMemo(() => {
    const map = new Map<string, SubagentActivityStats>()
    if (tasks.length === 0) return map
    const parentIds = new Set(tasks.map(task => task.toolId))
    const childrenByParent = new Map<string, ChatToolItem[]>()
    if (allItems !== undefined) {
      for (const item of allItems) {
        if (item.kind !== 'tool' || item.parentId === undefined) continue
        if (!parentIds.has(item.parentId)) continue
        const list = childrenByParent.get(item.parentId)
        if (list === undefined) childrenByParent.set(item.parentId, [item])
        else list.push(item)
      }
    }
    for (const task of tasks) {
      const children = childrenByParent.get(task.toolId) ?? []
      const stats = summarizeSubagentChildren(children, task.detail)
      if (
        stats.stepCount > 0 ||
        stats.activeToolSummary !== undefined ||
        stats.lastToolSummary !== undefined
      ) {
        map.set(task.toolId, stats)
      }
    }
    return map
  }, [allItems, tasks])

  if (totalCount === 0) return null

  const headerTitle = CHAT_UI.bgTasksHeader(subagentCount + missingSubagents, bgTaskCount)
  const firstTask = tasks[0]
  const collapsedSummary =
    firstTask !== undefined
      ? isSubagentTool(firstTask, v3)
        ? subagentDisplayTitle(firstTask).fullTitle
        : firstTask.summary
      : CHAT_UI.bgTaskSyncingSubagents(missingSubagents)

  return (
    <div className="cdock">
      <div className="ctodo cbgtasks" role="region" aria-label={headerTitle}>
        <button
          type="button"
          className="ctodo-h"
          aria-expanded={open}
          onClick={() => setOpen(value => !value)}
        >
          {subagentCount + missingSubagents > 0 ? (
            <span className="sst subrun" aria-hidden="true">
              <span className="ring" />
              <span className="core" />
            </span>
          ) : (
            <span className="spin" aria-hidden="true" />
          )}
          <b>{headerTitle}</b>
          {open ? (
            <span className="grow" />
          ) : (
            <span className="grow muted ctodo-now">{collapsedSummary}</span>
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
              const elapsed = formatCompactDurationMs(effectiveToolDurationMs(task, nowMs))
              const stats = statsByToolId.get(task.toolId)
              const activity = stats?.activeToolSummary ?? stats?.lastToolSummary
              const metaParts: string[] = []
              if (elapsed !== '') metaParts.push(elapsed)
              if (stats !== undefined && stats.stepCount > 0) {
                metaParts.push(CHAT_UI.bgTaskSteps(stats.stepCount))
              }
              if (activity !== undefined) metaParts.push(activity)
              const metaText = metaParts.join(' · ')
              return (
                <li key={task.id} className="now cbgtask-row">
                  {subagent ? (
                    <span className="sst subrun" aria-hidden="true">
                      <span className="ring" />
                      <span className="core" />
                    </span>
                  ) : (
                    <span className="spin" aria-hidden="true" />
                  )}
                  <span className="ckind">{taskBadge(task, v3)}</span>
                  <span className="cbgtask-main">
                    <span className="cbgtask-title" title={openTitle}>
                      {rowTitle}
                    </span>
                    {metaText !== '' ? (
                      <span className="cbgtask-meta" title={metaText}>
                        {metaText}
                      </span>
                    ) : null}
                  </span>
                  <span className="cbgtask-acts">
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
                    {canStopTask && onStopTask !== undefined ? (
                      <button
                        type="button"
                        className="btn sm cbgtask-act cbgtask-stop"
                        disabled={stoppingToolIds?.has(task.toolId) === true}
                        onClick={() => onStopTask(task.toolId, task.childRef)}
                      >
                        {stoppingToolIds?.has(task.toolId) === true
                          ? CHAT_UI.bgTaskStopping
                          : CHAT_UI.bgTaskStop}
                      </button>
                    ) : null}
                  </span>
                </li>
              )
            })}
            {missingSubagents > 0 ? (
              <li key="syncing-subagents" className="now cbgtask-row muted">
                <span className="sst subrun" aria-hidden="true">
                  <span className="ring" />
                  <span className="core" />
                </span>
                <span className="ckind">{CHAT_UI.bgTaskAgent}</span>
                <span className="cbgtask-main">
                  <span className="cbgtask-title">
                    {CHAT_UI.bgTaskSyncingSubagents(missingSubagents)}
                  </span>
                </span>
              </li>
            ) : null}
          </ul>
        ) : null}
      </div>
    </div>
  )
}
