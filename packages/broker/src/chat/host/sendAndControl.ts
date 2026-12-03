import {
  chatQueueEditBodySchema,
  chatSendBodySchema,
  chatSendV3BodySchema,
  chatSetModeBodySchema,
  chatSetModelBodySchema,
  chatStopTaskBodySchema,
  isChatCommandDenied,
  isChatModeFor,
  isExplicitBgToolCall,
  isSubagentToolCall,
  type ChatMessage,
  type ChatSendDelivery,
  type ChatSendV3Body,
  type ChatStopTaskResponse,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import type {
  EngineAdapter,
  QueueEditRequest,
  SendPayload,
  SetModelRequest,
} from '../contracts.js'
import { ChatOpError } from '../errors.js'
import { prepareImageAttachments } from '../images.js'
import {
  appendChatAnchor,
  computeMessageActions,
  type ChatAnchorEntry,
  type ChatMeta,
  type ReconstructedChat,
} from '../log.js'
import { isRecord } from '../wire.js'
import type { HostAdapterEventHandler } from './adapterEvents.js'
import { nowIso, withoutEmpty } from './helpers.js'
import { CHAT_TYPED_OP_COMMANDS } from './types.js'

export interface HostSendAndControlContext {
  root: string
  chatId: string
  logger: Logger
  events: HostAdapterEventHandler
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getAdapter: () => EngineAdapter | null
  persistMetaInBarrier: () => Promise<void>
  record: (event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)) => Promise<void>
}

function isBusyAdapterError(error: unknown): boolean {
  if (error instanceof ChatOpError && error.code === 'CHAT_BUSY') return true
  const msg = error instanceof Error ? error.message : String(error)
  return /chat_busy|busy|already running|turn.*active|in progress|正在生成|运行中/i.test(msg)
}

/** 发送消息、中断、模式/模型切换与排队项编辑操作。 */
export class HostSendAndControlOps {
  constructor(private readonly ctx: HostSendAndControlContext) {}

  async opSend(body: unknown): Promise<{ delivery?: ChatSendDelivery; queued?: boolean }> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (meta.closedAt !== undefined) throw new ChatOpError('BAD_REQUEST', '对话已关闭')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.send body')
    // clientProto 缺省视为 2；v3 形状的请求只有协商 chat.v3 的 Web 才会发出。
    const clientProto = body.clientProto === 3 ? 3 : 2

    let payload: SendPayload
    let displayText: string
    if ('input' in body || 'clientMessageId' in body) {
      if (clientProto === 2) {
        throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3，不能使用 v3 发送形状')
      }
      const parsed = chatSendV3BodySchema.safeParse({ chatId: meta.chatId, ...body })
      if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.send body')
      await this.ctx.events.ensureAdapterCatalog()
      const features = new Set(this.ctx.events.getCatalog()?.features ?? [])
      const built = this.buildSendPayload(parsed.data, features)
      payload = built.payload
      displayText = built.displayText
    } else {
      const parsed = chatSendBodySchema.safeParse({ chatId: meta.chatId, ...body })
      if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.send body')
      payload = {
        text: parsed.data.text,
        ...(parsed.data.attachments !== undefined ? { attachments: parsed.data.attachments } : {}),
      }
      displayText = parsed.data.text
    }

    const state = this.ctx.getState()
    // OpenCode 有暂存回退时：v2 / 缺 revertVersion 的 v3 发送被拒（REVERT_STAGED），防止拿过期横幅提交。
    const revert = state?.revert
    if (revert?.staged === true) {
      const supplied =
        isRecord(body) && typeof body.revertVersion === 'number' ? body.revertVersion : undefined
      if (clientProto === 2 || supplied !== revert.version) {
        throw new ChatOpError('REVERT_STAGED', '存在暂存回退：发送必须携带当前 revertVersion')
      }
    }

    // 幂等：同 (chatId, clientMessageId) 重试同内容不重复发送；内容不同返回 CONFLICT。
    const clientMessageId = payload.clientMessageId
    if (clientMessageId !== undefined) {
      const existing = state?.messages.find(item => item.clientMessageId === clientMessageId)
      if (existing !== undefined) {
        if (existing.text !== displayText) {
          throw new ChatOpError('CONFLICT', `clientMessageId ${clientMessageId} 已用于不同内容`)
        }
        return { ...(payload.delivery !== undefined ? { delivery: payload.delivery } : {}), queued: false }
      }
      const pendingQueued = this.ctx.events.getPendingQueuedMessage(clientMessageId)
      if (pendingQueued !== undefined) {
        if (pendingQueued.text !== displayText) {
          throw new ChatOpError('CONFLICT', `clientMessageId ${clientMessageId} 已用于不同内容`)
        }
        return { ...(payload.delivery !== undefined ? { delivery: payload.delivery } : {}), queued: true }
      }
    }

