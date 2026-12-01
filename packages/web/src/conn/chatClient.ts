import {
  MAX_CHAT_BLOB_CHUNK_BYTES,
  type ChatAttachment,
  type ChatBlobRef,
  type ChatEngine,
  type ChatMode,
  type ChatSendDelivery,
  type ChatSendV3Input,
  type ChatStreamEvent,
  type ChatSummary,
  type ChatSubscribeResponse,
  type UiReqBody,
  type UiResBody,
} from '@starhive/protocol'

import { abortError, asError, base64ToBytes, concatBytes, isAborted, newOpId } from './helpers'
import {
  ConnectionError,
  type ConnChannelHost,
  type TaskArchiveResult,
  type TaskCreateResult,
} from './types'

function chatKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

interface ChatFrame {
  deviceId: string
  chatId: string
  seq: number
  event: ChatStreamEvent
  subscriptionId?: string
}

/**
 * 单个对话订阅的回放屏障（B3）。
 *
 * 回执前收到的实时帧按 seq 暂存；回放帧（带 subscriptionId）应用到 replayTo 后
 * 合并实时帧。重复/旧 seq 丢弃，跳号触发重新订阅；旧代次（gen）的迟到帧不改状态。
 */
interface ChatSubscriptionEntry {
  deviceId: string
  chatId: string
  /** 已连续应用的最后一条 seq；resume.chats / 重新订阅都以它为 fromSeq。 */
  lastApplied: number
  subscriptionId: string | null
  replayTo: number
  phase: 'idle' | 'subscribing' | 'replaying' | 'live'
  /** 每次（重新）订阅递增；回执与帧只接受当前代次。 */
  gen: number
  connGen: number
  summary: ChatSummary | null
  buffered: Map<number, ChatFrame>
  resubscribeTimer: ReturnType<typeof setTimeout> | null
}

/** `chat.*` RPC 封装 + 带回放屏障的对话订阅状态机。 */
export class ChatRpcClient {
  private readonly chatSubs = new Map<string, ChatSubscriptionEntry>()

  constructor(private readonly host: ConnChannelHost) {}

  dispose(): void {
    for (const entry of this.chatSubs.values()) {
      if (entry.resubscribeTimer !== null) clearTimeout(entry.resubscribeTimer)
    }
    this.chatSubs.clear()
  }

  resetOnClose(): void {
    for (const entry of this.chatSubs.values()) {
      if (entry.resubscribeTimer !== null) {
        clearTimeout(entry.resubscribeTimer)
        entry.resubscribeTimer = null
      }
      entry.buffered.clear()
      entry.subscriptionId = null
      entry.replayTo = 0
      entry.phase = 'idle'
    }
  }

  collectForResume(connGen: number): {
    chatGenerations: Map<string, number>
    chats: NonNullable<UiReqBody<'resume'>['chats']>
  } {
    const chatGenerations = new Map<string, number>()
    const chats: NonNullable<UiReqBody<'resume'>['chats']> = []
    for (const entry of this.chatSubs.values()) {
      if (entry.resubscribeTimer !== null) {
        clearTimeout(entry.resubscribeTimer)
        entry.resubscribeTimer = null
      }
      entry.buffered.clear()
      entry.subscriptionId = null
      entry.replayTo = 0
      entry.phase = 'subscribing'
      entry.connGen = connGen
      const gen = ++entry.gen
      chatGenerations.set(chatKey(entry.deviceId, entry.chatId), gen)
      chats.push({ deviceId: entry.deviceId, chatId: entry.chatId, fromSeq: entry.lastApplied })
    }
    return { chatGenerations, chats }
  }

