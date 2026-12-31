import { arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os'

import type { DeviceTools, ProtocolError, TailnetInfo } from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { AgentRuntimeProvider } from '../chat/contracts.js'
import {
  BrokerClient,
  type BrokerChatOptions,
  type BrokerClientOptions,
  type ClientTimeouts,
  type ReadyInfo,
} from '../client.js'
import { readCredentials, type Credentials } from '../enroll.js'
import type { EngineManager } from '../engines/index.js'
import { createConsoleLogger, type Logger } from '../log.js'
import type { TmuxCommands } from '../tmux.js'
import { gatewayCaPath, isSecureGatewayUrl, loadGatewayCa } from '../tls.js'
import type { PendingUpdateReceipt } from '../update-receipt.js'
import type { UpdaterTimeouts } from '../updater.js'
import { getBrokerVersion } from '../version.js'
import type { WindowsPtyHostRecoveryController } from '../win/ptyHostRecovery.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'

export interface CreateBrokerOptions {
  /** broker 根目录（state/credentials.json 所在）；与 credentials 二选一。 */
  root?: string
  /** 直接注入凭据（测试/嵌入式使用），优先于 root。 */
  credentials?: Credentials
  /** 覆盖凭据里的 gatewayUrl。 */
  gatewayUrl?: string
  /** tmux 私有 socket，默认 starhive2。 */
  tmuxSocket?: string
  commands?: TmuxCommands
  /** 托管模式：tmux 命令加 -N，server 由 systemd 管理（run --tmux-managed）。 */
  tmuxManaged?: boolean
  /** Windows 平台共享 `StarhivePtyHost` 受控恢复器。 */
  ptyHostRecovery?: WindowsPtyHostRecoveryController
  /** 钉扎的 gateway CA PEM；未提供时读 `<root>/state/gateway-ca.pem`。 */
  ca?: string
  /** 显式 CA 文件路径（优先于 root 下的默认路径）。 */
  caPath?: string
  /** 工具探测所用环境；默认 process.env。 */
  toolsEnv?: NodeJS.ProcessEnv
  /** 直接注入工具检测结果，跳过登录 shell 检测（测试/嵌入式）。 */
  toolsDetector?: () => Promise<DeviceTools>
  /** 直接注入 tailnet 身份探测（测试/嵌入式）。 */
  tailnetDetector?: () => Promise<TailnetInfo | null>
  timeouts?: Partial<ClientTimeouts>
  /** 升级各阶段时限（drain 默认 60s），测试可注入短值。 */
  updaterTimeouts?: Partial<UpdaterTimeouts>
  version?: string
  hostname?: string
  os?: string
  arch?: string
  /** hello 上报的设备 home 与 `~` 展开目标；默认 os.homedir()。 */
  home?: string
  logger?: Logger
  pendingUpdateReceipt?: PendingUpdateReceipt
  onUpdateReceiptReported?: (txnId: string) => void
  updaterExit?: (code: number) => void
  onReady?: (info: ReadyInfo) => void
  onHandshakeRejected?: (error: ProtocolError) => void
  /** 对话列表变化回调（gateway 车道发送 chats.changed）。 */
  onChatsChanged?: () => void
  /** Phase C 对话能力注入（运行时 provider / host launcher）。 */
  chat?: BrokerChatOptions
  /** 本 broker 是否具备 chat 能力；为 true 时升级握手请求 chat.v2。 */
  chatSupported?: boolean
  /** 测试/嵌入式：注入引擎安装器。 */
  engines?: EngineManager
  /** mesh.v1 分布式节点选项。 */
  mesh?: BrokerClientOptions['mesh']
  random?: () => number
}

export interface Broker {
  /** 读取凭据并启动连接；首次连接在后台继续（断线自动重连）。 */
  start(): Promise<void>
  /** 停止连接、杀 exec、关闭 pty（tmux session 保留）。 */
  stop(): Promise<void>
  readonly deviceId: string | null
  /** 给 agent-host 车道取引擎运行时；未配置 root 时为 null。 */
  readonly runtimeProvider: AgentRuntimeProvider | null
  /** 引擎安装器（host 登记运行中的引擎版本）。 */
  readonly engineManager: EngineManager | null
  /** Agent 配置管理器（host 登记运行中的配置 rev）。 */
  readonly agentConfigManager: AgentConfigManager | null
}

/**
 * broker 入口工厂。所有时限、命令、tmux socket 可注入，供 e2e 与单元测试使用。
 */
export function createBroker(options: CreateBrokerOptions): Broker {
  if (options.credentials === undefined && options.root === undefined) {
    throw new Error('createBroker requires root or credentials')
  }

  let client: BrokerClient | null = null

  return {
    get deviceId(): string | null {
      return client?.deviceId ?? null
    },

    get runtimeProvider(): AgentRuntimeProvider | null {
      return client?.runtimeProvider ?? null
    },

    get engineManager(): EngineManager | null {
      return client?.engineManager ?? null
    },

    get agentConfigManager(): AgentConfigManager | null {
      return client?.agentConfigManager ?? null
    },

    async start(): Promise<void> {
      if (client !== null) return
      const logger = options.logger ?? createConsoleLogger()
      let credentials: Credentials
      let zeroHub = options.mesh?.zeroHub === true
      if (options.credentials !== undefined) {
        credentials = options.credentials
      } else if (options.root !== undefined) {
        try {
          credentials = await readCredentials(options.root)
        } catch (error) {
          if (WorkspaceRuntime.exists(options.root) || options.mesh?.workspace != null) {
            const ws = options.mesh?.workspace ?? WorkspaceRuntime.load({ root: options.root, logger })
            if (ws === null) throw error
            credentials = {
              deviceId: ws.deviceId,
              deviceSecret: '',
              gatewayUrl: '',
            }
            zeroHub = true
          } else {
            throw error
          }
        }
      } else {
        throw new Error('createBroker requires root or credentials')
      }
      const gatewayUrl = zeroHub ? '' : (options.gatewayUrl ?? credentials.gatewayUrl)
      if (gatewayUrl === '') zeroHub = true
      const ca =
        zeroHub
          ? null
          : (options.ca ??
            (await loadGatewayCa({
              ...(options.root !== undefined ? { root: options.root } : {}),
              ...(options.caPath !== undefined ? { caPath: options.caPath } : {}),
            })))
      if (!zeroHub && ca === null && isSecureGatewayUrl(gatewayUrl)) {
        // 私有 CA 部署下 wss 必须有钉扎 CA：显式 caPath 缺失视为配置错误。
        if (options.caPath !== undefined) {
          throw new Error(`gateway CA not found: ${options.caPath}`)
        }
        if (options.root !== undefined) {
          throw new Error(
            `gateway CA not found: ${gatewayCaPath(options.root)} (reinstall or pass --ca)`,
          )
        }
        logger.warn(
          'gateway-ca.pem not found; TLS will use the system CA store (verification stays enabled)',
        )
      }
      const meshOptions =
        options.mesh !== undefined || zeroHub
          ? {
              ...options.mesh,
              ...(zeroHub ? { zeroHub: true, peerEnabled: options.mesh?.peerEnabled ?? true } : {}),
            }
          : undefined
      const clientOptions: BrokerClientOptions = {
        credentials,
        gatewayUrl,
        tmuxSocket: options.tmuxSocket ?? 'starhive2',
        ...(options.root !== undefined ? { root: options.root } : {}),
        ...(options.tmuxManaged !== undefined ? { tmuxManaged: options.tmuxManaged } : {}),
        ...(options.ptyHostRecovery !== undefined ? { ptyHostRecovery: options.ptyHostRecovery } : {}),
        ...(ca !== null ? { ca } : {}),
        ...(options.toolsEnv !== undefined ? { toolsEnv: options.toolsEnv } : {}),
        ...(options.toolsDetector !== undefined
          ? { toolsDetector: options.toolsDetector }
          : {}),
        ...(options.tailnetDetector !== undefined
          ? { tailnetDetector: options.tailnetDetector }
          : {}),
        ...(options.commands !== undefined ? { commands: options.commands } : {}),
        ...(options.timeouts !== undefined ? { timeouts: options.timeouts } : {}),
        ...(options.updaterTimeouts !== undefined
          ? { updaterTimeouts: options.updaterTimeouts }
          : {}),
        version: options.version ?? getBrokerVersion(),
        hostname: options.hostname ?? osHostname(),
        os: options.os ?? osPlatform(),
        arch: options.arch ?? osArch(),
        ...(options.home !== undefined ? { home: options.home } : {}),
        logger,
        ...(options.pendingUpdateReceipt !== undefined
          ? { pendingUpdateReceipt: options.pendingUpdateReceipt }
          : {}),
        ...(options.onUpdateReceiptReported !== undefined
          ? { onUpdateReceiptReported: options.onUpdateReceiptReported }
          : {}),
        ...(options.updaterExit !== undefined ? { updaterExit: options.updaterExit } : {}),
        ...(options.onReady !== undefined ? { onReady: options.onReady } : {}),
        ...(options.onHandshakeRejected !== undefined
          ? { onHandshakeRejected: options.onHandshakeRejected }
          : {}),
        ...(options.onChatsChanged !== undefined
          ? { onChatsChanged: options.onChatsChanged }
          : {}),
        ...(options.chat !== undefined ? { chat: options.chat } : {}),
        ...(options.chatSupported !== undefined ? { chatSupported: options.chatSupported } : {}),
        ...(options.engines !== undefined ? { engines: options.engines } : {}),
        ...(meshOptions !== undefined ? { mesh: meshOptions } : {}),
        ...(options.random !== undefined ? { random: options.random } : {}),
      }
      client = new BrokerClient(clientOptions)
      client.start()
    },

    async stop(): Promise<void> {
      await client?.stop()
    },
  }
}
