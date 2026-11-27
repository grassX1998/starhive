import { createHash } from 'node:crypto'

import {
  CHAT_CATALOG_FEATURES,
  MAX_CHAT_TEXT_CHARS,
  isChatCommandDenied,
  isSystemEngine,
  type ChatAttachment,
  type ChatBlobRef,
  type ChatCatalogCurrent,
  type ChatCatalogMcp,
  type ChatCatalogModel,
  type ChatCatalogResponse,
  type ChatMessage,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import type { AdapterApprovalEvent } from '../approvals.js'
import type { AdapterCatalog, AdapterEvent, EngineAdapter, EngineRuntime } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import {
  ANCHOR_GENERATION_MARKER_ID,
  appendChatAnchor,
  appendChatAnchors,
  chatPaths,
  computeMessageActions,
  shouldInlineToolInput,
  type ChatAnchorEntry,
  type ChatMeta,
  type ReconstructedChat,
} from '../log.js'
import { nowIso } from './helpers.js'
import { extractInlinePlanToolPayload, materializeInlinePlanDoc } from './planWatcher.js'
import {
  CHAT_REASONING_BUFFER_MAX_BYTES,
  CHAT_TERMINAL_ONLY_COMMANDS,
  CHAT_TOOL_OUTPUT_INLINE_BYTES,
  CHAT_TYPED_OP_COMMANDS,
} from './types.js'

export interface HostAdapterEventContext {
  root: string
  chatId: string
  logger: Logger
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getAdapter: () => EngineAdapter | null
  getRuntime: () => EngineRuntime | null
  touchMeta: () => void
  persistMetaInBarrier: () => Promise<void>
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

interface BufferedReasoningBlock {
  text: string
  bytes: number
  startedAt: number
}

interface CachedToolInput {
  hash: string
  inputRef?: ChatBlobRef
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 处理 adapter 输出事件、原生消息锚点、目录聚合、思考缓冲与载荷 blob 懒加载。 */
export class HostAdapterEventHandler {
  /** adapter 最近一次声明的 catalog 片段；变化时写 catalog_changed。 */
  private adapterCatalog: AdapterCatalog | null = null
  /** V2：本对话已登记的原生锚点（`<chatDir>/anchors.jsonl`）与当前代际。 */
  private anchors = new Map<string, ChatAnchorEntry>()
  private anchorGeneration = 0
  /** 运行中排队/插话/立即发送、尚未在引擎侧生效的用户消息（生效时才写入事件流）。 */
  private readonly pendingQueuedMessages = new Map<string, PendingQueuedMessage>()
  /** 进行中的思考块内存缓冲：仅开始写 1 条 reasoning_start，结束时整体存 blob。 */
  private readonly activeReasoning = new Map<string, BufferedReasoningBlock>()
  private activeUnnamedBlockId: string | null = null
  private unnamedBlockCounter = 0
  /** 同一次 tool_call 的输入去重与 inputRef 复用缓存（本轮结束清理）。 */
  private readonly toolInputCache = new Map<string, CachedToolInput>()

  constructor(private readonly ctx: HostAdapterEventContext) {}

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
    this.anchors = anchors
    this.anchorGeneration = generation
  }

  getAnchor(id: string): ChatAnchorEntry | undefined {
    return this.anchors.get(id)
  }

  setAnchor(id: string, entry: ChatAnchorEntry): void {
    this.anchors.set(id, entry)
  }

  getGeneration(): number {
    return this.anchorGeneration
  }

  getCatalog(): AdapterCatalog | null {
    return this.adapterCatalog
  }

  setCatalogMcp(servers: ChatCatalogMcp[]): void {
    this.adapterCatalog = { ...(this.adapterCatalog ?? {}), mcp: servers }
  }

  async handleAdapterEvent(event: AdapterEvent): Promise<void> {
    const meta = this.ctx.getMeta()
    switch (event.type) {
      case 'engine_session': {
        if (meta === null) return
        const previousSession = meta.resumeId
        meta.resumeId = event.resumeId
        if (meta.forkFrom !== undefined) {
          delete meta.forkFrom
        }
        await this.ctx.persistMetaInBarrier()
        // 首轮尚未拿到 sessionId 时写入的锚点（或 fork 子会话首启切换出新 sessionId）：回填当前 resumeId。
        const updates: ChatAnchorEntry[] = []
        for (const [id, entry] of this.anchors) {
          if (
            entry.nativeSession === '' ||
            (previousSession !== undefined &&
              previousSession !== event.resumeId &&
              entry.nativeSession === previousSession &&
              entry.generation === 0)
          ) {
            const updated: ChatAnchorEntry = { ...entry, nativeSession: event.resumeId }
            this.anchors.set(id, updated)
            updates.push(updated)
          }
        }
        if (updates.length > 0) {
          await appendChatAnchors(this.ctx.root, this.ctx.chatId, updates)
        }
        await this.refreshAndPublishMessageActions()
        this.ctx.schedulePlanScan?.()
        return
      }
      case 'message_anchor': {
        await this.handleMessageAnchor(event)
        return
      }
      case 'anchor_generation': {
        await this.bumpAnchorGeneration()
        return
      }
      case 'turn_started':
        await this.ctx.record({ type: 'turn_state', state: 'running', turnId: event.turnId })
        return
      case 'text_delta':
        await this.flushAllActiveReasoning()
        await this.ctx.record({
          type: 'text_delta',
          text: event.text.slice(0, MAX_CHAT_TEXT_CHARS),
        })
        return
      case 'reasoning_delta': {
        let blockId = event.blockId
        if (blockId === undefined) {
          if (this.activeUnnamedBlockId === null) {
            this.unnamedBlockCounter += 1
            this.activeUnnamedBlockId = `r-${this.unnamedBlockCounter}`
          }
          blockId = this.activeUnnamedBlockId
        }
        let buffered = this.activeReasoning.get(blockId)
        const isFirstChunk = buffered === undefined
        if (buffered === undefined) {
          buffered = { text: '', bytes: 0, startedAt: Date.now() }
          this.activeReasoning.set(blockId, buffered)
        }
        if (buffered.bytes < CHAT_REASONING_BUFFER_MAX_BYTES && event.text.length > 0) {
          const remaining = CHAT_REASONING_BUFFER_MAX_BYTES - buffered.bytes
          const deltaBytes = Buffer.byteLength(event.text, 'utf8')
          if (deltaBytes <= remaining) {
            buffered.text += event.text
            buffered.bytes += deltaBytes
          } else {
            const clipped = Buffer.from(event.text, 'utf8')
              .subarray(0, remaining)
              .toString('utf8')
              .replace(/\uFFFD$/, '')
            buffered.text += clipped
            buffered.bytes = CHAT_REASONING_BUFFER_MAX_BYTES
          }
        }
        if (isFirstChunk) {
          await this.ctx.record({ type: 'reasoning_start', blockId })
        }
        return
      }
      case 'reasoning_end':
        await this.flushReasoningBlock(event.blockId, event.durationMs)
        return
      case 'tool_call':
        await this.flushAllActiveReasoning()
        await this.ctx.record(await this.buildToolCallEvent(event))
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
        await this.ctx.record(await this.buildFileDiffEvent(event))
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
        await this.flushAllActiveReasoning()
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
        if (event.phase === 'completed') {
          await this.bumpAnchorGeneration()
        }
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
          if (pending.seenInQueue && !presentIds.has(id)) {
            this.pendingQueuedMessages.delete(id)
          }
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
        await this.handleAdapterCatalog(event.catalog)
        return
      case 'title':
        await this.handleAdapterTitle(event.title)
        return
      case 'plan_file_hint':
        await this.handlePlanFileHint(event.path)
        return
      case 'turn_finished':
        await this.flushAllActiveReasoning()
        this.toolInputCache.clear()
        await this.ctx.record({
          type: 'turn_state',
          state:
            event.state === 'completed'
              ? 'idle'
              : event.state === 'interrupted'
                ? 'interrupted'
                : 'idle',
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
          turnId: event.turnId,
        })
        this.ctx.schedulePlanScan?.()
        // 压缩与回放读取同在写屏障里排队，避免回放读到「快照已写、日志未截断」的中间态。
        await this.ctx.runInWriteBarrier(() => this.ctx.maybeCompact())
        return
      case 'error':
        await this.ctx.record({ type: 'error', kind: event.kind, message: event.message })
        return
      case 'exited':
        await this.flushAllActiveReasoning()
        this.toolInputCache.clear()
        this.pendingQueuedMessages.clear()
        await this.ctx.handleEngineExit(event.code)
        return
      default:
        return
    }
  }

  private async flushAllActiveReasoning(): Promise<void> {
    if (this.activeReasoning.size === 0) return
    const blockIds = [...this.activeReasoning.keys()]
    this.activeUnnamedBlockId = null
    for (const blockId of blockIds) {
      await this.flushReasoningBlock(blockId)
    }
  }

  private async flushReasoningBlock(blockId: string, durationMs?: number): Promise<void> {
    const entry = this.activeReasoning.get(blockId)
    this.activeReasoning.delete(blockId)
    if (this.activeUnnamedBlockId === blockId) {
      this.activeUnnamedBlockId = null
    }
    const text = entry?.text ?? ''
    const elapsed =
      durationMs !== undefined
        ? Math.max(0, Math.round(durationMs))
        : entry !== undefined
          ? Math.max(0, Date.now() - entry.startedAt)
          : 0
    if (text.length === 0) {
      if (durationMs !== undefined || entry !== undefined) {
        await this.ctx.record({ type: 'reasoning_end', blockId, durationMs: elapsed })
      }
      return
    }
    let textRef: ChatBlobRef | undefined
    try {
      textRef = await this.ctx.putBlobToChat(
        Buffer.from(text, 'utf8'),
        'text/plain; charset=utf-8',
      )
    } catch (error) {
      this.ctx.logger.warn(`failed to store reasoning as blob: ${(error as Error).message}`)
    }
    await this.ctx.record({
      type: 'reasoning_end',
      blockId,
      durationMs: elapsed,
      ...(textRef !== undefined ? { textRef } : {}),
    })
  }

  private async buildFileDiffEvent(
    event: Extract<AdapterEvent, { type: 'file_diff' }>,
  ): Promise<ChatStreamEvent> {
    if (event.patch !== undefined && event.patch.length > 0) {
      try {
        const patchRef = await this.ctx.putBlobToChat(
          Buffer.from(event.patch, 'utf8'),
          'text/x-diff; charset=utf-8',
        )
        return {
          type: 'file_diff',
          path: event.path,
          added: event.added,
          removed: event.removed,
          patchRef,
        }
      } catch (error) {
        this.ctx.logger.warn(`failed to store file_diff patch as blob: ${(error as Error).message}`)
      }
    }
    return {
      type: 'file_diff',
      path: event.path,
      added: event.added,
      removed: event.removed,
      ...(event.patch !== undefined ? { patch: event.patch.slice(0, MAX_CHAT_TEXT_CHARS) } : {}),
    }
  }

  /**
   * 归一化 tool_call：
   * - edit/大体积入参存为 inputRef，同一 tool_call 后续状态复用哈希/引用；
   * - >2 KiB 输出存为 outputRef 并省略内联输出；
   * - 其余 v3 关联字段原样透传（detail 由 protocol schema 校验）。
   */
  private async buildToolCallEvent(
    event: Extract<AdapterEvent, { type: 'tool_call' }>,
  ): Promise<ChatStreamEvent> {
    let input: string | undefined
    let inputRef: ChatBlobRef | undefined
    if (event.input !== undefined) {
      const hash = sha256Text(event.input)
      const cached = this.toolInputCache.get(event.id)
      if (cached !== undefined && cached.hash === hash) {
        if (cached.inputRef !== undefined) {
          inputRef = cached.inputRef
        }
        // 已下发相同内联 input 时后续 status 更新省略重复传输，前端保留原 input。
      } else if (shouldInlineToolInput(event.name, event.kind, event.input)) {
        input = event.input.slice(0, MAX_CHAT_TEXT_CHARS)
        this.toolInputCache.set(event.id, { hash })
      } else {
        try {
          inputRef = await this.ctx.putBlobToChat(
            Buffer.from(event.input, 'utf8'),
            'application/json; charset=utf-8',
          )
          this.toolInputCache.set(event.id, { hash, inputRef })
        } catch (error) {
          this.ctx.logger.warn(`failed to store tool input as blob: ${(error as Error).message}`)
          input = event.input.slice(0, MAX_CHAT_TEXT_CHARS)
          this.toolInputCache.set(event.id, { hash })
        }
      }
    }

    let output = event.output
    let outputRef: ChatBlobRef | undefined
    if (output !== undefined && Buffer.byteLength(output, 'utf8') > CHAT_TOOL_OUTPUT_INLINE_BYTES) {
      try {
        outputRef = await this.ctx.putBlobToChat(
          Buffer.from(output, 'utf8'),
          'text/plain; charset=utf-8',
        )
        output = undefined
      } catch (error) {
        this.ctx.logger.warn(`failed to store tool output as blob: ${(error as Error).message}`)
      }
    }
    if (output !== undefined && output.length > MAX_CHAT_TEXT_CHARS) {
      output = output.slice(0, MAX_CHAT_TEXT_CHARS)
    }

    return {
      type: 'tool_call',
      id: event.id,
      name: event.name.slice(0, 128),
      status: event.status,
      summary: event.summary.slice(0, MAX_CHAT_TEXT_CHARS),
      ...(input !== undefined ? { input } : {}),
      ...(inputRef !== undefined ? { inputRef } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(event.kind !== undefined ? { kind: event.kind } : {}),
      ...(event.parentId !== undefined ? { parentId: event.parentId } : {}),
      ...(event.childRef !== undefined ? { childRef: event.childRef } : {}),
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...(outputRef !== undefined ? { outputRef } : {}),
    }
  }

  /** 引擎生成的标题（agy session_info_update / opencode session.renamed）：只在用户未命名时采用并落盘。 */
  private async handleAdapterTitle(title: string): Promise<void> {
    const meta = this.ctx.getMeta()
    if (meta === null) return
    const isLegacyBranchTitle =
      meta.kind === 'task' &&
      meta.worktree !== undefined &&
      meta.title === meta.worktree.branch
    if (meta.title !== undefined && !isLegacyBranchTitle) return
    const trimmed = title.trim().slice(0, 200)
    if (trimmed.length === 0) return
    meta.title = trimmed
    this.ctx.touchMeta()
    await this.ctx.persistMetaInBarrier()
    this.ctx.notifyMetaChanged?.()
  }

  /** 引擎原生计划文件写入提示（Claude Plan 模式等）：持久化到 meta.planFiles 并触发扫描。 */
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

  /**
   * 引擎通过工具入参内联提交计划（如 Antigravity exit_plan_mode / Claude ExitPlanMode）时，
   * 若带文件路径则纳入原生跟踪，否则原子镜像落盘到会话 `plan/plan.md`，确保侧栏可直接预览与追踪。
   */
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

  /** adapter 推来 catalog：缓存；首次之后变化时写 catalog_changed 提示 Web 重新拉取。 */
  private async handleAdapterCatalog(catalog: AdapterCatalog): Promise<void> {
    const previous = this.adapterCatalog
    this.adapterCatalog = catalog
    await this.refreshAndPublishMessageActions()
    if (previous === null) return
    if (JSON.stringify(previous) === JSON.stringify(catalog)) return
    await this.ctx.record({ type: 'catalog_changed' })
  }

  /** V2：登记原生锚点到 `anchors.jsonl` 并重算该条消息的破坏性动作。 */
  private async handleMessageAnchor(
    event: Extract<AdapterEvent, { type: 'message_anchor' }>,
  ): Promise<void> {
    if (
      event.role === 'user' &&
      event.clientMessageId !== undefined &&
      this.pendingQueuedMessages.has(event.clientMessageId)
    ) {
      await this.flushPendingQueuedMessage(event.clientMessageId)
    }
    const state = this.ctx.getState()
    const meta = this.ctx.getMeta()
    if (state === null || meta === null) return
    let target: ChatMessage | undefined
    if (event.clientMessageId !== undefined) {
      target = state.messages.find(item => item.clientMessageId === event.clientMessageId)
    }
    if (target === undefined) {
      for (let index = state.messages.length - 1; index >= 0; index -= 1) {
        const candidate = state.messages[index]
        if (candidate !== undefined && candidate.role === event.role) {
          target = candidate
          break
        }
      }
    }
    if (target?.id === undefined) return
    const entry: ChatAnchorEntry = {
      id: target.id,
      nativeSession: event.nativeSession ?? meta.resumeId ?? '',
      generation: this.anchorGeneration,
      ...(event.claude !== undefined ? { claude: event.claude } : {}),
      ...(event.opencode !== undefined ? { opencode: event.opencode } : {}),
      ...(event.codex !== undefined ? { codex: event.codex } : {}),
    }
    this.anchors.set(target.id, entry)
    await appendChatAnchor(this.ctx.root, this.ctx.chatId, entry)
    await this.ensureAdapterCatalog()
    await this.refreshAndPublishMessageActions()
  }

  /** V2：压缩完成、上下文重建或回退定稿时递增锚点代际，使旧代际锚点失效。 */
  async bumpAnchorGeneration(): Promise<void> {
    this.anchorGeneration += 1
    await appendChatAnchor(this.ctx.root, this.ctx.chatId, {
      id: ANCHOR_GENERATION_MARKER_ID,
      nativeSession: this.ctx.getMeta()?.resumeId ?? '',
      generation: this.anchorGeneration,
    })
    await this.ensureAdapterCatalog()
    await this.refreshAndPublishMessageActions()
  }

  currentFeatures(): ReadonlySet<string> {
    const allowed = CHAT_CATALOG_FEATURES as readonly string[]
    return new Set((this.adapterCatalog?.features ?? []).filter(item => allowed.includes(item)))
  }

  refreshMessageAction(message: ChatMessage): ChatMessage {
    const meta = this.ctx.getMeta()
    if (meta === null || message.id === undefined) return message
    // adapterCatalog 尚未到达时无法确定引擎能力，保留消息现有 actions，避免重启时先清空再恢复导致重复落盘。
    if (this.adapterCatalog === null) return message
    const anchor = this.anchors.get(message.id)
    const nativeSession =
      meta.resumeId ??
      (anchor?.nativeSession !== undefined && anchor.nativeSession.length > 0
        ? anchor.nativeSession
        : undefined)
    const actions = computeMessageActions(message, anchor, {
      engine: meta.engine,
      nativeSession,
      generation: this.anchorGeneration,
      features: this.currentFeatures(),
    })
    if (actions === undefined) {
      if (message.actions === undefined) return message
      const { actions: _removed, ...rest } = message
      return rest
    }
    return { ...message, actions }
  }

  refreshStateMessageActions(): void {
    const state = this.ctx.getState()
    if (state === null) return
    state.messages = state.messages.map(message => this.refreshMessageAction(message))
  }

  /** 重算内存消息的破坏性动作，并对 actions 发生变化的消息向在线订阅者发布更新。 */
  async refreshAndPublishMessageActions(): Promise<void> {
    if (this.adapterCatalog === null) return
    const state = this.ctx.getState()
    if (state === null) return
    const changed: ChatMessage[] = []
    state.messages = state.messages.map(message => {
      const updated = this.refreshMessageAction(message)
      const prevKey = message.actions?.join(',') ?? ''
      const nextKey = updated.actions?.join(',') ?? ''
      if (prevKey !== nextKey) {
        changed.push(updated)
      }
      return updated
    })
    for (const message of changed) {
      await this.ctx.record({ type: 'message', message })
    }
  }

  async ensureAdapterCatalog(): Promise<void> {
    if (this.adapterCatalog !== null) return
    const adapter = this.ctx.getAdapter()
    if (adapter?.catalog === undefined) return
    try {
      this.adapterCatalog = await adapter.catalog()
    } catch (error) {
      this.ctx.logger.warn(`adapter catalog failed: ${(error as Error).message}`)
    }
  }

  /**
   * 合成 `chat.catalog` 响应（V6）：
   * - configRev 取对话绑定的 meta.configRev；
   * - models 第一批只列运行时默认模型（default:true），不按 adapter 目录展开；
   * - commands 过滤 CHAT_COMMAND_DENYLIST 与终端专属命令；
   * - features 取 adapter 声明与第一批放行集合的交集（无声明即空，Web 只读降级）。
   */
  async buildCatalog(): Promise<ChatCatalogResponse> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    const adapter = this.ctx.getAdapter()
    if (adapter?.catalog !== undefined) {
      try {
        this.adapterCatalog = await adapter.catalog()
      } catch (error) {
        this.ctx.logger.warn(`adapter catalog failed: ${(error as Error).message}`)
      }
    }
    const catalog = this.adapterCatalog ?? {}
    const state = this.ctx.getState()
    const runtime = this.ctx.getRuntime()
    const model = state?.model?.model ?? runtime?.model
    const allowed = CHAT_CATALOG_FEATURES as readonly string[]
    const features = (catalog.features ?? [])
      .filter(feature => allowed.includes(feature))
      .slice(0, 64)
    const commands = (catalog.commands ?? [])
      .filter(
        command =>
          !isChatCommandDenied(command.name) &&
          !CHAT_TERMINAL_ONLY_COMMANDS.has(command.name.toLowerCase()) &&
          !CHAT_TYPED_OP_COMMANDS.has(command.name.toLowerCase()),
      )
      .slice(0, 256)
    const current: ChatCatalogCurrent = {
      model: model ?? catalog.current?.model ?? 'default',
      ...(state?.model?.variant !== undefined
        ? { variant: state.model.variant }
        : catalog.current?.variant !== undefined
          ? { variant: catalog.current.variant }
          : {}),
      ...(state?.model?.effort !== undefined
        ? { effort: state.model.effort }
        : catalog.current?.effort !== undefined
          ? { effort: catalog.current.effort }
          : {}),
      ...(state?.model?.thinking !== undefined
        ? { thinking: state.model.thinking }
        : catalog.current?.thinking !== undefined
          ? { thinking: catalog.current.thinking }
          : {}),
      ...(catalog.current?.agent !== undefined ? { agent: catalog.current.agent } : {}),
      mode: state?.mode ?? meta.mode,
    }
    return {
      configRev: meta.configRev,
      features,
      commands,
      models: this.catalogModels(),
      current,
      agents: (catalog.agents ?? []).slice(0, 256),
      skills: (catalog.skills ?? []).slice(0, 256),
      mcp: (catalog.mcp ?? []).slice(0, 256),
    }
  }

  /**
   * 合成 `chat.catalog.models`（V6/V7）：本对话绑定的运行时目录 + 默认模型。
   * 目录为空时只列默认模型；默认模型只由 `defaultModels` 推导，仅供展示。
   */
  catalogModels(): ChatCatalogModel[] {
    // 默认模型只由 defaultModels（运行时 `model`）推导，与当前选中的模型无关。
    const runtime = this.ctx.getRuntime()
    const meta = this.ctx.getMeta()
    const defaultModel = runtime?.model
    const result: ChatCatalogModel[] = []
    const seen = new Set<string>()
    const toCatalogModel = (
      entry: NonNullable<EngineRuntime['models']>[number],
      isDefault: boolean,
    ): ChatCatalogModel => ({
      id: entry.id,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.thinking !== undefined ? { thinking: entry.thinking } : {}),
      ...(entry.efforts !== undefined ? { efforts: entry.efforts } : {}),
      ...(entry.variants !== undefined ? { variants: entry.variants } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      ...(isDefault ? { default: true } : {}),
    })
    if (defaultModel !== undefined) {
      const matchedDefault = runtime?.models?.find(entry => entry.id === defaultModel)
      result.push(
        matchedDefault !== undefined
          ? toCatalogModel(matchedDefault, true)
          : { id: defaultModel, default: true },
      )
      seen.add(defaultModel)
    }
    for (const entry of runtime?.models ?? []) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      result.push(toCatalogModel(entry, false))
    }
    // A6：系统引擎（agy）的模型目录取引擎原生 availableModels（走设备订阅，不经 magpie 目录）。
    if (meta !== null && isSystemEngine(meta.engine)) {
      for (const entry of this.adapterCatalog?.models ?? []) {
        if (seen.has(entry.id)) continue
        seen.add(entry.id)
        result.push({ ...entry })
      }
    }
    return result.slice(0, 256)
  }
}
