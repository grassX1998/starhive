import type { ChatTodoItem } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { classifyAdapterError } from '../shared/errors.js'
import { isRecord, stringField } from '../shared/parse.js'
import { normalizeOpencodeSessionTitle } from './helpers.js'
import type { OpencodeHttpClient } from './httpClient.js'
import type { OpencodeInteractionManager } from './interactions.js'
import {
  extractOpencodeErrorMessage,
  modelRefOf,
  type OpencodeFileDiff,
  type OpencodeModelRef,
} from './protocol.js'
import type { OpencodeShellPoller } from './shellPoller.js'
import { OpencodeSubagentTracker } from './subagents.js'
import { OpencodeTextAndUsageTracker } from './textAndUsage.js'
import { OpencodeToolTracker } from './toolEvents.js'
import { CATALOG_SIGNAL_EVENTS, type ActiveTurn } from './types.js'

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
  noteSessionTitle: (title: string) => void
  modelLimitFor: (model: OpencodeModelRef | null) => number | undefined
  scheduleCatalogRefresh: () => void
  loadModelLimits: () => Promise<void>
  onBackgroundSubagentsChanged?: () => void
  emit: (event: AdapterEvent) => void
}

/** OpenCode SSE 原生事件到 AdapterEvent 的转换与思考/子会话/步骤用量状态路由。 */
export class OpencodeEventRouter {
  private readonly subagents: OpencodeSubagentTracker
  private readonly tools: OpencodeToolTracker
  private readonly textAndUsage: OpencodeTextAndUsageTracker

  constructor(private readonly ctx: OpencodeEventRouterContext) {
    this.textAndUsage = new OpencodeTextAndUsageTracker({
      getActiveTurn: ctx.getActiveTurn,
      getCurrentModel: ctx.getCurrentModel,
      getCurrentAgent: ctx.getCurrentAgent,
      getPendingAgent: ctx.getPendingAgent,
      setCurrentAgent: ctx.setCurrentAgent,
      noteCurrentModel: ctx.noteCurrentModel,
      modelLimitFor: ctx.modelLimitFor,
      scheduleCatalogRefresh: ctx.scheduleCatalogRefresh,
      emit: ctx.emit,
    })
    this.subagents = new OpencodeSubagentTracker({
      http: ctx.http,
      getSessionId: ctx.getSessionId,
      getToolMeta: toolId => this.tools.getToolMeta(toolId),
      setToolMeta: (toolId, name, input, startedAt) =>
        this.tools.setToolMeta(toolId, name, input, startedAt),
      deleteToolMeta: toolId => this.tools.deleteToolMeta(toolId),
      clearChildToolsOfParent: parentId => this.tools.clearChildToolsOfParent(parentId),
      hasPendingUnboundSubagentTool: childRefFor =>
        this.tools.hasPendingUnboundSubagentTool(childRefFor),
      ...(ctx.onBackgroundSubagentsChanged !== undefined
        ? { onBackgroundSubagentsChanged: ctx.onBackgroundSubagentsChanged }
        : {}),
      onChildFinished: childSessionId => {
        this.textAndUsage.deleteChildStepModel(childSessionId)
      },
      emit: ctx.emit,
    })
    this.tools = new OpencodeToolTracker({
      shellPoller: ctx.shellPoller,
      subagents: this.subagents,
      getActiveTurn: ctx.getActiveTurn,
      emitTodo: items => this.emitTodo(items),
      emit: ctx.emit,
    })
  }

  resetTurnToolState(): void {
    this.tools.resetTurnToolState()
  }

  clear(): void {
    this.tools.clear()
    this.textAndUsage.clear()
    this.subagents.clear()
  }

  emitDiffs(files: readonly OpencodeFileDiff[]): void {
    this.tools.emitDiffs(files)
  }

  discoverRunningChildren(raw: unknown): void {
    this.subagents.discoverRunningChildren(raw)
  }

  activeBackgroundSubagentChildIds(): string[] {
    return this.subagents.activeBackgroundChildIds()
  }

  findActiveSubagentChild(toolId: string, childRef?: string): string | undefined {
    return this.subagents.findActiveChildSession(toolId, childRef)
  }

  activeDescendantSubagentChildIds(rootChildId: string): string[] {
    return this.subagents.activeDescendantChildIds(rootChildId)
  }

  finishSubagentChild(
    childSessionId: string,
    outcome: 'succeeded' | 'failed' | 'interrupted',
    error?: string,
  ): void {
    this.subagents.finishChildSession(childSessionId, outcome, error)
  }

