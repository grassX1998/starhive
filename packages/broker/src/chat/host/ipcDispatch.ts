import { connect, type Socket } from 'node:net'

import {
  HOST_PROTO,
  chatStreamEventSchema,
  isSubagentToolCall,
  type ChatStreamEvent,
  type ChatSummary,
  type ErrorCode,
  type HostHello,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { getBrokerVersion } from '../../version.js'
import { buildFailedToolEvent } from '../approvals.js'
import type { AdapterEvent, EngineAdapter } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import type { ChatMeta, ReconstructedChat } from '../log.js'
import { isNamedPipePath, readChatPipeEndpointFile } from '../socket-path.js'
import {
  decodeHostLines,
  isRecord,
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

/** 解析 host 连接 broker 的 socket 路径与可选命名管道鉴权令牌。 */
export function resolveHostEndpoint(params: {
  root: string
  chatId: string
  socketPath: string
  explicitSocketPath?: string
}): { targetPath: string; pipeToken?: string } | null {
  let targetPath = params.socketPath
  let pipeToken: string | undefined
  if (params.explicitSocketPath === undefined) {
    const desc = readChatPipeEndpointFile(params.root, params.chatId)
    if (isNamedPipePath(targetPath)) {
      if (desc === null) return null
      targetPath = desc.endpoint
      pipeToken = desc.token
    } else if (desc !== null && desc.endpoint === targetPath) {
      pipeToken = desc.token
    }
  }
  return pipeToken !== undefined ? { targetPath, pipeToken } : { targetPath }
}

/** 单次连接 broker Unix socket 并按行解码入站消息，断连时返回供外层重试。 */
export function connectHostSocketOnce(params: HostSocketConnectParams): Promise<void> {
  if (params.signal.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    if (params.signal.aborted) {
      resolve()
      return
    }
    const socket = connect(params.socketPath)
    params.setSocket(socket)
    socket.setNoDelay(true)
    let buffer: Buffer = Buffer.alloc(0)
    let done = false
    const onAbort = (): void => {
      socket.destroy()
      finish()
    }
    const finish = (): void => {
      if (done) return
      done = true
      params.signal.removeEventListener('abort', onAbort)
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
    params.signal.addEventListener('abort', onAbort, { once: true })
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
  ensureAdapterReady: (allowRestart: boolean) => Promise<void>
  runInWriteBarrier: <T>(action: () => Promise<T>) => Promise<T>
  recordEvent?: (event: ChatStreamEvent) => Promise<number>
  summary: (hostAlive: boolean) => ChatSummary
  opClose: () => Promise<void>
  endSocket: () => void
  respond: (id: string, body: unknown) => void
  respondError: (id: string, code: ErrorCode, message: string) => void
  isCancelled?: () => boolean
}

const OPS_WITHOUT_ADAPTER_WAIT = new Set<ChatHostOp>(['snapshot', 'state', 'close', 'approvalBatch', 'appendEvent'])

/** 判断操作是否应绕过 opChain 排队与 adapterReady 等待（只读查询与关闭操作）。 */
export function isImmediateHostOp(op: ChatHostOp): boolean {
  return OPS_WITHOUT_ADAPTER_WAIT.has(op)
}

const OPS_ALLOW_ADAPTER_RESTART = new Set<ChatHostOp>([
  'send',
  'setMode',
  'setModel',
  'catalog',
  'compact',
  'mcp',
  'fork',
  'rewindFiles',
  'revert',
])

/** 分发来自 broker 的 ChatHostOp 并统一处理 ChatOpError / 内部错误响应。 */
export async function dispatchHostOp(
  ctx: HostOpDispatchContext,
  id: string,
  op: ChatHostOp,
  body: unknown,
  deadlineMs?: number,
): Promise<void> {
  const isCancelled = (): boolean => op !== 'close' && ctx.isCancelled?.() === true
  const isExpired = (): boolean =>
    op !== 'close' && deadlineMs !== undefined && Number.isFinite(deadlineMs) && Date.now() >= deadlineMs
  try {
    if (isCancelled() || isExpired()) {
      ctx.respondError(id, 'TIMEOUT', `chat host op ${op} expired before execution`)
      return
    }
    if (!OPS_WITHOUT_ADAPTER_WAIT.has(op)) {
      await ctx.ensureAdapterReady(OPS_ALLOW_ADAPTER_RESTART.has(op))
      if (isCancelled() || isExpired()) {
        ctx.respondError(id, 'TIMEOUT', `chat host op ${op} expired while waiting for adapter`)
        return
      }
    }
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
      case 'approvalBatch':
        ctx.respond(id, ctx.interactions.getApprovalBatch())
        return
      case 'approveBatch':
        ctx.respond(id, await ctx.interactions.opApproveBatch(body))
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
      case 'appendEvent': {
        if (ctx.recordEvent === undefined) {
          throw new ChatOpError('INTERNAL', 'chat host does not support appendEvent')
        }
        const rawEvent = isRecord(body) ? body.event : undefined
        const parsed = chatStreamEventSchema.safeParse(rawEvent)
        if (!parsed.success) {
          throw new ChatOpError('BAD_REQUEST', 'invalid appendEvent body')
        }
        const seq = await ctx.recordEvent(parsed.data)
        ctx.respond(id, { seq })
        return
      }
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
  abortAdapterStart?: () => void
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
  ctx.abortAdapterStart?.()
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
  for (const requestId of [...(state?.promotions.keys() ?? [])]) {
    await ctx.record({
      type: 'workspace_promotion_res',
      requestId,
      action: 'dismiss',
      by: 'host',
      note: '对话已关闭',
      respondedAt: ctx.nowIso(),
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

export interface HostEngineExitContext {
  getState: () => ReconstructedChat | null
  takeAdapter: () => EngineAdapter | null
  interactions: HostInteractionController
  record: (event: ChatStreamEvent) => Promise<void>
}

function formatHostError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    const head = typeof code === 'string' && code.length > 0 ? `[${code}] ${error.message}` : error.message
    return error.stack ? `${head}\n${error.stack}` : head
  }
  return String(error)
}

export interface HostConsumeAdapterContext {
  logger: Logger
  isActiveAdapter: (adapter: EngineAdapter) => boolean
  handleAdapterEvent: (event: AdapterEvent) => Promise<void>
  handleEngineExit: (code: number | null, error?: unknown) => Promise<void>
}

/**
 * 消费引擎适配器事件流：
 * - 将 `handleAdapterEvent`（宿主事件处理/落盘）异常与 `adapter.events()`（引擎流本身）异常隔离；
 * - 单条事件处理失败时明确记录完整错误与堆栈，不误判为 `engine_exit` 也不提前关闭健康的引擎；
 * - 仅当事件流自身异常中断时记录堆栈并触发 `handleEngineExit(null, error)`。
 */
export async function consumeAdapterEvents(
  ctx: HostConsumeAdapterContext,
  adapter: EngineAdapter,
): Promise<void> {
  try {
    for await (const event of adapter.events()) {
      if (!ctx.isActiveAdapter(adapter)) break
      try {
        await ctx.handleAdapterEvent(event)
      } catch (error) {
        ctx.logger.error(
          `failed to handle adapter event (${event.type}): ${formatHostError(error)}`,
        )
      }
    }
  } catch (error) {
    ctx.logger.error(`adapter event stream failed: ${formatHostError(error)}`)
    if (ctx.isActiveAdapter(adapter)) {
      await ctx.handleEngineExit(null, error).catch(exitError => {
        ctx.logger.error(
          `handleEngineExit failed after adapter stream error: ${formatHostError(exitError)}`,
        )
      })
    }
  }
}

/** 引擎意外退出时的统一收尾：过期挂起交互、失败运行中工具、结束活跃轮次并回收适配器。 */
export async function executeHostEngineExit(
  ctx: HostEngineExitContext,
  code: number | null,
  error?: unknown,
): Promise<void> {
  const entries = ctx.interactions.takePendingForEngineExit()
  for (const event of entries) await ctx.record(event)
  const state = ctx.getState()
  for (const tool of [...(state?.runningTools.values() ?? [])]) {
    await ctx.record(
      buildFailedToolEvent(
        tool,
        isSubagentToolCall(tool) ? '引擎已退出，子代理未完成' : '引擎已退出，后台任务未完成',
      ),
    )
  }
  if (state !== null && state.turnState === 'running') {
    await ctx.record({ type: 'turn_state', state: 'interrupted', reason: 'engine_exit' })
  }
  if (code !== null && code !== 0) {
    await ctx.record({ type: 'error', kind: 'engine', message: `引擎已退出（code ${code}）` })
  } else if (error !== undefined) {
    const message = error instanceof Error ? error.message : String(error)
    const errCode =
      error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string'
        ? ` [${(error as NodeJS.ErrnoException).code}]`
        : ''
    await ctx.record({
      type: 'error',
      kind: 'engine',
      message: `引擎事件流异常退出${errCode}：${message}`,
    })
  }
  const adapter = ctx.takeAdapter()
  await adapter?.close().catch(() => undefined)
}

export interface HostGracefulFinishContext {
  instance: string
  closePlanWatcher: () => void
  getMeta: () => ChatMeta | null
  persistMetaInBarrier: () => Promise<void>
  destroySocket: () => void
  removeLock: () => Promise<void>
  nowIso: () => string
}

/** host 退出前收尾：关闭计划监控、补写当前 hostInstance 结束时间、清理锁与 socket。 */
export async function executeHostGracefulFinish(ctx: HostGracefulFinishContext): Promise<void> {
  ctx.closePlanWatcher()
  const meta = ctx.getMeta()
  if (meta !== null) {
    meta.hostInstances = meta.hostInstances.map(item =>
      item.instance === ctx.instance && item.endedAt === undefined
        ? { ...item, endedAt: ctx.nowIso(), exitReason: item.exitReason ?? 'graceful_close' }
        : item,
    )
    meta.pendingNativeConfirms = []
    await ctx.persistMetaInBarrier().catch(() => undefined)
  }
  await ctx.removeLock().catch(() => undefined)
  ctx.destroySocket()
}

/** 并发关闭去重后的适配器集合并在超时前等待退出，避免信号退出截断子进程树清理。 */
export async function closeAdaptersWithTimeout(
  adapters: readonly (EngineAdapter | null)[],
  timeoutMs: number,
): Promise<void> {
  const unique = [...new Set(adapters.filter((a): a is EngineAdapter => a !== null))]
  if (unique.length === 0) return
  const closing = Promise.allSettled(unique.map(adapter => adapter.close().catch(() => undefined)))
  if (timeoutMs <= 0) {
    void closing
    return
  }
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      closing,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
