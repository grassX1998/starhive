import type { Server, Socket } from 'node:net'

import type {
  BrokerEvtBody,
  ChatMode,
  ChatStreamEvent,
  ChatTurnState,
  UsageLedgerRecord,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import type {
  AgentRuntimeProvider,
  EngineRuntime,
  EngineRuntimeUnavailable,
} from '../contracts.js'
import type { AgentHostLauncher } from '../launcher.js'
import type { ChatMeta, LoggedChatEvent } from '../log.js'
import type { ChatHostOp } from '../wire.js'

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
  /**
   * 当前对端是否支持 chat.lazy.v1（回放/历史分页启用按需 blob 压缩）；默认 true。
   */
  lazyEventsAllowed?: () => boolean
  /** 当前运行的 broker 版本；提供后会在空闲时自动重启旧版 agent-host 以启用新版适配器。 */
  brokerVersion?: string
  /** 每轮带 token 明细的 usage 事件回调（供 UsageReporter 异步落盘与批量上报）。 */
  onUsage?: (record: UsageLedgerRecord) => void
}

export interface ChatManager {
  start(): Promise<void>
  stop(): Promise<void>
  dispatch(op: string, body: unknown): Promise<unknown>
  /** agentConfig.apply 同步密钥后通知：补发延迟的 runtime 并触发待回收的旧版 host。 */
  onAgentConfigApplied(): void
}

export interface PendingHostOp {
  resolve: (body: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface ConnectWaiter {
  resolve: () => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface ChatRuntime {
  chatId: string
  server: Server | null
  serverPromise: Promise<void> | null
  socket: Socket | null
  connected: boolean
  unoperable: boolean
  stopping: boolean
  runtime: EngineRuntime | { unavailable: EngineRuntimeUnavailable } | null
  runtimeSending: Promise<void> | null
  starting: Promise<void> | null
  attaching: Promise<void> | null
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

export interface CachedListSummary {
  sig: string
  turnState: ChatTurnState
  mode: ChatMode
  pendingApprovals: number
  runningSubagents: number
  runningBgTasks: number
  lastSeq: number
}

export interface ChatManagerOpsContext {
  root: string
  logger: Logger
  now: () => Date
  sink: ChatManagerSink
  launcher: AgentHostLauncher
  systemEnginesAllowed: () => boolean
  lazyEventsAllowed: () => boolean
  notifyChatsChanged: () => void
  runtimes: Map<string, ChatRuntime>
  listSummaryCache: Map<string, CachedListSummary>
  withCwdLock: <T>(cwd: string, action: () => Promise<T>) => Promise<T>
  runtimeFor: (chatId: string) => ChatRuntime
  resolveChatCwd: (cwd: string) => Promise<string>
  allocateChatId: () => Promise<string>
  requireMeta: (chatId: string) => Promise<ChatMeta>
  closeServer: (runtime: ChatRuntime, removeFile: boolean) => Promise<void>
  ensureServer: (runtime: ChatRuntime) => Promise<void>
  waitForConnection: (runtime: ChatRuntime) => Promise<void>
  waitForAttach: (runtime: ChatRuntime, meta: ChatMeta) => Promise<void>
  recoverAfterHostDeath: (runtime: ChatRuntime) => Promise<void>
  ensureHost: (chatId: string) => Promise<ChatMeta>
  recycleIfStale: (runtime: ChatRuntime) => Promise<void>
  requestHost: (runtime: ChatRuntime, op: ChatHostOp, body: unknown) => Promise<unknown>
  emit: (chatId: string, seq: number, event: ChatStreamEvent, subscriptionId?: string) => void
}