  async stopBackgroundTask(req: { toolId: string; childRef?: string }): Promise<boolean> {
    const childSessionId = this.subagents.findActiveChildSession(req.toolId, req.childRef)
    if (childSessionId !== undefined) {
      const targetIds = this.subagents.activeDescendantChildIds(childSessionId)
      const results = await Promise.all(
        targetIds.map(async id => {
          try {
            const res = await this.ctx.http.request(
              'POST',
              `/api/session/${encodeURIComponent(id)}/interrupt`,
              {},
            )
            return res.status >= 200 && res.status < 300
          } catch {
            return false
          }
        }),
      )
      if (!results.some(Boolean)) return false
      for (const id of targetIds) this.subagents.finishChildSession(id, 'interrupted', '子代理已停止')
      return true
    }
    const rootSessionId = this.ctx.getSessionId()
    if (this.ctx.shellPoller.hasExplicitShell(req.toolId) && rootSessionId !== null) {
      try {
        const res = await this.ctx.http.request(
          'POST',
          `/api/session/${encodeURIComponent(rootSessionId)}/interrupt`,
          {},
        )
        if (res.status < 200 || res.status >= 300) return false
      } catch {
        return false
      }
      return this.ctx.shellPoller.markShellStopped(req.toolId)
    }
    // 普通模型 bash 工具不中断整个主会话：仅停止轮询，交由 host 兜底判定解卡。
    this.ctx.shellPoller.stopShellPoll(req.toolId)
    return false
  }

  failActiveBackgroundSubagents(reason: string): void {
    for (const id of this.subagents.activeBackgroundChildIds()) {
      for (const desc of this.subagents.activeDescendantChildIds(id)) {
        this.subagents.finishChildSession(desc, 'interrupted', reason)
      }
    }
  }

  async interruptActiveBackgroundSubagents(timeoutMs = 800): Promise<void> {
    const activeChildren = this.subagents.activeBackgroundChildIds()
    if (activeChildren.length === 0) return
    const targets = new Set<string>()
    for (const id of activeChildren) {
      for (const desc of this.subagents.activeDescendantChildIds(id)) targets.add(desc)
    }
    await Promise.race([
      Promise.all(
        [...targets].map(id =>
          this.ctx.http
            .request('POST', `/api/session/${encodeURIComponent(id)}/interrupt`, {})
            .catch(() => undefined),
        ),
      ),
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  }

  reconcileBackgroundChild(
    childSessionId: string,
    state: 'idle' | 'error' | 'missing',
    lastText?: string,
  ): void {
    this.subagents.reconcileBackgroundChild(childSessionId, state, lastText)
  }

  finishReasoning(): void {
    this.textAndUsage.finishReasoning()
  }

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
        ? this.subagents.childParentFor(sessionID)
        : undefined

    if (CATALOG_SIGNAL_EVENTS.has(type)) {
      this.ctx.scheduleCatalogRefresh()
      if (type === 'model.updated' || type === 'provider.updated' || type === 'config.updated') {
        void this.ctx.loadModelLimits()
      }
    }

    if (type === 'session.created' || type === 'subagent.session.created') {
      this.subagents.handleSessionCreated(data)
      return
    }
    if (type === 'session.renamed') {
      const title = normalizeOpencodeSessionTitle(data.title)
      if (!fromRoot) {
        if (sessionID !== undefined && title !== undefined) {
          this.subagents.handleChildRenamed(sessionID, title)
        }
        return
      }
      if (title !== undefined) this.ctx.noteSessionTitle(title)
      return
    }
    if (type === 'session.model.selected') {
      const model = modelRefOf(data.model)
      if (!fromRoot) {
        if (sessionID !== undefined && model !== undefined) {
          this.textAndUsage.noteChildSessionModel(sessionID, model)
        }
        return
      }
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
      if (fromRoot) this.textAndUsage.handleCompaction('started', data)
      return
    }
    if (type === 'session.compaction.ended') {
      if (fromRoot) this.textAndUsage.handleCompaction('completed', data)
      return
    }
    if (type === 'session.compaction.failed') {
      if (fromRoot) this.textAndUsage.handleCompaction('failed', data)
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
      this.ctx.interactions.handlePermissionAsked(data)
      return
    }
    if (type === 'permission.replied') {
      this.ctx.interactions.handlePermissionReplied(data)
      return
    }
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
      if (!fromRoot) {
        if (sessionID !== undefined) {
          this.subagents.finishChildSession(sessionID, 'failed', extractOpencodeErrorMessage(data))
        }
        return
      }
      this.handleSessionError(data)
      return
    }
    if (type === 'session.idle') {
      if (!fromRoot) {
        if (sessionID !== undefined) this.subagents.handleChildIdle(sessionID)
        return
      }
      this.ctx.finishTurn('completed')
      return
    }
    if (type === 'session.status') {
      const status = isRecord(data.status) ? data.status : null
      const state =
        stringField(data.status) ?? (status !== null ? stringField(status.type) : undefined)
      if (!fromRoot) {
        if (sessionID !== undefined) {
          if (state === 'idle') this.subagents.handleChildIdle(sessionID)
          else if (state === 'busy' || state === 'running' || state === 'retry') {
            this.subagents.handleChildRunning(sessionID)
          }
        }
        return
      }
      if (state === 'idle') this.ctx.finishTurn('completed')
      else if (state === 'busy' || state === 'running' || state === 'retry') {
        if (this.ctx.getActiveTurn() === null) this.ctx.beginTurn()
      }
      return
    }

    if (!fromRoot) {
      this.handleChildEvent(type, data, sessionID, rootSessionId, childParent)
      return
    }

    this.handleRootEvent(type, data)
  }

