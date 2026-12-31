import {
  MAX_CHAT_TEXT_CHARS,
  isExplicitBgToolCall,
  isInteractiveQuestionToolName,
  isSubagentToolCall,
  type ChatAttachment,
  type ChatBlobRef,
  type ChatCatalogMcp,
  type ChatCatalogModel,
  type ChatCatalogResponse,
  type ChatMessage,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { buildFailedToolEvent, type AdapterApprovalEvent } from '../approvals.js'
import type { AdapterCatalog, AdapterEvent, EngineAdapter, EngineRuntime } from '../contracts.js'
import {
  chatPaths,
  type ChatAnchorEntry,
  type ChatMeta,
  type PersistHostMetaOptions,
  type ReconstructedChat,
} from '../log.js'
import { HostAnchorStore } from './anchors.js'
import { HostCatalogState } from './catalog.js'
import { nowIso } from './helpers.js'
import { HostPayloadOffloader } from './payloadOffload.js'
import { extractInlinePlanToolPayload, materializeInlinePlanDoc } from './planWatcher.js'

export interface HostAdapterEventContext {
  root: string
  chatId: string
  logger: Logger
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getAdapter: () => EngineAdapter | null
  getRuntime: () => EngineRuntime | null
  touchMeta: () => void
  persistMetaInBarrier: (options?: PersistHostMetaOptions) => Promise<void>
  record: (event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)) => Promise<void>
  runInWriteBarrier: <T>(action: () => Promise<T>) => Promise<T>
  maybeCompact: () => Promise<void>
  putBlobToChat: (
    bytes: Uint8Array,
    mime: string,
    source?: { seq?: number; requestId?: string },
  ) => Promise<ChatBlobRef>
  handleAdapterApproval: (approval: AdapterApprovalEvent) => Promise<void>
  expireByNativeRef: (nativeRef: string, note: string) => Promise<void>
  handleAdapterQuestion: (event: Extract<AdapterEvent, { type: 'question' }>) => Promise<void>
  expireQuestionByNativeRef: (nativeRef: string, note: string) => Promise<void>
  handleEngineExit: (code: number | null) => Promise<void>
  notifyMetaChanged?: () => void
  schedulePlanScan?: () => void
}

export interface PendingQueuedMessage {
  clientMessageId: string
  text: string
  attachments?: ChatAttachment[]
  /** 是否已在 adapter 推送的 `queue` 事件中出现过（用于识别取消/失败后从队列移除）。 */
  seenInQueue: boolean
}

/** 处理 adapter 输出事件，协调目录聚合、原生锚点与大载荷 blob 外置。 */
export class HostAdapterEventHandler {
  private readonly pendingQueuedMessages = new Map<string, PendingQueuedMessage>()
  private readonly catalogState: HostCatalogState
  private readonly anchorStore: HostAnchorStore
  private readonly offloader: HostPayloadOffloader

  constructor(private readonly ctx: HostAdapterEventContext) {
    this.catalogState = new HostCatalogState({
      logger: ctx.logger,
      getMeta: ctx.getMeta,
      getState: ctx.getState,
      getAdapter: ctx.getAdapter,
      getRuntime: ctx.getRuntime,
      record: ctx.record,
      onCatalogUpdated: () => this.anchorStore.refreshAndPublishMessageActions(),
    })
    this.anchorStore = new HostAnchorStore({
      root: ctx.root,
      chatId: ctx.chatId,
      getMeta: ctx.getMeta,
      getState: ctx.getState,
      hasCatalog: () => this.catalogState.hasCatalog(),
      currentFeatures: () => this.catalogState.currentFeatures(),
      ensureAdapterCatalog: () => this.catalogState.ensureAdapterCatalog(),
      flushPendingQueuedMessage: clientMessageId => this.flushPendingQueuedMessage(clientMessageId),
      hasPendingQueuedMessage: clientMessageId => this.pendingQueuedMessages.has(clientMessageId),
      record: ctx.record,
    })
    this.offloader = new HostPayloadOffloader({
      logger: ctx.logger,
      record: ctx.record,
      putBlobToChat: ctx.putBlobToChat,
    })
  }

