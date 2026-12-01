import type { ChatToolStatus } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import {
  describeTool,
  elapsedMs,
  isObject,
  nonNegativeInt,
  readTaskOutputTail,
  stringField,
  stringifyTruncated,
  summarizeToolCall,
  truncate,
} from './helpers.js'
import {
  CLAUDE_CHILD_REF_RE,
  SUBAGENT_PROGRESS_THROTTLE_MS,
  SUBAGENT_RECONCILE_DELAY_MS,
  type SubagentRecord,
} from './types.js'

export interface ClaudeSubagentTrackerDeps {
  getSessionId: () => string | undefined
  isStopped: () => boolean
  getToolMeta: (toolUseId: string) => {
    name: string | undefined
    input: unknown
    parentId: string | undefined
    startedAt: number | undefined
  }
  clearToolMeta: (toolUseId: string) => void
  emit: (event: AdapterEvent) => void
  redact: (text: string) => string
}

/** 跟踪 Claude 子代理（local_agent）与后台任务（local_bash 等）的生命周期、对账与收尾。 */
export class ClaudeSubagentTracker {
  private readonly subagents = new Map<string, SubagentRecord>()
  private readonly subagentByAgentId = new Map<string, string>()
  private backgroundTaskIds = new Set<string>()

  constructor(private readonly deps: ClaudeSubagentTrackerDeps) {}

  get(toolUseId: string): SubagentRecord | undefined {
    return this.subagents.get(toolUseId)
  }

  hasRunningBackground(): boolean {
    for (const record of this.subagents.values()) {
      if (record.background && !record.done) return true
    }
    return false
  }

  /** 返回当前所有未完成后台任务/子代理对应的 Claude task_id 列表。 */
  runningBackgroundTaskIds(): string[] {
    const ids = new Set<string>()
    for (const record of this.subagents.values()) {
      if (!record.done && record.background && record.agentId !== undefined) {
        ids.add(record.agentId)
      }
    }
    return [...ids]
  }

  /** 按 toolId 或 childRef 查找可停止的活跃后台任务/子代理记录。 */
  findStopTarget(toolId: string, childRef?: string): SubagentRecord | undefined {
    const direct = this.subagents.get(toolId)
    if (direct !== undefined && !direct.done && direct.agentId !== undefined) {
      return direct
    }
    if (childRef !== undefined) {
      for (const record of this.subagents.values()) {
        if (!record.done && record.childRef === childRef && record.agentId !== undefined) {
          return record
        }
      }
      const match = CLAUDE_CHILD_REF_RE.exec(childRef)
      const agentId = match?.[2]
      if (agentId !== undefined) {
        const mappedToolId = this.subagentByAgentId.get(agentId)
        const record = mappedToolId !== undefined ? this.subagents.get(mappedToolId) : undefined
        if (record !== undefined && !record.done && record.agentId !== undefined) {
          return record
        }
      }
    }
    if (toolId.startsWith('bg-')) {
      const mappedToolId = this.subagentByAgentId.get(toolId.slice(3))
      const record = mappedToolId !== undefined ? this.subagents.get(mappedToolId) : undefined
      if (record !== undefined && !record.done && record.agentId !== undefined) {
        return record
      }
    }
    return undefined
  }

  /** stop_task 成功下发后标记 killed，并挂兜底收尾定时器防止丢失 task_notification 时卡片卡死。 */
  markStopRequested(record: SubagentRecord): void {
    if (record.done) return
    record.lastStatus = 'killed'
    if (record.reconcileTimer !== undefined) return
    record.reconcileTimer = setTimeout(() => {
      record.reconcileTimer = undefined
      if (record.done || this.deps.isStopped()) return
      const stoppedText = record.isAgent ? '子代理已停止' : '后台任务已停止'
      this.finishSubagent(record, 'failed', {
        output: stoppedText,
        durationMs: elapsedMs(record.startedAt),
      })
    }, SUBAGENT_RECONCILE_DELAY_MS)
    record.reconcileTimer.unref?.()
  }

  handleTaskStarted(frame: Record<string, unknown>): void {
    if (frame['ambient'] === true) return
    const taskType = stringField(frame, 'task_type') ?? 'unknown'
    const isAgent = taskType === 'local_agent'
    const taskId = stringField(frame, 'task_id')
    if (taskId === undefined) return
    if (!isAgent && frame['owned_by_subagent'] === true && frame['is_backgrounded'] !== true) return
    const isBackgrounded = frame['is_backgrounded'] === true || this.backgroundTaskIds.has(taskId)
    const rawToolUseId = stringField(frame, 'tool_use_id')
    const toolUseId = rawToolUseId ?? (!isAgent && isBackgrounded ? `bg-${taskId}` : undefined)
    if (toolUseId === undefined) return
    const record = this.ensureSubagent(toolUseId, frame, taskType)
    if (record.done) return
    if (isBackgrounded) record.background = true
    const outputFile = stringField(frame, 'output_file')
    if (outputFile !== undefined) record.outputFile = outputFile
    this.bindSubagent(record, taskId)
    if (record.isAgent || record.background) {
      this.emitSubagentCall(record, 'running')
    }
  }

