import type { ChatTodoItem, ChatToolStatus, ChatUsageState } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import {
  blockIndex,
  cacheWriteTokens,
  computeFileDiff,
  contentToText,
  describeTool,
  elapsedMs,
  isObject,
  isPlanFileInConfig,
  nonNegativeInt,
  nonNegativeNumber,
  parentToolUseId,
  stringField,
  stringifyTruncated,
  sumTokens,
  summarizeToolCall,
  summarizeToolResult,
  thinkingTokens,
  todoStatus,
} from './helpers.js'
import type { ClaudeSubagentTracker } from './subagents.js'
import type { ThinkingBlock } from './types.js'

export interface ClaudeStreamTrackerDeps {
  getConfigDir: () => string
  getCurrentModel: () => string | undefined
  subagents: ClaudeSubagentTracker
  onLastMessageUuid: (uuid: string) => void
  onPlanWritten: (filePath: string) => void
  emit: (event: AdapterEvent) => void
}

interface ClaudeModelUsageBucket {
  inputTokens: number
  outputTokens: number
  thinkingTokens?: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd?: number
}

function parseModelUsageMap(raw: unknown): Map<string, ClaudeModelUsageBucket> | undefined {
  if (!isObject(raw)) return undefined
  const result = new Map<string, ClaudeModelUsageBucket>()
  for (const [rawModel, value] of Object.entries(raw)) {
    const model = rawModel.trim().slice(0, 200)
    if (model.length === 0 || !isObject(value)) continue
    const inputTokens = nonNegativeInt(value['inputTokens']) ?? 0
    const outputTokens = nonNegativeInt(value['outputTokens']) ?? 0
    const thinking = nonNegativeInt(value['thinkingTokens'])
    const cacheReadTokens = nonNegativeInt(value['cacheReadInputTokens']) ?? 0
    const cacheWriteTokens = nonNegativeInt(value['cacheCreationInputTokens']) ?? 0
    const costUsd = nonNegativeNumber(value['costUSD'])
    result.set(model, {
      inputTokens,
      outputTokens,
      ...(thinking !== undefined ? { thinkingTokens: thinking } : {}),
      cacheReadTokens,
      cacheWriteTokens,
      ...(costUsd !== undefined ? { costUsd } : {}),
    })
  }
  return result.size > 0 ? result : undefined
}

function diffModelUsageBucket(
  current: ClaudeModelUsageBucket,
  previous: ClaudeModelUsageBucket | undefined,
): ClaudeModelUsageBucket {
  if (previous === undefined) return current
  const reset =
    current.inputTokens < previous.inputTokens ||
    current.outputTokens < previous.outputTokens ||
    current.cacheReadTokens < previous.cacheReadTokens ||
    current.cacheWriteTokens < previous.cacheWriteTokens
  if (reset) return current
  const thinkingTokens =
    current.thinkingTokens !== undefined
      ? Math.max(0, current.thinkingTokens - (previous.thinkingTokens ?? 0))
      : undefined
  const costUsd =
    current.costUsd !== undefined
      ? current.costUsd >= (previous.costUsd ?? 0)
        ? current.costUsd - (previous.costUsd ?? 0)
        : current.costUsd
      : undefined
  return {
    inputTokens: Math.max(0, current.inputTokens - previous.inputTokens),
    outputTokens: Math.max(0, current.outputTokens - previous.outputTokens),
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    cacheReadTokens: Math.max(0, current.cacheReadTokens - previous.cacheReadTokens),
    cacheWriteTokens: Math.max(0, current.cacheWriteTokens - previous.cacheWriteTokens),
    ...(costUsd !== undefined ? { costUsd } : {}),
  }
}

function bucketTotalTokens(bucket: ClaudeModelUsageBucket): number {
  return (
    bucket.inputTokens +
    bucket.outputTokens +
    bucket.cacheReadTokens +
    bucket.cacheWriteTokens
  )
}