  applyResume(
    body: UiResBody<'resume'>,
    connGen: number,
    chatGenerations: Map<string, number>,
  ): void {
    for (const chat of body.chats ?? []) {
      const key = chatKey(chat.deviceId, chat.chatId)
      const entry = this.chatSubs.get(key)
      if (entry === undefined) continue
      if (entry.gen !== chatGenerations.get(key)) continue
      if (entry.connGen !== connGen || connGen !== this.host.connGen()) continue
      this.acceptChatAck(entry, {
        subscriptionId: chat.subscriptionId,
        summary: chat.summary,
        replayTo: chat.replayTo,
      })
    }

    for (const failed of body.failedChats ?? []) {
      const key = chatKey(failed.deviceId, failed.chatId)
      const entry = this.chatSubs.get(key)
      if (entry === undefined) continue
      if (entry.gen !== chatGenerations.get(key)) continue
      entry.phase = 'idle'
      entry.subscriptionId = null
      this.host.emit({
        type: 'chat-subscribe-failed',
        deviceId: entry.deviceId,
        chatId: entry.chatId,
        error: failed.error,
      })
    }
  }

  failResume(connGen: number): void {
    for (const entry of this.chatSubs.values()) {
      if (entry.connGen !== connGen || entry.phase !== 'subscribing') continue
      entry.phase = 'idle'
      this.host.emit({
        type: 'chat-subscribe-failed',
        deviceId: entry.deviceId,
        chatId: entry.chatId,
        error: { code: 'INTERNAL', message: 'resume failed' },
      })
    }
  }

  async listChats(
    deviceId: string,
    options: { includeClosed?: boolean; includeArchived?: boolean; cursor?: string } = {},
  ): Promise<UiResBody<'chat.list'>> {
    const body: UiReqBody<'chat.list'> = { deviceId }
    if (options.includeClosed !== undefined) body.includeClosed = options.includeClosed
    if (options.includeArchived !== undefined) body.includeArchived = options.includeArchived
    if (options.cursor !== undefined) body.cursor = options.cursor
    return this.host.request('chat.list', body)
  }

  async createChat(
    deviceId: string,
    engine: ChatEngine,
    cwd: string,
    mode?: ChatMode,
  ): Promise<{ chatId: string }> {
    const body: UiReqBody<'chat.create'> = { deviceId, engine, cwd }
    if (mode !== undefined) body.mode = mode
    return this.host.request('chat.create', body)
  }

  async sendChat(
    deviceId: string,
    chatId: string,
    text: string,
    attachments?: ChatAttachment[],
  ): Promise<void> {
    const body: UiReqBody<'chat.send'> = { deviceId, chatId, text }
    if (attachments !== undefined && attachments.length > 0) body.attachments = attachments
    await this.host.request('chat.send', body)
  }

  async interruptChat(deviceId: string, chatId: string): Promise<void> {
    await this.host.request('chat.interrupt', { deviceId, chatId })
  }

  async approveChat(
    deviceId: string,
    chatId: string,
    requestId: string,
    decision: UiReqBody<'chat.approve'>['decision'],
    options: {
      proposalId?: string
      message?: string
      edited?: { proposalId: string; text: string }
      nextMode?: ChatMode
    } = {},
  ): Promise<void> {
    const body = {
      deviceId,
      chatId,
      requestId,
      decision,
      ...(options.proposalId === undefined ? {} : { proposalId: options.proposalId }),
      ...(options.message === undefined ? {} : { message: options.message }),
      ...(options.edited === undefined ? {} : { edited: options.edited }),
      ...(options.nextMode === undefined ? {} : { nextMode: options.nextMode }),
    } as UiReqBody<'chat.approve'>
    await this.host.request('chat.approve', body)
  }

  async sendChatV3(
    deviceId: string,
    chatId: string,
    body: {
      clientMessageId: string
      input: ChatSendV3Input
      delivery?: ChatSendDelivery
      revertVersion?: number
    },
  ): Promise<void> {
    const request: UiReqBody<'chat.send'> = {
      deviceId,
      chatId,
      clientMessageId: body.clientMessageId,
      input: body.input,
    }
    if (body.delivery !== undefined) request.delivery = body.delivery
    if (body.revertVersion !== undefined) request.revertVersion = body.revertVersion
    await this.host.request('chat.send', request)
  }

  async chatAnswer(
    deviceId: string,
    chatId: string,
    requestId: string,
    answer: { answers: Record<string, string[]> } | { cancel: true },
  ): Promise<void> {
    const body: UiReqBody<'chat.answer'> = { deviceId, chatId, requestId, ...answer }
    await this.host.request('chat.answer', body)
  }

