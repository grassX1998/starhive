import { rm } from 'node:fs/promises'

import {
  MAX_CHAT_TEXT_CHARS,
  chatChildHistoryBodySchema,
  chatCompactBodySchema,
  chatDiffBodySchema,
  chatExportBodySchema,
  chatForkBodySchema,
  chatIdSchema,
  chatMcpBodySchema,
  chatRenameBodySchema,
  chatRevertBodySchema,
  chatRewindFilesBodySchema,
  type ChatBlobRef,
  type ChatCatalogMcp,
  type ChatForkResponse,
  type ChatMessage,
  type ChatRevertState,
  type ChatRewindFilesResponse,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { EngineAdapter } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import {
  appendChatAnchors,
  appendChatEvents,
  chatPaths,
  computeMessageActions,
  ensureChatDir,
  inheritChatBlobs,
  opencodeFamilyDir,
  writeChatMeta,
  type ChatAnchorEntry,
  type ChatMeta,
  type LoggedChatEvent,
  type ReconstructedChat,
} from '../log.js'
import { isRecord } from '../wire.js'
import type { HostAdapterEventHandler } from './adapterEvents.js'
import { collectChatLogDiff, nowIso, renderFallbackExport } from './helpers.js'

export interface HostSessionOpsContext {
  root: string
  chatId: string
  events: HostAdapterEventHandler
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getAdapter: () => EngineAdapter | null
  touchMeta: () => void
  persistMetaInBarrier: () => Promise<void>
  record: (event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)) => Promise<void>
  putBlobToChat: (
    bytes: Uint8Array,
    mime: string,
    source?: { seq?: number; requestId?: string },
  ) => Promise<ChatBlobRef>
}

/** 会话级操作：fork / rewindFiles / revert / compact / rename / mcp / export / diff / childHistory。 */
export class HostSessionOps {
  constructor(private readonly ctx: HostSessionOpsContext) {}

