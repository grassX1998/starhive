import type { ChatStreamEvent } from './events.js'
import type { ChatTurnState } from './primitives.js'

export const EXPLICIT_BG_TOOL_NAMES = new Set([
  'schedule',
  'monitor',
  'croncreate',
  'run_workflow',
])

export const INTERACTIVE_QUESTION_TOOL_NAMES = new Set([
  'ask_question',
  'askuserquestion',
  'request_user_input',
])

const SUBAGENT_TOOL_NAMES = new Set([
  'task',
  'agent',
  'subagent',
  'invoke_subagent',
  'dispatch_agent',
  'spawn_agent',
  'run_subagent',
  'delegate',
  'delegate_task',
])

export const NON_SUBAGENT_TOOL_NAMES = new Set([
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
  'taskstatus',
  'task_status',
  'taskcancel',
  'task_cancel',
  'taskrevive',
  'task_revive',
  'taskreply',
  'task_reply',
  'taskmessage',
  'task_message',
  'taskreport',
  'task_report',
  'wait_for_user',
  'wait_for_background_tasks',
  'background_output',
  'background_cancel',
])

export type ChatToolCallEvent = Extract<ChatStreamEvent, { type: 'tool_call' }>

export function isInteractiveQuestionToolName(name: string): boolean {
  return INTERACTIVE_QUESTION_TOOL_NAMES.has(name.toLowerCase())
}

export function isSubagentToolCall(event: ChatToolCallEvent): boolean {
  if (event.childRef !== undefined) return true
  const lower = event.name.toLowerCase()
  if (NON_SUBAGENT_TOOL_NAMES.has(lower)) return false
  if (event.kind === 'agent' || event.kind === 'task') return true
  return SUBAGENT_TOOL_NAMES.has(lower)
}

const BG_OUTPUT_MARKER_RE =
  /running as a background task|running in the background|已转入后台运行/i

function parseToolInputRecord(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined || raw.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export function isExplicitBgToolCall(event: ChatToolCallEvent): boolean {
  const lower = event.name.toLowerCase()
  if (EXPLICIT_BG_TOOL_NAMES.has(lower)) return true
  if (lower === 'swarm') {
    const record = parseToolInputRecord(event.input)
    const action = typeof record?.['action'] === 'string' ? record['action'].toLowerCase() : undefined
    return action === undefined || action === 'add'
  }
  if (event.output !== undefined && BG_OUTPUT_MARKER_RE.test(event.output)) return true
  const raw = event.input
  if (raw === undefined || raw.length === 0) return false
  if (
    !raw.includes('run_in_background') &&
    !raw.includes('IsDaemon') &&
    !raw.includes('"background"')
  ) {
    return false
  }
  const record = parseToolInputRecord(raw)
  if (record === null) return false
  return (
    record['run_in_background'] === true ||
    record['IsDaemon'] === true ||
    record['background'] === true
  )
}

/**
 * 追踪每个对话会影响 `ChatSummary`（侧边栏状态图标 / 模式 / 待审批 / 后台任务计数）的实时事件。
 * 供 gateway `UiHub`、`web-server` `MeshUiHub` 与 broker `DeviceRuntime` 共用，
 * 过滤掉高频 `text_delta` / `tool_output` / 普通前台工具，避免引发全客户端 `chat.list` 风暴。
 */
export class ChatSummaryChangeTracker {
  private readonly turnStates = new Map<string, ChatTurnState>()
  private readonly activeTaskTools = new Map<string, Set<string>>()

  observe(key: string, event: ChatStreamEvent): boolean {
    if (event.type === 'turn_state') {
      this.turnStates.set(key, event.state)
      return true
    }
    if (
      event.type === 'approval_req' ||
      event.type === 'approval_res' ||
      event.type === 'question_req' ||
      event.type === 'question_res' ||
      event.type === 'mode_changed' ||
      event.type === 'error' ||
      event.type === 'workspace_promoted' ||
      event.type === 'workspace_promotion_req' ||
      event.type === 'workspace_promotion_res'
    ) {
      return true
    }
    if (event.type === 'tool_call') {
      if (event.parentId !== undefined || isInteractiveQuestionToolName(event.name)) {
        return false
      }
      const active = event.status === 'started' || event.status === 'running'
      const isTrackedKind = isSubagentToolCall(event) || isExplicitBgToolCall(event)
      const turnState = this.turnStates.get(key)
      let taskSet = this.activeTaskTools.get(key)
      if (active) {
        const countsAsTask = isTrackedKind || (turnState !== undefined && turnState !== 'running')
        if (!countsAsTask) return false
        if (taskSet === undefined) {
          taskSet = new Set<string>()
          this.activeTaskTools.set(key, taskSet)
        }
        if (taskSet.has(event.id)) return false
        taskSet.add(event.id)
        return true
      }
      const removed = taskSet?.delete(event.id) ?? false
      if (taskSet !== undefined && taskSet.size === 0) {
        this.activeTaskTools.delete(key)
      }
      return removed || isTrackedKind || (turnState !== undefined && turnState !== 'running')
    }
    return false
  }

  clearKey(key: string): void {
    this.turnStates.delete(key)
    this.activeTaskTools.delete(key)
  }

  clearPrefix(prefix: string): void {
    for (const key of [...this.turnStates.keys()]) {
      if (key.startsWith(prefix)) this.turnStates.delete(key)
    }
    for (const key of [...this.activeTaskTools.keys()]) {
      if (key.startsWith(prefix)) this.activeTaskTools.delete(key)
    }
  }

  clear(): void {
    this.turnStates.clear()
    this.activeTaskTools.clear()
  }
}