/** 处理 Claude stream_event（文本/思考增量）、assistant 工具调用、tool_result、Todo 与用量归集。 */
export class ClaudeStreamTracker {
  private readonly toolNames = new Map<string, string>()
  private readonly toolInputs = new Map<string, unknown>()
  private readonly toolParents = new Map<string, string>()
  private readonly toolStartedAt = new Map<string, number>()
  private readonly thinkingBlocks = new Map<number, ThinkingBlock>()
  private thinkingCounter = 0
  /** 已提交的会话累计 modelUsage 基线；恢复会话首轮为 null，待首次 result 建立基线。 */
  private committedModelUsage: Map<string, ClaudeModelUsageBucket> | null = new Map()
  /** 已提交的会话累计 total_cost_usd 基线；恢复会话首轮为 null，避免重复累加历史费用。 */
  private committedTotalCostUsd: number | null = 0

  constructor(private readonly deps: ClaudeStreamTrackerDeps) {}

  resetUsageBaseline(resumed: boolean): void {
    this.committedModelUsage = resumed ? null : new Map()
    this.committedTotalCostUsd = resumed ? null : 0
  }

  getToolMeta(toolUseId: string): {
    name: string | undefined
    input: unknown
    parentId: string | undefined
    startedAt: number | undefined
  } {
    return {
      name: this.toolNames.get(toolUseId),
      input: this.toolInputs.get(toolUseId),
      parentId: this.toolParents.get(toolUseId),
      startedAt: this.toolStartedAt.get(toolUseId),
    }
  }

  clearToolMeta(toolUseId: string): void {
    this.toolNames.delete(toolUseId)
    this.toolInputs.delete(toolUseId)
    this.toolParents.delete(toolUseId)
    this.toolStartedAt.delete(toolUseId)
  }

  handleStreamEvent(event: unknown): void {
    if (!isObject(event)) return
    const eventType = event['type']
    if (eventType === 'content_block_start') {
      this.startThinkingBlock(event)
      return
    }
    if (eventType === 'content_block_stop') {
      this.stopThinkingBlock(event['index'])
      return
    }
    if (eventType === 'message_stop') {
      this.flushThinkingBlocks()
      return
    }
    if (eventType !== 'content_block_delta') return
    const delta = event['delta']
    if (!isObject(delta)) return
    const deltaType = delta['type']
    if (deltaType === 'text_delta') {
      const text = delta['text']
      if (typeof text === 'string' && text.length > 0) this.deps.emit({ type: 'text_delta', text })
      return
    }
    if (deltaType === 'thinking_delta') {
      const thinking = typeof delta['thinking'] === 'string' ? delta['thinking'] : delta['text']
      if (typeof thinking === 'string' && thinking.length > 0) {
        const block = this.ensureThinkingBlock(event['index'])
        this.deps.emit({ type: 'reasoning_delta', text: thinking, blockId: block.id })
      }
    }
  }

  flushThinkingBlocks(): void {
    const blocks = [...this.thinkingBlocks.values()]
    this.thinkingBlocks.clear()
    for (const block of blocks) this.emitThinkingEnd(block)
  }

