import { connect, type Socket } from 'node:net'

import {
  HOST_PROTO,
  isSubagentToolCall,
  type ChatStreamEvent,
  type ChatSummary,
  type ErrorCode,
  type HostHello,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { getBrokerVersion } from '../../version.js'
import { buildFailedToolEvent } from '../approvals.js'
import type { EngineAdapter } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import type { ChatMeta, ReconstructedChat } from '../log.js'
import {
  decodeHostLines,
  type ChatHostOp,
  type HostToBrokerMessage,
} from '../wire.js'
import type { HostAdapterEventHandler } from './adapterEvents.js'
import type { HostInteractionController } from './approvalsAndQuestions.js'
import type { HostSendAndControlOps } from './sendAndControl.js'
import type { HostSessionOps } from './sessionOps.js'
import { buildOpSnapshot } from './snapshotAndLog.js'
import { HOST_CAPS } from './types.js'

export interface HostSocketConnectParams {
  socketPath: string
  signal: AbortSignal
  logger: Logger
  setSocket: (socket: Socket | null) => void
  onConnect: () => void
  onMessage: (value: unknown) => void
}

/** 单次连接 broker Unix socket 并按行解码入站消息，断连时返回供外层重试。 */
export function connectHostSocketOnce(params: HostSocketConnectParams): Promise<void> {
  return new Promise<void>(resolve => {
    const socket = connect(params.socketPath)
    params.setSocket(socket)
    socket.setNoDelay(true)
    let buffer: Buffer = Buffer.alloc(0)
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      params.setSocket(null)
      resolve()
    }

    socket.on('connect', () => {
      params.onConnect()
    })
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const decoded = decodeHostLines(buffer, value => params.onMessage(value))
      buffer = decoded.rest
      if (decoded.error !== undefined) {
        params.logger.warn(`host ipc error: ${decoded.error}`)
        socket.destroy()
      }
    })
    socket.on('error', error => {
      params.logger.debug(`host socket error: ${error.message}`)
    })
    socket.on('close', () => {
      finish()
    })
    params.signal.addEventListener(
      'abort',
      () => {
        socket.destroy()
        finish()
      },
      { once: true },
    )
  })
}

export function buildHostHelloMessage(meta: ChatMeta, lastSeq: number): HostToBrokerMessage {
  const hello: HostHello = {
    hostProto: HOST_PROTO,
    chatId: meta.chatId,
    engine: meta.engine,
    lastSeq,
  }
  return {
    t: 'hello',
    ...hello,
    caps: [...HOST_CAPS],
    hostVersion: getBrokerVersion(),
  }
}

export interface HostOpDispatchContext {
  root: string
  chatId: string
  logger: Logger
  interactions: HostInteractionController
  events: HostAdapterEventHandler
  sendAndControl: HostSendAndControlOps
  sessionOps: HostSessionOps
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getLastSeq: () => number
  getAdapterReady: () => Promise<void> | null
  runInWriteBarrier: <T>(action: () => Promise<T>) => Promise<T>
  summary: (hostAlive: boolean) => ChatSummary
  opClose: () => Promise<void>
  endSocket: () => void
  respond: (id: string, body: unknown) => void
  respondError: (id: string, code: ErrorCode, message: string) => void
}