  handleTaskProgress(frame: Record<string, unknown>): void {
    const record = this.findSubagent(frame)
    if (record === undefined || record.done) return
    if (!record.isAgent && !record.background) return
    const now = Date.now()
    if (now - record.lastProgressAt < SUBAGENT_PROGRESS_THROTTLE_MS) return
    record.lastProgressAt = now
    const description = stringField(frame, 'description')
    const base = summarizeToolCall(record.name, record.input)
    this.emitSubagentCall(record, 'running', {
      summary: description !== undefined ? truncate(`${base} · ${description}`, 200) : base,
    })
  }

  handleTaskUpdated(frame: Record<string, unknown>): void {
    const record = this.findSubagent(frame)
    if (record === undefined) return
    const patch = isObject(frame['patch']) ? frame['patch'] : {}
    if (patch['is_backgrounded'] === true && !record.background) {
      record.background = true
      if (!record.done) this.emitSubagentCall(record, 'running')
    }
    const status = stringField(patch, 'status')
    if (status !== undefined) record.lastStatus = status
  }

  handleTaskNotification(frame: Record<string, unknown>): void {
    const record = this.findSubagent(frame)
    if (record === undefined || record.done || !record.background) return
    const status = frame['status']
    const summary = stringField(frame, 'summary')
    const outputFile = stringField(frame, 'output_file') ?? record.outputFile
    if (outputFile !== undefined) record.outputFile = outputFile
    const usage = isObject(frame['usage']) ? frame['usage'] : {}
    const durationMs = nonNegativeInt(usage['duration_ms']) ?? elapsedMs(record.startedAt)
    const fileTail = !record.isAgent && outputFile !== undefined ? readTaskOutputTail(outputFile) : undefined
    const resolvedOutput =
      fileTail !== undefined && fileTail.length > 0 ? this.deps.redact(fileTail) : summary
    if (status === 'completed') {
      this.finishSubagent(record, 'succeeded', {
        ...(resolvedOutput !== undefined ? { output: resolvedOutput } : {}),
        durationMs,
      })
      return
    }
    const stoppedLabel = record.isAgent ? '子代理已停止' : '后台任务已停止'
    const failedFallback = record.isAgent ? '子代理执行失败' : '后台任务执行失败'
    this.finishSubagent(record, 'failed', {
      output: status === 'stopped' ? stoppedLabel : resolvedOutput ?? failedFallback,
      durationMs,
    })
  }

  handleBackgroundTasksChanged(value: unknown): void {
    if (!Array.isArray(value)) return
    const ids = new Set<string>()
    for (const task of value) {
      if (!isObject(task)) continue
      const id = stringField(task, 'task_id')
      if (id !== undefined) ids.add(id)
    }
    this.backgroundTaskIds = ids
    for (const record of this.subagents.values()) {
      if (record.done || record.agentId === undefined) continue
      if (ids.has(record.agentId)) {
        record.seenInTasks = true
        if (record.reconcileTimer !== undefined) {
          clearTimeout(record.reconcileTimer)
          record.reconcileTimer = undefined
        }
        continue
      }
      if (!record.background || !record.seenInTasks || record.reconcileTimer !== undefined) continue
      record.reconcileTimer = setTimeout(() => {
        record.reconcileTimer = undefined
        if (record.done || this.deps.isStopped()) return
        const fileTail =
          !record.isAgent && record.outputFile !== undefined
            ? readTaskOutputTail(record.outputFile)
            : undefined
        if (record.lastStatus === 'completed') {
          this.finishSubagent(record, 'succeeded', {
            ...(fileTail !== undefined && fileTail.length > 0 ? { output: this.deps.redact(fileTail) } : {}),
            durationMs: elapsedMs(record.startedAt),
          })
        } else {
          const stoppedText = record.isAgent ? '子代理已停止' : '后台任务已停止'
          const missingText = record.isAgent
            ? '后台子代理已结束（未收到完成通知）'
            : '后台任务已结束（未收到完成通知）'
          this.finishSubagent(record, 'failed', {
            output:
              record.lastStatus === 'killed'
                ? stoppedText
                : fileTail !== undefined && fileTail.length > 0
                  ? this.deps.redact(fileTail)
                  : missingText,
            durationMs: elapsedMs(record.startedAt),
          })
        }
      }, SUBAGENT_RECONCILE_DELAY_MS)
      record.reconcileTimer.unref?.()
    }
  }

  handleAsyncLaunched(toolUseId: string, result: Record<string, unknown>): void {
    const record = this.ensureSubagent(toolUseId)
    this.deps.clearToolMeta(toolUseId)
    if (record.done) return
    record.background = true
    const taskId =
      stringField(result, 'agentId') ??
      stringField(result, 'backgroundTaskId') ??
      stringField(result, 'taskId')
    if (taskId !== undefined) this.bindSubagent(record, taskId)
    const outputFile = stringField(result, 'outputFile') ?? stringField(result, 'output_file')
    if (outputFile !== undefined) record.outputFile = outputFile
    this.emitSubagentCall(record, 'running')
  }