  /**
   * V9 破坏性操作公共排他段前置：
   * 1. 确认对话处于空闲（非 running）；
   * 2. 确认无活跃待发送排队项（queued / sending）。
   */
  private requireDestructiveIdle(): void {
    const state = this.ctx.getState()
    const meta = this.ctx.getMeta()
    if (state === null || meta === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (meta.closedAt !== undefined) {
      throw new ChatOpError('BAD_REQUEST', '对话已关闭')
    }
    if (state.turnState === 'running') {
      throw new ChatOpError('CHAT_BUSY', '对话正在生成中，请先停止')
    }
    const hasActiveQueue =
      state.queue?.items.some(item => item.state === 'queued' || item.state === 'sending') ?? false
    if (hasActiveQueue) {
      throw new ChatOpError('CHAT_BUSY', '存在待发送排队项，请先取消或等待完成')
    }
  }

  /** V2/V9：重新校验消息及其原生锚点仍属于当前 nativeSession 与当前 generation。 */
  private requireValidUserAnchor(messageId: string): {
    message: ChatMessage
    index: number
    anchor: ChatAnchorEntry
  } {
    const state = this.ctx.getState()
    const meta = this.ctx.getMeta()
    if (state === null || meta === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    const index = state.messages.findIndex(item => item.id === messageId)
    const message = index >= 0 ? state.messages[index] : undefined
    if (message === undefined || message.role !== 'user') {
      throw new ChatOpError('BAD_REQUEST', '未找到对应的用户消息')
    }
    const anchor = this.ctx.events.getAnchor(messageId)
    if (
      anchor === undefined ||
      meta.resumeId === undefined ||
      meta.resumeId.length === 0 ||
      anchor.nativeSession !== meta.resumeId ||
      anchor.generation !== this.ctx.events.getGeneration()
    ) {
      throw new ChatOpError('CONFLICT', '该消息缺少有效锚点或锚点已过期，无法执行此操作')
    }
    return { message, index, anchor }
  }

  /** V9 `chat.fork`：分叉对话（可选先在原会话回退文件）。支持 opId 幂等与 blob 硬链接继承。 */
  async opFork(body: unknown): Promise<ChatForkResponse> {
    const meta = this.ctx.getMeta()
    const state = this.ctx.getState()
    if (meta === null || state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.fork body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const childChatId = typeof body.childChatId === 'string' ? body.childChatId : ''
    if (!chatIdSchema.safeParse(childChatId).success) {
      throw new ChatOpError('INTERNAL', 'missing childChatId for chat.fork')
    }
    const { childChatId: _c, ...restBody } = body
    const parsed = chatForkBodySchema.safeParse({ chatId: meta.chatId, ...restBody })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.fork body')

    const existingRecord = meta.opRecords?.[parsed.data.opId]
    if (existingRecord !== undefined) {
      return existingRecord as ChatForkResponse
    }

    await this.ctx.events.ensureAdapterCatalog()
    const features = this.ctx.events.currentFeatures()
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('fork') || adapter.fork === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持分叉对话')
    }
    if (
      parsed.data.files === true &&
      (!features.has('rewindFiles') || adapter.rewindFiles === undefined)
    ) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持回退文件')
    }

    this.requireDestructiveIdle()
    const {
      message: targetMessage,
      index: msgIndex,
      anchor,
    } = this.requireValidUserAnchor(parsed.data.messageId)

    if (meta.engine === 'claude') {
      if (anchor.claude?.userUuid === undefined) {
        throw new ChatOpError('CONFLICT', '该消息缺少 Claude 原生锚点')
      }
      // V2：首条输入没有 prevUuid，绝不省略参数从最新位置分叉。
      if (anchor.claude.prevUuid === undefined || anchor.claude.prevUuid.length === 0) {
        throw new ChatOpError('BAD_REQUEST', '首条消息之前没有可分叉的历史锚点')
      }
    } else if (meta.engine === 'opencode') {
      if (anchor.opencode?.messageId === undefined || anchor.opencode.messageId.length === 0) {
        throw new ChatOpError('CONFLICT', '该消息缺少 OpenCode 原生锚点')
      }
    } else if (meta.engine === 'codex') {
      if (anchor.codex?.turnId === undefined || anchor.codex.turnId.length === 0) {
        throw new ChatOpError('CONFLICT', '该消息缺少 Codex 原生锚点')
      }
    }

    let filesResult: ChatForkResponse['files']
    let rewindError: string | undefined
    if (parsed.data.files === true) {
      if (
        meta.engine !== 'claude' ||
        anchor.claude === undefined ||
        adapter.rewindFiles === undefined
      ) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持分叉并回退文件')
      }
      const rewind = await adapter.rewindFiles({ userUuid: anchor.claude.userUuid })
      filesResult = {
        status: rewind.status,
        ...(rewind.failed !== undefined && rewind.failed.length > 0
          ? { failed: rewind.failed }
          : {}),
      }
      if (rewind.error !== undefined) rewindError = rewind.error
      if (rewind.status === 'failed') {
        const failedResponse: ChatForkResponse = {
          files: filesResult,
          ...(rewindError !== undefined ? { error: rewindError } : { error: '文件回退失败' }),
        }
        meta.opRecords = { ...(meta.opRecords ?? {}), [parsed.data.opId]: failedResponse }
        await this.ctx.persistMetaInBarrier()
        return failedResponse
      }
    }

    const familyRoot = meta.familyRoot ?? meta.chatId
    const familyDir =
      meta.engine === 'opencode' ? opencodeFamilyDir(this.ctx.root, familyRoot) : undefined
    const forkResult = await adapter.fork({
      nativeSession: meta.resumeId!,
      ...(anchor.claude?.userUuid !== undefined ? { userUuid: anchor.claude.userUuid } : {}),
      ...(anchor.claude?.prevUuid !== undefined ? { prevUuid: anchor.claude.prevUuid } : {}),
      ...(anchor.opencode?.messageId !== undefined ? { messageId: anchor.opencode.messageId } : {}),
      ...(anchor.codex !== undefined ? { codex: anchor.codex } : {}),
      ...(familyDir !== undefined ? { familyDir } : {}),
    })

    const stamp = nowIso()
    try {
      await ensureChatDir(this.ctx.root, childChatId)
      await inheritChatBlobs(this.ctx.root, meta.chatId, childChatId)

      const childEvents: LoggedChatEvent[] = []
      const childAnchors: ChatAnchorEntry[] = []

      if (forkResult.initialMessages !== undefined) {
        for (const [idx, item] of forkResult.initialMessages.entries()) {
          const seq = idx + 1
          const id = `m${seq}`
          const entry: ChatAnchorEntry | undefined =
            item.claude !== undefined || item.opencode !== undefined || item.codex !== undefined
              ? {
                  id,
                  nativeSession: forkResult.resumeId,
                  generation: 0,
                  ...(item.claude !== undefined ? { claude: item.claude } : {}),
                  ...(item.opencode !== undefined ? { opencode: item.opencode } : {}),
                  ...(item.codex !== undefined ? { codex: item.codex } : {}),
                }
              : undefined
          if (entry !== undefined) childAnchors.push(entry)
          const msg: ChatMessage = {
            role: item.role,
            text: item.text.slice(0, MAX_CHAT_TEXT_CHARS),
            at: item.at ?? stamp,
            id,
          }
          const actions = computeMessageActions(msg, entry, {
            engine: meta.engine,
            nativeSession: forkResult.resumeId,
            generation: 0,
            features,
          })
          if (actions !== undefined) msg.actions = actions
          childEvents.push({ seq, event: { type: 'message', message: msg } })
        }
      } else {
        const inheritedMessages = state.messages.slice(0, msgIndex)
        for (const [idx, original] of inheritedMessages.entries()) {
          const seq = idx + 1
          const id = `m${seq}`
          const origAnchor =
            original.id !== undefined ? this.ctx.events.getAnchor(original.id) : undefined
          const entry: ChatAnchorEntry | undefined =
            origAnchor !== undefined
              ? {
                  ...origAnchor,
                  id,
                  nativeSession: forkResult.resumeId,
                  generation: 0,
                }
              : undefined
          if (entry !== undefined) childAnchors.push(entry)
          const msg: ChatMessage = {
            role: original.role,
            text: original.text,
            at: original.at,
            id,
            ...(original.attachments !== undefined ? { attachments: original.attachments } : {}),
          }
          const actions = computeMessageActions(msg, entry, {
            engine: meta.engine,
            nativeSession: forkResult.resumeId,
            generation: 0,
            features,
          })
          if (actions !== undefined) msg.actions = actions
          childEvents.push({ seq, event: { type: 'message', message: msg } })
        }
      }

      if (childEvents.length > 0) {
        await appendChatEvents(this.ctx.root, childChatId, childEvents)
      }
      if (childAnchors.length > 0) {
        await appendChatAnchors(this.ctx.root, childChatId, childAnchors)
      }

      const baseTitle = meta.title ?? targetMessage.text.split('\n')[0]?.trim().slice(0, 32)
      const childMeta: ChatMeta = {
        chatId: childChatId,
        engine: meta.engine,
        cwd: meta.cwd,
        mode: meta.mode,
        ...(meta.kind !== undefined ? { kind: meta.kind } : {}),
        ...(meta.projectPath !== undefined ? { projectPath: meta.projectPath } : {}),
        ...(meta.worktree !== undefined ? { worktree: { ...meta.worktree } } : {}),
        ...(baseTitle !== undefined && baseTitle.length > 0
          ? { title: `${baseTitle} (分支)`.slice(0, 200) }
          : {}),
        createdAt: stamp,
        updatedAt: stamp,
        resumeId: forkResult.resumeId,
        configRev: meta.configRev,
        ...(meta.engineVersion !== undefined ? { engineVersion: meta.engineVersion } : {}),
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
        ...(meta.engine === 'opencode' ? { familyRoot } : {}),
        ...(forkResult.forkFrom !== undefined ? { forkFrom: forkResult.forkFrom } : {}),
      }
      await writeChatMeta(this.ctx.root, childMeta)
    } catch (error) {
      // V3：创建失败时清理孤儿目录。
      await rm(chatPaths(this.ctx.root, childChatId).dir, { recursive: true, force: true }).catch(
        () => undefined,
      )
      throw error
    }

    const response: ChatForkResponse = {
      child: { chatId: childChatId },
      ...(filesResult !== undefined ? { files: filesResult } : {}),
      restoredInput: forkResult.restoredInput ?? targetMessage.text,
      ...(rewindError !== undefined ? { error: rewindError } : {}),
    }
    meta.opRecords = { ...(meta.opRecords ?? {}), [parsed.data.opId]: response }
    await this.ctx.persistMetaInBarrier()
    return response
  }