  async chatSetModel(
    deviceId: string,
    chatId: string,
    model: {
      model: string
      variant?: string
      effort?: string
      thinking?: boolean
    },
  ): Promise<void> {
    const body: UiReqBody<'chat.setModel'> = { deviceId, chatId, model: model.model }
    if (model.variant !== undefined) body.variant = model.variant
    if (model.effort !== undefined) body.effort = model.effort
    if (model.thinking !== undefined) body.thinking = model.thinking
    await this.host.request('chat.setModel', body)
  }

  async chatQueueEdit(
    deviceId: string,
    chatId: string,
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ): Promise<void> {
    const body: UiReqBody<'chat.queueEdit'> = {
      deviceId,
      chatId,
      clientMessageId,
      version,
      op,
    }
    if (text !== undefined) body.text = text
    await this.host.request('chat.queueEdit', body)
  }

  async setChatMode(deviceId: string, chatId: string, mode: ChatMode): Promise<void> {
    await this.host.request('chat.setMode', { deviceId, chatId, mode })
  }

  async catalogChat(deviceId: string, chatId: string): Promise<UiResBody<'chat.catalog'>> {
    return this.host.request('chat.catalog', { deviceId, chatId })
  }

  async chatFork(
    deviceId: string,
    chatId: string,
    body: { opId?: string; messageId: string; files?: boolean; rewindFiles?: boolean },
  ): Promise<UiResBody<'chat.fork'>> {
    const files = body.files ?? body.rewindFiles
    return this.host.request('chat.fork', {
      deviceId,
      chatId,
      opId: body.opId ?? newOpId(),
      messageId: body.messageId,
      ...(files === undefined ? {} : { files }),
    })
  }

  async chatRewindFiles(
    deviceId: string,
    chatId: string,
    messageId: string,
    opId?: string,
  ): Promise<UiResBody<'chat.rewindFiles'>> {
    return this.host.request('chat.rewindFiles', {
      deviceId,
      chatId,
      opId: opId ?? newOpId(),
      messageId,
    })
  }

  async chatRevert(
    deviceId: string,
    chatId: string,
    body: { opId?: string; op: 'stage' | 'clear' | 'commit'; messageId?: string; version?: number },
  ): Promise<UiResBody<'chat.revert'>> {
    return this.host.request('chat.revert', {
      deviceId,
      chatId,
      opId: body.opId ?? newOpId(),
      op: body.op,
      ...(body.messageId === undefined ? {} : { messageId: body.messageId }),
      ...(body.version === undefined ? {} : { version: body.version }),
    })
  }

  async chatCompact(deviceId: string, chatId: string): Promise<UiResBody<'chat.compact'>> {
    return this.host.request('chat.compact', { deviceId, chatId })
  }

  async chatRename(
    deviceId: string,
    chatId: string,
    title: string,
  ): Promise<UiResBody<'chat.rename'>> {
    return this.host.request('chat.rename', { deviceId, chatId, title })
  }

  async chatArchive(
    deviceId: string,
    chatId: string,
    archived: boolean,
  ): Promise<UiResBody<'chat.archive'>> {
    return this.host.request('chat.archive', { deviceId, chatId, archived })
  }

  async createTask(
    deviceId: string,
    body: Omit<UiReqBody<'task.create'>, 'deviceId'>,
  ): Promise<TaskCreateResult> {
    return this.host.request('task.create', { deviceId, ...body })
  }

  async cancelTaskSetup(deviceId: string, opId: string): Promise<{ cancelled: boolean }> {
    return this.host.request('task.cancelSetup', { deviceId, opId })
  }

  async archiveTask(
    deviceId: string,
    chatId: string,
    force?: boolean,
    options?: { archiveSubtasks?: boolean; forceSubtasks?: boolean },
  ): Promise<TaskArchiveResult> {
    return this.host.request('task.archive', {
      deviceId,
      chatId,
      ...(force === undefined ? {} : { force }),
      ...(options?.archiveSubtasks === undefined
        ? {}
        : { archiveSubtasks: options.archiveSubtasks }),
      ...(options?.forceSubtasks === undefined ? {} : { forceSubtasks: options.forceSubtasks }),
    })
  }

