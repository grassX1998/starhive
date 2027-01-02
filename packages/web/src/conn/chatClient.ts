import {
  MAX_CHAT_BLOB_CHUNK_BYTES,
  type ChatAttachment,
  type ChatBlobRef,
  type ChatEngine,
  type ChatMode,
  type ChatSendDelivery,
  type ChatSendV3Input,
  type ChatSubscribeResponse,
  type UiReqBody,
  type UiResBody,
} from '@starhive/protocol'

import { ChatSubscriptionManager } from './chatSubscription'
import { abortError, base64ToBytes, concatBytes, isAborted, newOpId } from './helpers'
import type { ConnChannelHost, TaskArchiveResult, TaskCreateResult } from './types'

/** `chat.*` / `task.*` RPC 封装（订阅状态机委托给 {@link ChatSubscriptionManager}）。 */
export class ChatRpcClient {
  private readonly subs: ChatSubscriptionManager

  constructor(private readonly host: ConnChannelHost) {
    this.subs = new ChatSubscriptionManager(host)
  }

  dispose(): void {
    this.subs.dispose()
  }

  resetOnClose(): void {
    this.subs.resetOnClose()
  }

  collectForResume(connGen: number): {
    chatGenerations: Map<string, number>
    chats: NonNullable<UiReqBody<'resume'>['chats']>
  } {
    return this.subs.collectForResume(connGen)
  }

  applyResume(
    body: UiResBody<'resume'>,
    connGen: number,
    chatGenerations: Map<string, number>,
  ): void {
    this.subs.applyResume(body, connGen, chatGenerations)
  }

  failResume(connGen: number): void {
    this.subs.failResume(connGen)
  }