  /** V9 `chat.rewindFiles`：Claude 文件检查点回退（支持 opId 幂等）。 */
  async opRewindFiles(body: unknown): Promise<ChatRewindFilesResponse> {
    const meta = this.ctx.getMeta()
    const state = this.ctx.getState()
    if (meta === null || state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rewindFiles body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatRewindFilesBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rewindFiles body')

    const existingRecord = meta.opRecords?.[parsed.data.opId]
    if (existingRecord !== undefined) {
      return existingRecord as ChatRewindFilesResponse
    }

    await this.ctx.events.ensureAdapterCatalog()
    const features = this.ctx.events.currentFeatures()
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('rewindFiles') || adapter.rewindFiles === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持回退文件')
    }

    this.requireDestructiveIdle()
    const { anchor } = this.requireValidUserAnchor(parsed.data.messageId)
    if (anchor.claude?.userUuid === undefined || anchor.claude.userUuid.length === 0) {
      throw new ChatOpError('CONFLICT', '该消息缺少文件检查点锚点')
    }

    const result = await adapter.rewindFiles({ userUuid: anchor.claude.userUuid })
    meta.opRecords = { ...(meta.opRecords ?? {}), [parsed.data.opId]: result }
    await this.ctx.persistMetaInBarrier()
    return result
  }