  async stopChatTask(
    deviceId: string,
    chatId: string,
    toolId: string,
    childRef?: string,
  ): Promise<UiResBody<'chat.stopTask'>> {
    return this.host.request('chat.stopTask', {
      deviceId,
      chatId,
      toolId,
      ...(childRef === undefined ? {} : { childRef }),
    })
  }

  async chatMcp(
    deviceId: string,
    chatId: string,
    body: { op: 'status' | 'toggle' | 'reconnect'; name?: string; enabled?: boolean },
  ): Promise<UiResBody<'chat.mcp'>> {
    return this.host.request('chat.mcp', {
      deviceId,
      chatId,
      op: body.op,
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
    })
  }

  async chatExport(
    deviceId: string,
    chatId: string,
    format: 'markdown' | 'json',
  ): Promise<UiResBody<'chat.export'>> {
    return this.host.request('chat.export', { deviceId, chatId, format })
  }

  async chatDiff(
    deviceId: string,
    chatId: string,
    body: { scope: 'turn' | 'chat'; messageId?: string },
  ): Promise<UiResBody<'chat.diff'>> {
    return this.host.request('chat.diff', {
      deviceId,
      chatId,
      scope: body.scope,
      ...(body.messageId === undefined ? {} : { messageId: body.messageId }),
    })
  }

  async chatChildHistory(
    deviceId: string,
    chatId: string,
    body: { childRef: string; cursor?: string },
  ): Promise<UiResBody<'chat.childHistory'>> {
    return this.host.request('chat.childHistory', {
      deviceId,
      chatId,
      childRef: body.childRef,
      ...(body.cursor === undefined ? {} : { cursor: body.cursor }),
    })
  }

  async chatHistory(
    deviceId: string,
    chatId: string,
    body: { beforeSeq: number; limitTurns?: number },
  ): Promise<UiResBody<'chat.history'>> {
    return this.host.request('chat.history', {
      deviceId,
      chatId,
      beforeSeq: body.beforeSeq,
      ...(body.limitTurns === undefined ? {} : { limitTurns: body.limitTurns }),
    })
  }

  async getChatBlobChunk(
    deviceId: string,
    chatId: string,
    blobId: string,
    offset: number,
    length: number,
  ): Promise<UiResBody<'chat.blobGet'>> {
    return this.host.request('chat.blobGet', { deviceId, chatId, blobId, offset, length })
  }

  async fetchChatBlob(
    deviceId: string,
    chatId: string,
    blobRef: ChatBlobRef,
    options: {
      onProgress?: (received: number, total: number) => void
      signal?: AbortSignal
    } = {},
  ): Promise<Uint8Array> {
    const parts: Uint8Array[] = []
    let offset = 0
    while (offset < blobRef.bytes) {
      if (isAborted(options.signal)) throw abortError()
      const length = Math.min(MAX_CHAT_BLOB_CHUNK_BYTES, blobRef.bytes - offset)
      const chunk = await this.getChatBlobChunk(deviceId, chatId, blobRef.blobId, offset, length)
      if (isAborted(options.signal)) throw abortError()
      const bytes = base64ToBytes(chunk.data)
      parts.push(bytes)
      offset += bytes.byteLength
      options.onProgress?.(offset, blobRef.bytes)
      if (chunk.eof || bytes.byteLength === 0) break
    }
    return concatBytes(parts)
  }

  async fetchChatBlobText(
    deviceId: string,
    chatId: string,
    blobRef: ChatBlobRef,
    options: {
      onProgress?: (received: number, total: number) => void
      signal?: AbortSignal
    } = {},
  ): Promise<string> {
    const bytes = await this.fetchChatBlob(deviceId, chatId, blobRef, options)
    return new TextDecoder().decode(bytes)
  }

  async closeChat(deviceId: string, chatId: string): Promise<void> {
    const key = chatKey(deviceId, chatId)
    const entry = this.chatSubs.get(key)
    if (entry !== undefined) this.releaseChatEntry(entry)
    await this.host.request('chat.close', { deviceId, chatId })
  }

