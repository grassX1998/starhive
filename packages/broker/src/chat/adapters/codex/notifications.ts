import type { ChatToolDetail } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { classifyAdapterError } from '../shared/errors.js'
import { isRecord } from '../shared/parse.js'
import type { AdapterPendingQueue } from '../shared/pendingQueue.js'
import {
  buildCodexTurnUsageEvent,
  parseCodexTokenUsage,
  type CodexTokenBucket,
  type CodexTokenUsageParsed,
} from './helpers.js'
import type { CodexInteractionStore } from './interactions.js'
import { mapCodexItem } from './items.js'
import {
  extractErrorMessage,
  extractTurnError,
  parseCodexPlanUpdate,
} from './protocol.js'
import type { CodexSubagentUsageTracker } from './subagents.js'
import type { CodexTitleGenerator } from './title.js'

export interface CodexActiveToolRecord {
  id: string
  name: string
  summary: string
  kind?: string
  detail?: ChatToolDetail
  input?: string
  startedAt: number
}

export interface CodexNotificationHost {
  readonly subagents: CodexSubagentUsageTracker
  readonly interactions: CodexInteractionStore
  readonly titles: CodexTitleGenerator
  readonly pendingQueue: AdapterPendingQueue
  readonly itemStartedAt: Map<string, number>
  readonly activeTools?: Map<string, CodexActiveToolRecord>
  readonly toolOutputCursors: Map<string, number>
  readonly finishedTurnIds: Set<string>

  getThreadId(): string | undefined
  getModel(): string | undefined
  getFirstUserPrompt(): string | undefined
  getActiveTurnId(): string | undefined
  setActiveTurnId(turnId: string | undefined): void
  isClosed(): boolean
  isExitEmitted(): boolean
  getInterruptingForSend(): boolean
  setInterruptingForSend(value: boolean): void
  getAutoDrainPaused(): boolean
  setAutoDrainPaused(value: boolean): void

  getFinalAssistantText(): string
  setFinalAssistantText(value: string): void
  getDeltaText(): string
  appendDeltaText(delta: string): void
  resetDeltaText(): void
  getLastError(): string | undefined
  setLastError(value: string | undefined): void
  getCommittedTotalUsage(): CodexTokenBucket | null
  setCommittedTotalUsage(value: CodexTokenBucket | null): void
  getPendingTurnUsage(): CodexTokenUsageParsed | null
  setPendingTurnUsage(value: CodexTokenUsageParsed | null): void
  resetTurnCompaction(): void

  markTurnStarted(turnId: string): void
  pushReasoningDelta(delta: string): void
  flushReasoning(): void
  emitCompactionStarted(): void
  emitCompactionCompleted(): void
  drainNextQueued(): Promise<void>
  emitEvent(event: AdapterEvent): void
  redact(text: string): string
}

