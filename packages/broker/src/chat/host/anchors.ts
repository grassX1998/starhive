import type { ChatMessage, ChatStreamEvent } from '@starhive/protocol'

import type { AdapterEvent } from '../contracts.js'
import {
  ANCHOR_GENERATION_MARKER_ID,
  appendChatAnchor,
  appendChatAnchors,
  computeMessageActions,
  type ChatAnchorEntry,
  type ChatMeta,
  type ReconstructedChat,
} from '../log.js'

export interface HostAnchorStoreContext {
  root: string
  chatId: string
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  hasCatalog: () => boolean
  currentFeatures: () => ReadonlySet<string>
  ensureAdapterCatalog: () => Promise<void>
  flushPendingQueuedMessage: (clientMessageId: string) => Promise<void>
  hasPendingQueuedMessage: (clientMessageId: string) => boolean
  record: (event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)) => Promise<void>
}

/** 原生消息锚点（`<chatDir>/anchors.jsonl`）、代际管理与消息动作重算。 */
export class HostAnchorStore {
  private anchors = new Map<string, ChatAnchorEntry>()
  private anchorGeneration = 0

  constructor(private readonly ctx: HostAnchorStoreContext) {}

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

  /** 回填首轮未拿到 sessionId 或 fork 子会话切换出新 sessionId 的锚点。 */
  async backfillNativeSession(previousSession: string | undefined, resumeId: string): Promise<void> {
    const updates: ChatAnchorEntry[] = []
    for (const [id, entry] of this.anchors) {
      if (
        entry.nativeSession === '' ||
        (previousSession !== undefined &&
          previousSession !== resumeId &&
          entry.nativeSession === previousSession &&
          entry.generation === 0)
      ) {
        const updated: ChatAnchorEntry = { ...entry, nativeSession: resumeId }
        this.anchors.set(id, updated)
        updates.push(updated)
      }
    }
    if (updates.length > 0) {
      await appendChatAnchors(this.ctx.root, this.ctx.chatId, updates)
    }
    await this.refreshAndPublishMessageActions()
  }

  /** V2：登记原生锚点到 `anchors.jsonl` 并重算该条消息的破坏性动作。 */
  async handleMessageAnchor(
    event: Extract<AdapterEvent, { type: 'message_anchor' }>,
  ): Promise<void> {
    if (
      event.role === 'user' &&
      event.clientMessageId !== undefined &&
      this.ctx.hasPendingQueuedMessage(event.clientMessageId)
    ) {
      await this.ctx.flushPendingQueuedMessage(event.clientMessageId)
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
    await this.ctx.ensureAdapterCatalog()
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
    await this.ctx.ensureAdapterCatalog()
    await this.refreshAndPublishMessageActions()
  }

  refreshMessageAction(message: ChatMessage): ChatMessage {
    const meta = this.ctx.getMeta()
    if (meta === null || message.id === undefined) return message
    // adapterCatalog 尚未到达时无法确定引擎能力，保留消息现有 actions，避免重启时先清空再恢复导致重复落盘。
    if (!this.ctx.hasCatalog()) return message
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
      features: this.ctx.currentFeatures(),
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
    if (!this.ctx.hasCatalog()) return
    const state = this.ctx.getState()
    if (state === null) return
    const changed: ChatMessage[] = []
    state.messages = state.messages.map(message => {
      const updated = this.refreshMessageAction(message)
      const prevKey = message.actions?.join(',') ?? ''
      const nextKey = updated.actions?.join(',') ?? ''
      if (prevKey !== nextKey) changed.push(updated)
      return updated
    })
    for (const message of changed) {
      await this.ctx.record({ type: 'message', message })
    }
  }
}