  async subscribeChat(
    deviceId: string,
    chatId: string,
    fromSeq: number,
  ): Promise<ChatSubscribeResponse> {
    const key = chatKey(deviceId, chatId)
    let entry = this.chatSubs.get(key)
    if (entry === undefined) {
      entry = {
        deviceId,
        chatId,
        lastApplied: fromSeq,
        subscriptionId: null,
        replayTo: 0,
        phase: 'idle',
        gen: 0,
        connGen: this.host.connGen(),
        summary: null,
        buffered: new Map(),
        resubscribeTimer: null,
      }
      this.chatSubs.set(key, entry)
    }
    return this.startChatSubscribe(entry, fromSeq, true)
  }

  async unsubscribeChat(deviceId: string, chatId: string): Promise<void> {
    const key = chatKey(deviceId, chatId)
    const entry = this.chatSubs.get(key)
    if (entry !== undefined) this.releaseChatEntry(entry)
    if (!this.host.isOpen()) return
    await this.host.request('chat.unsubscribe', { deviceId, chatId })
  }

  handleChatEvent(payload: unknown): void {
    const body = payload as {
      deviceId: string
      chatId: string
      seq: number
      event: ChatStreamEvent
      subscriptionId?: string
    }
    const entry = this.chatSubs.get(chatKey(body.deviceId, body.chatId))
    if (entry === undefined || entry.connGen !== this.host.connGen()) return
    const frame: ChatFrame = body
    if (body.subscriptionId !== undefined) {
      if (entry.subscriptionId === null || entry.subscriptionId !== body.subscriptionId) return
      if (entry.phase === 'subscribing') {
        this.bufferChatFrame(entry, frame)
        return
      }
      this.applyChatFrame(entry, frame)
      return
    }
    if (entry.phase !== 'live') {
      this.bufferChatFrame(entry, frame)
      return
    }
    this.applyChatFrame(entry, frame)
  }

  private releaseChatEntry(entry: ChatSubscriptionEntry): void {
    if (entry.resubscribeTimer !== null) clearTimeout(entry.resubscribeTimer)
    entry.resubscribeTimer = null
    entry.buffered.clear()
    const key = chatKey(entry.deviceId, entry.chatId)
    if (this.chatSubs.get(key) === entry) this.chatSubs.delete(key)
  }

  private startChatSubscribe(
    entry: ChatSubscriptionEntry,
    fromSeq: number,
    reset: boolean,
  ): Promise<ChatSubscribeResponse> {
    if (!this.host.isOpen()) {
      return Promise.reject(new ConnectionError('INTERNAL', 'connection is not open'))
    }
    if (entry.resubscribeTimer !== null) {
      clearTimeout(entry.resubscribeTimer)
      entry.resubscribeTimer = null
    }
    if (reset) {
      entry.lastApplied = fromSeq
      entry.subscriptionId = null
      entry.replayTo = 0
      entry.summary = null
    }
    entry.buffered.clear()
    const gen = ++entry.gen
    entry.connGen = this.host.connGen()
    entry.phase = 'subscribing'
    const body: UiReqBody<'chat.subscribe'> = {
      deviceId: entry.deviceId,
      chatId: entry.chatId,
      fromSeq: entry.lastApplied,
    }
    if (entry.subscriptionId !== null) body.subscriptionId = entry.subscriptionId
    return this.host.request('chat.subscribe', body).then(
      response => {
        if (this.isCurrentChatEntry(entry, gen)) this.acceptChatAck(entry, response)
        return response
      },
      (error: unknown) => {
        if (this.isCurrentChatEntry(entry, gen)) {
          entry.phase = 'idle'
          entry.subscriptionId = null
          this.host.emit({
            type: 'chat-subscribe-failed',
            deviceId: entry.deviceId,
            chatId: entry.chatId,
            error: asError(error),
          })
        }
        throw error
      },
    )
  }

  private isCurrentChatEntry(entry: ChatSubscriptionEntry, gen: number): boolean {
    return (
      this.chatSubs.get(chatKey(entry.deviceId, entry.chatId)) === entry &&
      entry.gen === gen &&
      entry.connGen === this.host.connGen() &&
      this.host.isOpen()
    )
  }