  /** V9 `chat.revert`：OpenCode 暂存 / 取消 / 提交回退（支持 opId 幂等与 version 递增）。 */
  async opRevert(body: unknown): Promise<ChatRevertState> {
    const meta = this.ctx.getMeta()
    const state = this.ctx.getState()
    if (meta === null || state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.revert body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatRevertBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.revert body')

    const existingRecord = meta.opRecords?.[parsed.data.opId]
    if (existingRecord !== undefined) {
      return existingRecord as ChatRevertState
    }

    await this.ctx.events.ensureAdapterCatalog()
    const features = this.ctx.events.currentFeatures()
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('revert') || adapter.revert === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持暂存回退')
    }

    this.requireDestructiveIdle()
    const currentRevert = state.revert
    let nativeMessageId: string | undefined
    if (parsed.data.op === 'stage') {
      if (parsed.data.messageId === undefined) {
        throw new ChatOpError('BAD_REQUEST', 'revert stage 需要指定 messageId')
      }
      const { anchor } = this.requireValidUserAnchor(parsed.data.messageId)
      if (anchor.opencode?.messageId === undefined || anchor.opencode.messageId.length === 0) {
        throw new ChatOpError('CONFLICT', '该消息缺少 OpenCode 原生锚点')
      }
      nativeMessageId = anchor.opencode.messageId
    } else {
      if (currentRevert?.staged !== true) {
        throw new ChatOpError('CONFLICT', '当前没有暂存回退')
      }
      if (parsed.data.version !== undefined && parsed.data.version !== currentRevert.version) {
        throw new ChatOpError('CONFLICT', '暂存回退版本不匹配')
      }
    }

    const adapterResult = await adapter.revert({
      op: parsed.data.op,
      ...(nativeMessageId !== undefined ? { messageId: nativeMessageId } : {}),
    })
    const prevVersion = currentRevert?.version ?? 0
    const nextVersion =
      parsed.data.op === 'stage'
        ? Math.max(prevVersion + 1, adapterResult.version)
        : Math.max(prevVersion, adapterResult.version)
    const nextRevert: ChatRevertState =
      parsed.data.op === 'stage'
        ? {
            staged: true,
            version: nextVersion,
            ...(parsed.data.messageId !== undefined ? { messageId: parsed.data.messageId } : {}),
            ...(adapterResult.files !== undefined ? { files: adapterResult.files } : {}),
          }
        : {
            staged: false,
            version: nextVersion,
          }

    if (parsed.data.op === 'commit') {
      await this.ctx.events.bumpAnchorGeneration()
    }
    await this.ctx.record({
      type: 'revert_state',
      ...nextRevert,
    })
    meta.opRecords = { ...(meta.opRecords ?? {}), [parsed.data.opId]: nextRevert }
    await this.ctx.persistMetaInBarrier()
    return nextRevert
  }

  /** V9 `chat.compact`：主动触发上下文压缩。 */
  async opCompact(body: unknown): Promise<void> {
    const meta = this.ctx.getMeta()
    const state = this.ctx.getState()
    if (meta === null || state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.compact body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatCompactBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.compact body')

    await this.ctx.events.ensureAdapterCatalog()
    const features = this.ctx.events.currentFeatures()
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('compact') || adapter.compact === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持手动压缩上下文')
    }
    if (state.turnState === 'running') {
      throw new ChatOpError('CHAT_BUSY', '对话正在生成中')
    }
    await adapter.compact()
  }