  private handleChildEvent(
    type: string,
    data: Record<string, unknown>,
    sessionID: string | undefined,
    rootSessionId: string | null,
    childParent: string | undefined,
  ): void {
    if (sessionID !== undefined) {
      switch (type) {
        case 'session.step.started':
          this.subagents.handleChildRunning(sessionID)
          this.textAndUsage.handleChildStepStarted(sessionID, data)
          return
        case 'session.step.ended':
        case 'session.step.failed':
          this.textAndUsage.handleChildStepFinished(sessionID, data)
          return
        case 'session.execution.started':
          this.subagents.handleChildRunning(sessionID)
          return
        case 'session.execution.succeeded':
          this.subagents.finishChildSession(sessionID, 'succeeded')
          return
        case 'session.execution.failed':
          this.subagents.finishChildSession(sessionID, 'failed', extractOpencodeErrorMessage(data))
          return
        case 'session.execution.interrupted':
          this.subagents.finishChildSession(sessionID, 'interrupted', '子代理已停止')
          return
        case 'session.text.ended': {
          const full = stringField(data.text)
          if (full !== undefined && full.length > 0) this.subagents.noteChildText(sessionID, full)
          return
        }
        default:
          break
      }
    }
    if (
      sessionID !== undefined &&
      (type === 'session.tool.input.started' ||
        type === 'session.tool.called' ||
        type === 'session.tool.progress')
    ) {
      this.subagents.handleChildRunning(sessionID)
    }
    const resolvedChildParent =
      childParent ??
      (sessionID !== undefined && rootSessionId !== null && sessionID !== rootSessionId
        ? this.subagents.childParentFor(sessionID)
        : undefined)
    if (resolvedChildParent === undefined) return
    switch (type) {
      case 'session.tool.input.started':
        this.tools.handleToolInputStarted(data, resolvedChildParent)
        break
      case 'session.tool.called':
        this.tools.handleToolCalled(data, resolvedChildParent)
        if (sessionID !== undefined) this.subagents.noteChildToolActivity(sessionID)
        break
      case 'session.tool.progress':
        this.tools.handleToolProgress(data, resolvedChildParent)
        break
      case 'session.tool.success':
        this.tools.handleToolFinished(data, 'succeeded', resolvedChildParent)
        break
      case 'session.tool.failed':
        this.tools.handleToolFinished(data, 'failed', resolvedChildParent)
        break
      default:
        break
    }
  }

  private handleRootEvent(type: string, data: Record<string, unknown>): void {
    switch (type) {
      case 'session.step.started':
        if (this.ctx.getActiveTurn() === null) this.ctx.beginTurn()
        this.textAndUsage.handleStepStarted(data)
        this.textAndUsage.resetTextPart()
        break
      case 'session.step.ended':
      case 'session.step.failed':
        this.textAndUsage.handleStepFinished(data)
        break
      case 'session.text.started':
        this.textAndUsage.resetTextPart()
        break
      case 'session.text.delta':
        this.textAndUsage.handleTextDelta(data)
        break
      case 'session.text.ended':
        this.textAndUsage.handleTextEnded(data)
        break
      case 'session.reasoning.started':
        this.textAndUsage.handleReasoningStarted(data)
        break
      case 'session.reasoning.delta':
        this.textAndUsage.handleReasoningDelta(data)
        break
      case 'session.reasoning.ended':
        this.textAndUsage.handleReasoningEnded(data)
        break
      case 'session.tool.input.started':
        this.tools.handleToolInputStarted(data)
        break
      case 'session.tool.called':
        this.tools.handleToolCalled(data)
        break
      case 'session.tool.progress':
        this.tools.handleToolProgress(data)
        break
      case 'session.tool.success':
        this.tools.handleToolFinished(data, 'succeeded')
        break
      case 'session.tool.failed':
        this.tools.handleToolFinished(data, 'failed')
        break
      case 'session.diff':
        this.tools.handleDiffEvent(data)
        break
      case 'session.execution.succeeded':
        this.ctx.finishTurn('completed')
        break
      case 'session.execution.started':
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

  private emitTodo(items: ChatTodoItem[] | undefined): void {
    if (items === undefined || this.ctx.getActiveTurn() === null) return
    this.ctx.emit({ type: 'todo', items })
  }

  private handleSessionError(data: Record<string, unknown>): void {
    const turn = this.ctx.getActiveTurn()
    if (turn === null) return
    const message = extractOpencodeErrorMessage(data)
    const kind = classifyAdapterError(message)
    if (!turn.errorEmitted) {
      turn.errorEmitted = true
      this.ctx.emit({ type: 'error', kind, message: this.ctx.http.redactText(message) })
    }
    this.ctx.finishTurn('failed')
  }

  private handleExecutionFailed(data: Record<string, unknown>): void {
    const turn = this.ctx.getActiveTurn()
    if (turn === null) return
    const message = extractOpencodeErrorMessage(data)
    const kind = classifyAdapterError(message)
    if (!turn.errorEmitted) {
      turn.errorEmitted = true
      this.ctx.emit({ type: 'error', kind, message: this.ctx.http.redactText(message) })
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
}
