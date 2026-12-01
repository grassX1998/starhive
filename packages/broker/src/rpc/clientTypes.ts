import { statSync } from 'node:fs'
import { arch as osArch, homedir as osHomedir, hostname as osHostname, platform as osPlatform } from 'node:os'

import {
  MAX_WS_BUFFERED_BYTES,
  type BrokerReqOp,
  type BrokerResBody,
  type DeviceTools,
  type FrameId,
  type ProtocolError,
  type TailnetInfo,
} from '@starhive/protocol'
import type { RawData } from 'ws'

import type { AgentRuntimeProvider } from '../chat/contracts.js'
import type { AgentHostLauncher } from '../chat/launcher.js'
import type { EngineManager } from '../engines/index.js'
import type { SystemEngineProbe } from '../engines/system.js'
import type { Credentials } from '../enroll.js'
import { silentLogger, type Logger } from '../log.js'
import { expandHomeCwd } from '../shared/paths.js'
import type { TmuxCommands } from '../tmux.js'
import type { PendingUpdateReceipt } from '../update-receipt.js'
import type { UpdaterTimeouts } from '../updater.js'
import { BrokerRequestError } from './router.js'

/** 所有时限与容量阈值，测试可注入短值。 */
export interface ClientTimeouts {
  reconnectMinMs: number
  reconnectMaxMs: number
  handshakeFatalBackoffMs: number
  requestTimeoutMs: number
  heartbeatIntervalMs: number
  onlineTimeoutMs: number
  execKillGraceMs: number
  execDefaultTimeoutMs: number
  maxExecOutputBytes: number
  maxWsBufferedBytes: number
  ptyBackpressurePollMs: number
  /** 托管 tmux server 探测退避：1s 起，封顶 30s。 */
  tmuxProbeMinMs: number
  tmuxProbeMaxMs: number
  /** hello.tools 单个 `command -v` 检测超时。 */
  toolsTimeoutMs: number
  /** hello.tailnet 探测超时（tailscale status --json）。 */
  tailnetTimeoutMs: number
}

export const DEFAULT_TIMEOUTS: ClientTimeouts = {
  reconnectMinMs: 500,
  reconnectMaxMs: 30_000,
  handshakeFatalBackoffMs: 30_000,
  requestTimeoutMs: 10_000,
  heartbeatIntervalMs: 5_000,
  onlineTimeoutMs: 15_000,
  execKillGraceMs: 2_000,
  execDefaultTimeoutMs: 0,
  maxExecOutputBytes: 4 * 1024 * 1024,
  maxWsBufferedBytes: MAX_WS_BUFFERED_BYTES,
  ptyBackpressurePollMs: 50,
  tmuxProbeMinMs: 1_000,
  tmuxProbeMaxMs: 30_000,
  toolsTimeoutMs: 3_000,
  tailnetTimeoutMs: 2_000,
}

export interface ReadyInfo {
  connGen: number
  configRev: number
}

/** Phase C 对话能力注入点（引擎运行时由 W3/配置车道实现，测试注入假实现）。 */
export interface BrokerChatOptions {
  runtimeProvider?: AgentRuntimeProvider
  launcher?: AgentHostLauncher
  /** 覆盖 main.mjs 路径（默认 `<root>/current/main.mjs`）。 */
  agentHostEntry?: string
  nodePath?: string
}

/**
 * 真实三引擎适配器已就绪，默认开启 chat.v2 协商（可由 `createBroker({chatSupported})` 覆盖）。
 * 只有为 true 时升级握手才请求 `chat.v2`。
 */
export const DEFAULT_CHAT_SUPPORTED = true