  registerPendingQueuedMessage(entry: Omit<PendingQueuedMessage, 'seenInQueue'>): void {
    this.pendingQueuedMessages.set(entry.clientMessageId, { ...entry, seenInQueue: false })
  }

  getPendingQueuedMessage(clientMessageId: string): PendingQueuedMessage | undefined {
    return this.pendingQueuedMessages.get(clientMessageId)
  }

  updatePendingQueuedMessageText(clientMessageId: string, text: string): void {
    const existing = this.pendingQueuedMessages.get(clientMessageId)
    if (existing !== undefined) existing.text = text
  }

  deletePendingQueuedMessage(clientMessageId: string): void {
    this.pendingQueuedMessages.delete(clientMessageId)
  }

  async flushPendingQueuedMessage(clientMessageId: string): Promise<void> {
    const pending = this.pendingQueuedMessages.get(clientMessageId)
    if (pending === undefined) return
    this.pendingQueuedMessages.delete(clientMessageId)
    const state = this.ctx.getState()
    if (state?.messages.some(item => item.clientMessageId === clientMessageId) === true) return
    await this.ctx.record(seq => ({
      type: 'message',
      message: {
        role: 'user',
        text: pending.text,
        at: nowIso(),
        id: `m${seq}`,
        clientMessageId: pending.clientMessageId,
        ...(pending.attachments !== undefined && pending.attachments.length > 0
          ? { attachments: pending.attachments }
          : {}),
      },
    }))
  }

  initAnchors(anchors: Map<string, ChatAnchorEntry>, generation: number): void {
    this.anchorStore.initAnchors(anchors, generation)
  }

  getAnchor(id: string): ChatAnchorEntry | undefined {
    return this.anchorStore.getAnchor(id)
  }

  setAnchor(id: string, entry: ChatAnchorEntry): void {
    this.anchorStore.setAnchor(id, entry)
  }

  getGeneration(): number {
    return this.anchorStore.getGeneration()
  }

  bumpAnchorGeneration(): Promise<void> {
    return this.anchorStore.bumpAnchorGeneration()
  }

  refreshMessageAction(message: ChatMessage): ChatMessage {
    return this.anchorStore.refreshMessageAction(message)
  }

  refreshStateMessageActions(): void {
    this.anchorStore.refreshStateMessageActions()
  }

  refreshAndPublishMessageActions(): Promise<void> {
    return this.anchorStore.refreshAndPublishMessageActions()
  }

  getCatalog(): AdapterCatalog | null {
    return this.catalogState.getCatalog()
  }

  setCatalogMcp(servers: ChatCatalogMcp[]): void {
    this.catalogState.setCatalogMcp(servers)
  }

  currentFeatures(): ReadonlySet<string> {
    return this.catalogState.currentFeatures()
  }

  ensureAdapterCatalog(): Promise<void> {
    return this.catalogState.ensureAdapterCatalog()
  }

  buildCatalog(): Promise<ChatCatalogResponse> {
    return this.catalogState.buildCatalog()
  }

  catalogModels(): ChatCatalogModel[] {
    return this.catalogState.catalogModels()
  }