  handleChatEvent(payload: unknown): void {
    this.subs.handleChatEvent(payload)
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
    accountOptions?: { accountId?: string; accountPinned?: boolean },
  ): Promise<{ chatId: string }> {
    const body: UiReqBody<'chat.create'> = { deviceId, engine, cwd }
    if (mode !== undefined) body.mode = mode
    if (accountOptions?.accountId !== undefined) body.accountId = accountOptions.accountId
    if (accountOptions?.accountPinned === true) body.accountPinned = true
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

  async setTaskIntent(
    deviceId: string,
    body: Omit<UiReqBody<'task.setIntent'>, 'deviceId'>,
  ): Promise<UiResBody<'task.setIntent'>> {
    return this.host.request('task.setIntent', { deviceId, ...body })
  }

  async setTaskRecyclePolicy(
    deviceId: string,
    body: Omit<UiReqBody<'task.setRecyclePolicy'>, 'deviceId'>,
  ): Promise<UiResBody<'task.setRecyclePolicy'>> {
    return this.host.request('task.setRecyclePolicy', { deviceId, ...body })
  }

  async promoteTaskWorkspace(
    deviceId: string,
    body: Omit<UiReqBody<'task.promoteWorkspace'>, 'deviceId'>,
  ): Promise<UiResBody<'task.promoteWorkspace'>> {
    return this.host.request('task.promoteWorkspace', { deviceId, ...body })
  }

  async respondTaskPromotion(
    deviceId: string,
    body: Omit<UiReqBody<'task.respondPromotion'>, 'deviceId'>,
  ): Promise<UiResBody<'task.respondPromotion'>> {
    return this.host.request('task.respondPromotion', { deviceId, ...body })
  }

  async reopenTask(
    deviceId: string,
    body: Omit<UiReqBody<'task.reopen'>, 'deviceId'>,
  ): Promise<UiResBody<'task.reopen'>> {
    return this.host.request('task.reopen', { deviceId, ...body })
  }

  async archiveTask(
    deviceId: string,
    chatId: string,
    force?: boolean,
    options?: {
      archiveSubtasks?: boolean
      forceSubtasks?: boolean
      archiveChildren?: boolean
      forceChildren?: boolean
      archiveOwnerPlan?: boolean
      keepBranch?: boolean
      rollbackChanges?: boolean
      dismissFindingPermanently?: boolean
      dismissFindingReason?: string
    },
  ): Promise<TaskArchiveResult> {
    return this.host.request('task.archive', {
      deviceId,
      chatId,
      ...(force === undefined ? {} : { force }),
      ...(options?.archiveSubtasks === undefined
        ? {}
        : { archiveSubtasks: options.archiveSubtasks }),
      ...(options?.forceSubtasks === undefined ? {} : { forceSubtasks: options.forceSubtasks }),
      ...(options?.archiveChildren === undefined
        ? {}
        : { archiveChildren: options.archiveChildren }),
      ...(options?.forceChildren === undefined ? {} : { forceChildren: options.forceChildren }),
      ...(options?.archiveOwnerPlan === undefined
        ? {}
        : { archiveOwnerPlan: options.archiveOwnerPlan }),
      ...(options?.keepBranch === undefined ? {} : { keepBranch: options.keepBranch }),
      ...(options?.rollbackChanges === undefined
        ? {}
        : { rollbackChanges: options.rollbackChanges }),
      ...(options?.dismissFindingPermanently === undefined
        ? {}
        : { dismissFindingPermanently: options.dismissFindingPermanently }),
      ...(options?.dismissFindingReason === undefined
        ? {}
        : { dismissFindingReason: options.dismissFindingReason }),
    })
  }

  async executeTaskStagingDrafts(
    deviceId: string,
    body: Omit<UiReqBody<'task.executeStagingDrafts'>, 'deviceId'>,
  ): Promise<UiResBody<'task.executeStagingDrafts'>> {
    return this.host.request('task.executeStagingDrafts', { deviceId, ...body })
  }

  async projectInspect(
    deviceId: string,
    projectPath: string,
  ): Promise<UiResBody<'project.inspect'>> {
    return this.host.request('project.inspect', { deviceId, projectPath })
  }

  async projectGitInit(
    deviceId: string,
    body: Omit<UiReqBody<'project.gitInit'>, 'deviceId'>,
  ): Promise<UiResBody<'project.gitInit'>> {
    return this.host.request('project.gitInit', { deviceId, ...body })
  }

  async mergeTaskLocal(
    deviceId: string,
    body: Omit<UiReqBody<'task.mergeLocal'>, 'deviceId'>,
  ): Promise<UiResBody<'task.mergeLocal'>> {
    return this.host.request('task.mergeLocal', { deviceId, ...body })
  }

  async taskDiff(
    deviceId: string,
    chatId: string,
    opts?: Omit<UiReqBody<'task.diff'>, 'deviceId' | 'chatId'>,
  ): Promise<UiResBody<'task.diff'>> {
    return this.host.request('task.diff', { deviceId, chatId, ...(opts ?? {}) })
  }

  async taskNonGitDiff(
    deviceId: string,
    chatId: string,
  ): Promise<UiResBody<'task.nonGitDiff'>> {
    return this.host.request('task.nonGitDiff', { deviceId, chatId })
  }

  async taskRollback(
    deviceId: string,
    body: Omit<UiReqBody<'task.rollback'>, 'deviceId'>,
  ): Promise<UiResBody<'task.rollback'>> {
    return this.host.request('task.rollback', { deviceId, ...body })
  }

  async taskApplyCopy(
    deviceId: string,
    body: Omit<UiReqBody<'task.applyCopy'>, 'deviceId'>,
  ): Promise<UiResBody<'task.applyCopy'>> {
    return this.host.request('task.applyCopy', { deviceId, ...body })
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

  async muteChatStall(
    deviceId: string,
    chatId: string,
    turnId?: string,
  ): Promise<UiResBody<'chat.muteStall'>> {
    return this.host.request('chat.muteStall', {
      deviceId,
      chatId,
      ...(turnId === undefined ? {} : { turnId }),
    })
  }

  async restartChatEngine(
    deviceId: string,
    chatId: string,
  ): Promise<UiResBody<'chat.restartEngine'>> {
    return this.host.request('chat.restartEngine', {
      deviceId,
      chatId,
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
    this.subs.release(deviceId, chatId)
    await this.host.request('chat.close', { deviceId, chatId })
  }

  subscribeChat(deviceId: string, chatId: string, fromSeq: number): Promise<ChatSubscribeResponse> {
    return this.subs.subscribeChat(deviceId, chatId, fromSeq)
  }

  unsubscribeChat(deviceId: string, chatId: string): Promise<void> {
    return this.subs.unsubscribeChat(deviceId, chatId)
  }
}