/** 处理 codex app-server 下行的各类 JSON-RPC notification，驱动主线程/子线程事件流。 */
export function handleCodexNotification(
  host: CodexNotificationHost,
  method: string,
  params: unknown,
): void {
  const record = isRecord(params) ? params : {}
  const notifThreadId =
    typeof record.threadId === 'string' && record.threadId.length > 0
      ? record.threadId
      : method === 'thread/started' &&
          isRecord(record.thread) &&
          typeof record.thread.id === 'string' &&
          record.thread.id.length > 0
        ? record.thread.id
        : undefined
  const threadId = host.getThreadId()
  const isChildThread =
    notifThreadId !== undefined && threadId !== undefined && notifThreadId !== threadId

  if (host.titles.handleNotification(notifThreadId, method, record)) return
  if (isChildThread) {
    host.subagents.handleNotification(notifThreadId, method, record)
    return
  }

  const notifiedTurnId =
    typeof record.turnId === 'string' && record.turnId.length > 0
      ? record.turnId
      : isRecord(record.turn) && typeof record.turn.id === 'string'
        ? record.turn.id
        : undefined
  if (notifiedTurnId !== undefined) {
    if (!host.finishedTurnIds.has(notifiedTurnId)) host.setActiveTurnId(notifiedTurnId)
    host.markTurnStarted(notifiedTurnId)
  }

  switch (method) {
    case 'item/agentMessage/delta':
      host.flushReasoning()
      if (typeof record.delta === 'string' && record.delta.length > 0) {
        host.appendDeltaText(record.delta)
        host.emitEvent({ type: 'text_delta', text: record.delta })
      }
      return
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta':
      if (typeof record.delta === 'string' && record.delta.length > 0) {
        host.pushReasoningDelta(record.delta)
      }
      return
    case 'item/started':
    case 'item/completed': {
      const completed = method === 'item/completed'
      const rawItem = isRecord(record.item) ? record.item : null
      const itemType = rawItem !== null && typeof rawItem.type === 'string' ? rawItem.type : ''
      const itemId = rawItem !== null && typeof rawItem.id === 'string' ? rawItem.id : ''
      if (itemType !== 'reasoning') host.flushReasoning()
      let durationMs: number | undefined
      let startedAtMs: number | undefined
      if (itemId.length > 0) {
        if (!completed) {
          host.itemStartedAt.set(itemId, Date.now())
        } else {
          startedAtMs = host.itemStartedAt.get(itemId)
          host.itemStartedAt.delete(itemId)
          host.toolOutputCursors.delete(itemId)
          if (startedAtMs !== undefined) durationMs = Math.max(0, Date.now() - startedAtMs)
        }
      }
      host.subagents.trackCollabItem(record, completed)
      host.subagents.trackSubagentActivity(record, completed)
      const mapped = mapCodexItem(record, completed, {
        ...(durationMs !== undefined ? { durationMs } : {}),
      })
      if (mapped.compaction === 'started') host.emitCompactionStarted()
      else if (mapped.compaction === 'completed') host.emitCompactionCompleted()
      if (mapped.finalAssistantText !== undefined) {
        host.setFinalAssistantText(mapped.finalAssistantText)
      }
      for (const event of mapped.events) {
        let outEvent = event
        if (completed && event.type === 'tool_call' && event.status === 'running' && itemType === 'collabAgentToolCall') {
          outEvent = host.subagents.trackRunningCollabCard(event, record, startedAtMs ?? Date.now())
        } else if (itemType !== 'collabAgentToolCall' && event.type === 'tool_call') {
          if (event.status === 'started' || event.status === 'running') {
            host.activeTools?.set(event.id, {
              id: event.id,
              name: event.name,
              summary: event.summary,
              ...(event.kind !== undefined ? { kind: event.kind } : {}),
              ...(event.detail !== undefined ? { detail: event.detail } : {}),
              ...(event.input !== undefined ? { input: event.input } : {}),
              startedAt: startedAtMs ?? Date.now(),
            })
          } else {
            host.activeTools?.delete(event.id)
          }
        }
        host.emitEvent(outEvent)
      }
      return
    }
    case 'item/commandExecution/outputDelta': {
      const itemId = typeof record.itemId === 'string' ? record.itemId : ''
      const rawDelta = typeof record.delta === 'string' ? record.delta : ''
      if (itemId.length === 0 || rawDelta.length === 0) return
      const text = host.redact(rawDelta)
      const cursor = host.toolOutputCursors.get(itemId) ?? 0
      host.toolOutputCursors.set(itemId, cursor + Buffer.byteLength(text, 'utf8'))
      host.emitEvent({ type: 'tool_output', id: itemId, cursor, text })
      return
    }
    case 'thread/name/updated':
      host.titles.noteNativeTitle(record.threadName)
      return
    case 'thread/compacted':
      host.emitCompactionCompleted()
      return
    case 'turn/completed':
      handleCodexTurnCompleted(host, record)
      return
    case 'turn/plan/updated': {
      const items = parseCodexPlanUpdate(record)
      if (items !== null) host.emitEvent({ type: 'todo', items })
      return
    }
    case 'thread/tokenUsage/updated': {
      const parsed = parseCodexTokenUsage(record)
      if (parsed === null) return
      host.setPendingTurnUsage(parsed)
      const usedTokens = (parsed.last ?? parsed.total)?.totalTokens
      if (usedTokens !== undefined || parsed.limitTokens !== undefined) {
        const model = host.getModel()
        host.emitEvent({
          type: 'usage',
          context: {
            usedTokens: usedTokens ?? 0,
            ...(parsed.limitTokens !== undefined ? { limitTokens: parsed.limitTokens } : {}),
          },
          ...(model !== undefined ? { model } : {}),
        })
      }
      return
    }
    case 'serverRequest/resolved':
      host.interactions.onServerRequestResolved(record)
      return
    case 'error': {
      const rawMessage = extractErrorMessage(record)
      host.setLastError(rawMessage)
      if (record.willRetry === true) {
        const redacted = rawMessage !== undefined ? host.redact(rawMessage).trim() : ''
        const detail = redacted.length > 0 ? `：${redacted}` : ''
        const isCapacity =
          /at capacity|overloaded|rate[ _-]?limit|too many requests|\b429\b|\b503\b|\b529\b/i.test(
            redacted,
          )
        const hint = isCapacity ? '（上游模型满载，若持续等待可中断并切换其他模型）' : ''
        host.emitEvent({
          type: 'notice',
          level: 'warn',
          code: isCapacity ? 'codex_capacity_retrying' : 'codex_retrying',
          message: `Codex 正在重试请求${detail}${hint}`,
        })
      }
      return
    }
    default:
      return
  }
}

