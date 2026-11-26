import { stat } from 'node:fs/promises'
import { createServer, connect, type Server, type Socket } from 'node:net'

import {
  HOST_PROTO,
  chatIdSchema,
  chatStreamEventSchema,
  hostHelloSchema,
  isSystemEngine,
  type ChatStreamEvent,
  type ChatSummary,
  type ChatTurnState,
  type ErrorCode,
} from '@starhive/protocol'

import { silentLogger } from '../log.js'
import { planRecoveryExpirations } from './approvals.js'
import { ChatOpError } from './errors.js'
import { agentHostSessionName } from './launcher.js'
import {
  appendChatEvents,
  chatPaths,
  listChatMetas,
  loadChatState,
  readChatLog,
  readChatMeta,
  unsupportedEventGap,
  writeChatMeta,
  type ChatMeta,
} from './log.js'
import { createChatOpDispatcher } from './managerParts/ops.js'
import { createChatRuntime, createChatsChangedNotifier } from './managerParts/replay.js'
import { createSubtaskOpHandlers, enrichRuntimeWithSubtaskIpc } from './managerParts/subtasks.js'
import { applyTaskRuntimePatch, checkRunningChatInCheckout, syncWorktreeBranchMeta } from './managerParts/tasks.js'
import type {
  CachedListSummary,
  ChatManager,
  ChatManagerOptions,
  ChatManagerSink,
  ChatRuntime,
  ConnectWaiter,
  PendingHostOp,
} from './managerParts/types.js'
import { countRunningTasks, isExplicitBgToolEvent, isSubagentToolEvent } from './storage/state-reducer.js'
import { KeyedLock } from './shared/keyed-lock.js'
import { chatSocketPath, ensureSocketDir, removeSocketFile } from './socket-path.js'
import {
  decodeHostLines,
  encodeHostLine,
  isRecord,
  type BrokerToHostMessage,
  type ChatHostOp,
} from './wire.js'

export type { ChatManager, ChatManagerOptions, ChatManagerSink }

const CHAT_EVENT_RING_LIMIT = 10_000

