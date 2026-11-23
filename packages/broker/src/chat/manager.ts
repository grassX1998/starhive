import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { createServer, connect, type Server, type Socket } from 'node:net'

import {
  CHAT_ENGINES,
  HOST_PROTO,
  MAX_CHAT_LIST_ITEMS,
  chatArchiveBodySchema,
  chatBlobGetBodySchema,
  chatChildHistoryBodySchema,
  chatCompactBodySchema,
  chatDiffBodySchema,
  chatExportBodySchema,
  chatForkBodySchema,
  chatHistoryBodySchema,
  chatMcpBodySchema,
  chatRenameBodySchema,
  chatRevertBodySchema,
  chatRewindFilesBodySchema,
  chatStreamEventSchema,
  chatIdSchema,
  defaultChatModeFor,
  hostHelloSchema,
  isChatModeFor,
  isSystemEngine,
  type BrokerEvtBody,
  type ChatBlobGetResponse,
  type ChatBlobRef,
  type ChatCatalogMcp,
  type ChatCatalogResponse,
  type ChatEngine,
  type ChatForkResponse,
  type ChatHistoryResponse,
  type ChatMessage,
  type ChatMode,
  type ChatRevertState,
  type ChatRewindFilesResponse,
  type ChatStreamEvent,
  type ChatSummary,
  type ChatTurnState,
  type ErrorCode,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { planRecoveryExpirations } from './approvals.js'
import type {
  AgentRuntimeProvider,
  EngineRuntime,
  EngineRuntimeUnavailable,
} from './contracts.js'
import { ChatOpError } from './errors.js'
import { agentHostSessionName, type AgentHostLauncher } from './launcher.js'
import {
  HISTORY_PAGE_DEFAULT_BYTES,
  HISTORY_PAGE_DEFAULT_TURNS,
  appendChatEvents,
  buildChatSnapshot,
  buildChatSummary,
  chatLogSize,
  chatPaths,
  ensureChatDir,
  ensureOpencodeFamilyDir,
  listChatMetas,
  loadChatState,
  readChatBlobChunk,
  readChatLog,
  readChatLogPage,
  readChatMeta,
  unsupportedEventGap,
  withFamilyLock,
  writeChatMeta,
  type ChatLogReadResult,
  type ChatMeta,
  type LoggedChatEvent,
} from './log.js'
import { chatSocketPath, ensureSocketDir, removeSocketFile } from './socket-path.js'
import {
  HOST_CAP_INTERACTIONS2,
  HOST_CAP_SESSION_OPS3,
  decodeHostLines,
  encodeHostLine,
  isRecord,
  type BrokerToHostMessage,
  type ChatHostOp,
  type ChatReplayEvent,
  type ChatSetModeInput,
  type ChatSnapshotInput,
  type ChatSnapshotResult,
} from './wire.js'

export interface ChatManagerSink {
  sendEvent(body: BrokerEvtBody<'chat.event'>): boolean
  /** 对话列表发生变化（新建/关闭/模式或标题变化）；由 gateway 车道发送 chats.changed。 */
  onChatsChanged?(): void
}

export interface ChatManagerOptions {
  root: string
  home: string
  runtimeProvider: AgentRuntimeProvider
  launcher: AgentHostLauncher
  sink: ChatManagerSink
  logger?: Logger
  random?: () => number
  /** host 启动/重连等待上限；默认 10s。 */
  hostConnectTimeoutMs?: number
  /** 单个 host op 超时；默认 15s。 */
  hostOpTimeoutMs?: number
  now?: () => Date
  /**
   * 当前 gateway 连接是否协商了 engines.v2（A4）。为 false 时：chat.list 过滤系统引擎（agy）
   * 对话，agy 的 chat.subscribe 在登记订阅前、chat.create 一律回 PROTOCOL_UNSUPPORTED。
   * 缺省 false（按未协商处理）。
   */
  systemEnginesAllowed?: () => boolean
  /** 当前运行的 broker 版本；提供后会在空闲时自动重启旧版 agent-host 以启用新版适配器。 */
  brokerVersion?: string
}

export interface ChatManager {
  start(): Promise<void>
  stop(): Promise<void>
  dispatch(op: string, body: unknown): Promise<unknown>
}

interface PendingHostOp {
  resolve: (body: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface ConnectWaiter {
  resolve: () => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface ChatRuntime {
  chatId: string
  server: Server | null
  serverPromise: Promise<void> | null
  socket: Socket | null
  connected: boolean
  unoperable: boolean
  stopping: boolean
  runtime: EngineRuntime | { unavailable: EngineRuntimeUnavailable } | null
  starting: Promise<void> | null
  pendingOps: Map<string, PendingHostOp>
  opCounter: number
  connectWaiters: ConnectWaiter[]
  liveBuffer: LoggedChatEvent[]
  replayDepth: number
  maxReplayTo: number
  /** host hello 里声明的能力（本期只记录，不外露）。 */
  hostCaps: string[]
  /** host hello 里声明的运行版本；旧 host 省略（undefined）。 */
  hostVersion: string | undefined
  recycling: Promise<void> | null
  recycleAttempted: boolean
}

const CHAT_EVENT_RING_LIMIT = 10_000

export function createChatManager(options: ChatManagerOptions): ChatManager {
  const logger = options.logger ?? silentLogger
  const root = options.root
  const now = options.now ?? (() => new Date())
  const connectTimeoutMs = options.hostConnectTimeoutMs ?? 10_000
  const opTimeoutMs = options.hostOpTimeoutMs ?? 15_000
  const systemEnginesAllowed = options.systemEnginesAllowed ?? (() => false)
  const brokerVersion = options.brokerVersion
  const runtimes = new Map<string, ChatRuntime>()
  /** V9：同 cwd 的兄弟对话做文件类破坏性操作（rewindFiles / fork+files / revert）时按 cwd 互斥。 */
  const cwdLocks = new Map<string, Promise<unknown>>()
  let stopping = false

  async function withCwdLock<T>(cwd: string, action: () => Promise<T>): Promise<T> {
    const previous = cwdLocks.get(cwd) ?? Promise.resolve()
    const run = previous.then(action, action)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    cwdLocks.set(cwd, settled)
    try {
      return await run
    } finally {
      if (cwdLocks.get(cwd) === settled) cwdLocks.delete(cwd)
    }
  }

  /**
   * chat.list 摘要缓存：以 events.jsonl / snapshot.json 的 stat 指纹与 meta 关键字段为键，
   * 避免每次列出对话时对未变化的会话重复全量读盘（O(N × 日志大小)）。
   */
  interface CachedListSummary {
    sig: string
    turnState: ChatTurnState
    mode: ChatMode
    pendingApprovals: number
    lastSeq: number
  }
  const listSummaryCache = new Map<string, CachedListSummary>()

  async function listSummarySignature(meta: ChatMeta): Promise<string> {
    const paths = chatPaths(root, meta.chatId)
    const [eventsInfo, snapshotInfo] = await Promise.all([
      stat(paths.eventsPath).catch(() => null),
      stat(paths.snapshotPath).catch(() => null),
    ])
    const ev = eventsInfo === null ? '-' : `${eventsInfo.size}:${Math.trunc(eventsInfo.mtimeMs)}`
    const sn =
      snapshotInfo === null ? '-' : `${snapshotInfo.size}:${Math.trunc(snapshotInfo.mtimeMs)}`
    return `${meta.updatedAt}|${meta.baseSeq}|${meta.mode}|${meta.closedAt ?? ''}|${ev}|${sn}`
  }

  function buildSummaryFromCached(
    meta: ChatMeta,
    cached: CachedListSummary,
    hostAlive: boolean,
  ): ChatSummary {
    const turnState = !hostAlive && meta.closedAt === undefined ? 'unknown' : cached.turnState
    const mode = isChatModeFor(meta.engine, cached.mode)
      ? cached.mode
      : isChatModeFor(meta.engine, meta.mode)
        ? meta.mode
        : defaultChatModeFor(meta.engine)
    const summary: ChatSummary = {
      chatId: meta.chatId,
      engine: meta.engine,
      cwd: meta.cwd,
      mode,
      turnState,
      pendingApprovals: cached.pendingApprovals,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      lastSeq: cached.lastSeq,
    }
    if (meta.title !== undefined) summary.title = meta.title
    if (meta.engineVersion !== undefined) summary.engineVersion = meta.engineVersion
    if (meta.closedAt !== undefined) summary.closedAt = meta.closedAt
    if (meta.archived !== undefined) summary.archived = meta.archived
    return summary
  }

  function runtimeFor(chatId: string): ChatRuntime {
    let runtime = runtimes.get(chatId)
    if (runtime === undefined) {
      runtime = {
        chatId,
        server: null,
        serverPromise: null,
        socket: null,
        connected: false,
        unoperable: false,
        stopping: false,
        runtime: null,
        starting: null,
        pendingOps: new Map(),
        opCounter: 0,
        connectWaiters: [],
        liveBuffer: [],
        replayDepth: 0,
        maxReplayTo: 0,
        hostCaps: [],
        hostVersion: undefined,
        recycling: null,
        recycleAttempted: false,
      }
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
      return 'unavailable' in result ? { unavailable: result.unavailable } : result
    } catch (error) {
      return {
        unavailable: { reason: 'install-failed', message: (error as Error).message },
      }
    }
  }

  /** 首次解析到可用运行时后，把配置 rev/引擎版本绑定到该对话（之后不随配置变化）。 */
  async function bindRuntimeMeta(
    meta: ChatMeta,
    result: ChatRuntime['runtime'],
  ): Promise<void> {
    if (result === null || 'unavailable' in result || meta.configRev > 0) return
    meta.configRev = result.configRev
    meta.engineVersion = result.version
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

  async function sendRuntime(runtime: ChatRuntime): Promise<void> {
    if (runtime.runtime === null) {
      const meta = await readChatMeta(root, runtime.chatId)
      if (meta === null) return
      runtime.runtime = await resolveRuntimeFor(meta)
      await bindRuntimeMeta(meta, runtime.runtime).catch(error => {
        logger.warn(`failed to bind runtime meta: ${(error as Error).message}`)
      })
    }
    const result = runtime.runtime
    if (result === null) return
    if ('unavailable' in result) {
      sendHostMessage(runtime, { t: 'runtime_unavailable', unavailable: result.unavailable })
    } else {
      sendHostMessage(runtime, { t: 'runtime', runtime: result })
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
    emit(runtime.chatId, seq, event)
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
    for (const [id, pending] of runtime.pendingOps) {
      runtime.pendingOps.delete(id)
      clearTimeout(pending.timer)
      pending.reject(new ChatOpError('SERVICE_UNAVAILABLE', '对话服务连接中断'))
    }
    rejectConnectWaiters(runtime, new ChatOpError('SERVICE_UNAVAILABLE', '对话服务连接中断'))
    if (stopping || runtime.stopping) return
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
    if (runtime.connected) return meta
    if (runtime.starting !== null) {
      await runtime.starting
      return meta
    }
    runtime.starting = (async () => {
      await ensureServer(runtime)
      if (runtime.unoperable) {
        throw new ChatOpError('SERVICE_UNAVAILABLE', '对话服务不可操作')
      }
      if (runtime.runtime === null) runtime.runtime = await resolveRuntimeFor(meta)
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
      runtime.recycleAttempted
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
        options.sink.onChatsChanged?.()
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

  // -------------------------------------------------------------------------
  // 订阅回放
  // -------------------------------------------------------------------------

  /** 从日志读取回放帧：顺带把未来格式事件投影为同 seq 的 gap。 */
  function eventsFromLog(
    log: Pick<ChatLogReadResult, 'events' | 'unknownSeqs'>,
    fromSeq: number,
    replayTo: number,
  ): ChatReplayEvent[] {
    const frames: ChatReplayEvent[] = []
    for (const entry of log.events) {
      if (entry.seq > fromSeq && entry.seq <= replayTo) frames.push(entry)
    }
    for (const seq of log.unknownSeqs) {
      if (seq > fromSeq && seq <= replayTo) frames.push({ seq, event: unsupportedEventGap(seq) })
    }
    frames.sort((left, right) => left.seq - right.seq)
    return frames
  }

  /**
   * 捕获回放数据与屏障。返回的快照/尾部事件在订阅回执前已经确定；
   * scheduleReplay 只按序发送，不再读盘——host 在这之后压缩也不会造成缺帧。
   * 活 host 路径由 host 在自身写屏障内返回尾部事件；离线路径复用本次
   * loadChatState 读到的快照与日志。
   */
  async function collectSnapshot(
    runtime: ChatRuntime,
    meta: ChatMeta,
    fromSeq: number,
  ): Promise<ChatSnapshotResult> {
    if (runtime.connected) {
      try {
        const input: ChatSnapshotInput = { fromSeq }
        const result = (await requestHost(runtime, 'snapshot', input)) as ChatSnapshotResult
        return await normalizeLegacyHostSnapshot(meta, fromSeq, result)
      } catch (error) {
        logger.warn(`host snapshot failed, falling back to log: ${(error as Error).message}`)
      }
    }
    const loaded = await loadChatState(root, meta)
    const state = loaded.state
    const summary = buildChatSummary(meta, state, { hostAlive: false })
    const replayTo = state.lastSeq
    if (fromSeq < loaded.baseSeq) {
      const stored =
        loaded.base.snapshot !== null && loaded.base.snapshot.baseSeq >= meta.baseSeq
          ? loaded.base.snapshot
          : null
      // 存储快照不可读时用重建状态构造，并标 baseSeq = 当前 lastSeq，
      // 使回放从 lastSeq 之后开始，不会重复快照已覆盖的内容。
      const snapshot = stored ?? buildChatSnapshot(meta, state, { baseSeq: state.lastSeq })
      return {
        summary,
        replayTo,
        snapshot,
        events: eventsFromLog(loaded.log, snapshot.baseSeq, replayTo),
      }
    }
    if (fromSeq === 0) {
      const size = await chatLogSize(root, meta.chatId)
      if (size > HISTORY_PAGE_DEFAULT_BYTES) {
        const page = await readChatLogPage(root, meta.chatId, {
          beforeSeq: replayTo + 1,
          minSeq: meta.baseSeq + 1,
          maxTurns: HISTORY_PAGE_DEFAULT_TURNS,
          maxBytes: HISTORY_PAGE_DEFAULT_BYTES,
        })
        const events: ChatReplayEvent[] = [
          ...page.events,
          ...page.unknownSeqs.map(seq => ({ seq, event: unsupportedEventGap(seq) })),
        ]
        events.sort((left, right) => left.seq - right.seq)
        if (page.hasMore && page.oldestSeq !== undefined && page.oldestSeq > meta.baseSeq + 1) {
          return {
            summary,
            replayTo,
            snapshot: buildChatSnapshot(meta, state, {
              baseSeq: page.oldestSeq - 1,
              omitMessages: true,
            }),
            events,
          }
        }
        return { summary, replayTo, events }
      }
    }
    return { summary, replayTo, events: eventsFromLog(loaded.log, fromSeq, replayTo) }
  }

  /**
   * 跨 broker 升级存活的旧版 host 不回 `events`：
   * - 带快照：旧 host 的快照是「到 replayTo 为止」的内存状态，却标着旧 meta.baseSeq；
   *   改标为 replayTo，避免 Web 等不到 replayTo 卡在回放中，也避免尾部重复应用。
   * - 不带快照：退回由 manager 读日志取 (fromSeq, replayTo]（旧 host 下仍有压缩竞态，重启 host 后消失）。
   */
  async function normalizeLegacyHostSnapshot(
    meta: ChatMeta,
    fromSeq: number,
    result: ChatSnapshotResult,
  ): Promise<ChatSnapshotResult> {
    if (result.events !== undefined) return result
    if (result.snapshot !== undefined) {
      return { ...result, snapshot: { ...result.snapshot, baseSeq: result.replayTo } }
    }
    const loaded = await loadChatState(root, meta)
    return { ...result, events: eventsFromLog(loaded.log, fromSeq, result.replayTo) }
  }

  /** 把捕获结果展开成不可变帧列表：快照在前，尾部事件按 seq 升序。 */
  function replayFrames(fromSeq: number, result: ChatSnapshotResult): ChatReplayEvent[] {
    const frames: ChatReplayEvent[] = []
    const snapshot = result.snapshot
    if (snapshot !== undefined) frames.push({ seq: snapshot.baseSeq, event: snapshot })
    const covered = snapshot === undefined ? fromSeq : Math.max(fromSeq, snapshot.baseSeq)
    for (const entry of result.events ?? []) {
      if (entry.seq > covered && entry.seq <= result.replayTo) frames.push(entry)
    }
    frames.sort((left, right) => left.seq - right.seq)
    return frames
  }

  function scheduleReplay(
    runtime: ChatRuntime,
    subscriptionId: string,
    frames: readonly ChatReplayEvent[],
    replayTo: number,
  ): void {
    runtime.replayDepth += 1
    setTimeout(() => {
      try {
        for (const frame of frames) {
          emit(runtime.chatId, frame.seq, frame.event, subscriptionId)
        }
        runtime.maxReplayTo = Math.max(runtime.maxReplayTo, replayTo)
      } finally {
        runtime.replayDepth = Math.max(0, runtime.replayDepth - 1)
        if (runtime.replayDepth === 0) flushLiveBuffer(runtime)
      }
    }, 0)
  }

  function flushLiveBuffer(runtime: ChatRuntime): void {
    const buffered = runtime.liveBuffer
    runtime.liveBuffer = []
    // 回放期间到达的事件 seq 必然大于当时捕获的 replayTo；统一按实时帧补发，
    // 由 Web 端按 seq 去重（多窗口并发订阅时可能重复，但不丢事件）。
    for (const entry of buffered) {
      emit(runtime.chatId, entry.seq, entry.event)
    }
  }

  // -------------------------------------------------------------------------
  // 对外 op
  // -------------------------------------------------------------------------

  async function handleCreate(body: unknown): Promise<{ chatId: string }> {
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.create body')
    const engine = body.engine as ChatEngine
    if (!(CHAT_ENGINES as readonly string[]).includes(engine)) {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.create engine')
    }
    if (isSystemEngine(engine) && !systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${engine} 需要协商 engines.v2`)
    }
    const cwdRaw = typeof body.cwd === 'string' ? body.cwd : ''
    if (cwdRaw.length === 0) throw new ChatOpError('BAD_REQUEST', 'invalid chat.create cwd')
    const mode: ChatMode =
      typeof body.mode === 'string' ? body.mode : defaultChatModeFor(engine)
    if (!isChatModeFor(engine, mode)) {
      throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${engine}`)
    }
    const cwd = await resolveChatCwd(cwdRaw)
    const chatId = await allocateChatId()
    const stamp = now().toISOString()
    const meta: ChatMeta = {
      chatId,
      engine,
      cwd,
      mode,
      createdAt: stamp,
      updatedAt: stamp,
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      ...(engine === 'opencode' ? { familyRoot: chatId } : {}),
    }
    await ensureChatDir(root, chatId)
    if (engine === 'opencode') {
      await ensureOpencodeFamilyDir(root, chatId)
    }
    await writeChatMeta(root, meta)
    try {
      await ensureHost(chatId)
    } catch (error) {
      // 对话已落盘；把错误抛给调用方（list 仍可见）。运行时可稍后重试。
      throw error
    }
    options.sink.onChatsChanged?.()
    return { chatId }
  }

  async function handleList(body: unknown): Promise<{ chats: ChatSummary[]; nextCursor?: string }> {
    const includeClosed = isRecord(body) && body.includeClosed === true
    const includeArchived = isRecord(body) && body.includeArchived === true
    if (includeArchived && (!isRecord(body) || body.clientProto !== 3)) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'includeArchived 需要协商 chat.v3')
    }
    const cursor = isRecord(body) && typeof body.cursor === 'string' ? body.cursor : undefined
    const metas = await listChatMetas(root)
    const entries: ChatSummary[] = []
    const hideSystemEngines = !systemEnginesAllowed()
    for (const meta of metas) {
      // A4：未协商 engines.v2 的 gateway 看不到系统引擎对话（分页前过滤）。
      if (hideSystemEngines && isSystemEngine(meta.engine)) continue
      if (meta.archived === true) {
        if (!includeArchived) continue
      } else if (!includeClosed && meta.closedAt !== undefined) {
        continue
      }
      const sig = await listSummarySignature(meta)
      let cached = listSummaryCache.get(meta.chatId)
      if (cached === undefined || cached.sig !== sig) {
        const { state } = await loadChatState(root, meta)
        cached = {
          sig,
          turnState: state.turnState,
          mode: state.mode,
          pendingApprovals: state.pending.size,
          lastSeq: state.lastSeq,
        }
        listSummaryCache.set(meta.chatId, cached)
      }
      const hostAlive = runtimes.get(meta.chatId)?.connected ?? false
      entries.push(buildSummaryFromCached(meta, cached, hostAlive))
    }
    entries.sort((left, right) => {
      if (left.updatedAt === right.updatedAt) return left.chatId.localeCompare(right.chatId)
      return right.updatedAt.localeCompare(left.updatedAt)
    })
    let start = 0
    if (cursor !== undefined) {
      const index = entries.findIndex(entry => entry.chatId === cursor)
      if (index >= 0) start = index + 1
    }
    const page = entries.slice(start, start + MAX_CHAT_LIST_ITEMS)
    const hasMore = start + page.length < entries.length
    const last = page[page.length - 1]
    return hasMore && last !== undefined
      ? { chats: page, nextCursor: last.chatId }
      : { chats: page }
  }

  async function handleSend(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.send body')
    }
    const chatId = body.chatId
    const meta = await ensureHost(chatId)
    const runtime = runtimeFor(chatId)
    // v2 形状与 v3 形状（input/clientMessageId/delivery/revertVersion）都原样转给 host，
    // 由 host 按 clientProto 做最终校验。
    const forward: Record<string, unknown> = { chatId: meta.chatId }
    for (const key of [
      'text',
      'attachments',
      'clientMessageId',
      'input',
      'delivery',
      'revertVersion',
      'clientProto',
    ]) {
      if (key in body) forward[key] = body[key]
    }
    await requestHost(runtime, 'send', forward)
    options.sink.onChatsChanged?.()
    return {}
  }

  async function handleInterrupt(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.interrupt body')
    }
    await requireMeta(body.chatId)
    const runtime = runtimes.get(body.chatId)
    if (runtime?.connected === true) {
      await requestHost(runtime, 'interrupt', { chatId: body.chatId })
    }
    return {}
  }

  async function handleApprove(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
    }
    await requireMeta(body.chatId)
    const runtime = runtimeFor(body.chatId)
    if (!runtime.connected) {
      // broker 重启后 host 仍在 tmux 里：等它重连，审批保持挂起；
      // host 真死了才把遗留请求记为 expired 并返回 APPROVAL_STALE。
      const alive = await options.launcher.isAlive(body.chatId).catch(() => false)
      if (!alive) {
        await recoverAfterHostDeath(runtime).catch(() => undefined)
        throw new ChatOpError('APPROVAL_STALE', '审批已失效或已被处理')
      }
      await ensureServer(runtime)
      await waitForConnection(runtime)
    }
    const forward: Record<string, unknown> = { chatId: body.chatId }
    for (const key of [
      'requestId',
      'decision',
      'proposalId',
      'message',
      'edited',
      'nextMode',
      'clientProto',
    ]) {
      if (key in body) forward[key] = body[key]
    }
    await requestHost(runtime, 'approve', forward)
    return {}
  }

  /** 第二批 v3 专属 op 的公共前置：协商 chat.v3 + host 声明 interactions2。 */
  async function ensureInteractionsHost(chatId: string): Promise<ChatRuntime> {
    await ensureHost(chatId)
    const runtime = runtimeFor(chatId)
    if (!runtime.hostCaps.includes(HOST_CAP_INTERACTIONS2)) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '对话服务版本过旧，不支持该操作')
    }
    return runtime
  }

  async function handleAnswer(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.answer body')
    }
    requireV3Client(body)
    const runtime = await ensureInteractionsHost(body.chatId)
    const forward: Record<string, unknown> = { chatId: body.chatId }
    for (const key of ['requestId', 'answers', 'cancel', 'clientProto']) {
      if (key in body) forward[key] = body[key]
    }
    await requestHost(runtime, 'answer', forward)
    return {}
  }

  async function handleSetModel(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.setModel body')
    }
    requireV3Client(body)
    const runtime = await ensureInteractionsHost(body.chatId)
    const forward: Record<string, unknown> = { chatId: body.chatId }
    for (const key of ['model', 'variant', 'effort', 'thinking', 'clientProto']) {
      if (key in body) forward[key] = body[key]
    }
    await requestHost(runtime, 'setModel', forward)
    options.sink.onChatsChanged?.()
    return {}
  }

  async function handleQueueEdit(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.queueEdit body')
    }
    requireV3Client(body)
    const runtime = await ensureInteractionsHost(body.chatId)
    const forward: Record<string, unknown> = { chatId: body.chatId }
    for (const key of ['clientMessageId', 'version', 'op', 'text', 'clientProto']) {
      if (key in body) forward[key] = body[key]
    }
    await requestHost(runtime, 'queueEdit', forward)
    return {}
  }

  async function handleSetMode(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.setMode body')
    }
    const meta = await requireMeta(body.chatId)
    const mode = typeof body.mode === 'string' ? body.mode : ''
    if (!isChatModeFor(meta.engine, mode)) {
      throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${meta.engine}`)
    }
    const ensured = await ensureHost(body.chatId)
    const runtime = runtimeFor(body.chatId)
    const input: ChatSetModeInput = { mode }
    await requestHost(runtime, 'setMode', {
      chatId: ensured.chatId,
      ...input,
      ...(body.clientProto === 3 ? { clientProto: 3 } : {}),
    })
    options.sink.onChatsChanged?.()
    return {}
  }

  /** 第三批 v3 专属 op 的公共前置：协商 chat.v3 + host 声明 sessionOps3。 */
  async function ensureSessionOps3Host(
    chatId: string,
  ): Promise<{ meta: ChatMeta; runtime: ChatRuntime }> {
    const meta = await ensureHost(chatId)
    const runtime = runtimeFor(chatId)
    if (!runtime.hostCaps.includes(HOST_CAP_SESSION_OPS3)) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '对话服务版本过旧，不支持该操作')
    }
    return { meta, runtime }
  }

  async function handleFork(body: unknown): Promise<ChatForkResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.fork body')
    }
    requireV3Client(body)
    const parsed = chatForkBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.fork body')
    const meta = await requireMeta(parsed.data.chatId)
    const cached = meta.opRecords?.[parsed.data.opId]
    if (cached !== undefined) return cached as ChatForkResponse

    const familyRoot = meta.familyRoot ?? meta.chatId
    const execute = async (): Promise<ChatForkResponse> =>
      withFamilyLock(root, familyRoot, async () => {
        const latest = await requireMeta(parsed.data.chatId)
        const latestCached = latest.opRecords?.[parsed.data.opId]
        if (latestCached !== undefined) return latestCached as ChatForkResponse
        const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
        const childChatId = await allocateChatId()
        const response = (await requestHost(runtime, 'fork', {
          ...parsed.data,
          childChatId,
          clientProto: 3,
        })) as ChatForkResponse
        options.sink.onChatsChanged?.()
        return response
      })

    return parsed.data.files === true ? withCwdLock(meta.cwd, execute) : execute()
  }

  async function handleRewindFiles(body: unknown): Promise<ChatRewindFilesResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.rewindFiles body')
    }
    requireV3Client(body)
    const parsed = chatRewindFilesBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rewindFiles body')
    const meta = await requireMeta(parsed.data.chatId)
    const cached = meta.opRecords?.[parsed.data.opId]
    if (cached !== undefined) return cached as ChatRewindFilesResponse

    return withCwdLock(meta.cwd, async () => {
      const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
      return (await requestHost(runtime, 'rewindFiles', {
        ...parsed.data,
        clientProto: 3,
      })) as ChatRewindFilesResponse
    })
  }

  async function handleRevert(body: unknown): Promise<ChatRevertState> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.revert body')
    }
    requireV3Client(body)
    const parsed = chatRevertBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.revert body')
    const meta = await requireMeta(parsed.data.chatId)
    const cached = meta.opRecords?.[parsed.data.opId]
    if (cached !== undefined) return cached as ChatRevertState

    return withCwdLock(meta.cwd, async () => {
      const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
      return (await requestHost(runtime, 'revert', {
        ...parsed.data,
        clientProto: 3,
      })) as ChatRevertState
    })
  }

  async function handleCompact(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.compact body')
    }
    requireV3Client(body)
    const parsed = chatCompactBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.compact body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    await requestHost(runtime, 'compact', { ...parsed.data, clientProto: 3 })
    return {}
  }

  async function handleRename(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    }
    requireV3Client(body)
    const parsed = chatRenameBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    const meta = await requireMeta(parsed.data.chatId)
    meta.title = parsed.data.title
    meta.updatedAt = now().toISOString()
    await writeChatMeta(root, meta)
    const runtime = runtimes.get(parsed.data.chatId)
    if (runtime?.connected === true && runtime.hostCaps.includes(HOST_CAP_SESSION_OPS3)) {
      await requestHost(runtime, 'rename', { ...parsed.data, clientProto: 3 }).catch(() => undefined)
    }
    options.sink.onChatsChanged?.()
    return {}
  }

  async function handleArchive(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.archive body')
    }
    requireV3Client(body)
    const parsed = chatArchiveBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.archive body')
    const meta = await requireMeta(parsed.data.chatId)
    if (meta.closedAt === undefined) {
      throw new ChatOpError('BAD_REQUEST', '须先结束对话才能归档')
    }
    meta.archived = parsed.data.archived
    meta.updatedAt = now().toISOString()
    await writeChatMeta(root, meta)
    options.sink.onChatsChanged?.()
    return {}
  }

  async function handleMcp(body: unknown): Promise<{ servers: ChatCatalogMcp[] }> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.mcp body')
    }
    requireV3Client(body)
    const parsed = chatMcpBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.mcp body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    return (await requestHost(runtime, 'mcp', {
      ...parsed.data,
      clientProto: 3,
    })) as { servers: ChatCatalogMcp[] }
  }

  async function handleExport(body: unknown): Promise<{ blob: ChatBlobRef }> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.export body')
    }
    requireV3Client(body)
    const parsed = chatExportBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.export body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    return (await requestHost(runtime, 'export', {
      ...parsed.data,
      clientProto: 3,
    })) as { blob: ChatBlobRef }
  }

  async function handleDiff(body: unknown): Promise<{
    patch: string
    added: number
    removed: number
    truncated?: boolean
  }> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.diff body')
    }
    requireV3Client(body)
    const parsed = chatDiffBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.diff body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    return (await requestHost(runtime, 'diff', {
      ...parsed.data,
      clientProto: 3,
    })) as { patch: string; added: number; removed: number; truncated?: boolean }
  }

  async function handleChildHistory(body: unknown): Promise<{
    messages: ChatMessage[]
    nextCursor?: string
  }> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')
    }
    requireV3Client(body)
    const parsed = chatChildHistoryBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')
    const { runtime } = await ensureSessionOps3Host(parsed.data.chatId)
    return (await requestHost(runtime, 'childHistory', {
      ...parsed.data,
      clientProto: 3,
    })) as { messages: ChatMessage[]; nextCursor?: string }
  }

  /** chat.history：直接逆向分页读盘（不依赖活 host，已关闭/离线对话也可完整回溯）。 */
  async function handleHistory(body: unknown): Promise<ChatHistoryResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.history body')
    }
    requireV3Client(body)
    const parsed = chatHistoryBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.history body')
    const meta = await requireMeta(parsed.data.chatId)
    if (isSystemEngine(meta.engine) && !systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${meta.engine} 对话需要协商 engines.v2`)
    }
    const page = await readChatLogPage(root, meta.chatId, {
      beforeSeq: parsed.data.beforeSeq,
      minSeq: meta.baseSeq + 1,
      maxTurns: parsed.data.limitTurns ?? HISTORY_PAGE_DEFAULT_TURNS,
      maxBytes: HISTORY_PAGE_DEFAULT_BYTES,
    })
    const events: ChatHistoryResponse['events'] = [
      ...page.events,
      ...page.unknownSeqs.map(seq => ({ seq, event: unsupportedEventGap(seq) })),
    ]
    events.sort((left, right) => left.seq - right.seq)
    return {
      events,
      hasMore: page.hasMore,
      ...(page.hasMore && page.oldestSeq !== undefined ? { nextBeforeSeq: page.oldestSeq } : {}),
    }
  }

  async function handleSubscribe(body: unknown): Promise<{
    subscriptionId: string
    summary: ChatSummary
    replayTo: number
  }> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.subscribe body')
    }
    const meta = await requireMeta(body.chatId)
    // A4：在登记订阅/冻结回放之前拒绝，未协商 engines.v2 的 gateway 收不到 agy 对话帧。
    if (isSystemEngine(meta.engine) && !systemEnginesAllowed()) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', `${meta.engine} 对话需要协商 engines.v2`)
    }
    const fromSeq = typeof body.fromSeq === 'number' && body.fromSeq >= 0 ? body.fromSeq : 0
    const subscriptionId =
      typeof body.subscriptionId === 'string' && body.subscriptionId.length > 0
        ? body.subscriptionId
        : randomUUID()
    const runtime = runtimeFor(body.chatId)
    const result = await collectSnapshot(runtime, meta, fromSeq)
    // 回执返回前冻结回放帧：此后 host 压缩/截断日志都不会影响这次回放。
    scheduleReplay(runtime, subscriptionId, replayFrames(fromSeq, result), result.replayTo)
    return {
      subscriptionId,
      summary: result.summary,
      replayTo: result.replayTo,
    }
  }

  /**
   * v3 专属 op 必须由协商 chat.v3 的 Web 发起（gateway 附加 clientProto=3）。
   * 缺省按 2 处理：直接拒绝，避免 v2 窗口走 v3 路径。
   */
  function requireV3Client(body: Record<string, unknown>): void {
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '该操作需要协商 chat.v3')
    }
  }

  async function handleCatalog(body: unknown): Promise<ChatCatalogResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.catalog body')
    }
    requireV3Client(body)
    const meta = await ensureHost(body.chatId)
    const runtime = runtimeFor(meta.chatId)
    await recycleIfStale(runtime)
    // 旧 host 未在 hello 声明 catalog 能力：Web 走只读降级。
    if (!runtime.hostCaps.includes('catalog')) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '对话服务版本过旧，不支持目录')
    }
    return (await requestHost(runtime, 'catalog', {})) as ChatCatalogResponse
  }

  async function handleBlobGet(body: unknown): Promise<ChatBlobGetResponse> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.blobGet body')
    }
    requireV3Client(body)
    await requireMeta(body.chatId)
    const parsed = chatBlobGetBodySchema.safeParse(body)
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.blobGet body')
    const chunk = await readChatBlobChunk(
      root,
      body.chatId,
      parsed.data.blobId,
      parsed.data.offset,
      parsed.data.length,
    )
    return { data: chunk.data.toString('base64'), eof: chunk.eof }
  }

  async function handleClose(body: unknown): Promise<Record<string, never>> {
    if (!isRecord(body) || typeof body.chatId !== 'string') {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.close body')
    }
    const chatId = body.chatId
    const meta = await requireMeta(chatId)
    if (meta.closedAt !== undefined) {
      await closeServer(runtimeFor(chatId), true)
      return {}
    }
    const runtime = runtimeFor(chatId)
    runtime.stopping = true
    if (runtime.connected) {
      try {
        await requestHost(runtime, 'close', { chatId })
      } catch (error) {
        logger.warn(`chat.close host call failed: ${(error as Error).message}`)
      }
    } else {
      const { state } = await loadChatState(root, meta)
      const plan = planRecoveryExpirations({
        startSeq: state.lastSeq,
        pending: state.pending,
        pendingNativeConfirms: meta.pendingNativeConfirms,
        note: '对话已关闭',
      })
      if (plan.entries.length > 0) {
        await appendChatEvents(root, chatId, plan.entries)
        for (const entry of plan.entries) emit(chatId, entry.seq, entry.event)
      }
      meta.pendingNativeConfirms = plan.pendingNativeConfirms
    }
    await options.launcher.stop(chatId).catch(error => {
      logger.warn(`failed to stop agent-host: ${(error as Error).message}`)
    })
    await closeServer(runtime, true)
    const latest = await readChatMeta(root, chatId)
    if (latest !== null && latest.closedAt === undefined) {
      latest.closedAt = now().toISOString()
      latest.updatedAt = latest.closedAt
      latest.pendingNativeConfirms = []
      await writeChatMeta(root, latest)
    }
    options.sink.onChatsChanged?.()
    return {}
  }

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

  async function start(): Promise<void> {
    stopping = false
    const metas = await listChatMetas(root)
    for (const meta of metas) {
      if (meta.closedAt !== undefined) continue
      runtimeFor(meta.chatId)
      void attachExisting(meta.chatId)
    }
  }

  async function stop(): Promise<void> {
    stopping = true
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

  async function dispatch(op: string, body: unknown): Promise<unknown> {
    switch (op) {
      case 'chat.create':
        return handleCreate(body)
      case 'chat.list':
        return handleList(body)
      case 'chat.send':
        return handleSend(body)
      case 'chat.interrupt':
        return handleInterrupt(body)
      case 'chat.approve':
        return handleApprove(body)
      case 'chat.answer':
        return handleAnswer(body)
      case 'chat.setModel':
        return handleSetModel(body)
      case 'chat.queueEdit':
        return handleQueueEdit(body)
      case 'chat.setMode':
        return handleSetMode(body)
      case 'chat.subscribe':
        return handleSubscribe(body)
      case 'chat.unsubscribe':
        return {}
      case 'chat.catalog':
        return handleCatalog(body)
      case 'chat.blobGet':
        return handleBlobGet(body)
      case 'chat.fork':
        return handleFork(body)
      case 'chat.rewindFiles':
        return handleRewindFiles(body)
      case 'chat.revert':
        return handleRevert(body)
      case 'chat.compact':
        return handleCompact(body)
      case 'chat.rename':
        return handleRename(body)
      case 'chat.archive':
        return handleArchive(body)
      case 'chat.mcp':
        return handleMcp(body)
      case 'chat.export':
        return handleExport(body)
      case 'chat.diff':
        return handleDiff(body)
      case 'chat.childHistory':
        return handleChildHistory(body)
      case 'chat.history':
        return handleHistory(body)
      case 'chat.close':
        return handleClose(body)
      default:
        throw new ChatOpError('BAD_REQUEST', `unsupported chat op: ${op}`)
    }
  }

  return { start, stop, dispatch }
}

export { agentHostSessionName }