/** 分发来自 broker 的 ChatHostOp 并统一处理 ChatOpError / 内部错误响应。 */
export async function dispatchHostOp(
  ctx: HostOpDispatchContext,
  id: string,
  op: ChatHostOp,
  body: unknown,
): Promise<void> {
  try {
    const adapterReady = ctx.getAdapterReady()
    if (adapterReady !== null) await adapterReady
    switch (op) {
      case 'send': {
        const sendResult = await ctx.sendAndControl.opSend(body)
        ctx.respond(id, sendResult)
        return
      }
      case 'interrupt':
        await ctx.sendAndControl.opInterrupt()
        ctx.respond(id, {})
        return
      case 'approve':
        await ctx.interactions.opApprove(body)
        ctx.respond(id, {})
        return
      case 'answer':
        await ctx.interactions.opAnswer(body)
        ctx.respond(id, {})
        return
      case 'setMode':
        await ctx.sendAndControl.opSetMode(body)
        ctx.respond(id, {})
        return
      case 'setModel':
        await ctx.sendAndControl.opSetModel(body)
        ctx.respond(id, {})
        return
      case 'queueEdit':
        await ctx.sendAndControl.opQueueEdit(body)
        ctx.respond(id, {})
        return
      case 'fork':
        ctx.respond(id, await ctx.sessionOps.opFork(body))
        return
      case 'rewindFiles':
        ctx.respond(id, await ctx.sessionOps.opRewindFiles(body))
        return
      case 'revert':
        ctx.respond(id, await ctx.sessionOps.opRevert(body))
        return
      case 'compact':
        await ctx.sessionOps.opCompact(body)
        ctx.respond(id, {})
        return
      case 'rename':
        await ctx.sessionOps.opRename(body)
        ctx.respond(id, {})
        return
      case 'mcp':
        ctx.respond(id, await ctx.sessionOps.opMcp(body))
        return
      case 'export':
        ctx.respond(id, await ctx.sessionOps.opExport(body))
        return
      case 'diff':
        ctx.respond(id, await ctx.sessionOps.opDiff(body))
        return
      case 'childHistory':
        ctx.respond(id, await ctx.sessionOps.opChildHistory(body))
        return
      case 'stopTask':
        ctx.respond(id, await ctx.sendAndControl.opStopTask(body))
        return
      case 'close':
        await ctx.opClose()
        ctx.respond(id, {})
        ctx.endSocket()
        return
      case 'snapshot': {
        const result = await buildOpSnapshot(
          {
            root: ctx.root,
            chatId: ctx.chatId,
            getMeta: ctx.getMeta,
            getState: ctx.getState,
            getLastSeq: ctx.getLastSeq,
            runInWriteBarrier: ctx.runInWriteBarrier,
            ensureAdapterCatalog: () => ctx.events.ensureAdapterCatalog(),
            refreshStateMessageActions: () => ctx.events.refreshStateMessageActions(),
            refreshMessageAction: message => ctx.events.refreshMessageAction(message),
          },
          body,
        )
        ctx.respond(id, result)
        return
      }
      case 'catalog':
        ctx.respond(id, await ctx.events.buildCatalog())
        return
      case 'state':
        ctx.respond(id, {
          summary: ctx.summary(true),
          runningTools: ctx.getState()?.runningTools.size ?? 0,
        })
        return
      default:
        ctx.respondError(id, 'BAD_REQUEST', `unknown chat host op: ${String(op)}`)
    }
  } catch (error) {
    if (error instanceof ChatOpError) {
      ctx.respondError(id, error.code, error.message)
    } else {
      ctx.logger.warn(`chat host op ${op} failed: ${(error as Error).message}`)
      ctx.respondError(id, 'INTERNAL', (error as Error).message)
    }
  }
}

export interface HostCloseContext {
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  isClosed: () => boolean
  setClosed: (closed: boolean) => void
  closePlanWatcher: () => void
  takeAdapter: () => EngineAdapter | null
  interactions: HostInteractionController
  record: (event: ChatStreamEvent) => Promise<void>
  persistMetaInBarrier: () => Promise<void>
  nowIso: () => string
  onClosed?: () => void
}

/** 关闭对话：中止 adapter、清理待确认审批/提问/运行中工具、记录中断并持久化 closedAt。 */
export async function executeHostClose(ctx: HostCloseContext): Promise<void> {
  const meta = ctx.getMeta()
  if (meta === null || ctx.isClosed()) return
  if (meta.closedAt !== undefined) {
    ctx.setClosed(true)
    return
  }
  ctx.setClosed(true)
  ctx.closePlanWatcher()
  const state = ctx.getState()
  const turnWasRunning = state?.turnState === 'running'
  const turnId = state?.turnId
  const { approvalIds, questionIds } = ctx.interactions.takePendingIdsForClose()
  const adapter = ctx.takeAdapter()
  if (adapter !== null) {
    if (turnWasRunning) await adapter.interrupt().catch(() => undefined)
    await adapter.close().catch(() => undefined)
  }
  for (const requestId of approvalIds) {
    await ctx.record({
      type: 'approval_res',
      requestId,
      status: 'expired',
      by: 'host',
      note: '对话已关闭',
    })
  }
  for (const requestId of questionIds) {
    await ctx.record({
      type: 'question_res',
      requestId,
      status: 'expired',
      by: 'host',
      summary: '对话已关闭',
    })
  }
  for (const tool of [...(state?.runningTools.values() ?? [])]) {
    await ctx.record(
      buildFailedToolEvent(
        tool,
        isSubagentToolCall(tool)
          ? '对话已关闭，子代理已停止'
          : '对话已关闭，后台任务已停止',
      ),
    )
  }
  if (turnWasRunning) {
    await ctx.record({
      type: 'turn_state',
      state: 'interrupted',
      reason: 'user_close',
      ...(turnId !== undefined ? { turnId } : {}),
    })
  }
  meta.closedAt = ctx.nowIso()
  meta.updatedAt = meta.closedAt
  await ctx.persistMetaInBarrier()
  ctx.onClosed?.()
}