export function createChatManager(options: ChatManagerOptions): ChatManager {
  const logger = options.logger ?? silentLogger
  const root = options.root
  const now = options.now ?? (() => new Date())
  const connectTimeoutMs = options.hostConnectTimeoutMs ?? 10_000
  const opTimeoutMs = options.hostOpTimeoutMs ?? 15_000
  const systemEnginesAllowed = options.systemEnginesAllowed ?? (() => false)
  const lazyEventsAllowed = options.lazyEventsAllowed ?? (() => true)
  const tasksAllowed = options.tasksAllowed ?? (() => true)
  const setupScriptTimeoutMs = options.setupScriptTimeoutMs ?? 120_000
  const env = options.env ?? process.env
  const brokerVersion = options.brokerVersion
  const runtimes = new Map<string, ChatRuntime>()
  /** V9：同 cwd 的兄弟对话做文件类破坏性操作（rewindFiles / fork+files / revert）时按 cwd 互斥。 */
  const cwdLock = new KeyedLock()
  let stopping = false
  let startScanPromise: Promise<void> | null = null
  const knownTurnStates = new Map<string, ChatTurnState>()
  const activeTaskToolIds = new Map<string, Set<string>>()
  const chatsChanged = createChatsChangedNotifier(options.sink.onChatsChanged, () => stopping)
  const notifyChatsChanged = chatsChanged.notify

  function taskToolsFor(chatId: string): Set<string> {
    let set = activeTaskToolIds.get(chatId)
    if (set === undefined) {
      set = new Set<string>()
      activeTaskToolIds.set(chatId, set)
    }
    return set
  }

  async function withCwdLock<T>(cwd: string, action: () => Promise<T>): Promise<T> {
    return cwdLock.run(cwd, action)
  }

  const listSummaryCache = new Map<string, CachedListSummary>()

  function runtimeFor(chatId: string): ChatRuntime {
    let runtime = runtimes.get(chatId)
    if (runtime === undefined) {
      runtime = createChatRuntime(chatId)
      runtimes.set(chatId, runtime)
    }
    return runtime
  }

  // -------------------------------------------------------------------------
  // 元数据与 cwd
  // -------------------------------------------------------------------------

  function expandCwd(cwd: string): string {
    if (cwd === '~') return options.home
    if (cwd.startsWith('~/')) return `${options.home}/${cwd.slice(2)}`
    return cwd
  }

  async function resolveChatCwd(cwd: string): Promise<string> {
    const expanded = expandCwd(cwd)
    try {
      const info = await stat(expanded)
      if (!info.isDirectory()) throw new ChatOpError('BAD_REQUEST', `不是目录：${expanded}`)
      return expanded
    } catch (error) {
      if (error instanceof ChatOpError) throw error
      throw new ChatOpError('BAD_REQUEST', `目录不存在：${expanded}`)
    }
  }

  function randomChatId(): string {
    const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz'
    const random = options.random ?? Math.random
    let id = ''
    for (let index = 0; index < 12; index += 1) {
      id += alphabet[Math.floor(random() * 36)] ?? '0'
    }
    return id
  }

  async function allocateChatId(): Promise<string> {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = randomChatId()
      if (!chatIdSchema.safeParse(candidate).success) continue
      const existing = await readChatMeta(root, candidate)
      if (existing === null) {
        try {
          await stat(chatPaths(root, candidate).dir)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate
        }
      }
    }
    throw new ChatOpError('INTERNAL', 'unable to allocate chat id')
  }

  async function requireMeta(chatId: string): Promise<ChatMeta> {
    const meta = await readChatMeta(root, chatId)
    if (meta === null) throw new ChatOpError('NOT_FOUND', `对话不存在：${chatId}`)
    return meta
  }

  // -------------------------------------------------------------------------
  // unix socket server（broker 侧；host 作为客户端，断线自动重连）
  // -------------------------------------------------------------------------

  async function closeServer(runtime: ChatRuntime, removeFile: boolean): Promise<void> {
    const socketPath = chatSocketPath(root, runtime.chatId)
    runtime.socket?.destroy()
    runtime.socket = null
    runtime.connected = false
    const server = runtime.server
    runtime.server = null
    if (server !== null) {
      await new Promise<void>(resolve => {
        server.close(() => resolve())
      })
    }
    if (removeFile) removeSocketFile(socketPath)
  }

  function listen(server: Server, path: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(path)
    })
  }

  function probeLiveListener(path: string): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      const socket = connect(path)
      const finish = (alive: boolean): void => {
        socket.destroy()
        resolve(alive)
      }
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
    })
  }

  async function ensureServer(runtime: ChatRuntime): Promise<void> {
    if (runtime.server !== null) return
    if (runtime.serverPromise !== null) return runtime.serverPromise
    runtime.serverPromise = (async () => {
      const socketPath = chatSocketPath(root, runtime.chatId)
      ensureSocketDir(socketPath)
      const attempt = async (): Promise<void> => {
        const server = createServer(socket => {
          onHostConnection(runtime, socket)
        })
        try {
          await listen(server, socketPath)
          runtime.server = server
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
          if (await probeLiveListener(socketPath)) {
            // 已有活 listener（例如旧 broker 未退出）：不抢占、不删活 socket。
            runtime.unoperable = true
            throw new ChatOpError('SERVICE_UNAVAILABLE', '对话 socket 已被其他 broker 占用')
          }
          removeSocketFile(socketPath)
          await listen(server, socketPath)
          runtime.server = server
        }
      }
      await attempt()
    })()
    try {
      await runtime.serverPromise
    } finally {
      runtime.serverPromise = null
    }
  }

  function rejectConnectWaiters(runtime: ChatRuntime, error: Error): void {
    for (const waiter of runtime.connectWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  function resolveConnectWaiters(runtime: ChatRuntime): void {
    for (const waiter of runtime.connectWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }

  function waitForConnection(runtime: ChatRuntime): Promise<void> {
    if (runtime.connected) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        runtime.connectWaiters = runtime.connectWaiters.filter(item => item.timer !== timer)
        reject(new ChatOpError('SERVICE_UNAVAILABLE', '对话服务未能连接 broker'))
      }, connectTimeoutMs)
      runtime.connectWaiters.push({ resolve, reject, timer })
    })
  }

  async function resolveRuntimeFor(meta: ChatMeta): Promise<ChatRuntime['runtime']> {
    try {
      // 已绑定 rev 的对话按其 rev 解析（系统引擎据此取 MCP 与指令，A5/V6）。
      const result = await options.runtimeProvider.resolve(
        meta.engine,
        meta.configRev > 0 ? { configRev: meta.configRev } : undefined,
      )
      if ('unavailable' in result) return { unavailable: result.unavailable }
      const withSubtask = enrichRuntimeWithSubtaskIpc(result, meta, options.subtaskRuntimeFor)
      return applyTaskRuntimePatch(meta, withSubtask, options.resolveTaskRuntimePatch, logger)
    } catch (error) {
      return { unavailable: { reason: 'install-failed', message: (error as Error).message } }
    }
  }

  /** 首次解析到可用运行时后，把配置 rev/引擎版本与鉴权来源绑定到该对话；系统引擎旧 rev 丢失回落时同步更新 configRev。 */
  async function bindRuntimeMeta(
    meta: ChatMeta,
    result: ChatRuntime['runtime'],
  ): Promise<void> {
    if (result === null || 'unavailable' in result) return
    const needsInitialBind = meta.configRev === 0
    const needsFallbackRebind =
      meta.configRev > 0 &&
      result.configRev > 0 &&
      meta.configRev !== result.configRev
    const needsAuth =
      meta.authMode === undefined &&
      result.authMode !== undefined
    if (!needsInitialBind && !needsFallbackRebind && !needsAuth) return
    if (needsInitialBind) {
      meta.configRev = result.configRev
      meta.engineVersion = result.version
    } else if (needsFallbackRebind) {
      meta.configRev = result.configRev
    }
    if (result.authMode !== undefined) {
      meta.authMode = result.authMode
      if (result.authMode === 'provider' && result.providerId !== undefined) {
        meta.providerId = result.providerId
      } else {
        delete meta.providerId
      }
    }
    meta.updatedAt = now().toISOString()
    await writeChatMeta(root, meta)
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

  function isDeferredMissingSecret(result: ChatRuntime['runtime']): boolean {
    return (
      result !== null &&
      'unavailable' in result &&
      result.unavailable.reason === 'missing-secret' &&
      options.runtimeProvider.isPendingInitialSync?.() === true
    )
  }

  async function sendRuntime(runtime: ChatRuntime): Promise<void> {
    if (runtime.runtimeSending !== null) {
      await runtime.runtimeSending
      return
    }
    const run = (async () => {
      if (runtime.runtime === null || 'unavailable' in runtime.runtime) {
        const meta = await readChatMeta(root, runtime.chatId)
        if (meta === null) return
        const resolved = await resolveRuntimeFor(meta)
        if (isDeferredMissingSecret(resolved)) {
          runtime.runtime = null
          return
        }
        await bindRuntimeMeta(meta, resolved).catch(error => {
          logger.warn(`failed to bind runtime meta: ${(error as Error).message}`)
        })
        runtime.runtime = resolved
      }
      const result = runtime.runtime
      if (result === null) return
      if ('unavailable' in result) {
        sendHostMessage(runtime, { t: 'runtime_unavailable', unavailable: result.unavailable })
      } else {
        sendHostMessage(runtime, { t: 'runtime', runtime: result })
      }
    })()
    runtime.runtimeSending = run
    try {
      await run
    } finally {
      if (runtime.runtimeSending === run) runtime.runtimeSending = null
    }
  }

  function onHostConnection(runtime: ChatRuntime, socket: Socket): void {
    socket.setNoDelay(true)
    let buffer: Buffer = Buffer.alloc(0)
    let handshaken = false

    const destroy = (): void => {
      socket.destroy()
    }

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
        destroy()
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
      // 版本不兼容：标不可操作，不抢占、不删活 socket。
      runtime.unoperable = true
      logger.warn(
        `chat host ${runtime.chatId} hostProto ${parsed.data.hostProto} is incompatible (expected ${HOST_PROTO})`,
      )
      socket.destroy()
      return false
    }
    if (runtime.connected && runtime.socket !== null && runtime.socket !== socket) {
      // 单写者：已有活 host，拒绝第二个连接。
      logger.warn(`chat host ${runtime.chatId} already connected; rejecting extra host`)
      socket.destroy()
      return false
    }

    // hello 允许带未来版本的额外字段（如可选 caps / hostVersion）；只取已知字段，多出的字段忽略。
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
    void (async () => {
      let lastSeq = 0
      try {
        const meta = await readChatMeta(root, runtime.chatId)
        lastSeq =
          meta === null
            ? (await readChatLog(root, runtime.chatId)).lastSeq
            : (await loadChatState(root, meta)).state.lastSeq
      } catch {
        lastSeq = 0
      }
      sendHostMessage(runtime, { t: 'welcome', hostProto: HOST_PROTO, lastSeq })
    })()
    void sendRuntime(runtime).catch(error => {
      logger.warn(`failed to send runtime: ${(error as Error).message}`)
    })
    resolveConnectWaiters(runtime)
    listSummaryCache.delete(runtime.chatId)
    notifyChatsChanged()
    if (
      brokerVersion !== undefined &&
      runtime.hostVersion !== brokerVersion &&
      !runtime.recycleAttempted
    ) {
      setTimeout(() => {
        void recycleIfStale(runtime)
      }, 300)
    }
    return true
  }

  function handleHostMessage(runtime: ChatRuntime, socket: Socket, value: unknown): void {
    if (runtime.socket !== socket) return
    // 未知 `t` 类型直接忽略：未来 host 可能新增消息，回滚到本版本时不应断流。
    if (!isRecord(value) || typeof value.t !== 'string') return
    if (value.t === 'event') {
      const seq = value.seq
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) {
        logger.warn(`chat host ${runtime.chatId} sent event without a valid seq; ignored`)
        return
      }
      const parsed = chatStreamEventSchema.safeParse(value.event)
      if (!parsed.success) {
        // 未来格式事件：保留 seq，以同 seq 的 gap 投影（不吞 seq、不崩溃）。
        logger.warn(`chat host ${runtime.chatId} sent unsupported event; projected as gap`)
        onHostEvent(runtime, seq, unsupportedEventGap(seq))
        return
      }
      onHostEvent(runtime, seq, parsed.data)
      return
    }
    if (value.t === 'meta_changed') {
      listSummaryCache.delete(runtime.chatId)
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

  async function reportUsageEvent(
    chatId: string,
    seq: number,
    event: Extract<ChatStreamEvent, { type: 'usage' }>,
    cachedRuntime: ChatRuntime['runtime'],
  ): Promise<void> {
    if (options.onUsage === undefined || event.turn === undefined) return
    const meta = await readChatMeta(root, chatId)
    if (meta === null) return
    const rt = cachedRuntime !== null && !('unavailable' in cachedRuntime) ? cachedRuntime : null
    const authMode =
      meta.authMode ?? rt?.authMode ?? (isSystemEngine(meta.engine) ? 'subscription' : 'unknown')
    const providerId = authMode === 'provider' ? (meta.providerId ?? rt?.providerId) : undefined
    const turn = event.turn
    const inputTokens = Math.max(0, Math.floor(turn.inputTokens ?? 0))
    const outputTokens = Math.max(0, Math.floor(turn.outputTokens ?? 0))
    const reasoningTokens = Math.max(0, Math.floor(turn.thinkingTokens ?? 0))
    const cacheReadTokens = Math.max(0, Math.floor(turn.cacheReadTokens ?? 0))
    const cacheWriteTokens = Math.max(0, Math.floor(turn.cacheWriteTokens ?? 0))
    const rawTotal = Math.max(0, Math.floor(turn.totalTokens ?? 0))
    const totalTokens =
      rawTotal > 0 ? rawTotal : inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens
    options.onUsage({
      chatId,
      seq,
      ts: now().toISOString(),
      cwd: meta.cwd,
      engine: meta.engine,
      authMode,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(event.model !== undefined && event.model.trim().length > 0
        ? { model: event.model.trim().slice(0, 200) }
        : {}),
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      ...(event.costUsd !== undefined && Number.isFinite(event.costUsd) && event.costUsd >= 0
        ? { nativeCostUsd: event.costUsd }
        : {}),
    })
  }

  function onHostEvent(runtime: ChatRuntime, seq: number, event: ChatStreamEvent): void {
    if (runtime.replayDepth > 0) {
      runtime.liveBuffer.push({ seq, event })
      if (runtime.liveBuffer.length > CHAT_EVENT_RING_LIMIT) runtime.liveBuffer.shift()
      return
    }
    emit(runtime.chatId, seq, event)
    if (event.type === 'usage' && event.turn !== undefined && options.onUsage !== undefined) {
      void reportUsageEvent(runtime.chatId, seq, event, runtime.runtime).catch(error => {
        logger.warn(`failed to report usage for ${runtime.chatId}: ${(error as Error).message}`)
      })
    }
    if (event.type === 'turn_state') {
      knownTurnStates.set(runtime.chatId, event.state)
      listSummaryCache.delete(runtime.chatId)
      notifyChatsChanged()
    } else if (
      event.type === 'approval_req' ||
      event.type === 'approval_res' ||
      event.type === 'question_req' ||
      event.type === 'question_res'
    ) {
      listSummaryCache.delete(runtime.chatId)
      notifyChatsChanged()
    } else if (event.type === 'tool_call') {
      // 普通前台工具（Read/Edit/Bash 等）不影响 ChatSummary，避免每步触发全客户端 chat.list 风暴；
      // 仅子代理、显式后台任务或非 running 轮次任务状态跃迁时通知。
      const lowerName = event.name.toLowerCase()
      const isQuestionTool =
        lowerName === 'ask_question' ||
        lowerName === 'askuserquestion' ||
        lowerName === 'request_user_input'
      if (event.parentId === undefined && !isQuestionTool) {
        const taskSet = taskToolsFor(runtime.chatId)
        const active = event.status === 'started' || event.status === 'running'
        const isTrackedKind = isSubagentToolEvent(event) || isExplicitBgToolEvent(event)
        if (active) {
          const turnState = knownTurnStates.get(runtime.chatId)
          const countsAsTask = isTrackedKind || (turnState !== undefined && turnState !== 'running')
          if (countsAsTask && !taskSet.has(event.id)) {
            taskSet.add(event.id)
            listSummaryCache.delete(runtime.chatId)
            notifyChatsChanged()
          }
        } else if (taskSet.delete(event.id) || isTrackedKind) {
          listSummaryCache.delete(runtime.chatId)
          notifyChatsChanged()
        }
      }
    }
    if (
      event.type === 'turn_state' &&
      (event.state === 'idle' || event.state === 'interrupted') &&
      brokerVersion !== undefined &&
      runtime.hostVersion !== brokerVersion &&
      !runtime.recycleAttempted
    ) {
      setTimeout(() => {
        void recycleIfStale(runtime)
      }, 300)
    }
  }

  function emit(chatId: string, seq: number, event: ChatStreamEvent, subscriptionId?: string): void {
    options.sink.sendEvent({
      chatId,
      seq,
      event,
      ...(subscriptionId !== undefined ? { subscriptionId } : {}),
    })
  }

  function onHostClose(runtime: ChatRuntime, socket: Socket): void {
    if (runtime.socket !== socket) return
    runtime.socket = null
    runtime.connected = false
    activeTaskToolIds.delete(runtime.chatId)
    knownTurnStates.delete(runtime.chatId)
    listSummaryCache.delete(runtime.chatId)
    for (const [id, pending] of runtime.pendingOps) {
      runtime.pendingOps.delete(id)
      clearTimeout(pending.timer)
      pending.reject(new ChatOpError('SERVICE_UNAVAILABLE', '对话服务连接中断'))
    }
    rejectConnectWaiters(runtime, new ChatOpError('SERVICE_UNAVAILABLE', '对话服务连接中断'))
    if (stopping || runtime.stopping) return
    notifyChatsChanged()
    void recoverAfterHostDeath(runtime).catch(error => {
      logger.warn(`chat recovery failed (${runtime.chatId}): ${(error as Error).message}`)
    })
  }

  /**
   * host 死亡：把日志中仍 pending 的审批记为 expired（不重发任何决定），
   * 并标记最后一个 host 实例结束。transport 断线（broker 升级）不走到这里。
   */
  async function recoverAfterHostDeath(runtime: ChatRuntime): Promise<void> {
    const meta = await readChatMeta(root, runtime.chatId)
    if (meta === null || meta.closedAt !== undefined) return
    const { state } = await loadChatState(root, meta)
    if (state.pending.size === 0 && meta.pendingNativeConfirms.length === 0) {
      await markInstancesEnded(meta)
      return
    }
    const plan = planRecoveryExpirations({
      startSeq: state.lastSeq,
      pending: state.pending,
      pendingNativeConfirms: meta.pendingNativeConfirms,
      note: 'host 已退出',
    })
    if (plan.entries.length > 0) {
      await appendChatEvents(root, runtime.chatId, plan.entries)
      for (const entry of plan.entries) emit(runtime.chatId, entry.seq, entry.event)
    }
    meta.pendingNativeConfirms = plan.pendingNativeConfirms
    await markInstancesEnded(meta)
  }

  async function markInstancesEnded(meta: ChatMeta): Promise<void> {
    const stamp = now().toISOString()
    let changed = false
    meta.hostInstances = meta.hostInstances.map(item => {
      if (item.endedAt === undefined) {
        changed = true
        return { ...item, endedAt: stamp }
      }
      return item
    })
    if (changed) {
      meta.updatedAt = stamp
      await writeChatMeta(root, meta)
    }
  }

  // -------------------------------------------------------------------------
  // host 生命周期
  // -------------------------------------------------------------------------

  async function ensureHost(chatId: string): Promise<ChatMeta> {
    const meta = await requireMeta(chatId)
    if (meta.closedAt !== undefined) throw new ChatOpError('BAD_REQUEST', '对话已关闭')
    const runtime = runtimeFor(chatId)
    if (runtime.connected) {
      if (runtime.runtimeSending !== null) {
        await runtime.runtimeSending
      } else if (runtime.runtime === null || 'unavailable' in runtime.runtime) {
        await sendRuntime(runtime)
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
      if (runtime.runtime === null || 'unavailable' in runtime.runtime) {
        const resolved = await resolveRuntimeFor(meta)
        runtime.runtime = isDeferredMissingSecret(resolved) ? null : resolved
      }
      await bindRuntimeMeta(meta, runtime.runtime).catch(error => {
        logger.warn(`failed to bind runtime meta: ${(error as Error).message}`)
      })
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

  /** broker 升级后，对空闲且无待确认审批的旧版 agent-host 自动重启，以启用新版适配器。 */
  async function recycleIfStale(runtime: ChatRuntime): Promise<void> {
    if (
      brokerVersion === undefined ||
      stopping ||
      runtime.stopping ||
      !runtime.connected ||
      runtime.hostVersion === brokerVersion ||
      runtime.recycleAttempted ||
      options.runtimeProvider.isPendingInitialSync?.() === true
    ) {
      return
    }
    if (runtime.recycling !== null) {
      await runtime.recycling
      return
    }
    const run = (async () => {
      try {
        const meta = await readChatMeta(root, runtime.chatId)
        if (meta === null || meta.closedAt !== undefined) return
        const stateRes = (await requestHost(runtime, 'state', {})) as {
          summary?: ChatSummary
          runningTools?: number
        }
        const summary = stateRes?.summary
        if (
          summary === undefined ||
          summary.turnState === 'running' ||
          summary.pendingApprovals > 0 ||
          (stateRes.runningTools ?? 0) > 0
        ) {
          return
        }
        runtime.recycleAttempted = true
        logger.info(
          `recycling stale idle agent-host for ${runtime.chatId} (${runtime.hostVersion ?? 'legacy'} -> ${brokerVersion})`,
        )
        runtime.stopping = true
        await options.launcher.stop(runtime.chatId).catch(() => undefined)
        runtime.socket?.destroy()
        runtime.socket = null
        runtime.connected = false
        runtime.runtime = null
        runtime.hostVersion = undefined
        runtime.stopping = false
        await ensureHost(runtime.chatId)
        notifyChatsChanged()
      } catch (error) {
        runtime.stopping = false
        logger.warn(
          `failed to recycle stale agent-host ${runtime.chatId}: ${(error as Error).message}`,
        )
      }
    })()
    runtime.recycling = run
    try {
      await run
    } finally {
      if (runtime.recycling === run) runtime.recycling = null
    }
  }

  async function requestHost(
    runtime: ChatRuntime,
    op: ChatHostOp,
    body: unknown,
  ): Promise<unknown> {
    if (!runtime.connected || runtime.socket === null) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', '对话服务未连接')
    }
    const id = `b${++runtime.opCounter}`
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (runtime.pendingOps.delete(id)) {
          reject(new ChatOpError('TIMEOUT', `chat host op ${op} timed out`))
        }
      }, opTimeoutMs)
      runtime.pendingOps.set(id, { resolve, reject, timer })
      if (!sendHostMessage(runtime, { t: 'op', id, op, body })) {
        runtime.pendingOps.delete(id)
        clearTimeout(timer)
        reject(new ChatOpError('SERVICE_UNAVAILABLE', '对话服务未连接'))
      }
    })
  }

  const opsCtx = {
    root,
    logger,
    now,
    sink: options.sink,
    launcher: options.launcher,
    ...(options.git !== undefined ? { git: options.git } : {}),
    ...(options.tmux !== undefined ? { tmux: options.tmux } : {}),
    env,
    setupScriptTimeoutMs,
    systemEnginesAllowed,
    lazyEventsAllowed,
    tasksAllowed,
    ...(options.selfNodeId !== undefined ? { selfNodeId: options.selfNodeId } : {}),
    ...(options.checkRemoteMerged !== undefined ? { checkRemoteMerged: options.checkRemoteMerged } : {}),
    ...(options.getProjectTaskDefaults !== undefined ? { getProjectTaskDefaults: options.getProjectTaskDefaults } : {}),
    ...(options.onChatInterrupt !== undefined ? { onChatInterrupt: options.onChatInterrupt } : {}),
    ...(options.onChatClosed !== undefined ? { onChatClosed: options.onChatClosed } : {}),
    notifyChatsChanged,
    runtimes,
    listSummaryCache,
    withCwdLock,
    runtimeFor,
    resolveChatCwd,
    allocateChatId,
    requireMeta,
    closeServer,
    ensureServer,
    waitForConnection,
    waitForAttach,
    recoverAfterHostDeath,
    ensureHost,
    recycleIfStale,
    requestHost,
    emit,
  }
  const subtaskHandlers = createSubtaskOpHandlers(opsCtx)
  const dispatch = createChatOpDispatcher(opsCtx, subtaskHandlers)

  // -------------------------------------------------------------------------
  // 启停
  // -------------------------------------------------------------------------

  async function attachExisting(chatId: string): Promise<void> {
    const runtime = runtimeFor(chatId)
    runtime.stopping = false
    try {
      await ensureServer(runtime)
      const alive = await options.launcher.isAlive(chatId).catch(() => false)
      if (!alive) return
      await waitForConnection(runtime)
      logger.info(`reconnected agent-host for ${chatId}`)
    } catch (error) {
      if (!stopping) {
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

  /**
   * 订阅到达若撞上 broker 刚重启后的 agent-host 重连窗口，短等正在进行的 attach/start，
   * 避免误判 hostAlive=false 而向前端下发 turnState='unknown'。
   */
  async function waitForAttach(runtime: ChatRuntime, meta: ChatMeta): Promise<void> {
    if (stopping || runtime.stopping || runtime.connected || meta.closedAt !== undefined) return
    if (startScanPromise !== null) {
      await startScanPromise.catch(() => undefined)
    }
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
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async function start(): Promise<void> {
    stopping = false
    const scan = (async () => {
      const metas = await listChatMetas(root)
      for (const meta of metas) {
        if (meta.closedAt !== undefined) continue
        const runtime = runtimeFor(meta.chatId)
        void startAttachExisting(runtime)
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
    stopping = true
    chatsChanged.clear()
    for (const runtime of runtimes.values()) {
      runtime.stopping = true
      rejectConnectWaiters(runtime, new ChatOpError('SERVICE_UNAVAILABLE', 'broker 正在停止'))
      for (const [id, pending] of runtime.pendingOps) {
        runtime.pendingOps.delete(id)
        clearTimeout(pending.timer)
        pending.reject(new ChatOpError('SERVICE_UNAVAILABLE', 'broker 正在停止'))
      }
      await closeServer(runtime, true).catch(() => undefined)
    }
  }

  function onAgentConfigApplied(): void {
    if (stopping) return
    for (const runtime of runtimes.values()) {
      if (!runtime.connected || runtime.stopping) continue
      if (runtime.runtime === null || 'unavailable' in runtime.runtime) {
        runtime.runtime = null
        void sendRuntime(runtime).catch(error => {
          logger.warn(`failed to refresh runtime after config apply: ${(error as Error).message}`)
        })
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

  const hasRunningChatInCheckout = (checkoutRoot: string): Promise<boolean> =>
    checkRunningChatInCheckout({ root, checkoutRoot, knownTurnStates })

  const syncWorktreeBranch = (worktreePath: string, branch: string | null): Promise<void> =>
    syncWorktreeBranchMeta({ root, worktreePath, branch, now, listSummaryCache, notifyChatsChanged: () => notifyChatsChanged() })

  function invalidateChatSummary(chatId: string): void {
    listSummaryCache.delete(chatId)
    notifyChatsChanged()
  }

  return { start, stop, dispatch, onAgentConfigApplied, hasRunningChatInCheckout, syncWorktreeBranch, invalidateChatSummary, attachSubtaskLink: subtaskHandlers.attachSubtaskLink }
}

export { agentHostSessionName }
