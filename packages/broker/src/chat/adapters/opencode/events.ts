import {
  MAX_CHAT_DELTA_CHARS,
  MAX_CHAT_TEXT_CHARS,
  type ChatTodoItem,
  type ChatToolStatus,
  type ChatUsageState,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import {
  diffFiles,
  isRecord,
  isSubagentTool,
  modelRefOf,
  numberField,
  stringField,
  summariseTool,
  todoItemsOf,
  tokenUsageOf,
  toolOutputOf,
  toolPresentation,
  truncate,
  usageTurnOf,
  type OpencodeFileDiff,
  type OpencodeModelRef,
} from './helpers.js'
import type { OpencodeHttpClient } from './httpClient.js'
import type { OpencodeInteractionManager } from './interactions.js'
import type { OpencodeShellPoller } from './shellPoller.js'
import { CATALOG_SIGNAL_EVENTS, type ActiveTurn, type ReasoningBlock } from './types.js'

export interface OpencodeEventRouterContext {
  http: OpencodeHttpClient
  shellPoller: OpencodeShellPoller
  interactions: OpencodeInteractionManager
  getSessionId: () => string | null
  getActiveTurn: () => ActiveTurn | null
  beginTurn: () => ActiveTurn
  finishTurn: (
    state: 'completed' | 'interrupted' | 'failed',
    reason?: 'rejected' | 'host_restart' | 'engine_exit' | 'user_interrupt' | 'user_close',
  ) => void
  getCurrentModel: () => OpencodeModelRef | null
  getCurrentAgent: () => string | null
  getPendingAgent: () => string | null
  setCurrentAgent: (agent: string) => void
  noteCurrentModel: (model: OpencodeModelRef, emit: boolean) => void
  modelLimitFor: (model: OpencodeModelRef | null) => number | undefined
  scheduleCatalogRefresh: () => void
  loadModelLimits: () => Promise<void>
  emit: (event: AdapterEvent) => void
}

/** OpenCode SSE 原生事件到 AdapterEvent 的转换与工具/思考/子会话/diff 状态跟踪。 */
export class OpencodeEventRouter {
  private readonly toolNames = new Map<string, string>()
  private readonly toolInputs = new Map<string, unknown>()
  private readonly emittedDiffs = new Set<string>()
  /** 工具开始时间（本地计时，用于 chat.v3 durationMs）。 */
  private readonly toolStartedAt = new Map<string, number>()
  /** 子会话 ID → 父工具调用 ID（OpenCode subagent 的 metadata.sessionID）。 */
  private readonly childParents = new Map<string, string>()
  private stepModel: OpencodeModelRef | null = null
  private lastUsageTokens: number | null = null
  private reasoningBlock: ReasoningBlock | null = null

  constructor(private readonly ctx: OpencodeEventRouterContext) {}

  resetTurnToolState(): void {
    this.toolNames.clear()
    this.toolInputs.clear()
    this.toolStartedAt.clear()
  }

  // -------------------------------------------------------------------------
  // 思考块 / 待办 / 用量
  // -------------------------------------------------------------------------

  private reasoningKey(data: Record<string, unknown>): string | undefined {
    const messageID = stringField(data.assistantMessageID)
    if (messageID === undefined) return undefined
    const ordinal = numberField(data.ordinal) ?? 0
    return `reason-${messageID}-${Math.trunc(ordinal)}`
  }

  private beginReasoning(key: string): ReasoningBlock {
    this.finishReasoning()
    const block: ReasoningBlock = { blockId: key, startedAt: Date.now(), hadDelta: false }
    this.reasoningBlock = block
    return block
  }

  finishReasoning(): void {
    const block = this.reasoningBlock
    this.reasoningBlock = null
    if (block === null || !block.hadDelta) return
    this.ctx.emit({
      type: 'reasoning_end',
      blockId: block.blockId,
      durationMs: Math.max(0, Math.floor(Date.now() - block.startedAt)),
    })
  }

  private emitTodo(items: ChatTodoItem[] | undefined): void {
    if (items === undefined) return
    if (this.ctx.getActiveTurn() === null) return
    this.ctx.emit({ type: 'todo', items })
  }

  private handleStepStarted(data: Record<string, unknown>): void {
    this.finishReasoning()
    const model = modelRefOf(data.model)
    if (model !== undefined) {
      this.stepModel = model
      this.ctx.noteCurrentModel(model, true)
    } else {
      this.stepModel = this.ctx.getCurrentModel()
    }
    const agent = stringField(data.agent)
    if (
      agent !== undefined &&
      agent !== this.ctx.getCurrentAgent() &&
      this.ctx.getPendingAgent() === null
    ) {
      this.ctx.setCurrentAgent(agent)
      this.ctx.scheduleCatalogRefresh()
    }
  }

  private handleStepFinished(data: Record<string, unknown>): void {
    this.finishReasoning()
    const tokens = tokenUsageOf(data.tokens)
    if (tokens === undefined) return
    this.lastUsageTokens = tokens.total
    const model = this.stepModel ?? this.ctx.getCurrentModel()
    const limit = this.ctx.modelLimitFor(model)
    const usage: ChatUsageState = {
      turn: usageTurnOf(tokens),
      context: {
        usedTokens: tokens.total,
        ...(limit !== undefined ? { limitTokens: limit } : {}),
      },
      ...(model !== null ? { model: model.id.slice(0, 200) } : {}),
    }
    this.ctx.emit({ type: 'usage', ...usage })
  }

  private handleCompaction(
    phase: 'started' | 'completed' | 'failed',
    data: Record<string, unknown>,
  ): void {
    const trigger = data.reason === 'manual' ? 'manual' : 'auto'
    const preTokens = phase === 'started' ? this.lastUsageTokens : null
    this.ctx.emit({
      type: 'compaction',
      phase,
      trigger,
      ...(preTokens !== null ? { preTokens } : {}),
    })
  }

  // -------------------------------------------------------------------------
  // 事件路由
  // -------------------------------------------------------------------------

  handleEvent(raw: unknown): void {
    if (!isRecord(raw)) return
    const type = stringField(raw.type)
    if (type === undefined) return
    const data = isRecord(raw.data) ? raw.data : {}
    const sessionID = stringField(data.sessionID)
    const rootSessionId = this.ctx.getSessionId()
    const fromRoot =
      sessionID === undefined || rootSessionId === null || sessionID === rootSessionId
    const childParent =
      sessionID !== undefined && rootSessionId !== null && sessionID !== rootSessionId
        ? this.childParents.get(sessionID)
        : undefined

    // 目录 / MCP / 模型来源变化的全局信号（不带 sessionID 也会到达）。
    if (CATALOG_SIGNAL_EVENTS.has(type)) {
      this.ctx.scheduleCatalogRefresh()
      if (type === 'model.updated' || type === 'provider.updated' || type === 'config.updated') {
        void this.ctx.loadModelLimits()
      }
    }

    if (type === 'session.model.selected') {
      if (!fromRoot) return
      const model = modelRefOf(data.model)
      if (model !== undefined) this.ctx.noteCurrentModel(model, true)
      this.ctx.scheduleCatalogRefresh()
      return
    }
    if (type === 'session.agent.selected') {
      if (!fromRoot) return
      const agent = stringField(data.agent)
      if (agent !== undefined && this.ctx.getPendingAgent() === null) {
        this.ctx.setCurrentAgent(agent)
        this.ctx.scheduleCatalogRefresh()
      }
      return
    }
    if (type === 'session.compaction.started') {
      if (fromRoot) this.handleCompaction('started', data)
      return
    }
    if (type === 'session.compaction.ended') {
      if (fromRoot) this.handleCompaction('completed', data)
      return
    }
    if (type === 'session.compaction.failed') {
      if (fromRoot) this.handleCompaction('failed', data)
      return
    }
    if (type === 'session.shell.started') {
      if (fromRoot) this.ctx.shellPoller.handleExplicitShellStarted(data)
      return
    }
    if (type === 'session.shell.ended') {
      if (fromRoot) this.ctx.shellPoller.handleShellEnded(data)
      return
    }

    if (type === 'permission.asked') {
      if (!fromRoot) return
      this.ctx.interactions.handlePermissionAsked(data)
      return
    }
    if (type === 'permission.replied') {
      if (!fromRoot) return
      this.ctx.interactions.handlePermissionReplied(data)
      return
    }
    // 表单可能来自子会话（ownerRef 记所属 sessionID），不能按 fromRoot 过滤。
    if (type === 'form.created') {
      this.ctx.interactions.handleFormCreated(data)
      return
    }
    if (type === 'form.replied') {
      this.ctx.interactions.handleFormReplied(data)
      return
    }
    if (type === 'form.cancelled') {
      this.ctx.interactions.handleFormCancelled(data)
      return
    }
    if (
      type === 'session.inbox.enqueued' ||
      type === 'session.inbox.delivered' ||
      type === 'session.inbox.cancelled' ||
      type === 'session.inbox.delivery.changed'
    ) {
      if (fromRoot) this.ctx.interactions.handleInboxEvent(type, data)
      return
    }
    if (type === 'session.error') {
      if (!fromRoot) return
      this.handleSessionError(data)
      return
    }
    if (type === 'session.idle') {
      if (!fromRoot) return
      this.ctx.finishTurn('completed')
      return
    }
    if (type === 'session.status') {
      if (!fromRoot) return
      const status = isRecord(data.status) ? data.status : null
      const state =
        stringField(data.status) ?? (status !== null ? stringField(status.type) : undefined)
      if (state === 'idle') this.ctx.finishTurn('completed')
      return
    }

    if (!fromRoot) {
      // 子会话：只做工具调用的父子关联，不混入父对话的文本/用量/待办。
      if (childParent === undefined) return
      switch (type) {
        case 'session.tool.input.started':
          this.handleToolInputStarted(data, childParent)
          break
        case 'session.tool.called':
          this.handleToolCalled(data, childParent)
          break
        case 'session.tool.progress':
          this.handleToolProgress(data, childParent)
          break
        case 'session.tool.success':
          this.handleToolFinished(data, 'succeeded', childParent)
          break
        case 'session.tool.failed':
          this.handleToolFinished(data, 'failed', childParent)
          break
        default:
          break
      }
      return
    }

    switch (type) {
      case 'session.step.started':
        this.handleStepStarted(data)
        this.resetTextPart()
        break
      case 'session.step.ended':
        this.handleStepFinished(data)
        break
      case 'session.step.failed':
        this.handleStepFinished(data)
        break
      case 'session.text.started':
        this.resetTextPart()
        break
      case 'session.text.delta':
        this.handleTextDelta(data)
        break
      case 'session.text.ended':
        this.handleTextEnded(data)
        break
      case 'session.reasoning.started':
        this.handleReasoningStarted(data)
        break
      case 'session.reasoning.delta':
        this.handleReasoningDelta(data)
        break
      case 'session.reasoning.ended':
        this.handleReasoningEnded(data)
        break
      case 'session.tool.input.started':
        this.handleToolInputStarted(data)
        break
      case 'session.tool.called':
        this.handleToolCalled(data)
        break
      case 'session.tool.progress':
        this.handleToolProgress(data)
        break
      case 'session.tool.success':
        this.handleToolFinished(data, 'succeeded')
        break
      case 'session.tool.failed':
        this.handleToolFinished(data, 'failed')
        break
      case 'session.diff':
        this.handleDiffEvent(data)
        break
      case 'session.execution.succeeded':
        this.ctx.finishTurn('completed')
        break
      case 'session.execution.started':
        // 排队项/插话落到引擎后可能没有本地 turn：由执行开始事件补一个。
        if (this.ctx.getActiveTurn() === null) this.ctx.beginTurn()
        break
      case 'session.execution.interrupted':
        this.finishInterrupted()
        break
      case 'session.execution.failed':
        this.handleExecutionFailed(data)
        break
      default:
        break
    }
  }

  private resetTextPart(): void {
    const turn = this.ctx.getActiveTurn()
    if (turn === null) return
    turn.partStart = turn.text.length
    turn.partText = ''
  }

  private handleTextDelta(data: Record<string, unknown>): void {
    const turn = this.ctx.getActiveTurn()
    const delta = stringField(data.delta)
    if (turn === null || delta === undefined) return
    const text = delta.slice(0, MAX_CHAT_DELTA_CHARS)
    if (text.length === 0) return
    turn.partText += text
    turn.text += text
    this.ctx.emit({ type: 'text_delta', text })
  }

  private handleTextEnded(data: Record<string, unknown>): void {
    const turn = this.ctx.getActiveTurn()
    const full = stringField(data.text)
    if (turn === null || full === undefined) return
    const prefix = turn.text.slice(0, turn.partStart)
    if (full.startsWith(turn.partText)) {
      const rest = full.slice(turn.partText.length)
      if (rest.length > 0) {
        this.ctx.emit({ type: 'text_delta', text: rest.slice(0, MAX_CHAT_DELTA_CHARS) })
      }
    }
    // 以 part 全文校正该段；前面步骤的文本保留。最终 assistant_message 会替换前端草稿。
    turn.partText = full
    turn.text = `${prefix}${full}`.slice(0, MAX_CHAT_TEXT_CHARS)
  }

  private handleReasoningStarted(data: Record<string, unknown>): void {
    if (this.ctx.getActiveTurn() === null) return
    const key = this.reasoningKey(data)
    if (key === undefined) return
    this.beginReasoning(key)
  }

  private handleReasoningDelta(data: Record<string, unknown>): void {
    if (this.ctx.getActiveTurn() === null) return
    const delta = stringField(data.delta)
    if (delta === undefined) return
    const text = delta.slice(0, MAX_CHAT_DELTA_CHARS)
    if (text.length === 0) return
    const key = this.reasoningKey(data)
    if (key === undefined) {
      this.ctx.emit({ type: 'reasoning_delta', text })
      return
    }
    const block =
      this.reasoningBlock !== null && this.reasoningBlock.blockId === key
        ? this.reasoningBlock
        : this.beginReasoning(key)
    block.hadDelta = true
    this.ctx.emit({ type: 'reasoning_delta', text, blockId: block.blockId })
  }

  private handleReasoningEnded(data: Record<string, unknown>): void {
    if (this.ctx.getActiveTurn() === null) return
    const key = this.reasoningKey(data)
    const block = this.reasoningBlock
    if (block === null) return
    if (key !== undefined && block.blockId !== key) return
    const full = stringField(data.text)
    if (!block.hadDelta && full !== undefined && full.length > 0) {
      block.hadDelta = true
      this.ctx.emit({
        type: 'reasoning_delta',
        text: full.slice(0, MAX_CHAT_DELTA_CHARS),
        blockId: block.blockId,
      })
    }
    this.finishReasoning()
  }

  private handleToolInputStarted(data: Record<string, unknown>, parentId?: string): void {
    const turn = this.ctx.getActiveTurn()
    const id = stringField(data.id)
    const name = stringField(data.name)
    if (turn === null || id === undefined || name === undefined) return
    this.toolNames.set(id, name)
    if (!this.toolStartedAt.has(id)) this.toolStartedAt.set(id, Date.now())
    this.ctx.emit({
      type: 'tool_call',
      id,
      name,
      status: 'started',
      summary: summariseTool(name, undefined),
      ...(parentId !== undefined ? { parentId } : {}),
    })
  }

  private handleToolCalled(data: Record<string, unknown>, parentId?: string): void {
    const turn = this.ctx.getActiveTurn()
    const id = stringField(data.id)
    if (turn === null || id === undefined) return
    const name = this.toolNames.get(id) ?? 'tool'
    const input = data.input
    this.toolInputs.set(id, input)
    if (!this.toolStartedAt.has(id)) this.toolStartedAt.set(id, Date.now())
    const presentation = toolPresentation(name, input)
    if (parentId === undefined && isSubagentTool(name)) {
      const childSession = isRecord(input) ? stringField(input.sessionID) : undefined
      if (childSession !== undefined) this.bindChild(id, childSession)
    }
    const childRef = this.childRefFor(id)
    this.ctx.emit({
      type: 'tool_call',
      id,
      name,
      status: 'running',
      summary: summariseTool(name, input),
      ...(input !== undefined ? { input: truncate(JSON.stringify(input), MAX_CHAT_TEXT_CHARS) } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(childRef !== undefined ? { childRef } : {}),
    })
    if (parentId === undefined && name.toLowerCase() === 'todowrite') {
      this.emitTodo(todoItemsOf(isRecord(input) ? input.todos : undefined))
    }
  }

  private handleToolProgress(data: Record<string, unknown>, parentId?: string): void {
    const turn = this.ctx.getActiveTurn()
    const id = stringField(data.id)
    if (turn === null || id === undefined) return
    const metadata = isRecord(data.metadata) ? data.metadata : {}
    const childSession = stringField(metadata.sessionID)
    if (parentId === undefined && childSession !== undefined) this.bindChild(id, childSession)
    const shellID = stringField(metadata.shellID)
    if (parentId === undefined && shellID !== undefined) {
      this.ctx.shellPoller.startShellPoll(id, shellID)
    }
  }

  private handleToolFinished(
    data: Record<string, unknown>,
    status: ChatToolStatus,
    parentId?: string,
  ): void {
    const turn = this.ctx.getActiveTurn()
    const id = stringField(data.id)
    if (turn === null || id === undefined) return
    const name = this.toolNames.get(id) ?? 'tool'
    const input = this.toolInputs.get(id)
    const metadata = data.metadata
    const output = toolOutputOf(data)
    const presentation = toolPresentation(name, input, metadata)
    const startedAt = this.toolStartedAt.get(id)
    const durationMs =
      startedAt !== undefined ? Math.max(0, Math.floor(Date.now() - startedAt)) : undefined
    this.toolStartedAt.delete(id)
    this.ctx.shellPoller.stopShellPoll(id)
    const childSession = isRecord(metadata) ? stringField(metadata.sessionID) : undefined
    if (parentId === undefined && childSession !== undefined) this.bindChild(id, childSession)
    const childRef = this.childRefFor(id)
    if (parentId === undefined && isRecord(metadata)) {
      this.emitTodo(todoItemsOf(metadata.todos))
    }
    this.ctx.emit({
      type: 'tool_call',
      id,
      name,
      status,
      summary: summariseTool(name, input),
      ...(output !== undefined ? { output } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(childRef !== undefined ? { childRef } : {}),
    })
    if (parentId === undefined && status === 'succeeded') this.emitDiffs(diffFiles(metadata))
  }

  private childRefFor(toolId: string): string | undefined {
    for (const [childSession, parentId] of this.childParents) {
      if (parentId === toolId) return childSession
    }
    return undefined
  }

  /** 把子会话绑定到父工具调用，并在父卡上补发一次带 childRef 的更新。 */
  private bindChild(parentId: string, childSession: string): void {
    const rootSessionId = this.ctx.getSessionId()
    if (rootSessionId === null || childSession === rootSessionId) return
    const existing = this.childParents.get(childSession)
    this.childParents.set(childSession, parentId)
    if (existing === parentId) return
    const name = this.toolNames.get(parentId) ?? 'subagent'
    const input = this.toolInputs.get(parentId)
    const presentation = toolPresentation(name, input)
    this.ctx.emit({
      type: 'tool_call',
      id: parentId,
      name,
      status: 'running',
      summary: summariseTool(name, input),
      ...(input !== undefined ? { input: truncate(JSON.stringify(input), MAX_CHAT_TEXT_CHARS) } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
      childRef: childSession,
    })
  }

  private handleDiffEvent(data: Record<string, unknown>): void {
    const direct = diffFiles(data)
    if (direct.length > 0) {
      this.emitDiffs(direct)
      return
    }
    const nested = diffFiles(data.diff)
    if (nested.length > 0) this.emitDiffs(nested)
  }

  emitDiffs(files: readonly OpencodeFileDiff[]): void {
    for (const file of files) {
      const patch = file.patch !== undefined ? file.patch.slice(0, MAX_CHAT_TEXT_CHARS) : undefined
      const key = `${file.file}\u0000${file.additions ?? 0}\u0000${file.deletions ?? 0}\u0000${patch?.slice(0, 64) ?? ''}`
      if (this.emittedDiffs.has(key)) continue
      this.emittedDiffs.add(key)
      this.ctx.emit({
        type: 'file_diff',
        path: file.file,
        added: file.additions ?? 0,
        removed: file.deletions ?? 0,
        ...(patch !== undefined ? { patch } : {}),
      })
    }
  }

  private handleSessionError(data: Record<string, unknown>): void {
    const turn = this.ctx.getActiveTurn()
    if (turn === null) return
    const message = this.errorMessageOf(data)
    const kind = /auth|unauthor|api[-_ ]?key|credential/i.test(message) ? 'auth' : 'engine'
    if (!turn.errorEmitted) {
      turn.errorEmitted = true
      this.ctx.emit({ type: 'error', kind, message: this.ctx.http.redactText(message) })
    }
    this.ctx.finishTurn('failed')
  }

  private handleExecutionFailed(data: Record<string, unknown>): void {
    const turn = this.ctx.getActiveTurn()
    if (turn === null) return
    const message = this.errorMessageOf(data)
    if (!turn.errorEmitted) {
      turn.errorEmitted = true
      this.ctx.emit({ type: 'error', kind: 'engine', message: this.ctx.http.redactText(message) })
    }
    this.ctx.finishTurn('failed')
  }

  private finishInterrupted(): void {
    const turn = this.ctx.getActiveTurn()
    if (turn === null) return
    if (turn.rejected) {
      this.ctx.finishTurn('failed', 'rejected')
      return
    }
    this.ctx.finishTurn('interrupted', 'user_interrupt')
  }

  private errorMessageOf(data: Record<string, unknown>): string {
    const error = data.error
    if (isRecord(error)) {
      const message = stringField(error.message)
      if (message !== undefined) return truncate(message, MAX_CHAT_TEXT_CHARS)
      if (isRecord(error.data)) {
        const nested = stringField(error.data.message)
        if (nested !== undefined) return truncate(nested, MAX_CHAT_TEXT_CHARS)
      }
    }
    const message = stringField(data.message)
    return message !== undefined ? truncate(message, MAX_CHAT_TEXT_CHARS) : 'OpenCode 执行失败'
  }
}