  async handleAdapterEvent(event: AdapterEvent): Promise<void> {
    const meta = this.ctx.getMeta()
    switch (event.type) {
      case 'engine_session': {
        if (meta === null) return
        const previousSession = meta.resumeId
        meta.resumeId = event.resumeId
        if (meta.forkFrom !== undefined) delete meta.forkFrom
        await this.ctx.persistMetaInBarrier()
        await this.anchorStore.backfillNativeSession(previousSession, event.resumeId)
        this.ctx.schedulePlanScan?.()
        return
      }
      case 'message_anchor':
        await this.anchorStore.handleMessageAnchor(event)
        return
      case 'anchor_generation':
        await this.anchorStore.bumpAnchorGeneration()
        return
      case 'turn_started':
        await this.ctx.record({ type: 'turn_state', state: 'running', turnId: event.turnId })
        return
      case 'text_delta':
        await this.offloader.flushAllActiveReasoning()
        await this.ctx.record({
          type: 'text_delta',
          text: event.text.slice(0, MAX_CHAT_TEXT_CHARS),
        })
        return
      case 'reasoning_delta':
        await this.offloader.onReasoningDelta(event)
        return
      case 'reasoning_end':
        await this.offloader.flushReasoningBlock(event.blockId, event.durationMs)
        return
      case 'tool_call':
        await this.offloader.flushAllActiveReasoning()
        await this.ctx.record(await this.offloader.buildToolCallEvent(event))
        if (event.status === 'running' || event.status === 'succeeded') {
          await this.maybeMirrorInlinePlanTool(event)
        }
        if (event.status === 'succeeded') this.ctx.schedulePlanScan?.()
        return
      case 'tool_output':
        await this.ctx.record({
          type: 'tool_output',
          id: event.id,
          cursor: event.cursor,
          text: event.text.slice(0, MAX_CHAT_TEXT_CHARS),
        })
        return
      case 'file_diff':
        await this.ctx.record(await this.offloader.buildFileDiffEvent(event))
        return
      case 'approval':
        await this.ctx.handleAdapterApproval(event)
        return
      case 'approval_cancelled':
        await this.ctx.expireByNativeRef(event.nativeRef, '引擎取消')
        return
      case 'question':
        await this.ctx.handleAdapterQuestion(event)
        return
      case 'question_cancelled':
        await this.ctx.expireQuestionByNativeRef(event.nativeRef, '引擎取消')
        return
      case 'assistant_message':
        await this.offloader.flushAllActiveReasoning()
        await this.ctx.record(seq => ({
          type: 'message',
          message: {
            role: 'assistant',
            text: event.text.slice(0, MAX_CHAT_TEXT_CHARS),
            at: nowIso(),
            id: `m${seq}`,
          },
        }))
        return
      case 'todo':
        await this.ctx.record({ type: 'todo', items: event.items.slice(0, 200) })
        return
      case 'usage':
        await this.ctx.record({
          type: 'usage',
          ...(event.turn !== undefined ? { turn: event.turn } : {}),
          ...(event.context !== undefined ? { context: event.context } : {}),
          ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
          ...(event.model !== undefined ? { model: event.model } : {}),
        })
        return
      case 'compaction':
        await this.ctx.record({
          type: 'compaction',
          phase: event.phase,
          trigger: event.trigger,
          ...(event.preTokens !== undefined ? { preTokens: event.preTokens } : {}),
        })
        if (event.phase === 'completed') await this.anchorStore.bumpAnchorGeneration()
        return
      case 'revert_state':
        await this.ctx.record({
          type: 'revert_state',
          staged: event.staged,
          version: event.version,
          ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
          ...(event.files !== undefined ? { files: event.files } : {}),
        })
        return
      case 'user_message_delivered':
        await this.flushPendingQueuedMessage(event.clientMessageId)
        return
      case 'queue': {
        const presentIds = new Set<string>()
        for (const item of event.items) {
          presentIds.add(item.clientMessageId)
          const pending = this.pendingQueuedMessages.get(item.clientMessageId)
          if (pending === undefined) continue
          pending.seenInQueue = true
          if (item.state === 'delivered') {
            await this.flushPendingQueuedMessage(item.clientMessageId)
          } else if (item.state === 'cancelled' || item.state === 'failed') {
            this.pendingQueuedMessages.delete(item.clientMessageId)
          }
        }
        for (const [id, pending] of [...this.pendingQueuedMessages]) {
          if (pending.seenInQueue && !presentIds.has(id)) this.pendingQueuedMessages.delete(id)
        }
        await this.ctx.record({ type: 'queue', items: event.items })
        return
      }
      case 'notice':
        await this.ctx.record({
          type: 'notice',
          level: event.level,
          code: event.code,
          message: event.message.slice(0, MAX_CHAT_TEXT_CHARS),
        })
        return
      case 'mode_changed': {
        const state = this.ctx.getState()
        if (meta !== null && meta.mode !== event.mode) {
          meta.mode = event.mode
          meta.updatedAt = nowIso()
          await this.ctx.persistMetaInBarrier()
        }
        if (state === null || state.mode !== event.mode) {
          await this.ctx.record({ type: 'mode_changed', mode: event.mode })
        }
        return
      }
      case 'model_changed':
        await this.ctx.record({
          type: 'model_changed',
          model: event.model,
          ...(event.variant !== undefined ? { variant: event.variant } : {}),
          ...(event.effort !== undefined ? { effort: event.effort } : {}),
          ...(event.thinking !== undefined ? { thinking: event.thinking } : {}),
        })
        return
      case 'catalog':
        await this.catalogState.handleAdapterCatalog(event.catalog)
        return
      case 'title':
        await this.handleAdapterTitle(event.title)
        return
      case 'plan_file_hint':
        await this.handlePlanFileHint(event.path)
        return
      case 'turn_finished': {
        await this.offloader.flushAllActiveReasoning()
        this.offloader.clearToolInputCache()
        const state = this.ctx.getState()
        if (state !== null && state.runningTools.size > 0) {
          for (const tool of [...state.runningTools.values()]) {
            if (
              tool.parentId !== undefined ||
              isInteractiveQuestionToolName(tool.name) ||
              isSubagentToolCall(tool) ||
              isExplicitBgToolCall(tool)
            ) {
              continue
            }
            this.ctx.logger.warn(
              JSON.stringify({
                event: 'sync_tool_lingering_at_turn_finish',
                chatId: this.ctx.chatId,
                turnId: event.turnId,
                turnState: event.state,
                toolId: tool.id,
                toolName: tool.name,
                toolStatus: tool.status,
              }),
            )
            await this.ctx.record(
              buildFailedToolEvent(tool, '轮次已结束，同步工具未收到完成回执（宿主自动收口）'),
            )
          }
        }
        await this.ctx.record({
          type: 'turn_state',
          state: event.state === 'interrupted' ? 'interrupted' : 'idle',
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
          turnId: event.turnId,
        })
        this.ctx.schedulePlanScan?.()
        await this.ctx.runInWriteBarrier(() => this.ctx.maybeCompact())
        return
      }
      case 'error':
        await this.ctx.record({ type: 'error', kind: event.kind, message: event.message })
        return
      case 'exited':
        await this.offloader.flushAllActiveReasoning()
        this.offloader.clearToolInputCache()
        this.pendingQueuedMessages.clear()
        await this.ctx.handleEngineExit(event.code)
        return
      default:
        return
    }
  }