export interface BrokerClientOptions {
  credentials: Credentials
  gatewayUrl: string
  tmuxSocket: string
  /** broker root；提供时启用升级（事务/trust/下载目录都在 root 下）。 */
  root?: string
  commands?: TmuxCommands
  /** 托管模式：tmux 命令加 -N，server 由 systemd 管理。 */
  tmuxManaged?: boolean
  /** 钉扎的 gateway CA PEM（wss 与 https 请求严格校验）。 */
  ca?: string
  /** 工具探测所用环境（默认 process.env）；测试可注入临时 PATH。 */
  toolsEnv?: NodeJS.ProcessEnv
  /** 直接注入工具探测结果（测试/嵌入式使用），跳过登录 shell 检测。 */
  toolsDetector?: () => Promise<DeviceTools>
  /** 直接注入 tailnet 身份探测（测试/嵌入式使用）。 */
  tailnetDetector?: () => Promise<TailnetInfo | null>
  /**
   * 系统引擎（agy）探测（A1/A2）。缺省按 `toolsEnv` 用登录 shell 探测；注入了
   * `toolsDetector`（测试/嵌入式）时缺省不探测（agy 保持 missing），可显式注入。
   */
  systemEngines?: SystemEngineProbe | null
  timeouts?: Partial<ClientTimeouts>
  updaterTimeouts?: Partial<UpdaterTimeouts>
  version: string
  hostname?: string
  os?: string
  arch?: string
  /** 设备用户 home；默认 os.homedir()，供 hello 上报与 `~` 展开（测试可注入）。 */
  home?: string
  logger?: Logger
  /** 启动时读取的 hello.update 回执；hello 被接受后视为 gateway 已确认。 */
  pendingUpdateReceipt?: PendingUpdateReceipt
  /** hello 被接受、回执已上报后调用（用于本地记录 txnId，避免重复上报）。 */
  onUpdateReceiptReported?: (txnId: string) => void
  /** 测试注入：升级完成后的退出函数，默认 process.exit。 */
  updaterExit?: (code: number) => void
  /** hello 被网关接受后触发（每次连接成功都会触发）。 */
  onReady?: (info: ReadyInfo) => void
  /** 对话列表变化（新建/关闭/模式或标题变化）；gateway 车道据此发 chats.changed。 */
  onChatsChanged?: () => void
  /** Phase C 对话能力（缺省时使用本 broker 的 agentConfig 作为运行时 provider）。 */
  chat?: BrokerChatOptions
  /** hello 以 PROTOCOL_UNSUPPORTED/UNAUTHORIZED 被拒时触发；用于第二阶段 launcher 判定回滚。 */
  onHandshakeRejected?: (error: ProtocolError) => void
  /** 本 broker 是否具备 chat 能力（agent-host 一旦落地即具备）。 */
  chatSupported?: boolean
  /** 测试/嵌入式：注入引擎安装器（默认按 root 创建）。 */
  engines?: EngineManager
  /** mesh.v1 分布式节点选项（Peer Server、证书管理器、本地 Web 服务、本地控制套接字）。 */
  mesh?: {
    /** 是否启用 mTLS Peer 直连服务端（生产 run 默认 true，嵌入式测试按需开启）。 */
    peerEnabled?: boolean
    /** Peer 监听端口（默认 8445，测试可传 0 自动分配）。 */
    peerPort?: number
    /** Peer 监听地址（默认 ['127.0.0.1']，探测到 tailnetIp 时自动追加）。 */
    peerHosts?: readonly string[]
    /** 是否启用本地可开关 Web 服务管理器（生产 run 默认 true）。 */
    webSupported?: boolean
    /** 本地 Web 初始配置覆盖（未传则读取 state/node-config.json，默认关闭）。 */
    webEnabled?: boolean
    webBind?: import('@starhive/protocol').WebBindMode
    webPort?: number
    /** 本地 Web 静态资源目录（默认 `<root>/current/web`）。 */
    webDir?: string
    /** 测试用：覆盖目标 Peer 的连接地址解析。 */
    resolvePeerEndpoint?: (
      entry: import('@starhive/protocol').PeerDirectoryEntry,
    ) => { host: string; port: number } | null
    /** 是否监听 `<root>/state/control.sock` 本地 CLI 控制套接字。 */
    controlSocket?: boolean
    directoryPollMs?: number
    certCheckMs?: number
    fetchImpl?: typeof fetch
    /** Zero-Hub 模式：跳过出站连接旧 Hub，纯以 WorkspaceStore + :8445 mTLS 独立运行。 */
    zeroHub?: boolean
    /** Zero-Hub Workspace 运行时注入（缺省时自动探测 `<root>/state/workspace`）。 */
    workspace?: import('../workspace/runtime.js').WorkspaceRuntime | null
    /** Zero-Hub 反熵周期（ms，默认 30_000；测试可传短值）。 */
    workspaceAntiEntropyMs?: number
    /** Tailnet 组网后端显式配置（传 null 禁用）。 */
    tailnetProvider?: import('../tailnet/headscaleClient.js').TailnetProviderConfig | null
    /** 是否自动探测本机 `~/.local/share/starhive-net`（生产 CLI 默认 true，嵌入式测试默认 false）。 */
    autoDetectTailnetProvider?: boolean
    /** 测试注入：Broker 侧 Headscale REST 请求 fetch。 */
    tailnetFetchImpl?: typeof fetch
    /** 测试注入：Zero-Hub 直连 GitHub Releases 请求 fetch。 */
    releaseFetchImpl?: typeof fetch
  }
  random?: () => number
}