    const adapter = this.ctx.getAdapter()
    if (adapter === null) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    }
    // 无 delivery（普通发送）仍要求空闲；排队/插话/立即发送允许运行中提交。
    if (payload.delivery === undefined && state !== null && state.turnState === 'running') {
      throw new ChatOpError('CHAT_BUSY', '对话正在生成中')
    }
    const rawAttachments = payload.attachments
    const attachments =
      rawAttachments === undefined ? undefined : await prepareImageAttachments(rawAttachments)
    const outgoing: SendPayload = {
      ...payload,
      ...(attachments !== undefined && attachments.length > 0
        ? { attachments }
        : { attachments: undefined }),
    }
    if (outgoing.attachments === undefined) delete outgoing.attachments

    // V12：携带匹配 revertVersion 的下一条发送会让暂存回退定稿，代际递增并清掉 staged。
    if (revert?.staged === true) {
      await this.ctx.events.bumpAnchorGeneration()
      await this.ctx.record({
        type: 'revert_state',
        staged: false,
        version: revert.version,
      })
    }

    await this.ctx.events.ensureAdapterCatalog()
    const liveState = this.ctx.getState()
    const isCurrentlyRunning = liveState !== null && liveState.turnState === 'running'
    if (payload.delivery === undefined && isCurrentlyRunning) {
      throw new ChatOpError('CHAT_BUSY', '对话正在生成中')
    }
    const cleanAttachments =
      attachments !== undefined && attachments.length > 0
        ? attachments.map(item => withoutEmpty(item))
        : undefined
    // 运行中排队/插话/立即发送的消息不在提交瞬间插入对话流，待引擎真正生效（user_message_delivered）时再嵌入，
    // 保证气泡位置与对应轮次对齐，且编辑/取消排队项不会在对话里残留旧内容。
    const deferUserMessage =
      payload.delivery !== undefined &&
      clientMessageId !== undefined &&
      isCurrentlyRunning
    if (deferUserMessage) {
      this.ctx.events.registerPendingQueuedMessage({
        clientMessageId,
        text: displayText,
        ...(cleanAttachments !== undefined ? { attachments: cleanAttachments } : {}),
      })
    } else {
      const preAnchor = adapter.prepareUserAnchor?.(outgoing)
      let recordedAnchor: ChatAnchorEntry | undefined
      await this.ctx.record(seq => {
        const messageId = `m${seq}`
        const baseMessage: ChatMessage = {
          role: 'user',
          text: displayText,
          at: nowIso(),
          id: messageId,
          ...(clientMessageId !== undefined ? { clientMessageId } : {}),
          ...(cleanAttachments !== undefined ? { attachments: cleanAttachments } : {}),
        }
        if (preAnchor !== undefined) {
          const currentMeta = this.ctx.getMeta()
          if (currentMeta !== null) {
            const nativeSession =
              preAnchor.nativeSession.length > 0
                ? preAnchor.nativeSession
                : (currentMeta.resumeId ?? '')
            const generation = this.ctx.events.getGeneration()
            recordedAnchor = {
              id: messageId,
              nativeSession,
              generation,
              ...(preAnchor.claude !== undefined ? { claude: preAnchor.claude } : {}),
              ...(preAnchor.opencode !== undefined ? { opencode: preAnchor.opencode } : {}),
            }
            this.ctx.events.setAnchor(messageId, recordedAnchor)
            const actions = computeMessageActions(baseMessage, recordedAnchor, {
              engine: currentMeta.engine,
              nativeSession: nativeSession.length > 0 ? nativeSession : undefined,
              generation,
              features: this.ctx.events.currentFeatures(),
            })
            if (actions !== undefined) baseMessage.actions = actions
          }
        }
        return {
          type: 'message',
          message: baseMessage,
        }
      })
      if (recordedAnchor !== undefined) {
        await appendChatAnchor(this.ctx.root, this.ctx.chatId, recordedAnchor)
      }
    }
    try {
      await adapter.send(outgoing)
    } catch (error) {
      if (deferUserMessage && clientMessageId !== undefined) {
        this.ctx.events.deletePendingQueuedMessage(clientMessageId)
      }
      if (isBusyAdapterError(error)) {
        throw new ChatOpError('CHAT_BUSY', (error as Error).message)
      }
      await this.ctx.record({
        type: 'error',
        kind: 'engine',
        message: `发送失败：${(error as Error).message}`,
      })
      throw new ChatOpError('INTERNAL', (error as Error).message)
    }
    return {
      ...(payload.delivery !== undefined ? { delivery: payload.delivery } : {}),
      queued: deferUserMessage && payload.delivery === 'queue',
    }
  }

  /**
   * V5 执行端校验：把 v3 输入转成适配器载荷，并按适配器 catalog 能力门控。
   * 未声明能力时拒绝对应字段（UNSUPPORTED_BY_DEVICE），不静默降级成普通 prompt。
   */
  private buildSendPayload(
    input: ChatSendV3Body,
    features: ReadonlySet<string>,
  ): { payload: SendPayload; displayText: string } {
    const base = {
      ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
      clientMessageId: input.clientMessageId,
    }
    if (input.delivery !== undefined) {
      const required: Partial<Record<ChatSendDelivery, string>> = {
        queue: 'queue',
        steer: 'steer',
        interrupt: 'interrupt',
      }
      const feature = required[input.delivery]
      if (feature === undefined) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', `delivery ${input.delivery} 尚未对外公布`)
      }
      if (!features.has(feature)) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', `该引擎不支持 ${input.delivery} 发送`)
      }
    }
    if (input.input.kind === 'prompt') {
      const mentions = input.input.mentions
      if (mentions !== undefined && mentions.length > 0 && !features.has('mentions')) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持 mentions')
      }
      // prompt 首字符是 `/` 或 `!` 时按纯文本处理：这里直接作为 text，不当作命令。
      return {
        payload: {
          ...base,
          text: input.input.text,
          ...(input.input.attachments !== undefined
            ? { attachments: input.input.attachments }
            : {}),
          ...(mentions !== undefined && mentions.length > 0 ? { mentions } : {}),
        },
        displayText: input.input.text,
      }
    }
    if (input.input.kind === 'command') {
      const name = input.input.name
      if (isChatCommandDenied(name)) {
        throw new ChatOpError('BAD_REQUEST', `命令 /${name} 不允许在对话中执行`)
      }
      if (CHAT_TYPED_OP_COMMANDS.has(name.toLowerCase())) {
        throw new ChatOpError(
          'BAD_REQUEST',
          `命令 /${name} 会改变模型/权限/会话状态，请使用界面操作`,
        )
      }
      if (!features.has('commands')) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持命令执行')
      }
      const displayText = `/${name}${input.input.args !== undefined ? ` ${input.input.args}` : ''}`
      return {
        payload: {
          ...base,
          text: '',
          command: {
            name,
            ...(input.input.args !== undefined ? { args: input.input.args } : {}),
          },
        },
        displayText,
      }
    }
    if (!features.has('shell')) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持 shell 输入')
    }
    return {
      payload: { ...base, text: '', shell: { command: input.input.command } },
      displayText: `!${input.input.command}`,
    }
  }

  async opInterrupt(): Promise<void> {
    const adapter = this.ctx.getAdapter()
    const state = this.ctx.getState()
    if (adapter === null) return
    if (state !== null && state.turnState !== 'running') return
    try {
      await adapter.interrupt()
    } catch (error) {
      this.ctx.logger.warn(`adapter interrupt failed: ${(error as Error).message}`)
    }
  }

  async opSetMode(body: unknown): Promise<void> {
    const meta = this.ctx.getMeta()
    const state = this.ctx.getState()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setMode body')
    const clientProto = body.clientProto === 3 ? 3 : 2
    const parsed = chatSetModeBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setMode body')
    const mode = parsed.data.mode
    if (!isChatModeFor(meta.engine, mode)) {
      throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${meta.engine}`)
    }
    // V6：v3 放开运行中切换（按适配器原生语义即时或下一轮生效）；v2 仍要求空闲。
    if (clientProto !== 3 && state !== null && state.turnState !== 'idle') {
      throw new ChatOpError('CHAT_BUSY', '仅空闲时才能切换模式')
    }
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    await adapter.setMode(mode)
    meta.mode = mode
    meta.updatedAt = nowIso()
    if (state !== null) state.mode = mode
    await this.ctx.persistMetaInBarrier()
    await this.ctx.record({ type: 'mode_changed', mode })
  }

  /** V6：只允许本对话 catalog 目录内的模型；失败不改 current。 */
  async opSetModel(body: unknown): Promise<void> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setModel body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatSetModelBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setModel body')
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (adapter.setModel === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持切换模型')
    }
    const target = this.ctx.events.catalogModels().find(model => model.id === parsed.data.model)
    if (target === undefined) {
      throw new ChatOpError('BAD_REQUEST', '模型不在本对话的目录内')
    }
    if (
      parsed.data.variant !== undefined &&
      target.variants !== undefined &&
      !target.variants.includes(parsed.data.variant)
    ) {
      throw new ChatOpError('BAD_REQUEST', 'variant 不在该模型允许的取值内')
    }
    if (
      parsed.data.effort !== undefined &&
      target.efforts !== undefined &&
      !target.efforts.includes(parsed.data.effort)
    ) {
      throw new ChatOpError('BAD_REQUEST', 'effort 不在该模型允许的取值内')
    }
    if (parsed.data.thinking === true && target.thinking === false) {
      throw new ChatOpError('BAD_REQUEST', '该模型不支持 thinking')
    }
    const request: SetModelRequest = {
      model: parsed.data.model,
      ...(parsed.data.variant !== undefined ? { variant: parsed.data.variant } : {}),
      ...(parsed.data.effort !== undefined ? { effort: parsed.data.effort } : {}),
      ...(parsed.data.thinking !== undefined ? { thinking: parsed.data.thinking } : {}),
    }
    await adapter.setModel(request)
    await this.ctx.record({
      type: 'model_changed',
      model: request.model,
      ...(request.variant !== undefined ? { variant: request.variant } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.thinking !== undefined ? { thinking: request.thinking } : {}),
    })
  }

  /** V5：编辑排队项。host 校验 clientMessageId / version / op 能力后透传给适配器。 */
  async opQueueEdit(body: unknown): Promise<void> {
    const meta = this.ctx.getMeta()
    const state = this.ctx.getState()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.queueEdit body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatQueueEditBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.queueEdit body')
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (adapter.queueEdit === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持编辑排队项')
    }
    const item = state?.queue?.items.find(
      entry => entry.clientMessageId === parsed.data.clientMessageId,
    )
    if (item === undefined) {
      throw new ChatOpError('NOT_FOUND', '排队项不存在或已送达')
    }
    if (item.version !== parsed.data.version) {
      throw new ChatOpError('CONFLICT', '排队项版本已变化，请刷新后重试')
    }
    await this.ctx.events.ensureAdapterCatalog()
    const features = new Set(this.ctx.events.getCatalog()?.features ?? [])
    if (parsed.data.op === 'replace') {
      if (!item.actions.includes('replace')) {
        throw new ChatOpError(
          'UNSUPPORTED_BY_DEVICE',
          '该排队项不支持替换编辑（第三批仅对声明 replace 的队列项开放）',
        )
      }
      if (item.state !== 'queued') {
        throw new ChatOpError('CONFLICT', '排队项已开始发送，无法替换')
      }
    }
    if (parsed.data.op === 'cancel' && !features.has('queueCancel')) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持取消排队项')
    }
    if (parsed.data.op === 'steer' && !features.has('steer')) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持插话')
    }
    const request: QueueEditRequest = {
      clientMessageId: parsed.data.clientMessageId,
      version: parsed.data.version,
      op: parsed.data.op,
      ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
    }
    await adapter.queueEdit(request)
    if (request.op === 'replace' && request.text !== undefined) {
      this.ctx.events.updatePendingQueuedMessageText(request.clientMessageId, request.text)
    } else if (request.op === 'cancel') {
      this.ctx.events.deletePendingQueuedMessage(request.clientMessageId)
    }
  }

  /** chat.v3：手动停止单个运行中的后台任务或子代理。 */
  async opStopTask(body: unknown): Promise<ChatStopTaskResponse> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (meta.closedAt !== undefined) return { stopped: false }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.stopTask body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatStopTaskBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.stopTask body')
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (adapter.stopTask === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持单独停止后台任务')
    }
    const stopped = await adapter.stopTask({
      toolId: parsed.data.toolId,
      ...(parsed.data.childRef !== undefined ? { childRef: parsed.data.childRef } : {}),
    })
    if (stopped) return { stopped: true }

    // 引擎侧已无该活跃任务但事件流里仍卡在 running/started（如丢失结束通知）：由 host 兜底收尾解卡。
    const state = this.ctx.getState()
    const stale = state?.runningTools.get(parsed.data.toolId)
    if (
      stale !== undefined &&
      (state?.turnState !== 'running' || isSubagentToolCall(stale) || isExplicitBgToolCall(stale))
    ) {
      await this.ctx.record({
        type: 'tool_call',
        id: stale.id,
        name: stale.name,
        status: 'failed',
        summary: stale.summary,
        output: isSubagentToolCall(stale) ? '子代理已停止' : '后台任务已停止',
        ...(stale.kind !== undefined ? { kind: stale.kind } : {}),
        ...(stale.detail !== undefined ? { detail: stale.detail } : {}),
        ...(stale.parentId !== undefined ? { parentId: stale.parentId } : {}),
        ...(stale.childRef !== undefined ? { childRef: stale.childRef } : {}),
      })
      return { stopped: true }
    }
    return { stopped: false }
  }
}
