import type { ChatQuestion, ChatTodoItem, ChatToolDetail } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { isRecord, safeJson, stringField, truncate } from '../shared/parse.js'
import {
  SUMMARY_LIMIT,
  extractAgySubagentRef,
  type ToolState,
} from './helpers.js'
import {
  buildAgyQuestions,
  buildAgyToolState,
  diffOf,
  parseAgyPlanEntries,
  toolOutput,
  toolPresentation,
  toolStatus,
} from './protocol.js'
import {
  AgySubagentTracker,
  parseAgyChildToolCallId,
  type AgySubagentTrackerOptions,
} from './subagents.js'

export interface AgyToolUpdateCallbacks {
  sessionId: string | undefined
  redact: (text: string) => string
  redactDetail: (detail: ChatToolDetail) => ChatToolDetail
  onFirstSeen: () => void
  onTodo: (items: ChatTodoItem[]) => void
  onQuestion: (id: string, questions: ChatQuestion[]) => void
  emit: (event: AdapterEvent) => void
}

/** 跟踪 Antigravity ACP `tool_call` / `tool_call_update` 状态、子代理隔离与输出映射。 */
export class AgyToolTracker {
  private readonly tools = new Map<string, ToolState>()
  private readonly subagents: AgySubagentTracker

  constructor(subagentOptions?: number | AgySubagentTrackerOptions) {
    this.subagents = new AgySubagentTracker(subagentOptions)
  }

  pathOf(toolCallId: string): string | undefined {
    return this.tools.get(toolCallId)?.path
  }

  isTrackedSubagent(toolId: string): boolean {
    return this.subagents.isTracked(toolId)
  }

  hasActiveTopLevelTool(): boolean {
    for (const state of this.tools.values()) {
      if (state.parentId === undefined) return true
    }
    return false
  }

  seedExistingSubagents(parentSessionId: string | undefined): void {
    this.subagents.seedExistingSubagents(parentSessionId)
  }

  pollSubagentsOnce(): Promise<void> {
    return this.subagents.pollOnce()
  }

  dispose(): void {
    this.subagents.dispose()
  }