  handleAssistant(frame: Record<string, unknown>): void {
    const frameUuid = stringField(frame, 'uuid')
    if (frameUuid !== undefined) this.deps.onLastMessageUuid(frameUuid)
    const message = frame['message']
    if (!isObject(message)) return
    if (frameUuid === undefined) {
      const msgId = stringField(message, 'id')
      if (msgId !== undefined) this.deps.onLastMessageUuid(msgId)
    }
    const content = message['content']
    if (!Array.isArray(content)) return
    const parentId = parentToolUseId(frame)
    for (const block of content) {
      if (!isObject(block) || block['type'] !== 'tool_use') continue
      const id = block['id']
      const name = block['name']
      if (typeof id !== 'string' || typeof name !== 'string') continue
      const input = isObject(block['input']) ? block['input'] : {}
      this.toolNames.set(id, name)
      this.toolInputs.set(id, input)
      this.toolStartedAt.set(id, Date.now())
      if (parentId !== undefined) this.toolParents.set(id, parentId)
      if (name === 'Write' || name === 'Edit') {
        const filePath = stringField(input, 'file_path')
        if (filePath !== undefined && isPlanFileInConfig(filePath, this.deps.getConfigDir())) {
          this.deps.onPlanWritten(filePath)
        }
      }
      const described = describeTool(name, input)
      this.deps.emit({
        type: 'tool_call',
        id,
        name,
        status: 'started',
        summary: summarizeToolCall(name, input),
        input: stringifyTruncated(input),
        ...(described.kind !== undefined ? { kind: described.kind } : {}),
        ...(described.detail !== undefined ? { detail: described.detail } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
      })
      if (name === 'TodoWrite') this.applyTodo(input)
    }
  }

  handleToolResults(frame: Record<string, unknown>): void {
    const frameUuid = stringField(frame, 'uuid')
    if (frameUuid !== undefined && frame['isReplay'] !== true) {
      this.deps.onLastMessageUuid(frameUuid)
    }
    const message = frame['message']
    if (!isObject(message)) return
    const content = message['content']
    if (!Array.isArray(content)) return
    const frameParent = parentToolUseId(frame)
    const toolUseResult = isObject(frame['tool_use_result']) ? frame['tool_use_result'] : undefined
    for (const block of content) {
      if (!isObject(block) || block['type'] !== 'tool_result') continue
      const toolUseId = block['tool_use_id']
      if (typeof toolUseId !== 'string') continue
      const name = this.toolNames.get(toolUseId) ?? 'tool'
      const input = this.toolInputs.get(toolUseId)
      const parentId = this.toolParents.get(toolUseId) ?? frameParent
      const startedAt = this.toolStartedAt.get(toolUseId)
      const failed = block['is_error'] === true
      const subagent = this.deps.subagents.get(toolUseId)
      const isAsyncLaunch =
        !failed &&
        ((toolUseResult !== undefined &&
          (toolUseResult['status'] === 'async_launched' ||
            typeof toolUseResult['backgroundTaskId'] === 'string' ||
            toolUseResult['backgrounded'] === true ||
            toolUseResult['isAsync'] === true)) ||
          (subagent !== undefined && subagent.background && !subagent.done))
      if (isAsyncLaunch) {
        this.deps.subagents.handleAsyncLaunched(toolUseId, toolUseResult ?? {})
        continue
      }
      const finishedSubagent = this.deps.subagents.markDone(toolUseId)
      const childRef = finishedSubagent?.childRef
      const status: ChatToolStatus = failed ? 'failed' : 'succeeded'
      const output = contentToText(block['content'])
      const described = input !== undefined && isObject(input) ? describeTool(name, input) : {}
      const durationMs = startedAt !== undefined ? elapsedMs(startedAt) : undefined
      this.deps.emit({
        type: 'tool_call',
        id: toolUseId,
        name,
        status,
        summary:
          input !== undefined && isObject(input)
            ? summarizeToolCall(name, input)
            : summarizeToolResult(name, failed),
        ...(output.length > 0 ? { output } : {}),
        ...(described.kind !== undefined ? { kind: described.kind } : {}),
        ...(described.detail !== undefined ? { detail: described.detail } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(childRef !== undefined ? { childRef } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      })
      if (!failed && parentId === undefined) {
        const diff = computeFileDiff(name, input)
        if (diff !== undefined) this.deps.emit({ type: 'file_diff', ...diff })
      }
      this.clearToolMeta(toolUseId)
    }
  }

  /**
   * 归集本轮结果用量（含主循环、Task/Agent 子代理、后台子代理与内部调用）：
   * 1. 优先用 `model_usage_since_last_result`（精确按模型增量，涵盖全部子代理，且跨 resume 不重复）；
   * 2. 次选 `modelUsage` 按模型与已提交累计基线做增量差值（恢复会话首轮仅建基线并退回 `frame.usage`）；
   * 3. 兜底读取 `frame.usage` 并对累计 `total_cost_usd` 做增量差值，避免重复累加费用。
   */
  buildUsageEvents(
    frame: Record<string, unknown>,
    context: ChatUsageState['context'] | undefined,
  ): ChatUsageState[] {
    const sinceLast = parseModelUsageMap(frame['model_usage_since_last_result'])
    const cumulativeModels = parseModelUsageMap(frame['modelUsage'])
    const rawTotalCost = nonNegativeNumber(frame['total_cost_usd'])

    if (sinceLast !== undefined) {
      if (cumulativeModels !== undefined) this.committedModelUsage = cumulativeModels
      if (rawTotalCost !== undefined) this.committedTotalCostUsd = rawTotalCost
      const entries = [...sinceLast.entries()]
        .map(([model, bucket]) => ({ model, bucket }))
        .filter(({ bucket }) => bucketTotalTokens(bucket) > 0 || (bucket.costUsd ?? 0) > 0)
      return this.formatModelUsageEvents(entries, context)
    }

    if (cumulativeModels !== undefined) {
      if (this.committedModelUsage !== null) {
        const entries: Array<{ model: string; bucket: ClaudeModelUsageBucket }> = []
        for (const [model, current] of cumulativeModels) {
          const delta = diffModelUsageBucket(current, this.committedModelUsage.get(model))
          if (bucketTotalTokens(delta) > 0 || (delta.costUsd ?? 0) > 0) {
            entries.push({ model, bucket: delta })
          }
        }
        this.committedModelUsage = cumulativeModels
        if (rawTotalCost !== undefined) this.committedTotalCostUsd = rawTotalCost
        return this.formatModelUsageEvents(entries, context)
      }
      // 恢复会话首轮：先记录历史累计基线，本轮退回 frame.usage，避免重复计入恢复前历史总量。
      this.committedModelUsage = cumulativeModels
      if (rawTotalCost !== undefined) this.committedTotalCostUsd = rawTotalCost
      const fallback = this.buildLegacyUsageState(frame, context, undefined)
      return fallback !== undefined ? [fallback] : []
    }

    let costUsd: number | undefined
    if (rawTotalCost !== undefined) {
      if (this.committedTotalCostUsd === null) {
        this.committedTotalCostUsd = rawTotalCost
      } else {
        costUsd =
          rawTotalCost >= this.committedTotalCostUsd
            ? rawTotalCost - this.committedTotalCostUsd
            : rawTotalCost
        this.committedTotalCostUsd = rawTotalCost
      }
    }
    const legacy = this.buildLegacyUsageState(frame, context, costUsd)
    return legacy !== undefined ? [legacy] : []
  }

  private formatModelUsageEvents(
    entries: Array<{ model: string; bucket: ClaudeModelUsageBucket }>,
    context: ChatUsageState['context'] | undefined,
  ): ChatUsageState[] {
    const currentModel = this.deps.getCurrentModel()
    if (entries.length === 0) {
      if (context === undefined) return []
      return [{ context, ...(currentModel !== undefined ? { model: currentModel } : {}) }]
    }
    const ordered = [...entries]
    if (currentModel !== undefined) {
      const primaryIndex = ordered.findIndex(item => item.model === currentModel)
      if (primaryIndex >= 0 && primaryIndex !== ordered.length - 1) {
        const [primary] = ordered.splice(primaryIndex, 1)
        if (primary !== undefined) ordered.push(primary)
      }
    }
    return ordered.map(({ model, bucket }, index) => {
      const isLast = index === ordered.length - 1
      const totalTokens = bucketTotalTokens(bucket)
      const turn: NonNullable<ChatUsageState['turn']> = {
        inputTokens: bucket.inputTokens,
        outputTokens: bucket.outputTokens,
        ...(bucket.thinkingTokens !== undefined ? { thinkingTokens: bucket.thinkingTokens } : {}),
        cacheReadTokens: bucket.cacheReadTokens,
        cacheWriteTokens: bucket.cacheWriteTokens,
        totalTokens,
      }
      return {
        turn,
        ...(isLast && context !== undefined ? { context } : {}),
        ...(bucket.costUsd !== undefined ? { costUsd: bucket.costUsd } : {}),
        model,
      }
    })
  }

  private buildLegacyUsageState(
    frame: Record<string, unknown>,
    context: ChatUsageState['context'] | undefined,
    costUsd: number | undefined,
  ): ChatUsageState | undefined {
    const rawUsage = isObject(frame['usage']) ? frame['usage'] : undefined
    let turn: ChatUsageState['turn'] | undefined
    if (rawUsage !== undefined) {
      const inputTokens = nonNegativeInt(rawUsage['input_tokens'])
      const outputTokens = nonNegativeInt(rawUsage['output_tokens'])
      const thinking = thinkingTokens(rawUsage)
      const cacheReadTokens = nonNegativeInt(rawUsage['cache_read_input_tokens'])
      const cacheWrite = cacheWriteTokens(rawUsage)
      turn = {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(thinking !== undefined ? { thinkingTokens: thinking } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
      }
      if (Object.keys(turn).length === 0) turn = undefined
    }
    const total =
      turn === undefined
        ? undefined
        : sumTokens([
            turn.inputTokens,
            turn.outputTokens,
            turn.cacheReadTokens,
            turn.cacheWriteTokens,
          ])
    const currentModel = this.deps.getCurrentModel()
    const state: ChatUsageState = {
      ...(turn !== undefined
        ? { turn: { ...turn, ...(total !== undefined ? { totalTokens: total } : {}) } }
        : {}),
      ...(context !== undefined ? { context } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(currentModel !== undefined ? { model: currentModel } : {}),
    }
    return Object.keys(state).length > 0 ? state : undefined
  }

  private startThinkingBlock(event: Record<string, unknown>): void {
    const block = event['content_block']
    if (!isObject(block) || block['type'] !== 'thinking') return
    const index = blockIndex(event['index'])
    if (index === undefined) return
    if (!this.thinkingBlocks.has(index)) {
      this.thinkingBlocks.set(index, this.newThinkingBlock())
    }
  }

  private ensureThinkingBlock(index: unknown): ThinkingBlock {
    const key = blockIndex(index) ?? -1
    let block = this.thinkingBlocks.get(key)
    if (block === undefined) {
      block = this.newThinkingBlock()
      this.thinkingBlocks.set(key, block)
    }
    return block
  }

  private stopThinkingBlock(index: unknown): void {
    const key = blockIndex(index)
    if (key === undefined) return
    const block = this.thinkingBlocks.get(key)
    if (block === undefined) return
    this.thinkingBlocks.delete(key)
    this.emitThinkingEnd(block)
  }

  private newThinkingBlock(): ThinkingBlock {
    this.thinkingCounter += 1
    return { id: `think-${this.thinkingCounter}`, startedAt: Date.now() }
  }

  private emitThinkingEnd(block: ThinkingBlock): void {
    this.deps.emit({
      type: 'reasoning_end',
      blockId: block.id,
      durationMs: elapsedMs(block.startedAt),
    })
  }

  private applyTodo(input: Record<string, unknown>): void {
    const todos = input['todos']
    if (!Array.isArray(todos)) return
    const items: ChatTodoItem[] = []
    for (const raw of todos.slice(0, 200)) {
      if (!isObject(raw)) continue
      const text = stringField(raw, 'content') ?? stringField(raw, 'text')
      if (text === undefined) continue
      items.push({
        text: text.slice(0, 4_000),
        status: todoStatus(raw['status']),
      })
    }
    if (items.length > 0) this.deps.emit({ type: 'todo', items })
  }
}