/** 处理 codex `turn/completed`：结算本轮用量、对账子代理、输出最终助手消息并推进排队发送。 */
export function handleCodexTurnCompleted(
  host: CodexNotificationHost,
  params: Record<string, unknown>,
): void {
  host.flushReasoning()
  const turn = isRecord(params.turn) ? params.turn : {}
  const turnId =
    typeof turn.id === 'string' && turn.id.length > 0 ? turn.id : (host.getActiveTurnId() ?? '')
  const status = typeof turn.status === 'string' ? turn.status : 'failed'
  const state: 'completed' | 'interrupted' | 'failed' =
    status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed'

  if (state === 'failed') {
    const message = extractTurnError(turn) ?? host.getLastError() ?? 'codex 本轮生成失败'
    host.emitEvent({
      type: 'error',
      kind: classifyAdapterError(message),
      message: host.redact(message),
    })
  }

  const pendingTurnUsage = host.getPendingTurnUsage()
  if (pendingTurnUsage !== null) {
    const { event, nextCommitted } = buildCodexTurnUsageEvent(
      pendingTurnUsage,
      host.getCommittedTotalUsage(),
      host.getModel(),
    )
    if (event !== undefined) host.emitEvent(event)
    host.setCommittedTotalUsage(nextCommitted)
    host.setPendingTurnUsage(null)
  }

  if (host.subagents.hasKnownChildren()) {
    host.subagents.reconcileAll()
  }

  reconcileCodexActiveTools(host, state)

  const finalText =
    host.getFinalAssistantText().length > 0 ? host.getFinalAssistantText() : host.getDeltaText()
  if (finalText.length > 0) {
    host.emitEvent({ type: 'assistant_message', text: finalText })
  }
  const finished: AdapterEvent = {
    type: 'turn_finished',
    turnId,
    state,
    ...(state === 'interrupted' ? { reason: 'user_interrupt' as const } : {}),
  }
  host.emitEvent(finished)
  if (turnId.length > 0) host.finishedTurnIds.add(turnId)
  host.setActiveTurnId(undefined)
  host.setFinalAssistantText('')
  host.resetDeltaText()
  host.setLastError(undefined)
  host.itemStartedAt.clear()
  host.activeTools?.clear()
  host.toolOutputCursors.clear()
  host.resetTurnCompaction()

  if (state === 'completed') {
    host.titles.scheduleFallbackIfNeeded(host.getFirstUserPrompt(), finalText)
  }

  if (host.isClosed() || host.isExitEmitted() || host.pendingQueue.isEmpty()) {
    host.setInterruptingForSend(false)
    return
  }
  if (state === 'completed' && !host.getAutoDrainPaused()) {
    host.setInterruptingForSend(false)
    void host.drainNextQueued()
    return
  }
  if (state === 'interrupted' && host.getInterruptingForSend()) {
    host.setInterruptingForSend(false)
    if (host.pendingQueue.peek()?.delivery === 'interrupt') {
      void host.drainNextQueued()
    }
    return
  }
  if (state === 'failed') {
    host.setInterruptingForSend(false)
    host.setAutoDrainPaused(true)
  }
}

/** Turn 结束时对未收到 `item/completed` 的主线程非 collab 工具补发终态（不触碰子代理卡片）。 */
export function reconcileCodexActiveTools(
  host: Pick<CodexNotificationHost, 'activeTools' | 'emitEvent'>,
  turnState: 'completed' | 'interrupted' | 'failed',
): void {
  const activeTools = host.activeTools
  if (activeTools === undefined || activeTools.size === 0) return
  const status = turnState === 'interrupted' ? 'cancelled' : 'failed'
  const now = Date.now()
  for (const record of activeTools.values()) {
    host.emitEvent({
      type: 'tool_call',
      id: record.id,
      name: record.name,
      status,
      summary: record.summary,
      output: '本轮已结束，未收到工具完成回执',
      ...(record.kind !== undefined ? { kind: record.kind } : {}),
      ...(record.detail !== undefined ? { detail: record.detail } : {}),
      ...(record.input !== undefined ? { input: record.input } : {}),
      durationMs: Math.max(0, now - record.startedAt),
    })
  }
  activeTools.clear()
}

/** 引擎退出时对仍活跃的主线程非 collab 工具统一补发 failed 终态。 */
export function failRunningCodexTools(
  activeTools: Map<string, CodexActiveToolRecord>,
  output: string,
  emitEvent: (event: AdapterEvent) => void,
): void {
  if (activeTools.size === 0) return
  const now = Date.now()
  for (const record of activeTools.values()) {
    emitEvent({
      type: 'tool_call',
      id: record.id,
      name: record.name,
      status: 'failed',
      summary: record.summary,
      output,
      ...(record.kind !== undefined ? { kind: record.kind } : {}),
      ...(record.detail !== undefined ? { detail: record.detail } : {}),
      ...(record.input !== undefined ? { input: record.input } : {}),
      durationMs: Math.max(0, now - record.startedAt),
    })
  }
  activeTools.clear()
}