  /** 引擎生成的标题（agy session_info_update / opencode session.renamed）：只在用户未命名时采用并落盘。 */
  private async handleAdapterTitle(title: string): Promise<void> {
    const meta = this.ctx.getMeta()
    if (meta === null) return
    if (meta.title !== undefined) return
    const trimmed = title.trim().slice(0, 200)
    if (trimmed.length === 0) return
    meta.title = trimmed
    this.ctx.touchMeta()
    await this.ctx.persistMetaInBarrier({ titlePolicy: 'if-unset' })
    this.ctx.notifyMetaChanged?.()
  }

  /** 引擎原生计划文件写入提示：持久化到 meta.planFiles 并触发扫描。 */
  private async handlePlanFileHint(filePath: string): Promise<void> {
    const meta = this.ctx.getMeta()
    const trimmed = filePath.trim()
    if (meta === null || trimmed.length === 0) return
    const existing = meta.planFiles ?? []
    if (!existing.includes(trimmed)) {
      meta.planFiles = [...existing, trimmed].slice(-32)
      this.ctx.touchMeta()
      await this.ctx.persistMetaInBarrier()
    }
    this.ctx.schedulePlanScan?.()
  }

  /** 引擎通过工具入参内联提交计划时，落盘或纳入原生跟踪。 */
  private async maybeMirrorInlinePlanTool(
    event: Extract<AdapterEvent, { type: 'tool_call' }>,
  ): Promise<void> {
    const payload = extractInlinePlanToolPayload(event.name, event.input)
    if (payload === null) return
    if (payload.filePath !== undefined) {
      await this.handlePlanFileHint(payload.filePath)
      return
    }
    if (payload.plan === undefined) return
    try {
      const planDir = chatPaths(this.ctx.root, this.ctx.chatId).planDir
      const written = await materializeInlinePlanDoc(planDir, payload.plan)
      if (written !== null) this.ctx.schedulePlanScan?.()
    } catch (error) {
      this.ctx.logger.warn(`failed to materialize inline plan doc: ${(error as Error).message}`)
    }
  }
}