export interface BrokerClientState {
  connected: boolean
  connGen: number
  configRev: number
  configParams: ConfigParams
  activeExecs: number
  activeTerminals: number[]
}

export type ConfigParams = BrokerResBody<'hello'>['config']['params']

export interface PendingRequest {
  op: BrokerReqOp
  resolve: (body: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/** W2 缺省运行时：真实引擎运行时由 W3/配置车道注入；未注入时 host 报 auth/unsupported。 */
export const unavailableRuntimeProvider: AgentRuntimeProvider = {
  async resolve() {
    return {
      unavailable: { reason: 'not-installed', message: '引擎尚未安装或未配置' },
    }
  },
}

export function pendingKey(id: FrameId): string {
  return `${typeof id}:${String(id)}`
}

export function rawToBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

/** 规范化后的 BrokerClient 不可变配置。 */
export interface NormalizedBrokerClientConfig {
  credentials: Credentials
  gatewayUrl: string
  timeouts: ClientTimeouts
  version: string
  hostname: string
  os: string
  arch: string
  home: string
  logger: Logger
  root: string | null
  tmuxManaged: boolean
  ca: string | null
  toolsEnv: NodeJS.ProcessEnv
  toolsDetector?: () => Promise<DeviceTools>
  tailnetDetector?: () => Promise<TailnetInfo | null>
  onUpdateReceiptReported?: (txnId: string) => void
  onReady?: (info: ReadyInfo) => void
  onHandshakeRejected?: (error: ProtocolError) => void
  onChatsChanged?: () => void
  random: () => number
  chatSupported: boolean
  meshOptions: BrokerClientOptions['mesh']
  zeroHub: boolean
}

export function normalizeBrokerClientConfig(
  options: BrokerClientOptions,
): NormalizedBrokerClientConfig {
  return {
    credentials: options.credentials,
    gatewayUrl: options.gatewayUrl,
    timeouts: { ...DEFAULT_TIMEOUTS, ...options.timeouts },
    version: options.version,
    hostname: options.hostname ?? osHostname(),
    os: options.os ?? osPlatform(),
    arch: options.arch ?? osArch(),
    home: options.home ?? osHomedir(),
    logger: options.logger ?? silentLogger,
    root: options.root ?? null,
    tmuxManaged: options.tmuxManaged === true,
    ca: options.ca ?? null,
    toolsEnv: options.toolsEnv ?? process.env,
    ...(options.toolsDetector !== undefined ? { toolsDetector: options.toolsDetector } : {}),
    ...(options.tailnetDetector !== undefined ? { tailnetDetector: options.tailnetDetector } : {}),
    ...(options.onReady !== undefined ? { onReady: options.onReady } : {}),
    ...(options.onHandshakeRejected !== undefined
      ? { onHandshakeRejected: options.onHandshakeRejected }
      : {}),
    ...(options.onUpdateReceiptReported !== undefined
      ? { onUpdateReceiptReported: options.onUpdateReceiptReported }
      : {}),
    ...(options.onChatsChanged !== undefined ? { onChatsChanged: options.onChatsChanged } : {}),
    random: options.random ?? Math.random,
    chatSupported: options.chatSupported ?? DEFAULT_CHAT_SUPPORTED,
    meshOptions: options.mesh,
    zeroHub: options.mesh?.zeroHub === true || options.gatewayUrl.trim() === '',
  }
}

/** session.create 的工作目录：展开 `~` 并校验目录存在，错误信息面向人。 */
export function resolveSessionCwd(cwd: string, home: string): string {
  const expanded = expandHomeCwd(cwd, home)
  let stats
  try {
    stats = statSync(expanded)
  } catch {
    throw new BrokerRequestError('BAD_REQUEST', `目录不存在：${expanded}`)
  }
  if (!stats.isDirectory()) {
    throw new BrokerRequestError('BAD_REQUEST', `不是目录：${expanded}`)
  }
  return expanded
}
