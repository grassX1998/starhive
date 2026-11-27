import type { ChatQuestion, ChatTodoItem, ChatToolDetail } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import {
  SUMMARY_LIMIT,
  buildAgyQuestions,
  buildAgyToolState,
  diffOf,
  extractAgySubagentRef,
  isRecord,
  parseAgyPlanEntries,
  safeJson,
  toolOutput,
  toolPresentation,
  toolStatus,
  truncate,
  type ToolState,
} from './helpers.js'

export interface AgyToolUpdateCallbacks {
  sessionId: string | undefined
  redact: (text: string) => string
  redactDetail: (detail: ChatToolDetail) => ChatToolDetail
  onFirstSeen: () => void
  onTodo: (items: ChatTodoItem[]) => void
  onQuestion: (id: string, questions: ChatQuestion[]) => void
  emit: (event: AdapterEvent) => void
}

/** 跟踪 Antigravity ACP `tool_call` / `tool_call_update` 状态与输出映射。 */
export class AgyToolTracker {
  private readonly tools = new Map<string, ToolState>()

  pathOf(toolCallId: string): string | undefined {
    return this.tools.get(toolCallId)?.path
  }

  handleUpdate(update: Record<string, unknown>, cb: AgyToolUpdateCallbacks): void {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    if (id.length === 0) return
    const previous = this.tools.get(id)
    if (previous === undefined) cb.onFirstSeen()
    const state = buildAgyToolState(update, previous)
    const rawInput = state.rawInput
    this.tools.set(id, state)

    // Antigravity 的 update_steps 可能以工具调用形式出现（不一定同步发 ACP sessionUpdate: 'plan'）：
    // 直接映射为标准 todo 列表，确保右侧 PLAN 面板实时展示当前执行步骤。
    if (state.name.toLowerCase() === 'update_steps' && Array.isArray(rawInput.steps)) {
      const items = parseAgyPlanEntries(rawInput.steps)
      if (items.length > 0) cb.onTodo(items)
    }

    // Antigravity 的 ask_question 以 tool_call(in_progress/pending) 推送并在 turn 结束后等待用户回复：
    // 直接转为标准问题卡，并避免把 ask_question 留在 running 状态被后台任务条误判。
    if (state.name.toLowerCase() === 'ask_question') {
      const questions = buildAgyQuestions(rawInput)
      if (questions !== null) cb.onQuestion(id, questions)
      if (state.reported !== 'succeeded') {
        state.reported = 'succeeded'
        cb.emit({
          type: 'tool_call',
          id,
          name: truncate(state.name, 128),
          status: 'succeeded',
          summary: '等待用户回答问题',
          kind: 'question',
        })
      }
      this.tools.delete(id)
      return
    }

    const status = toolStatus(update.status)
    if (status === state.reported) return
    state.reported = status
    const content = Array.isArray(update.content) ? update.content.filter(isRecord) : []
    const diffs = content.filter(item => item.type === 'diff' && typeof item.path === 'string')
    const counts = diffs.map(item => diffOf(item))
    const presentation = toolPresentation(state, update.rawOutput, counts[0])
    const output = status === 'succeeded' || status === 'failed' ? toolOutput(update.rawOutput, content) : undefined
    const childRef =
      presentation.kind === 'task' ? extractAgySubagentRef(update.rawOutput, output) : undefined

    cb.emit({
      type: 'tool_call',
      id,
      name: truncate(state.name, 128),
      status,
      summary: cb.redact(truncate(presentation.summary, SUMMARY_LIMIT)),
      ...(Object.keys(rawInput).length > 0 ? { input: cb.redact(safeJson(rawInput)) } : {}),
      ...(output !== undefined && output.length > 0 ? { output: cb.redact(output) } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(childRef !== undefined ? { childRef } : {}),
      ...(presentation.detail !== undefined ? { detail: cb.redactDetail(presentation.detail) } : {}),
    })
    if (status === 'succeeded') {
      for (const diff of counts) {
        cb.emit({ type: 'file_diff', path: diff.path, added: diff.added, removed: diff.removed, patch: diff.patch })
      }
    }
    if (status === 'succeeded' || status === 'failed') this.tools.delete(id)
  }

  failAllRunning(
    redact: (text: string) => string,
    redactDetail: (detail: ChatToolDetail) => ChatToolDetail,
    emit: (event: AdapterEvent) => void,
  ): void {
    for (const [id, state] of this.tools) {
      if (state.reported !== 'running') continue
      const presentation = toolPresentation(state, undefined, undefined)
      emit({
        type: 'tool_call',
        id,
        name: truncate(state.name, 128),
        status: 'failed',
        summary: redact(truncate(presentation.summary, SUMMARY_LIMIT)),
        output: '引擎已退出，任务未完成',
        ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
        ...(presentation.detail !== undefined ? { detail: redactDetail(presentation.detail) } : {}),
      })
    }
    this.tools.clear()
  }
}
