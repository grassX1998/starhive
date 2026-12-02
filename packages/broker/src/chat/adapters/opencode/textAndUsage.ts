import {
  MAX_CHAT_DELTA_CHARS,
  MAX_CHAT_TEXT_CHARS,
  type ChatUsageState,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { numberField, stringField } from '../shared/parse.js'
import { setBounded } from './helpers.js'
import { modelRefOf, tokenUsageOf, usageTurnOf, type OpencodeModelRef } from './protocol.js'
import type { ActiveTurn, ReasoningBlock } from './types.js'

export interface OpencodeTextAndUsageContext {
  getActiveTurn: () => ActiveTurn | null
  getCurrentModel: () => OpencodeModelRef | null
  getCurrentAgent: () => string | null
  getPendingAgent: () => string | null
  setCurrentAgent: (agent: string) => void
  noteCurrentModel: (model: OpencodeModelRef, emit: boolean) => void
  modelLimitFor: (model: OpencodeModelRef | null) => number | undefined
  scheduleCatalogRefresh: () => void
  emit: (event: AdapterEvent) => void
}

/** 追踪 OpenCode 文本分片、思考块、步骤用量、子会话用量与压缩事件。 */
export class OpencodeTextAndUsageTracker {
  private readonly childStepModels = new Map<string, OpencodeModelRef>()
  private readonly childSessionModels = new Map<string, OpencodeModelRef>()
  private stepModel: OpencodeModelRef | null = null
  private lastUsageTokens: number | null = null
  private reasoningBlock: ReasoningBlock | null = null

  constructor(private readonly ctx: OpencodeTextAndUsageContext) {}

  clear(): void {
    this.childStepModels.clear()
    this.childSessionModels.clear()
    this.stepModel = null
    this.lastUsageTokens = null
    this.reasoningBlock = null
  }

  deleteChildStepModel(childSessionId: string): void {
    this.childStepModels.delete(childSessionId)
  }

  noteChildSessionModel(sessionID: string, model: OpencodeModelRef): void {
    setBounded(this.childSessionModels, sessionID, model)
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

  handleStepStarted(data: Record<string, unknown>): void {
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

  handleStepFinished(data: Record<string, unknown>): void {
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

  handleChildStepStarted(sessionID: string, data: Record<string, unknown>): void {
    const model = modelRefOf(data.model)
    if (model === undefined) return
    setBounded(this.childStepModels, sessionID, model)
    setBounded(this.childSessionModels, sessionID, model)
  }

  handleChildStepFinished(sessionID: string, data: Record<string, unknown>): void {
    const tokens = tokenUsageOf(data.tokens)
    if (tokens === undefined || tokens.total === 0) return
    const model =
      modelRefOf(data.model) ??
      this.childStepModels.get(sessionID) ??
      this.childSessionModels.get(sessionID) ??
      this.ctx.getCurrentModel()
    this.ctx.emit({
      type: 'usage',
      turn: usageTurnOf(tokens),
      ...(model !== null ? { model: model.id.slice(0, 200) } : {}),
    })
  }

  handleCompaction(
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

  resetTextPart(): void {
    const turn = this.ctx.getActiveTurn()
    if (turn === null) return
    turn.partStart = turn.text.length
    turn.partText = ''
  }

  handleTextDelta(data: Record<string, unknown>): void {
    const turn = this.ctx.getActiveTurn()
    const delta = stringField(data.delta)
    if (turn === null || delta === undefined) return
    const text = delta.slice(0, MAX_CHAT_DELTA_CHARS)
    if (text.length === 0) return
    this.ensureTextPartBreak(turn)
    turn.partText += text
    turn.text += text
    this.ctx.emit({ type: 'text_delta', text })
  }

  handleTextEnded(data: Record<string, unknown>): void {
    const turn = this.ctx.getActiveTurn()
    const full = stringField(data.text)
    if (turn === null || full === undefined) return
    if (full.length > 0) this.ensureTextPartBreak(turn)
    const prefix = turn.text.slice(0, turn.partStart)
    if (full.startsWith(turn.partText)) {
      const rest = full.slice(turn.partText.length)
      if (rest.length > 0) {
        this.ctx.emit({ type: 'text_delta', text: rest.slice(0, MAX_CHAT_DELTA_CHARS) })
      }
    }
    turn.partText = full
    turn.text = `${prefix}${full}`.slice(0, MAX_CHAT_TEXT_CHARS)
  }

  handleReasoningStarted(data: Record<string, unknown>): void {
    if (this.ctx.getActiveTurn() === null) return
    const key = this.reasoningKey(data)
    if (key === undefined) return
    this.beginReasoning(key)
  }

  handleReasoningDelta(data: Record<string, unknown>): void {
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

  handleReasoningEnded(data: Record<string, unknown>): void {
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

  private ensureTextPartBreak(turn: ActiveTurn): void {
    if (turn.partText.length > 0 || turn.text.length === 0) return
    const separator = turn.text.endsWith('\n\n')
      ? ''
      : turn.text.endsWith('\n')
        ? '\n'
        : '\n\n'
    if (separator.length === 0) return
    turn.text += separator
    turn.partStart = turn.text.length
    this.ctx.emit({ type: 'text_delta', text: separator })
  }
}