  markDone(toolUseId: string): SubagentRecord | undefined {
    const subagent = this.subagents.get(toolUseId)
    if (subagent !== undefined) {
      subagent.done = true
      if (subagent.reconcileTimer !== undefined) {
        clearTimeout(subagent.reconcileTimer)
        subagent.reconcileTimer = undefined
      }
    }
    return subagent
  }

  failRunning(agentMessage: string, taskMessage: string = agentMessage): void {
    for (const record of this.subagents.values()) {
      if (record.done) continue
      if (!record.isAgent && !record.background) continue
      this.finishSubagent(record, 'failed', {
        output: record.isAgent ? agentMessage : taskMessage,
        durationMs: elapsedMs(record.startedAt),
      })
    }
  }

  private ensureSubagent(
    toolUseId: string,
    frame?: Record<string, unknown>,
    taskType?: string,
  ): SubagentRecord {
    const existing = this.subagents.get(toolUseId)
    if (existing !== undefined) {
      if (taskType !== undefined && existing.taskType === 'unknown') {
        existing.taskType = taskType
        existing.isAgent = taskType === 'local_agent'
      }
      return existing
    }
    const meta = this.deps.getToolMeta(toolUseId)
    const knownName = meta.name
    const resolvedType =
      taskType ??
      (knownName === 'Agent' || knownName === 'Task'
        ? 'local_agent'
        : knownName === 'Bash'
          ? 'local_bash'
          : 'unknown')
    const isAgent = resolvedType === 'local_agent' || knownName === 'Agent' || knownName === 'Task'
    const fallbackName = isAgent ? 'Agent' : resolvedType === 'local_bash' ? 'Bash' : resolvedType
    let input: Record<string, unknown>
    if (isObject(meta.input)) {
      input = meta.input
    } else {
      input = {}
      const description = frame !== undefined ? stringField(frame, 'description') : undefined
      const subagentType = frame !== undefined ? stringField(frame, 'subagent_type') : undefined
      if (description !== undefined) {
        if (resolvedType === 'local_bash') input['command'] = description
        else input['description'] = description
      }
      if (subagentType !== undefined) input['subagent_type'] = subagentType
    }
    const record: SubagentRecord = {
      toolUseId,
      taskType: resolvedType,
      isAgent,
      background: false,
      done: false,
      name: knownName ?? fallbackName,
      input,
      ...(meta.parentId !== undefined ? { parentId: meta.parentId } : {}),
      startedAt: meta.startedAt ?? Date.now(),
      seenInTasks: false,
      lastProgressAt: 0,
    }
    this.subagents.set(toolUseId, record)
    return record
  }

  private bindSubagent(record: SubagentRecord, agentId: string): void {
    if (record.agentId === undefined) {
      record.agentId = agentId
      this.subagentByAgentId.set(agentId, record.toolUseId)
      if (this.backgroundTaskIds.has(agentId)) record.seenInTasks = true
    }
    const sessionId = this.deps.getSessionId()
    if (record.isAgent && record.childRef === undefined && sessionId !== undefined) {
      const childRef = `${sessionId}:${record.agentId}`
      if (CLAUDE_CHILD_REF_RE.test(childRef)) record.childRef = childRef
    }
  }

  private findSubagent(frame: Record<string, unknown>): SubagentRecord | undefined {
    const agentId = stringField(frame, 'task_id')
    const byAgent = agentId !== undefined ? this.subagentByAgentId.get(agentId) : undefined
    if (byAgent !== undefined) return this.subagents.get(byAgent)
    return undefined
  }

  private emitSubagentCall(
    record: SubagentRecord,
    status: ChatToolStatus,
    extra: { summary?: string; output?: string; durationMs?: number } = {},
  ): void {
    const described = describeTool(record.name, record.input)
    const durationMs =
      extra.durationMs ?? (status === 'running' ? elapsedMs(record.startedAt) : undefined)
    this.deps.emit({
      type: 'tool_call',
      id: record.toolUseId,
      name: record.name,
      status,
      summary: extra.summary ?? summarizeToolCall(record.name, record.input),
      input: stringifyTruncated(record.input),
      ...(extra.output !== undefined && extra.output.length > 0 ? { output: extra.output } : {}),
      ...(described.kind !== undefined ? { kind: described.kind } : {}),
      ...(described.detail !== undefined ? { detail: described.detail } : {}),
      ...(record.parentId !== undefined ? { parentId: record.parentId } : {}),
      ...(record.childRef !== undefined ? { childRef: record.childRef } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    })
  }

  private finishSubagent(
    record: SubagentRecord,
    status: 'succeeded' | 'failed',
    extra: { output?: string; durationMs?: number },
  ): void {
    if (record.done) return
    record.done = true
    if (record.reconcileTimer !== undefined) {
      clearTimeout(record.reconcileTimer)
      record.reconcileTimer = undefined
    }
    this.emitSubagentCall(record, status, extra)
  }
}
