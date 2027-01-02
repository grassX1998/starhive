import { createServer, type Server, type Socket } from 'node:net'

import {
  ChatSummaryChangeTracker,
  HOST_PROTO,
  chatStreamEventSchema,
  hostHelloSchema,
  type ChatStreamEvent,
  type ChatTurnState,
  type ErrorCode,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { ChatOpError } from '../errors.js'
import {
  listChatMetas,
  unsupportedEventGap,
  type ChatMeta,
} from '../log.js'
import {
  chatSocketPath,
  closeUnixServer,
  createRandomChatPipeDescriptor,
  ensureSocketDir,
  isNamedPipePath,
  listenUnixServer,
  probeLiveListener,
  removeChatPipeEndpointFile,
  removeSocketFile,
  verifyPipeAuthToken,
  writeChatPipeEndpointFile,
} from '../socket-path.js'
import {
  decodeHostLines,
  encodeHostLine,
  isRecord,
  resolveHostOpTimeoutMs,
  type BrokerToHostMessage,
  type ChatHostOp,
} from '../wire.js'
import {
  deliverHelloHandshake,
  populateHostRuntime,
  recoverAfterHostDeathInternal,
  recycleHostOnProxyConfigChange,
  recycleStaleHost,
  reportHostUsageEvent,
  restartChatHostEngine,
  sendHostRuntime,
  type HostRuntimeDeliveryDeps,
  type StaleHostRecycleDeps,
} from './hostRuntimeDelivery.js'
import { createChatRuntime } from './replay.js'
import {
  disposeChatRuntimeEntry,
  invalidateSummaryCache,
  rejectConnectWaiters,
  rejectPendingHostOps,
  resolveConnectWaiters,
  schedulePendingHostOpTimeout,
} from './runtimeLifecycle.js'
import { observeChatActivityEvent, resetChatActivity } from './stallWatchdog.js'
import type { CachedListSummary, ChatManagerOptions, ChatRuntime } from './types.js'

const CHAT_EVENT_RING_LIMIT = 10_000

export interface HostPoolDeps {
  options: ChatManagerOptions
  logger: Logger
  now: () => Date
  connectTimeoutMs: number
  opTimeoutMs: number
  runtimes: Map<string, ChatRuntime>
  listSummaryCache: Map<string, CachedListSummary>
  knownTurnStates: Map<string, ChatTurnState>
  isStopping: () => boolean
  setStopping: (value: boolean) => void
  requireMeta: (chatId: string) => Promise<ChatMeta>
  notifyChatsChanged: () => void
  clearChatsChanged: () => void
  cancelInFlightTasks?: () => Promise<void>
  onRuntimeDisposed?: (chatId: string) => void
  onLiveEvent?: (chatId: string, event: ChatStreamEvent) => void
}

export interface ChatHostPool {
  runtimeFor(chatId: string): ChatRuntime
  closeServer(runtime: ChatRuntime, removeFile: boolean): Promise<void>
  disposeRuntime(chatId: string, removeFile?: boolean): Promise<void>
  ensureServer(runtime: ChatRuntime): Promise<void>
  waitForConnection(runtime: ChatRuntime): Promise<void>
  waitForAttach(runtime: ChatRuntime, meta: ChatMeta): Promise<void>
  recoverAfterHostDeath(runtime: ChatRuntime): Promise<void>
  ensureHost(chatId: string): Promise<ChatMeta>
  recycleIfStale(runtime: ChatRuntime): Promise<void>
  restartHostEngine(runtime: ChatRuntime): Promise<boolean>
  requestHost(runtime: ChatRuntime, op: ChatHostOp, body: unknown, timeoutMs?: number): Promise<unknown>
  emit(chatId: string, seq: number, event: ChatStreamEvent, subscriptionId?: string): void
  handleLiveEvent(runtime: ChatRuntime, seq: number, event: ChatStreamEvent): void
  start(): Promise<void>
  stop(): Promise<void>
  onAgentConfigApplied(): void
}

/** 管理所有对话的 Unix socket 服务端、agent-host 连接池、事件路由与陈旧 host 回收。 */
export function createChatHostPool(deps: HostPoolDeps): ChatHostPool {
  const {
    options,
    logger,
    now,
    connectTimeoutMs,
    opTimeoutMs,
    runtimes,
    listSummaryCache,
    knownTurnStates,
    isStopping,
    setStopping,
    requireMeta,
    notifyChatsChanged,
    clearChatsChanged,
  } = deps
  const root = options.root
  const brokerVersion = options.brokerVersion
  const serverSockets = new WeakMap<Server, Set<Socket>>()
  const pipeAuthTokens = new Map<string, string>()
  const summaryTracker = new ChatSummaryChangeTracker()
  const recycleTimers = new Set<NodeJS.Timeout>()
  let startScanPromise: Promise<void> | null = null

  function scheduleRecycle(fn: () => void): void {
    const timer = setTimeout(() => {
      recycleTimers.delete(timer)
      if (!isStopping()) fn()
    }, 300)
    timer.unref?.()
    recycleTimers.add(timer)
  }

  function emit(chatId: string, seq: number, event: ChatStreamEvent, subscriptionId?: string): void {
    options.sink.sendEvent({
      chatId,
      seq,
      event,
      ...(subscriptionId !== undefined ? { subscriptionId } : {}),
    })
  }

  function sendHostMessage(runtime: ChatRuntime, message: BrokerToHostMessage): boolean {
    const socket = runtime.socket
    if (socket === null || !socket.writable) return false
    try {
      socket.write(encodeHostLine(message))
      return true
    } catch (error) {
      logger.warn(`failed to send host message: ${(error as Error).message}`)
      return false
    }
  }

  const deliveryDeps: HostRuntimeDeliveryDeps = { options, logger, now, sendHostMessage, emit, knownTurnStates }

  function runtimeFor(chatId: string): ChatRuntime {
    let runtime = runtimes.get(chatId)
    if (runtime === undefined) {
      runtime = createChatRuntime(chatId)
      runtimes.set(chatId, runtime)
    }
    return runtime
  }

  async function closeServer(runtime: ChatRuntime, removeFile: boolean): Promise<void> {
    const socketPath = chatSocketPath(root, runtime.chatId)
    runtime.socket?.destroy()
    runtime.socket = null
    runtime.connected = false
    const server = runtime.server
    runtime.server = null
    if (server !== null) await closeUnixServer(server, serverSockets.get(server))
    if (pipeAuthTokens.delete(runtime.chatId)) removeChatPipeEndpointFile(root, runtime.chatId)
    if (removeFile) removeSocketFile(socketPath)
  }

  async function disposeRuntime(chatId: string, removeFile = true, reason?: string): Promise<void> {
    await disposeChatRuntimeEntry(
      {
        runtimes, knownTurnStates, listSummaryCache, closeServer,
        onDisposed: id => { summaryTracker.clearKey(id); deps.onRuntimeDisposed?.(id) },
        removeOrphanSocket: id => {
          if (pipeAuthTokens.delete(id)) removeChatPipeEndpointFile(root, id)
          removeSocketFile(chatSocketPath(root, id))
        },
      },
      chatId, removeFile, reason,
    )
  }

  async function ensureServer(runtime: ChatRuntime): Promise<void> {
    if (runtime.server !== null) return
    if (runtime.serverPromise !== null) return runtime.serverPromise
    runtime.serverPromise = (async () => {
      const defaultPath = chatSocketPath(root, runtime.chatId)
      const pipeDesc = isNamedPipePath(defaultPath)
        ? createRandomChatPipeDescriptor(root, runtime.chatId)
        : null
      const socketPath = pipeDesc?.endpoint ?? defaultPath
      ensureSocketDir(socketPath)
      const sockets = new Set<Socket>()
      const server = createServer(socket => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        onHostConnection(runtime, socket)
      })
      serverSockets.set(server, sockets)
      try {
        await listenUnixServer(server, socketPath)
      } catch (error) {
        if (pipeDesc !== null || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
        if (await probeLiveListener(socketPath)) {
          runtime.unoperable = true
          throw new ChatOpError('SERVICE_UNAVAILABLE', '对话 socket 已被其他 broker 占用')
        }
        removeSocketFile(socketPath)
        await listenUnixServer(server, socketPath)
      }
      if (runtime.stopping || isStopping()) {
        await closeUnixServer(server, sockets).catch(() => undefined)
        removeSocketFile(socketPath)
        return
      }
      if (pipeDesc !== null) {
        pipeAuthTokens.set(runtime.chatId, pipeDesc.token)
        writeChatPipeEndpointFile(root, runtime.chatId, pipeDesc)
      }
      runtime.server = server
    })()
    try {
      await runtime.serverPromise
    } finally {
      runtime.serverPromise = null
    }
  }

  function waitForConnection(runtime: ChatRuntime): Promise<void> {
    if (runtime.connected) {
      return runtime.runtimeSending !== null
        ? runtime.runtimeSending.catch(() => undefined)
        : Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        runtime.connectWaiters = runtime.connectWaiters.filter(item => item.timer !== timer)
        reject(new ChatOpError('SERVICE_UNAVAILABLE', '对话服务未能连接 broker'))
      }, connectTimeoutMs)
      timer.unref?.()
      runtime.connectWaiters.push({ resolve, reject, timer })
    })
  }

  function onHostConnection(runtime: ChatRuntime, socket: Socket): void {
    socket.setNoDelay(true)
    let buffer: Buffer = Buffer.alloc(0)
    let handshaken = false

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const decoded = decodeHostLines(buffer, value => {
        if (!handshaken) {
          handshaken = handleHello(runtime, socket, value)
          return
        }
        handleHostMessage(runtime, socket, value)
      })
      buffer = decoded.rest
      if (decoded.error !== undefined) {
        logger.warn(`chat host ipc error (${runtime.chatId}): ${decoded.error}`)
        socket.destroy()
      }
    })
    socket.on('error', error => {
      logger.debug(`chat host socket error (${runtime.chatId}): ${error.message}`)
    })
    socket.on('close', () => {
      onHostClose(runtime, socket)
    })
  }

  function handleHello(runtime: ChatRuntime, socket: Socket, value: unknown): boolean {
    if (!isRecord(value) || value.t !== 'hello') {
      logger.warn(`chat host ${runtime.chatId} sent no hello; closing`)
      socket.destroy()
      return false
    }
    const expectedToken = pipeAuthTokens.get(runtime.chatId)
    if (expectedToken !== undefined && !verifyPipeAuthToken(value.auth, expectedToken)) {
      logger.warn(`chat host ${runtime.chatId} hello auth token invalid; closing`)
      socket.destroy()
      return false
    }
    const parsed = hostHelloSchema.safeParse({
      hostProto: value.hostProto,
      chatId: value.chatId,
      engine: value.engine,
      lastSeq: value.lastSeq,
    })
    if (!parsed.success) {
      logger.warn(`chat host ${runtime.chatId} hello is invalid`)
      socket.destroy()
      return false
    }
    if (parsed.data.chatId !== runtime.chatId) {
      logger.warn(`chat host hello chatId mismatch: ${parsed.data.chatId}`)
      socket.destroy()
      return false
    }
    if (parsed.data.hostProto !== HOST_PROTO) {
      runtime.unoperable = true
      logger.warn(
        `chat host ${runtime.chatId} hostProto ${parsed.data.hostProto} is incompatible (expected ${HOST_PROTO})`,
      )
      socket.destroy()
      return false
    }
    if (runtime.connected && runtime.socket !== null && runtime.socket !== socket) {
      logger.warn(`chat host ${runtime.chatId} already connected; rejecting extra host`)
      socket.destroy()
      return false
    }

    runtime.hostCaps = Array.isArray(value.caps)
      ? value.caps.filter((item): item is string => typeof item === 'string')
      : []
    runtime.hostVersion =
      typeof value.hostVersion === 'string' && value.hostVersion.length > 0
        ? value.hostVersion
        : undefined
    runtime.socket = socket
    runtime.connected = true
    runtime.unoperable = false
    void deliverHelloHandshake(deliveryDeps, runtime, socket, resolveConnectWaiters)
    invalidateSummaryCache(listSummaryCache, runtime.chatId)
    notifyChatsChanged()
    if (
      brokerVersion !== undefined &&
      runtime.hostVersion !== brokerVersion &&
      !runtime.recycleAttempted
    ) {
      scheduleRecycle(() => void recycleIfStale(runtime))
    }
    return true
  }

  function handleHostMessage(runtime: ChatRuntime, socket: Socket, value: unknown): void {
    if (runtime.socket !== socket) return
    if (!isRecord(value) || typeof value.t !== 'string') return
    if (value.t === 'event') {
      const seq = value.seq
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) {
        logger.warn(`chat host ${runtime.chatId} sent event without a valid seq; ignored`)
        return
      }
      const parsed = chatStreamEventSchema.safeParse(value.event)
      if (!parsed.success) {
        logger.warn(`chat host ${runtime.chatId} sent unsupported event; projected as gap`)
        onHostEvent(runtime, seq, unsupportedEventGap(seq))
        return
      }
      onHostEvent(runtime, seq, parsed.data)
      return
    }
    if (value.t === 'meta_changed') {
      invalidateSummaryCache(listSummaryCache, runtime.chatId)
      notifyChatsChanged()
      return
    }
    if (value.t === 'res') {
      const id = typeof value.id === 'string' ? value.id : ''
      const pending = runtime.pendingOps.get(id)
      if (pending === undefined) return
      runtime.pendingOps.delete(id)
      clearTimeout(pending.timer)
      if (value.ok === true) {
        pending.resolve(value.body)
      } else {
        const error = isRecord(value.error) ? value.error : {}
        const code = typeof error.code === 'string' ? error.code : 'INTERNAL'
        const message = typeof error.message === 'string' ? error.message : 'chat host error'
        pending.reject(new ChatOpError(code as ErrorCode, message))
      }
    }
  }

  function onHostEvent(runtime: ChatRuntime, seq: number, event: ChatStreamEvent): void {
    if (runtime.replayDepth > 0) {
      runtime.liveBuffer.push({ seq, event })
      if (runtime.liveBuffer.length > CHAT_EVENT_RING_LIMIT) runtime.liveBuffer.shift()
      return
    }
    handleLiveEvent(runtime, seq, event)
  }

  function handleLiveEvent(runtime: ChatRuntime, seq: number, event: ChatStreamEvent): void {
    emit(runtime.chatId, seq, event)
    deps.onLiveEvent?.(runtime.chatId, event)
    if (event.type === 'usage' && event.turn !== undefined && options.onUsage !== undefined) {
      void reportHostUsageEvent(deliveryDeps, runtime.chatId, seq, event, runtime.runtime).catch(error => { logger.warn(`failed to report usage for ${runtime.chatId}: ${(error as Error).message}`) })
    }
    if (event.type === 'turn_state') knownTurnStates.set(runtime.chatId, event.state)
    const activityDirty = observeChatActivityEvent(runtime, seq, event, now().getTime()).summaryDirty
    if (summaryTracker.observe(runtime.chatId, event) || activityDirty) {
      invalidateSummaryCache(listSummaryCache, runtime.chatId)
      notifyChatsChanged()
    }
    if (event.type === 'turn_state' && (event.state === 'idle' || event.state === 'interrupted')) {
      if (brokerVersion !== undefined && runtime.hostVersion !== brokerVersion && !runtime.recycleAttempted) {
        scheduleRecycle(() => void recycleIfStale(runtime))
      } else if (runtime.configRecyclePending) {
        scheduleRecycle(() => void recycleIfProxyConfigChanged(runtime))
      }
    }
  }

  function onHostClose(runtime: ChatRuntime, socket: Socket): void {
    if (runtime.socket !== socket) return
    runtime.socket = null
    runtime.connected = false
    summaryTracker.clearKey(runtime.chatId)
    resetChatActivity(runtime)
    knownTurnStates.delete(runtime.chatId)
    invalidateSummaryCache(listSummaryCache, runtime.chatId)
    const disconnectErr = new ChatOpError('SERVICE_UNAVAILABLE', '对话服务连接中断')
    rejectPendingHostOps(runtime, disconnectErr)
    rejectConnectWaiters(runtime, disconnectErr)
    if (isStopping() || runtime.stopping) return
    notifyChatsChanged()
    void recoverAfterHostDeath(runtime).catch(error => {
      logger.warn(`chat recovery failed (${runtime.chatId}): ${(error as Error).message}`)
    })
  }

  async function recoverAfterHostDeath(runtime: ChatRuntime): Promise<void> {
    const recovered = await recoverAfterHostDeathInternal(deliveryDeps, runtime)
    if (recovered) {
      invalidateSummaryCache(listSummaryCache, runtime.chatId)
      if (!isStopping()) notifyChatsChanged()
    }
  }

  async function ensureHost(chatId: string): Promise<ChatMeta> {
    const meta = await requireMeta(chatId)
    if (meta.retiredEngine !== undefined) {
      throw new ChatOpError(
        'BAD_REQUEST',
        `该引擎（${meta.retiredEngine}）已下线，历史对话仅支持只读查看，请新建对话继续`,
      )
    }
    if (meta.archived === true || meta.closedAt !== undefined) throw new ChatOpError('BAD_REQUEST', meta.archived === true ? '对话已归档' : '对话已关闭')
    const runtime = runtimeFor(chatId)
    if (runtime.connected) {
      if (runtime.runtimeSending !== null) {
        await runtime.runtimeSending
      } else if (runtime.runtime === null || 'unavailable' in runtime.runtime) {
        await sendHostRuntime(deliveryDeps, runtime)
      }
      return meta
    }
    if (runtime.starting !== null) {
      await runtime.starting
      return meta
    }
    runtime.starting = (async () => {
      await ensureServer(runtime)
      if (runtime.unoperable) {
        throw new ChatOpError('SERVICE_UNAVAILABLE', '对话服务不可操作')
      }
      await populateHostRuntime(deliveryDeps, meta, runtime)
      const alive = await options.launcher.isAlive(chatId).catch(() => false)
      if (!alive) {
        await options.launcher.ensure({ chatId, root, cwd: meta.cwd })
      }
      await waitForConnection(runtime)
    })()
    try {
      await runtime.starting
    } finally {
      runtime.starting = null
    }
    return meta
  }

  function makeRecycleDeps(): StaleHostRecycleDeps {
    return {
      options,
      logger,
      ...(brokerVersion !== undefined ? { brokerVersion } : {}),
      isStopping,
      requestHost,
      ensureHost,
      notifyChatsChanged,
    }
  }

  function recycleIfStale(runtime: ChatRuntime): Promise<void> { return recycleStaleHost(makeRecycleDeps(), runtime) }
  function recycleIfProxyConfigChanged(runtime: ChatRuntime): Promise<void> { return recycleHostOnProxyConfigChange(deliveryDeps, makeRecycleDeps(), runtime) }
  function restartHostEngine(runtime: ChatRuntime): Promise<boolean> { return restartChatHostEngine(deliveryDeps, makeRecycleDeps(), runtime) }

  async function requestHost(
    runtime: ChatRuntime,
    op: ChatHostOp,
    body: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (!runtime.connected || runtime.socket === null) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', '对话服务未连接')
    }
    const id = `b${++runtime.opCounter}`
    const effectiveTimeoutMs = resolveHostOpTimeoutMs(op, opTimeoutMs, timeoutMs, options.hostOpTimeoutMs !== undefined)
    const deadlineMs = Date.now() + effectiveTimeoutMs
    return new Promise<unknown>((resolve, reject) => {
      const timer = schedulePendingHostOpTimeout({
        pendingOps: runtime.pendingOps, id, effectiveTimeoutMs, deadlineMs,
        onExpired: () => {
          sendHostMessage(runtime, { t: 'cancel_op', id })
          reject(new ChatOpError('TIMEOUT', `chat host op ${op} timed out`))
        },
      })
      const pending = { resolve, reject, timer }
      runtime.pendingOps.set(id, pending)
      if (!sendHostMessage(runtime, { t: 'op', id, op, body, deadlineMs })) {
        runtime.pendingOps.delete(id)
        clearTimeout(pending.timer)
        reject(new ChatOpError('SERVICE_UNAVAILABLE', '对话服务未连接'))
      }
    })
  }

  async function attachExisting(chatId: string): Promise<void> {
    const runtime = runtimeFor(chatId)
    runtime.stopping = false
    try {
      await ensureServer(runtime)
      const alive = await options.launcher.isAlive(chatId).catch(() => false)
      if (!alive) {
        if (!isStopping()) {
          void recoverAfterHostDeath(runtime).catch(error => {
            logger.warn(`chat recovery failed (${chatId}): ${(error as Error).message}`)
          })
        }
        return
      }
      await waitForConnection(runtime)
      logger.info(`reconnected agent-host for ${chatId}`)
    } catch (error) {
      if (!isStopping()) {
        logger.warn(`failed to attach agent-host ${chatId}: ${(error as Error).message}`)
      }
    }
  }

  function startAttachExisting(runtime: ChatRuntime): Promise<void> {
    if (runtime.attaching !== null) return runtime.attaching
    const run = attachExisting(runtime.chatId).finally(() => {
      if (runtime.attaching === run) runtime.attaching = null
    })
    runtime.attaching = run
    return run
  }

  async function waitForAttach(runtime: ChatRuntime, meta: ChatMeta): Promise<void> {
    if (isStopping() || runtime.stopping || runtime.connected || meta.closedAt !== undefined) return
    if (startScanPromise !== null) await startScanPromise.catch(() => undefined)
    if (runtime.connected) return
    const pending = runtime.attaching ?? runtime.starting
    if (pending === null) return
    const timeoutMs = Math.min(connectTimeoutMs, 3_000)
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        pending.catch(() => undefined),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async function start(): Promise<void> {
    setStopping(false)
    const scan = (async () => {
      const metas = await listChatMetas(root)
      for (const meta of metas) {
        if (meta.closedAt !== undefined || meta.archived === true) continue
        void startAttachExisting(runtimeFor(meta.chatId))
      }
    })()
    startScanPromise = scan
    try {
      await scan
    } finally {
      if (startScanPromise === scan) startScanPromise = null
    }
  }

  async function stop(): Promise<void> {
    setStopping(true)
    clearChatsChanged()
    for (const timer of recycleTimers) clearTimeout(timer)
    recycleTimers.clear()
    await deps.cancelInFlightTasks?.().catch(() => undefined)
    for (const chatId of [...runtimes.keys()]) {
      await disposeRuntime(chatId, true, 'broker 正在停止').catch(() => undefined)
    }
    knownTurnStates.clear()
    listSummaryCache.clear()
  }

  function onAgentConfigApplied(): void {
    if (isStopping()) return
    for (const runtime of runtimes.values()) {
      if (!runtime.connected || runtime.stopping) continue
      if (runtime.runtime === null || 'unavailable' in runtime.runtime) {
        runtime.runtime = null
        void sendHostRuntime(deliveryDeps, runtime).catch(error => {
          logger.warn(`failed to refresh runtime after config apply: ${(error as Error).message}`)
        })
      } else {
        void recycleIfProxyConfigChanged(runtime)
      }
      if (
        brokerVersion !== undefined &&
        runtime.hostVersion !== brokerVersion &&
        !runtime.recycleAttempted
      ) {
        void recycleIfStale(runtime)
      }
    }
  }

  return {
    runtimeFor, closeServer, disposeRuntime, ensureServer, waitForConnection, waitForAttach,
    recoverAfterHostDeath, ensureHost, recycleIfStale, restartHostEngine, requestHost,
    emit, handleLiveEvent, start, stop, onAgentConfigApplied,
  }
}