  /** V9 `chat.rename`：同步更新活 host 内存中的标题并落盘。 */
  async opRename(body: unknown): Promise<void> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    const parsed = chatRenameBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    meta.title = parsed.data.title
    this.ctx.touchMeta()
    await this.ctx.persistMetaInBarrier()
  }

  /** V6/V9 `chat.mcp`：会话内 MCP 状态查询、临时启停与重连。 */
  async opMcp(body: unknown): Promise<{ servers: ChatCatalogMcp[] }> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.mcp body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatMcpBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.mcp body')

    await this.ctx.events.ensureAdapterCatalog()
    const features = this.ctx.events.currentFeatures()
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')

    if (parsed.data.op === 'status') {
      if (adapter.mcp !== undefined) {
        const servers = (await adapter.mcp({ op: 'status' })).slice(0, 256)
        this.ctx.events.setCatalogMcp(servers)
        return { servers }
      }
      if (features.has('mcpStatus')) {
        return { servers: (this.ctx.events.getCatalog()?.mcp ?? []).slice(0, 256) }
      }
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持 MCP 状态查询')
    }

    if (!features.has('mcpControl') || adapter.mcp === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持会话内 MCP 控制')
    }
    const servers = (
      await adapter.mcp({
        op: parsed.data.op,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      })
    ).slice(0, 256)
    this.ctx.events.setCatalogMcp(servers)
    await this.ctx.record({ type: 'catalog_changed' })
    return { servers }
  }

  /** V9 `chat.export`：将会话内容导出为绑定本对话的 blob。 */
  async opExport(body: unknown): Promise<{ blob: ChatBlobRef }> {
    const meta = this.ctx.getMeta()
    const state = this.ctx.getState()
    if (meta === null || state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.export body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatExportBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.export body')

    await this.ctx.events.ensureAdapterCatalog()
    const features = this.ctx.events.currentFeatures()
    if (!features.has('export')) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持导出会话')
    }
    const format = parsed.data.format ?? 'markdown'
    let content: string
    let mime: string
    const adapter = this.ctx.getAdapter()
    if (adapter?.export !== undefined) {
      const result = await adapter.export({ format })
      content = result.content
      mime = result.mime
    } else {
      const fallback = renderFallbackExport(meta, state.messages, format)
      content = fallback.content
      mime = fallback.mime
    }
    const blob = await this.ctx.putBlobToChat(Buffer.from(content, 'utf8'), mime)
    return { blob }
  }

  /** V9 `chat.diff`：按轮次或整会话汇总文件 diff。优先调 adapter.diff，回退汇总日志 file_diff。 */
  async opDiff(body: unknown): Promise<{
    patch: string
    added: number
    removed: number
    truncated?: boolean
  }> {
    const meta = this.ctx.getMeta()
    const state = this.ctx.getState()
    if (meta === null || state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.diff body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatDiffBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.diff body')

    const adapter = this.ctx.getAdapter()
    if (adapter?.diff !== undefined) {
      const anchor =
        parsed.data.messageId !== undefined
          ? this.ctx.events.getAnchor(parsed.data.messageId)
          : undefined
      let nextMessageId: string | undefined
      if (parsed.data.scope === 'turn' && parsed.data.messageId !== undefined) {
        const idx = state.messages.findIndex(item => item.id === parsed.data.messageId)
        if (idx >= 0) {
          for (let cursor = idx + 1; cursor < state.messages.length; cursor += 1) {
            const candidate = state.messages[cursor]
            if (candidate?.role === 'user' && candidate.id !== undefined) {
              nextMessageId = this.ctx.events.getAnchor(candidate.id)?.opencode?.messageId
              break
            }
          }
        }
      }
      const res = await adapter.diff({
        scope: parsed.data.scope,
        ...(parsed.data.messageId !== undefined ? { messageId: parsed.data.messageId } : {}),
        ...(anchor?.claude !== undefined ? { claude: anchor.claude } : {}),
        ...(anchor?.opencode !== undefined
          ? {
              opencode: {
                messageId: anchor.opencode.messageId,
                ...(nextMessageId !== undefined ? { nextMessageId } : {}),
              },
            }
          : {}),
      })
      const truncated = res.truncated === true || res.patch.length > MAX_CHAT_TEXT_CHARS
      return {
        patch: res.patch.slice(0, MAX_CHAT_TEXT_CHARS),
        added: res.added,
        removed: res.removed,
        ...(truncated ? { truncated: true } : {}),
      }
    }

    return collectChatLogDiff(
      this.ctx.root,
      this.ctx.chatId,
      parsed.data.scope,
      parsed.data.messageId,
    )
  }

  /** V8 `chat.childHistory`：分页只读读取子会话历史。 */
  async opChildHistory(body: unknown): Promise<{
    messages: ChatMessage[]
    events?: ChatStreamEvent[]
    nextCursor?: string
  }> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatChildHistoryBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')

    await this.ctx.events.ensureAdapterCatalog()
    const features = this.ctx.events.currentFeatures()
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('childHistory') || adapter.childHistory === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持查看子会话历史')
    }
    const result = await adapter.childHistory({
      childRef: parsed.data.childRef,
      ...(parsed.data.cursor !== undefined ? { cursor: parsed.data.cursor } : {}),
    })
    return {
      messages: result.messages.slice(0, 200),
      ...(result.events !== undefined ? { events: result.events.slice(0, 500) } : {}),
      ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
    }
  }
}
