import {
  MAX_CHAT_TEXT_CHARS,
  type ChatTodoItem,
  type ChatToolStatus,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { isRecord, stringField, truncateText } from '../shared/parse.js'
import {
  diffFiles,
  extractSubagentSessionFromInput,
  extractSubagentSessionFromMetadata,
  extractSubagentSessionFromOutput,
  isSubagentTool,
  summariseTool,
  todoItemsOf,
  toolOutputOf,
  toolPresentation,
  type OpencodeFileDiff,
} from './protocol.js'
import type { OpencodeShellPoller } from './shellPoller.js'
import type { OpencodeSubagentTracker } from './subagents.js'
import type { ActiveTurn } from './types.js'

export interface OpencodeToolTrackerContext {
  shellPoller: OpencodeShellPoller
  subagents: OpencodeSubagentTracker
  getActiveTurn: () => ActiveTurn | null
  emitTodo: (items: ChatTodoItem[] | undefined) => void
  emit: (event: AdapterEvent) => void
}

/** OpenCode 工具调用生命周期与文件 diff 状态跟踪器。 */
export class OpencodeToolTracker {
  private readonly toolNames = new Map<string, string>()
  private readonly toolInputs = new Map<string, unknown>()
  private readonly toolParents = new Map<string, string>()
  private readonly toolStartedAt = new Map<string, number>()
  private readonly emittedDiffs = new Set<string>()

  constructor(private readonly ctx: OpencodeToolTrackerContext) {}

  getToolMeta(toolId: string): { name?: string; input: unknown; startedAt?: number } {
    const name = this.toolNames.get(toolId)
    const startedAt = this.toolStartedAt.get(toolId)
    return {
      ...(name !== undefined ? { name } : {}),
      input: this.toolInputs.get(toolId),
      ...(startedAt !== undefined ? { startedAt } : {}),
    }
  }

  setToolMeta(toolId: string, name: string, input: unknown, startedAt: number): void {
    this.toolNames.set(toolId, name)
    this.toolInputs.set(toolId, input)
    this.toolStartedAt.set(toolId, startedAt)
  }

  deleteToolMeta(toolId: string): void {
    this.toolNames.delete(toolId)
    this.toolInputs.delete(toolId)
    this.toolStartedAt.delete(toolId)
    this.toolParents.delete(toolId)
  }

  clearChildToolsOfParent(parentId: string): void {
    for (const [childToolId, parent] of [...this.toolParents]) {
      if (parent === parentId) {
        this.toolParents.delete(childToolId)
        this.toolNames.delete(childToolId)
        this.toolInputs.delete(childToolId)
        this.toolStartedAt.delete(childToolId)
      }
    }
  }

  hasPendingUnboundSubagentTool(childRefFor: (toolId: string) => string | undefined): boolean {
    for (const [toolId, name] of this.toolNames) {
      if (this.toolParents.has(toolId)) continue
      if (!isSubagentTool(name)) continue
      if (childRefFor(toolId) === undefined) return true
    }
    return false
  }

  resetTurnToolState(): void {
    const keepIds = new Set<string>(this.ctx.subagents.activeBackgroundParentIds())
    for (const [toolId, parentId] of this.toolParents) {
      if (this.ctx.subagents.hasBackgroundParent(parentId)) keepIds.add(toolId)
    }
    const prune = (map: Map<string, unknown>): void => {
      for (const id of [...map.keys()]) {
        if (!keepIds.has(id)) map.delete(id)
      }
    }
    prune(this.toolNames)
    prune(this.toolInputs)
    prune(this.toolStartedAt)
    prune(this.toolParents)
  }

  clear(): void {
    this.toolNames.clear()
    this.toolInputs.clear()
    this.toolParents.clear()
    this.toolStartedAt.clear()
    this.emittedDiffs.clear()
  }

  private canAcceptToolEvent(parentId?: string): boolean {
    if (this.ctx.getActiveTurn() !== null) return true
    return parentId !== undefined && this.ctx.subagents.hasBackgroundParent(parentId)
  }

  handleToolInputStarted(data: Record<string, unknown>, parentId?: string): void {
    const id = stringField(data.id)
    const name = stringField(data.name)
    if (!this.canAcceptToolEvent(parentId) || id === undefined || name === undefined) return
    this.toolNames.set(id, name)
    if (parentId !== undefined) this.toolParents.set(id, parentId)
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

  handleToolCalled(data: Record<string, unknown>, parentId?: string): void {
    const id = stringField(data.id)
    if (!this.canAcceptToolEvent(parentId) || id === undefined) return
    const name = this.toolNames.get(id) ?? 'tool'
    const input = data.input
    this.toolInputs.set(id, input)
    if (parentId !== undefined) this.toolParents.set(id, parentId)
    if (!this.toolStartedAt.has(id)) this.toolStartedAt.set(id, Date.now())
    const presentation = toolPresentation(name, input)
    if (parentId === undefined && isSubagentTool(name)) {
      const childSession = extractSubagentSessionFromInput(input)
      if (childSession !== undefined) this.ctx.subagents.bindChild(id, childSession)
    }
    const childRef = this.ctx.subagents.childRefFor(id)
    this.ctx.emit({
      type: 'tool_call',
      id,
      name,
      status: 'running',
      summary: summariseTool(name, input),
      ...(input !== undefined
        ? { input: truncateText(JSON.stringify(input), MAX_CHAT_TEXT_CHARS) }
        : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(childRef !== undefined ? { childRef } : {}),
    })
    if (parentId === undefined && name.toLowerCase() === 'todowrite') {
      this.ctx.emitTodo(todoItemsOf(isRecord(input) ? input.todos : undefined))
    }
  }

  handleToolProgress(data: Record<string, unknown>, parentId?: string): void {
    const id = stringField(data.id)
    if (!this.canAcceptToolEvent(parentId) || id === undefined) return
    const metadata = isRecord(data.metadata) ? data.metadata : {}
    const childSession = extractSubagentSessionFromMetadata(metadata)
    if (parentId === undefined && childSession !== undefined) {
      this.ctx.subagents.bindChild(id, childSession)
    }
    const shellID = stringField(metadata.shellID)
    if (parentId === undefined && shellID !== undefined) {
      this.ctx.shellPoller.startShellPoll(id, shellID)
    }
  }

  handleToolFinished(
    data: Record<string, unknown>,
    status: ChatToolStatus,
    parentId?: string,
  ): void {
    const id = stringField(data.id)
    if (!this.canAcceptToolEvent(parentId) || id === undefined) return
    const name = this.toolNames.get(id) ?? 'tool'
    const input = this.toolInputs.get(id)
    const metadata = data.metadata
    const output = toolOutputOf(data)
    const presentation = toolPresentation(name, input, metadata)
    const startedAt = this.toolStartedAt.get(id)
    const durationMs =
      startedAt !== undefined ? Math.max(0, Math.floor(Date.now() - startedAt)) : undefined
    this.ctx.shellPoller.stopShellPoll(id)
    const childSession =
      extractSubagentSessionFromMetadata(metadata) ??
      (parentId === undefined && isSubagentTool(name)
        ? (extractSubagentSessionFromOutput(output) ?? extractSubagentSessionFromInput(input))
        : undefined)
    const boundNow =
      parentId === undefined && childSession !== undefined
        ? this.ctx.subagents.bindChild(id, childSession)
        : false
    const childRef = this.ctx.subagents.childRefFor(id)
    if (parentId === undefined && isRecord(metadata)) {
      this.ctx.emitTodo(todoItemsOf(metadata.todos))
    }

    if (
      parentId === undefined &&
      this.ctx.subagents.handleRootSubagentFinished({
        id,
        name,
        input,
        metadata,
        output,
        status,
        startedAt,
        childRef,
        boundNow,
      })
    ) {
      return
    }

    this.toolStartedAt.delete(id)
    this.toolParents.delete(id)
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

  handleDiffEvent(data: Record<string, unknown>): void {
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
}