  handleUpdate(update: Record<string, unknown>, cb: AgyToolUpdateCallbacks): void {
    const rawId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    if (rawId.length === 0) return
    const id = rawId.slice(0, 128)
    const previous = this.tools.get(id)
    const wasTrackedSubagent = this.subagents.isTracked(id)
    const childPrefix =
      previous?.childConvId !== undefined
        ? { childConvId: previous.childConvId }
        : parseAgyChildToolCallId(rawId, cb.sessionId)
    const parentId =
      previous?.parentId ??
      (childPrefix !== undefined
        ? this.subagents.resolveParentToolId(childPrefix.childConvId, cb)
        : undefined)

    // 仅主会话工具首次出现时冲刷主思考块，避免子代理工具或已接管子代理的重复更新把主思考块切碎。
    if (previous === undefined && parentId === undefined && !wasTrackedSubagent) cb.onFirstSeen()

    const state = buildAgyToolState(update, previous)
    if (parentId !== undefined) state.parentId = parentId
    if (childPrefix !== undefined) state.childConvId = childPrefix.childConvId
    const rawInput = state.rawInput
    this.tools.set(id, state)

    // 仅主会话的 update_steps / ask_question 驱动父侧栏 PLAN 与问题卡。
    if (parentId === undefined) {
      if (state.name.toLowerCase() === 'update_steps' && Array.isArray(rawInput.steps)) {
        const items = parseAgyPlanEntries(rawInput.steps)
        if (items.length > 0) cb.onTodo(items)
      }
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
      if (!state.sentMessageToChild && state.name.toLowerCase() === 'send_message') {
        const recipient = stringField(rawInput.Recipient) ?? stringField(rawInput.recipient)
        if (recipient !== undefined) {
          state.sentMessageToChild = true
          this.subagents.noteMessageToChild(recipient, cb)
        }
      }
    }

    const status = toolStatus(update.status)
    if (childPrefix !== undefined) {
      this.subagents.noteChildToolStatus(childPrefix.childConvId, id, status)
    }

    const content = Array.isArray(update.content) ? update.content.filter(isRecord) : []
    const diffs = content.filter(item => item.type === 'diff' && typeof item.path === 'string')
    const counts = diffs.map(item => diffOf(item))
    const presentation = toolPresentation(state, update.rawOutput, counts[0])
    const output = status === 'succeeded' || status === 'failed' ? toolOutput(update.rawOutput, content) : undefined
    const inputText = Object.keys(rawInput).length > 0 ? cb.redact(safeJson(rawInput)) : undefined
    const extractedChildRef =
      presentation.kind === 'task' ? extractAgySubagentRef(update.rawOutput, output) : undefined

    // 主会话的 invoke_subagent 是异步后台启动：ACP 返回 completed 仅代表启动成功，实际生命周期交由 AgySubagentTracker 跟踪。
    const isTopLevelSubagent =
      parentId === undefined &&
      (state.name === 'invoke_subagent' || presentation.kind === 'task')
    const sameReportedStatus = status === state.reported
    if (sameReportedStatus && !(isTopLevelSubagent && status === 'running')) return
    state.reported = status

    if (isTopLevelSubagent) {
      const role =
        stringField(rawInput.Role) ??
        stringField(rawInput.role) ??
        stringField(rawInput.description) ??
        (state.title.length > 0 ? state.title : '子代理任务')
      const typeName =
        stringField(rawInput.TypeName) ??
        stringField(rawInput.typeName) ??
        stringField(rawInput.type_name) ??
        stringField(rawInput.subagent_type)
      if (status === 'running') {
        const { record: tracked, metadataChanged } = this.subagents.registerSpawn(
          {
            toolId: id,
            name: state.name,
            role,
            ...(typeName !== undefined ? { typeName } : {}),
            summary: presentation.summary,
            ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
            ...(inputText !== undefined ? { input: inputText } : {}),
            ...(extractedChildRef !== undefined ? { childRef: extractedChildRef } : {}),
            startedAt: state.startedAt,
          },
          cb,
        )
        if (sameReportedStatus && !metadataChanged) return
        const childRef = tracked.childRef ?? extractedChildRef
        cb.emit({
          type: 'tool_call',
          id,
          name: truncate(state.name, 128),
          status: 'running',
          summary: cb.redact(truncate(presentation.summary, SUMMARY_LIMIT)),
          ...(inputText !== undefined ? { input: inputText } : {}),
          kind: 'task',
          ...(childRef !== undefined ? { childRef } : {}),
          ...(presentation.detail !== undefined ? { detail: cb.redactDetail(presentation.detail) } : {}),
        })
        return
      }
      if (status === 'succeeded') {
        if (this.subagents.isLaunchCompleted(id)) {
          this.tools.delete(id)
          return
        }
        const isDirectCompleted = previous === undefined && !wasTrackedSubagent
        const { metadataChanged } = this.subagents.registerSpawn(
          {
            toolId: id,
            name: state.name,
            role,
            ...(typeName !== undefined ? { typeName } : {}),
            summary: presentation.summary,
            ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
            ...(inputText !== undefined ? { input: inputText } : {}),
            ...(extractedChildRef !== undefined ? { childRef: extractedChildRef } : {}),
            startedAt: state.startedAt,
          },
          cb,
        )
        if (
          this.subagents.handleLaunchCompleted(
            id,
            extractedChildRef,
            cb,
            metadataChanged || isDirectCompleted,
          )
        ) {
          this.tools.delete(id)
          return
        }
      } else {
        this.subagents.handleLaunchFailed(id)
      }
    }

    const durationMs =
      status === 'succeeded' || status === 'failed'
        ? Math.max(0, Date.now() - state.startedAt)
        : undefined

    cb.emit({
      type: 'tool_call',
      id,
      name: truncate(state.name, 128),
      status,
      summary: cb.redact(truncate(presentation.summary, SUMMARY_LIMIT)),
      ...(inputText !== undefined ? { input: inputText } : {}),
      ...(output !== undefined && output.length > 0 ? { output: cb.redact(output) } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(extractedChildRef !== undefined ? { childRef: extractedChildRef } : {}),
      ...(presentation.detail !== undefined ? { detail: cb.redactDetail(presentation.detail) } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    })
    // 仅主会话工具产出顶层 file_diff，避免子代理文件改动泄漏到主对话流底部。
    if (status === 'succeeded' && parentId === undefined) {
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
    const failedIds = new Set<string>()
    for (const [id, state] of this.tools) {
      if (state.reported !== 'running') continue
      failedIds.add(id)
      const presentation = toolPresentation(state, undefined, undefined)
      emit({
        type: 'tool_call',
        id,
        name: truncate(state.name, 128),
        status: 'failed',
        summary: redact(truncate(presentation.summary, SUMMARY_LIMIT)),
        output: '引擎已退出，任务未完成',
        ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
        ...(state.parentId !== undefined ? { parentId: state.parentId } : {}),
        ...(presentation.detail !== undefined ? { detail: redactDetail(presentation.detail) } : {}),
        durationMs: Math.max(0, Date.now() - state.startedAt),
      })
    }
    this.tools.clear()
    this.subagents.failAllRunning(redact, redactDetail, event => {
      if (event.type === 'tool_call' && failedIds.has(event.id)) return
      emit(event)
    })
  }
}
