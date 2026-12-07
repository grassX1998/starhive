import { rm } from 'node:fs/promises'

import {
  MAX_CHAT_TEXT_CHARS,
  chatForkBodySchema,
  chatIdSchema,
  type ChatForkResponse,
  type ChatMessage,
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
import { nowIso } from './helpers.js'

export interface HostForkOpContext {
  root: string
  events: HostAdapterEventHandler
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getAdapter: () => EngineAdapter | null
  persistMetaInBarrier: () => Promise<void>
  requireDestructiveIdle: () => void
  requireValidUserAnchor: (messageId: string) => {
    message: ChatMessage
    index: number
    anchor: ChatAnchorEntry
  }
}

/** V9 `chat.fork`：分叉对话（可选先在原会话回退文件）。支持 opId 幂等与 blob 硬链接继承。 */
export async function executeHostForkOp(
  ctx: HostForkOpContext,
  body: unknown,
): Promise<ChatForkResponse> {
  const meta = ctx.getMeta()
  const state = ctx.getState()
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
  if (existingRecord !== undefined) return existingRecord as ChatForkResponse

  await ctx.events.ensureAdapterCatalog()
  const features = ctx.events.currentFeatures()
  const adapter = ctx.getAdapter()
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

  ctx.requireDestructiveIdle()
  const {
    message: targetMessage,
    index: msgIndex,
    anchor,
  } = ctx.requireValidUserAnchor(parsed.data.messageId)

  if (meta.engine === 'claude') {
    if (anchor.claude?.userUuid === undefined) {
      throw new ChatOpError('CONFLICT', '该消息缺少 Claude 原生锚点')
    }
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
      await ctx.persistMetaInBarrier()
      return failedResponse
    }
  }

  const familyRoot = meta.familyRoot ?? meta.chatId
  const familyDir =
    meta.engine === 'opencode' ? opencodeFamilyDir(ctx.root, familyRoot) : undefined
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
    await ensureChatDir(ctx.root, childChatId)
    await inheritChatBlobs(ctx.root, meta.chatId, childChatId)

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
          original.id !== undefined ? ctx.events.getAnchor(original.id) : undefined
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

    if (childEvents.length > 0) await appendChatEvents(ctx.root, childChatId, childEvents)
    if (childAnchors.length > 0) await appendChatAnchors(ctx.root, childChatId, childAnchors)

    const baseTitle = meta.title ?? targetMessage.text.split('\n')[0]?.trim().slice(0, 32)
    const childMeta: ChatMeta = {
      chatId: childChatId,
      engine: meta.engine,
      cwd: meta.cwd,
      mode: meta.mode,
      ...(meta.kind !== undefined ? { kind: meta.kind } : {}),
      ...(meta.projectPath !== undefined ? { projectPath: meta.projectPath } : {}),
      ...(meta.worktree !== undefined ? { worktree: { ...meta.worktree } } : {}),
      ...(meta.workspace !== undefined ? { workspace: { ...meta.workspace } } : {}),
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
    await writeChatMeta(ctx.root, childMeta)
  } catch (error) {
    await rm(chatPaths(ctx.root, childChatId).dir, { recursive: true, force: true }).catch(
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
  await ctx.persistMetaInBarrier()
  return response
}