  private acceptChatAck(entry: ChatSubscriptionEntry, response: ChatSubscribeResponse): void {
    entry.subscriptionId = response.subscriptionId
    entry.summary = response.summary
    entry.replayTo = response.replayTo
    entry.phase = entry.lastApplied >= response.replayTo ? 'live' : 'replaying'
    this.host.emit({
      type: 'chat-subscribed',
      deviceId: entry.deviceId,
      chatId: entry.chatId,
      subscriptionId: response.subscriptionId,
      summary: response.summary,
      replayTo: response.replayTo,
    })
    if (entry.phase === 'live') this.markChatLive(entry)
    this.flushChatBuffer(entry)
  }

  private markChatLive(entry: ChatSubscriptionEntry): void {
    this.host.emit({ type: 'chat-live', deviceId: entry.deviceId, chatId: entry.chatId })
  }

  private bufferChatFrame(entry: ChatSubscriptionEntry, frame: ChatFrame): void {
    entry.buffered.set(frame.seq, frame)
    if (entry.buffered.size > 2048) {
      const oldest = entry.buffered.keys().next().value
      if (oldest !== undefined) entry.buffered.delete(oldest)
    }
  }

  private applyChatFrame(entry: ChatSubscriptionEntry, frame: ChatFrame): void {
    if (frame.event.type === 'snapshot') {
      if (frame.event.baseSeq <= entry.lastApplied && frame.seq <= entry.lastApplied) return
      entry.lastApplied = Math.max(entry.lastApplied, frame.seq, frame.event.baseSeq)
      this.host.emit({
        type: 'chat-event',
        deviceId: entry.deviceId,
        chatId: entry.chatId,
        seq: frame.seq,
        event: frame.event,
      })
      this.finishChatFrame(entry)
      return
    }
    if (frame.seq <= entry.lastApplied) return
    if (frame.seq !== entry.lastApplied + 1) {
      this.scheduleChatResubscribe(entry)
      return
    }
    entry.lastApplied = frame.seq
    this.host.emit({
      type: 'chat-event',
      deviceId: entry.deviceId,
      chatId: entry.chatId,
      seq: frame.seq,
      event: frame.event,
    })
    this.finishChatFrame(entry)
  }

  private finishChatFrame(entry: ChatSubscriptionEntry): void {
    if (entry.phase === 'replaying' && entry.lastApplied >= entry.replayTo) {
      entry.phase = 'live'
      this.markChatLive(entry)
      this.flushChatBuffer(entry)
    }
  }

  private flushChatBuffer(entry: ChatSubscriptionEntry): void {
    if (entry.buffered.size === 0) return
    const frames = [...entry.buffered.values()].sort((left, right) => left.seq - right.seq)
    for (const frame of frames) {
      if (entry.buffered.get(frame.seq) !== frame) continue
      if (
        entry.phase === 'replaying' &&
        frame.seq > entry.replayTo &&
        frame.event.type !== 'snapshot'
      ) {
        break
      }
      if (frame.event.type === 'snapshot') {
        if (frame.event.baseSeq <= entry.lastApplied && frame.seq <= entry.lastApplied) {
          entry.buffered.delete(frame.seq)
          continue
        }
      } else if (frame.seq <= entry.lastApplied) {
        entry.buffered.delete(frame.seq)
        continue
      } else if (frame.seq !== entry.lastApplied + 1) {
        this.scheduleChatResubscribe(entry)
        return
      }
      entry.buffered.delete(frame.seq)
      this.applyChatFrame(entry, frame)
      if (entry.phase === 'subscribing') return
    }
  }

  private scheduleChatResubscribe(entry: ChatSubscriptionEntry): void {
    if (entry.resubscribeTimer !== null) return
    entry.resubscribeTimer = setTimeout(() => {
      entry.resubscribeTimer = null
      if (!this.host.isOpen()) return
      if (this.chatSubs.get(chatKey(entry.deviceId, entry.chatId)) !== entry) return
      entry.buffered.clear()
      void this.startChatSubscribe(entry, entry.lastApplied, false).catch(() => undefined)
    }, 0)
  }
}
